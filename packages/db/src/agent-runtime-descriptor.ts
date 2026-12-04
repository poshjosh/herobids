import { and, eq, asc } from 'drizzle-orm';
import type { Database } from './index.js';
import type { DatabaseTransaction } from './trading-profile-reconciliation-outbox-repository.js';
import { agentSkills, agentConnections, connections, skillRevisions, skills } from './schema/index.js';
import {
  BASE_SKILL,
  SYSTEM_SKILLS,
  findUnknownSkillTools,
  getRuntimeFamiliesForProvider,
  resolveFocus,
  STORED_FOCUS_SOURCES,
} from '@herobids/domain';
import type {
  CapabilityReadiness,
  FocusCandidate,
  RuntimeBudgetPolicy,
  RuntimeDescriptor,
  ResolvedFocus,
  RuntimeFamilyBindingDescriptor,
  SkillDefinition,
  StoredFocusSource,
} from '@herobids/domain';

const SYSTEM_SKILLS_BY_ID: Record<string, SkillDefinition> = Object.fromEntries(
  [BASE_SKILL, ...SYSTEM_SKILLS].map((skill) => [skill.id, skill]),
);

function assertKnownRequiredTools(skillId: string, requiredTools: string[]): string[] {
  const unknownTools = findUnknownSkillTools(requiredTools);
  if (unknownTools.length > 0) {
    throw new Error(`Skill ${skillId} references unknown requiredTools: ${unknownTools.join(', ')}`);
  }
  return requiredTools;
}

export type RuntimeAssignmentRow = {
  assignmentId: string;
  grantStatus: string;
  grantedAt: Date;
  connectionId: string;
  connectionStatus: string;
  provider: string;
  label: string;
  providerRef: string | null;
  profile: Record<string, unknown> | null;
  resolvedVenueAccountId: string | null;
  capabilities: string[];
};

export function deriveReadiness(row?: RuntimeAssignmentRow, family = 'trading'): CapabilityReadiness {
  if (!row) {
    return {
      family,
      state: 'unconfigured',
      connectionReadiness: 'unconfigured',
      agentEligibility: 'ineligible',
      effectiveReady: false,
      reasons: ['no connections have been assigned for this capability family'],
    };
  }

  if (row.connectionStatus === 'revoked') {
    return {
      family,
      state: 'revoked',
      connectionReadiness: 'revoked',
      agentEligibility: 'ineligible',
      effectiveReady: false,
      connectionId: row.connectionId,
      reasons: ['connection has been revoked'],
    };
  }
  if (row.grantStatus === 'revoked') {
    return {
      family,
      state: 'revoked',
      connectionReadiness: 'ready',
      agentEligibility: 'ineligible',
      effectiveReady: false,
      connectionId: row.connectionId,
      reasons: ['connection assignment has been revoked'],
    };
  }

  // A trading connection with no resolved venue account is not executable.
  if (family === 'trading' && !row.resolvedVenueAccountId) {
    return {
      family,
      state: 'unconfigured',
      connectionReadiness: 'ready',
      agentEligibility: 'ineligible',
      effectiveReady: false,
      connectionId: row.connectionId,
      reasons: ['connection has no resolved venue account — complete trading setup first'],
    };
  }

  return {
    family,
    state: 'ready',
    connectionReadiness: 'ready',
    agentEligibility: 'eligible',
    effectiveReady: true,
    connectionId: row.connectionId,
    reasons: [],
  };
}

export function chooseLatest(rows: RuntimeAssignmentRow[]): RuntimeAssignmentRow | undefined {
  if (rows.length === 0) {
    return undefined;
  }
  return rows.slice().sort((left, right) => {
    const delta = right.grantedAt.getTime() - left.grantedAt.getTime();
    if (delta !== 0) {
      return delta;
    }
    return right.assignmentId.localeCompare(left.assignmentId);
  })[0];
}

function chooseDefaultConnectionId(rows: RuntimeAssignmentRow[]): string | null {
  const readyRows = rows.filter((row) => row.grantStatus === 'active' && row.connectionStatus === 'active');
  return chooseLatest(readyRows)?.connectionId ?? chooseLatest(rows)?.connectionId ?? null;
}

function inferSkillFromRevisionRow(row: {
  skillId: string;
  name: string;
  description: string;
  instructions: string;
  promptHint: string | null;
  promptTemplate: string | null;
  requiredTools: string[];
  contextRequirements: string[];
  requiredGuardrails: string[];
  capabilityFamilies: string[];
  suggestedTickIntervalMs: number | null;
  sourceRef: string | null;
  slug?: string | null;
}): SkillDefinition {
  const systemSkill = SYSTEM_SKILLS_BY_ID[row.skillId];
  if (systemSkill) {
    return systemSkill;
  }

  const requiredTools = assertKnownRequiredTools(row.skillId, row.requiredTools);

  // Step 12 T3.2 / Phase 4 T4: no tool-name inference, no trading-account guard.
  // The visible tool set is decided downstream by the generic backend-approval
  // resolver (worker-side), not by inferring a `trading` family from tool names
  // here. The row's STORED `capabilityFamilies` is authoritative data; the
  // family-keyed binding/context/hint presentation is preserved (the §6-fence
  // consumers — tick-work, readiness, prompt rendering — still read these). An
  // installed external skill carries its skills.sh `source_ref` (T4), which the
  // backend-approval resolver matches against `approvedSourceSkillRefs`.
  const capabilityFamilies = row.capabilityFamilies;
  const hasTradingFamily = capabilityFamilies.includes('trading');
  const requiredContextBlocks = ['corePlatformContext', ...(hasTradingFamily ? ['tradingContext'] : [])];

  return {
    id: row.skillId,
    // The ref the agent passes to `read_skill` (the index shows it). External skills use their source ref instead.
    ...(row.slug ? { slug: row.slug } : {}),
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    ...(row.sourceRef ? { sourceRef: row.sourceRef } : {}),
    promptHint: row.promptHint ?? undefined,
    promptTemplate: row.promptTemplate ?? undefined,
    requiredTools,
    capabilityFamilies,
    bindingRequirements: (hasTradingFamily
      ? { trading: { minBindings: 1, requireReady: true } }
      : {}) as Record<string, { minBindings: number; requireReady: boolean }>,
    contextRequirements: row.contextRequirements,
    requiredContextBlocks,
    promptRendererHints: hasTradingFamily ? ['readiness-summary', 'trading'] : ['core-system'],
    requiredGuardrails: row.requiredGuardrails,
    suggestedTickIntervalMs: row.suggestedTickIntervalMs ?? 900_000,
    visibility: 'private',
  };
}

/** A stored focus value read from the database; anything unexpected reads as no stored focus. */
function toStoredFocusSource(value: string | null): StoredFocusSource | null {
  return STORED_FOCUS_SOURCES.find((source) => source === value) ?? null;
}

export interface RuntimeCapabilityDescriptor {
  resolvedSkills: SkillDefinition[];
  /** The agent's focus skill (ADR 020 §2), or null when it has none. */
  focus: ResolvedFocus | null;
  grantedConnectionsByFamily: Record<string, RuntimeFamilyBindingDescriptor[]>;
  readinessByFamily: Record<string, CapabilityReadiness>;
  defaultConnectionByFamily: Record<string, string | null>;
}

export async function resolveRuntimeCapabilityDescriptor(
  db: Database | DatabaseTransaction,
  agentId: string,
): Promise<RuntimeCapabilityDescriptor> {
  const assignedSkillRows = await db
    .select({
      skillId: skills.id,
      name: skillRevisions.name,
      description: skillRevisions.description,
      instructions: skillRevisions.instructions,
      promptHint: skillRevisions.promptHint,
      promptTemplate: skillRevisions.promptTemplate,
      requiredTools: skillRevisions.requiredTools,
      contextRequirements: skillRevisions.contextRequirements,
      requiredGuardrails: skillRevisions.requiredGuardrails,
      capabilityFamilies: skillRevisions.capabilityFamilies,
      suggestedTickIntervalMs: skillRevisions.suggestedTickIntervalMs,
      // The external skill's installed source ref (T4): prefer the catalog row
      // (refreshed at install), fall back to the pinned revision snapshot.
      sourceRef: skills.sourceRef,
      slug: skills.slug,
      orderIndex: agentSkills.orderIndex,
      assignmentSource: agentSkills.assignmentSource,
      focusSource: agentSkills.focusSource,
    })
    .from(agentSkills)
    .innerJoin(skills, eq(agentSkills.skillId, skills.id))
    .innerJoin(skillRevisions, eq(agentSkills.skillRevisionId, skillRevisions.id))
    .where(eq(agentSkills.agentId, agentId))
    .orderBy(asc(agentSkills.orderIndex), asc(agentSkills.skillId));

  const normalizedAssignedRows = assignedSkillRows.filter((row): row is typeof assignedSkillRows[number] & {
    skillId: string;
    requiredTools: string[];
  } => typeof row.skillId === 'string' && Array.isArray(row.requiredTools));

  const resolvedSkills: SkillDefinition[] = [BASE_SKILL];
  const focusCandidates: FocusCandidate[] = [];

  if (normalizedAssignedRows.length > 0) {
    const seenSkillIds = new Set<string>();
    for (const row of normalizedAssignedRows) {
      if (seenSkillIds.has(row.skillId)) {
        continue;
      }
      // WP7 (D8) fail-soft: the `task-management` system skill was removed and
      // its tools folded into BASE_SKILL. A stale assignment may still exist
      // until migration 0073 runs (and defensively after). Drop it silently
      // rather than resolving a skill that no longer exists.
      if (row.skillId === 'task-management') {
        console.info(
          `[runtime-descriptor] Dropping stale 'task-management' skill assignment for agent ${agentId}; its tools are in the base skill.`,
        );
        seenSkillIds.add(row.skillId);
        continue;
      }
      const resolvedSkill = inferSkillFromRevisionRow(row);
      resolvedSkills.push(resolvedSkill);
      seenSkillIds.add(row.skillId);
      focusCandidates.push({
        skillId: row.skillId,
        orderIndex: row.orderIndex,
        assignmentSource: row.assignmentSource,
        storedFocus: toStoredFocusSource(row.focusSource),
        skillClass: resolvedSkill.skillClass,
      });
    }
  }

  const connectionRows = await db
    .select({
      assignmentId: agentConnections.id,
      grantStatus: agentConnections.status,
      grantedAt: agentConnections.grantedAt,
      connectionId: connections.id,
      connectionStatus: connections.status,
      provider: connections.provider,
      label: connections.label,
      providerRef: connections.providerRef,
      profile: connections.profile,
      resolvedVenueAccountId: connections.resolvedVenueAccountId,
    })
    .from(agentConnections)
    .innerJoin(connections, eq(agentConnections.connectionId, connections.id))
    .where(and(eq(agentConnections.agentId, agentId), eq(agentConnections.status, 'active')));

  const connectionRowsWithFamilies: Array<typeof connectionRows[number] & { capabilities: string[] }> = connectionRows.map((row) => ({
    ...row,
    capabilities: getRuntimeFamiliesForProvider(row.provider),
  }));

  const grantedConnectionsByFamily: Record<string, RuntimeFamilyBindingDescriptor[]> = {};
  const readinessByFamily: Record<string, CapabilityReadiness> = {};
  const defaultConnectionByFamily: Record<string, string | null> = {};

  // Collect families from both skill definitions and provider capabilities.
  const familiesFromSkills = new Set(resolvedSkills.flatMap((skill) => skill.capabilityFamilies));
  const familiesFromProviders = new Set<string>();
  for (const row of connectionRowsWithFamilies) {
    for (const cap of row.capabilities) {
      familiesFromProviders.add(cap);
    }
  }
  const allFamilies = new Set([...familiesFromSkills, ...familiesFromProviders]);

  for (const family of allFamilies) {
    const familyRows = connectionRowsWithFamilies.filter((row) => row.capabilities.includes(family));
    if (familyRows.length > 0) {
      const defaultConnectionId = chooseDefaultConnectionId(familyRows);
      grantedConnectionsByFamily[family] = familyRows.map((row) => ({
        family,
        connectionId: row.connectionId,
        provider: row.provider,
        label: row.label,
        providerRef: row.providerRef,
        profile: row.profile,
        readiness: deriveReadiness(row, family),
        isDefault: row.connectionId === defaultConnectionId,
        // c4.9i: thread the already-selected connections.resolvedVenueAccountId
        // through so the approval venue-account resolver can read it off the
        // chosen binding (no separate bot-repo trading-table read).
        resolvedVenueAccountId: row.resolvedVenueAccountId,
      }));
      const defaultRow = familyRows.find((row) => row.connectionId === defaultConnectionId) ?? chooseLatest(familyRows);
      readinessByFamily[family] = deriveReadiness(defaultRow, family);
      defaultConnectionByFamily[family] = defaultConnectionId;
    } else {
      readinessByFamily[family] = {
        family,
        state: 'unconfigured',
        connectionReadiness: 'unconfigured',
        agentEligibility: 'ineligible',
        effectiveReady: false,
        reasons: ['no connections have been assigned for this capability family'],
      };
      grantedConnectionsByFamily[family] = [];
      defaultConnectionByFamily[family] = null;
    }
  }

  return {
    resolvedSkills,
    focus: resolveFocus(focusCandidates),
    grantedConnectionsByFamily,
    readinessByFamily,
    defaultConnectionByFamily,
  };
}

export function buildRuntimeDescriptor(input: {
  agentId: string;
  name?: string | null;
  /** Product preset identifier (e.g. 'personal-assistant' | 'trading' | 'custom') sourced from unifiedConfig.metadata.skillPresetId. Threaded to the worker for identity/role derivation. */
  skillPresetId?: string | null;
  goal: string;
  executionMode?: string | null;
  authorizationMode?: string | null;
  toolPolicy?: Record<string, unknown> | null;
  dailyTokenBudget?: string | null;
  /** Daily realized-loss cap as percent of equity (0–100). Canonical replacement for dailyLossLimit column (removed). */
  dailyMaxLossPct?: string | null;
  maxDrawdownPct?: number | null;
  maxBots?: number | null;
  maxOpenPositions?: number | null;
  maxPositionSizePct?: number | null;
  stopLossPct?: number | null;
  capital?: string | null;
  budgets: RuntimeBudgetPolicy;
  capabilityDescriptor: RuntimeCapabilityDescriptor;
}): RuntimeDescriptor {
  return {
    schemaVersion: 'v1',
    agentId: input.agentId,
    name: input.name ?? input.agentId,
    ...(input.skillPresetId ? { skillPresetId: input.skillPresetId } : {}),
    goal: input.goal,
    executionMode: input.executionMode ?? 'paper',
    authorizationMode: input.authorizationMode ?? 'direct',
    resolvedSkills: input.capabilityDescriptor.resolvedSkills,
    focus: input.capabilityDescriptor.focus,
    grantedConnectionsByFamily: input.capabilityDescriptor.grantedConnectionsByFamily,
    defaultConnectionByFamily: input.capabilityDescriptor.defaultConnectionByFamily,
    readinessByFamily: input.capabilityDescriptor.readinessByFamily,
    toolPolicy: input.toolPolicy ?? {},
    guardrails: {
      dailyTokenBudget: input.dailyTokenBudget ?? 'unlimited tokens',
      dailyLossLimit: null,
      dailyMaxLossPct: input.dailyMaxLossPct ?? null,
      maxDrawdownPct: input.maxDrawdownPct ?? null,
      maxBots: input.maxBots ?? null,
      maxOpenPositions: input.maxOpenPositions ?? null,
      maxPositionSizePct: input.maxPositionSizePct ?? null,
      stopLossPct: input.stopLossPct ?? null,
      capital: input.capital ?? null,
    },
    budgets: { ...input.budgets },
  };
}