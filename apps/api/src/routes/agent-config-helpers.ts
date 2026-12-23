import { z } from 'zod';
import {
  AgentStyleSchema,
  Decimal,
  SYSTEM_SKILLS,
  resolveAgentRuntimePolicy,
  resolveEffectiveTickIntervalMs,
  resolveStyleTradingTickIntervalMs,
} from '@herobids/domain';
import type { EffectiveTickIntervalSource } from '@herobids/domain';
import { agents, externalSkillIdForRef, isTradingInputEdit, type Database, type DatabaseTransaction } from '@herobids/db';
import { and, eq } from 'drizzle-orm';
import type { TradingProfileReconciliationSaga } from '../agents/trading-profile-reconciliation-saga.js';
import { errorPayload } from '../error-payload.js';
import type { LlmCatalogDeps } from '../llm-model-catalog.js';
import { validateAiModelSelection, normalizeAgentModelPolicy } from '../llm-model-catalog.js';

const CAPABILITY_FAMILIES_BY_SKILL_ID = new Map(SYSTEM_SKILLS.map((skill) => [skill.id, skill.capabilityFamilies] as const));

/**
 * Phase 4 T8: config-driven map from an approved backend skill ref
 * (`owner/repo/skill`) to the connection family the backend declares
 * (`requiresConnectionFamily`). Registered once at API startup so
 * `hasSkillCapabilityFamily` resolves an external trading skill's family without
 * the deleted built-in trading skills — no backend name is hard-coded here.
 */
const BACKEND_REF_FAMILIES = new Map<string, string>();

/**
 * Register the approved-ref → connection-family mapping from operator config.
 * Each ref is registered under BOTH its ref form (`owner/repo/skill`) AND its
 * deterministic external skill id (`ext_…`), because the agent-create path
 * resolves refs → ids early (resolveSkillSlugs) while family checks may run with
 * either form. (Phase 4 T8.)
 */
export function registerBackendRefFamilies(entries: ReadonlyArray<{ refs: readonly string[]; family: string }>): void {
  BACKEND_REF_FAMILIES.clear();
  for (const { refs, family } of entries) {
    for (const ref of refs) {
      BACKEND_REF_FAMILIES.set(ref, family);
      BACKEND_REF_FAMILIES.set(externalSkillIdForRef(ref), family);
    }
  }
}

const AGENT_EXECUTION_MODES = new Set(['paper', 'shadow', 'live'] as const);
/** Test-tier modes for the immutability guard. paper↔shadow is allowed; test↔live is not. */
const TEST_MODES: ReadonlySet<string> = new Set(['paper', 'shadow']);

type AgentExecutionMode = 'paper' | 'shadow' | 'live';
type NullableAgentExecutionMode = AgentExecutionMode | null | undefined;

/**
 * Pass-through canonical execution modes; non-canonical values return null.
 * `test` is no longer accepted — callers must send canonical values only.
 */
export function canonicalizeExecutionMode(
  mode: string | null | undefined,
  _opts?: { hasConnections?: boolean; hasVenue?: boolean },
): string | null | undefined {
  if (mode == null) return mode;
  if (AGENT_EXECUTION_MODES.has(mode as AgentExecutionMode)) return mode;
  return null;
}

export const CostPresetSchema = z.enum(['minimal', 'standard', 'premium', 'custom']);

export type CostPreset = z.infer<typeof CostPresetSchema>;

export const positiveIntegerSchema = (minValue = 1) => z.union([z.number(), z.string()]).transform((value, ctx) => {
  const numericValue = typeof value === 'string' ? Number(value.trim()) : value;
  if (!Number.isInteger(numericValue) || numericValue < minValue) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Value must be an integer greater than or equal to ${minValue}`,
    });
    return z.NEVER;
  }
  return numericValue;
});

export const optionalPositiveIntegerSchema = (minValue = 1) => z.preprocess((value) => {
  if (typeof value === 'string' && value.trim().length === 0) {
    return undefined;
  }
  return value;
}, positiveIntegerSchema(minValue).optional());

export const nullablePositiveIntegerSchema = (minValue = 1) => z.preprocess((value) => {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return null;
  }
  return value;
}, positiveIntegerSchema(minValue).nullable().optional());

export const positiveDecimalStringSchema = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const rawValue = typeof value === 'string' ? value.trim() : String(value);
  try {
    const decimalValue = new Decimal(rawValue);
    if (!decimalValue.isFinite() || decimalValue.lte(0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Value must be a positive decimal',
      });
      return z.NEVER;
    }
    return decimalValue.toString();
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Value must be a valid decimal',
    });
    return z.NEVER;
  }
});

export const optionalPositiveDecimalStringSchema = z.preprocess((value) => {
  if (typeof value === 'string' && value.trim().length === 0) {
    return undefined;
  }
  return value;
}, positiveDecimalStringSchema.optional());

export const nullablePositiveDecimalStringSchema = z.preprocess((value) => {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return null;
  }
  return value;
}, positiveDecimalStringSchema.nullable().optional());

export function hasSkillCapabilityFamily(skillIds: string[] | null | undefined, capabilityFamily: string): boolean {
  return (skillIds ?? []).some(
    (skillId) =>
      CAPABILITY_FAMILIES_BY_SKILL_ID.get(skillId)?.includes(capabilityFamily) ||
      BACKEND_REF_FAMILIES.get(skillId) === capabilityFamily,
  );
}

/**
 * True when an edit changes the trading profile: it touches a trading input, or it adds or removes the trading
 * skill family. A skill change that stays inside the family leaves the profile as it was (plan 002, D9).
 */
export function isTradingProfileEdit(
  body: Record<string, unknown>,
  existingSkillIds: string[],
  mergedSkillIds: string[],
): boolean {
  return isTradingInputEdit(body)
    || hasSkillCapabilityFamily(existingSkillIds, 'trading') !== hasSkillCapabilityFamily(mergedSkillIds, 'trading');
}

export const TRADING_EDIT_WHILE_PAUSED_MESSAGE = 'Trading settings can be changed after the agent is stopped.';

/** Thrown under the row lock when a trading edit meets a paused agent, so a Resume that committed after the pre-check is still refused. */
export class TradingEditWhilePausedError extends Error {
  constructor() {
    super(TRADING_EDIT_WHILE_PAUSED_MESSAGE);
  }
}

export function tradingEditWhilePausedPayload() {
  return errorPayload('agent.trading_edit_while_paused', TRADING_EDIT_WHILE_PAUSED_MESSAGE);
}

/**
 * Profile-write seam for an edit that leaves the trading profile alone. It runs the same local commit in one
 * transaction, with no saga, no remote read and no remote write.
 */
export function localOnlyProfileWriter(db: Database): Pick<TradingProfileReconciliationSaga, 'executeStaged'> {
  return {
    executeStaged: <T>(input: {
      commitLocal: (tx: DatabaseTransaction, markLocalCommitted: () => Promise<void>) => Promise<T>;
    }) => db.transaction((tx) => input.commitLocal(tx, async () => undefined)),
  };
}

/**
 * Pre-write guard for a trading edit, run by the profile saga just before the Traderton write. A pause that lands after
 * this guard and before the Traderton forward write is not caught by the guard; that forward write has already been
 * applied in that window and is undone only by the rollback. The commitLocal re-check then refuses the local write.
 */
export function pausedTradingEditGuard(db: Database, agentId: string, userId: string): () => Promise<void> {
  return async () => {
    await db.transaction(async (tx) => {
      const [lockedAgent] = await tx.select({ status: agents.status }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');
      if (lockedAgent?.status === 'paused') throw new TradingEditWhilePausedError();
    });
  };
}

function normalizeExecutionMode(
  value: string | null | undefined,
  _opts?: { hasConnections?: boolean; hasVenue?: boolean },
): NullableAgentExecutionMode {
  if (value == null) {
    return value;
  }

  // Only canonical values accepted — non-canonical (including 'test') returns null
  return AGENT_EXECUTION_MODES.has(value as AgentExecutionMode) ? value as AgentExecutionMode : null;
}

export function resolveExecutionModeForSkills(input: {
  skillIds: string[] | null | undefined;
  submittedExecutionMode: NullableAgentExecutionMode;
  executionModeProvided: boolean;
  currentExecutionMode?: string | null;
  /** Whether the agent has trading connections (venue accounts). Used to resolve `test` → paper or shadow. */
  hasConnections?: boolean;
  /** Whether the agent has an explicit venue selection. Used to resolve `test` → shadow before any connection is granted. */
  hasVenue?: boolean;
}): {
  value: Exclude<NullableAgentExecutionMode, undefined>;
  issue?: { code: 'custom'; path: string[]; message: string };
} {
  const hasTradingCapability = hasSkillCapabilityFamily(input.skillIds, 'trading');
  if (!hasTradingCapability) {
    if (input.executionModeProvided && input.submittedExecutionMode != null) {
      return {
        value: null,
        issue: {
          code: 'custom',
          path: ['executionMode'],
          message: 'Execution mode is only valid for agents with trading skills',
        },
      };
    }

    return { value: null };
  }

  const connectionOpts = { hasConnections: input.hasConnections, hasVenue: input.hasVenue };

  if (input.executionModeProvided) {
    const resolved = normalizeExecutionMode(input.submittedExecutionMode, connectionOpts);
    if (resolved == null) {
      return {
        value: null,
        issue: {
          code: 'custom',
          path: ['executionMode'],
          message: 'executionMode must be explicitly set for agents with trading skills (paper, shadow, or live)',
        },
      };
    }

    // Guard: reject explicit mode changes that cross the test/live boundary.
    // paper↔shadow (both test modes) is allowed; test↔live is not.
    const currentNormalized = normalizeExecutionMode(input.currentExecutionMode, connectionOpts);
    if (currentNormalized != null) {
      const currentIsTest = TEST_MODES.has(currentNormalized);
      const submittedIsTest = TEST_MODES.has(resolved);

      if (currentIsTest !== submittedIsTest) {
        return {
          value: null,
          issue: {
            code: 'custom',
            path: ['executionMode'],
            message: "Execution mode cannot be changed after creation. Use 'Go Live' to create a live agent from this configuration.",
          },
        };
      }
    }

    return { value: resolved };
  }

  // Carry forward the existing mode. Paper/shadow never changes automatically with connections (WP-B B7).
  const existing = normalizeExecutionMode(input.currentExecutionMode, connectionOpts);
  if (existing != null) {
    return { value: existing };
  }

  // No existing mode and none provided — default to paper for backward compat during creation
  return { value: 'paper' };
}

/**
 * Resolve authorization mode for an agent based on its skill capabilities.
 *
 * Invariant: `authorizationModeProvided` indicates whether the caller submitted an
 * explicit authorizationMode value (as opposed to omitting the field entirely).
 * When `authorizationModeProvided` is `true`, `submittedAuthorizationMode` is the
 * caller-supplied value and may be `null` (explicit clear); when `false`,
 * `submittedAuthorizationMode` is ignored and the default applies.
 *
 * Rules:
 *  - Non-trading agents: explicit authorizationMode is rejected; resolve to null.
 *  - Trading agents: explicit value is validated against the set of valid modes
 *    (`direct`, `approval_required`); omission defaults to `'direct'`.
 */
export function resolveAuthorizationMode(input: {
  skillIds: string[] | null | undefined;
  submittedAuthorizationMode: string | null | undefined;
  authorizationModeProvided: boolean;
}): {
  value: string | null;
  issue?: { code: 'custom'; path: string[]; message: string };
} {
  const hasTradingCapability = hasSkillCapabilityFamily(input.skillIds, 'trading');
  const validModes = new Set(['direct', 'approval_required']);

  if (!hasTradingCapability) {
    if (input.authorizationModeProvided && input.submittedAuthorizationMode != null) {
      return {
        value: null,
        issue: {
          code: 'custom',
          path: ['authorizationMode'],
          message: 'Authorization mode is only valid for agents with trading skills',
        },
      };
    }
    return { value: null };
  }

  if (input.authorizationModeProvided) {
    if (input.submittedAuthorizationMode == null || !validModes.has(input.submittedAuthorizationMode)) {
      return {
        value: null,
        issue: {
          code: 'custom',
          path: ['authorizationMode'],
          message: 'authorizationMode must be "direct" or "approval_required" for agents with trading skills',
        },
      };
    }
    return { value: input.submittedAuthorizationMode };
  }

  // Trading-capable agent with no explicit authorizationMode — default to direct
  return { value: 'direct' };
}

/**
 * Live and shadow execution both resolve a trading decision against a real venue
 * account (see AGENTS.md: agent → agent_connections → connections → venue_accounts).
 * Without a granted connection there is no execution context to resolve at runtime,
 * so creating or updating an agent into either mode requires at least one connection.
 */
export function validateConnectionRequirement(
  executionModeValue: string | null | undefined,
  hasConnections: boolean,
): { code: 'custom'; path: string[]; message: string } | null {
  if ((executionModeValue === 'live' || executionModeValue === 'shadow') && !hasConnections) {
    return {
      code: 'custom',
      path: ['connectionIds'],
      message: 'At least one connection is required for live or shadow execution.',
    };
  }
  return null;
}

export function mergeModelPolicy(
  current: Record<string, unknown> | null | undefined,
  update: {
    modelPolicy?: Record<string, unknown>;
    provider?: string | null;
    lightModel?: string | null;
    heavyModel?: string | null;
    costPreset?: CostPreset | null;
    dailySpendBudgetUsd?: number | null;
    dexWatchlistSymbols?: string[] | null;
  },
): Record<string, unknown> | null {
  const merged: Record<string, unknown> = { ...(current ?? {}), ...(update.modelPolicy ?? {}) };

  const setOrDelete = (key: string, value: string | null | undefined) => {
    if (value === undefined) {
      return;
    }
    if (value === null) {
      delete merged[key];
      return;
    }
    merged[key] = value;
  };

  setOrDelete('provider', update.provider);
  setOrDelete('lightModel', update.lightModel);
  setOrDelete('heavyModel', update.heavyModel);
  if (update.costPreset !== undefined) {
    if (update.costPreset === null) delete merged['costPreset'];
    else merged['costPreset'] = update.costPreset;
  }
  if (update.dailySpendBudgetUsd !== undefined) {
    if (update.dailySpendBudgetUsd === null) delete merged['dailySpendBudgetUsd'];
    else merged['dailySpendBudgetUsd'] = update.dailySpendBudgetUsd;
  }
  if (update.dexWatchlistSymbols !== undefined) {
    if (update.dexWatchlistSymbols === null) delete merged['dexWatchlistSymbols'];
    else merged['dexWatchlistSymbols'] = update.dexWatchlistSymbols;
  }

  return normalizeAgentModelPolicy(merged);
}

export function extractModelSelection(modelPolicy: Record<string, unknown> | null | undefined): {
  provider: string | null;
  lightModel: string | null;
  heavyModel: string | null;
} {
  const provider = typeof modelPolicy?.['provider'] === 'string' ? modelPolicy['provider'] : null;
  const lightModel = typeof modelPolicy?.['lightModel'] === 'string' ? modelPolicy['lightModel'] : null;
  const heavyModel = typeof modelPolicy?.['heavyModel'] === 'string' ? modelPolicy['heavyModel'] : null;

  return { provider, lightModel, heavyModel };
}

export async function validateAgentModelPolicy(
  modelPolicy: Record<string, unknown> | null | undefined,
  deps?: LlmCatalogDeps,
): Promise<Array<{ code: 'custom'; path: string[]; message: string }>> {
  const selection = extractModelSelection(modelPolicy);
  if (!selection.provider) {
    return [];
  }

  const issues: Array<{ code: 'custom'; path: string[]; message: string }> = [];
  if (!selection.lightModel) {
    issues.push({ code: 'custom', path: ['lightModel'], message: 'Selected economy model is required when a provider is set' });
  }
  if (!selection.heavyModel) {
    issues.push({ code: 'custom', path: ['heavyModel'], message: 'Selected premium model is required when a provider is set' });
  }
  if (issues.length > 0) {
    return issues;
  }

  if (deps) {
    return validateAiModelSelection({ provider: selection.provider, lightModel: selection.lightModel!, heavyModel: selection.heavyModel! }, deps);
  }
  // No catalog deps — skip catalog validation
  return [];
}

export function extractSubmittedModelSelection(payload: {
  modelPolicy?: Record<string, unknown>;
  provider?: string | null;
  lightModel?: string | null;
  heavyModel?: string | null;
}): { provider: string | null; lightModel: string | null; heavyModel: string | null } {
  const modelPolicy = payload.modelPolicy ?? null;
  const provider = typeof payload.provider === 'string'
    ? payload.provider
    : typeof modelPolicy?.['provider'] === 'string'
      ? modelPolicy['provider']
      : null;
  const lightModel = typeof payload.lightModel === 'string'
    ? payload.lightModel
    : typeof modelPolicy?.['lightModel'] === 'string'
      ? modelPolicy['lightModel']
      : null;
  const heavyModel = typeof payload.heavyModel === 'string'
    ? payload.heavyModel
    : typeof modelPolicy?.['heavyModel'] === 'string'
      ? modelPolicy['heavyModel']
      : null;

  return { provider, lightModel, heavyModel };
}

export function hasModelFieldsWithoutProvider(payload: {
  modelPolicy?: Record<string, unknown>;
  provider?: string | null;
  lightModel?: string | null;
  heavyModel?: string | null;
}): boolean {
  const selection = extractSubmittedModelSelection(payload);
  return !selection.provider && (selection.lightModel !== null || selection.heavyModel !== null);
}

type NotificationPolicyInput = {
  sendMessage?: {
    email?: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update' };
  };
} | null;

type StoredNotificationPolicy = {
  sendMessage?: {
    email?: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update'; enabledAt?: string };
  };
} | null;

/**
 * Resolve the notification policy from a create/update input.
 * Writes `enabledAt` server-side when email is being enabled.
 */
export function resolveNotificationPolicy(
  input: NonNullable<NotificationPolicyInput>,
  current: StoredNotificationPolicy,
): StoredNotificationPolicy {
  const emailInput = input.sendMessage?.email;
  if (!emailInput) {
    return current ?? null;
  }

  const currentEnabledAt = current?.sendMessage?.email?.enabledAt;
  const wasEnabled = current?.sendMessage?.email?.enabled === true;

  // Write enabledAt only when transitioning from disabled → enabled
  const enabledAt = (emailInput.enabled && !wasEnabled)
    ? new Date().toISOString()
    : (emailInput.enabled && currentEnabledAt ? currentEnabledAt : undefined);

  return {
    sendMessage: {
      email: {
        enabled: emailInput.enabled,
        source: emailInput.source,
        ...(enabledAt ? { enabledAt } : {}),
      },
    },
  };
}

export function decorateAgentResponse<T extends { modelPolicy?: Record<string, unknown> | null; style?: string | null; runtimePolicyOverrides?: Record<string, unknown> | null; maxDrawdown?: unknown; strategy?: unknown; risk?: unknown; executionDefaults?: unknown; skillIds?: string[] | null; tickIntervalMs?: number | null; startedConfigSnapshot?: unknown }>(
  agent: T,
  // Operator non-trading default; the response carries the effective tick and its source.
  tickDefaults: { nonTradingDefaultTickIntervalMs: number },
): Omit<T, 'maxDrawdown' | 'startedConfigSnapshot'> & {
  provider: string | null;
  lightModel: string | null;
  heavyModel: string | null;
  costPreset: CostPreset | null;
  dailySpendBudgetUsd: number | null;
  dailyLlmTokenBudget: number | null;
  dexWatchlistSymbols: string[] | null;
  resolvedRuntimePolicy: Record<string, unknown> | null;
  strategy: unknown;
  effectiveTickIntervalMs: number | null;
  tickIntervalSource: EffectiveTickIntervalSource;
} {
  // The start-time config snapshot is internal state and must not reach clients.
  const { startedConfigSnapshot: _startedConfigSnapshot, ...rest } = agent;
  const modelPolicy = (agent.modelPolicy as Record<string, unknown> | null | undefined) ?? null;
  const result: Record<string, unknown> = {
    ...rest,
    provider: typeof modelPolicy?.['provider'] === 'string' ? modelPolicy['provider'] : null,
    lightModel: typeof modelPolicy?.['lightModel'] === 'string' ? modelPolicy['lightModel'] : null,
    heavyModel: typeof modelPolicy?.['heavyModel'] === 'string' ? modelPolicy['heavyModel'] : null,
    costPreset: typeof modelPolicy?.['costPreset'] === 'string' ? modelPolicy['costPreset'] as CostPreset : null,
    dailySpendBudgetUsd: typeof modelPolicy?.['dailySpendBudgetUsd'] === 'number' ? modelPolicy['dailySpendBudgetUsd'] : null,
    dailyLlmTokenBudget: null,
    dexWatchlistSymbols: Array.isArray(modelPolicy?.['dexWatchlistSymbols'])
      ? modelPolicy['dexWatchlistSymbols'].filter((value): value is string => typeof value === 'string')
      : null,
    resolvedRuntimePolicy: resolveAgentRuntimePolicy(
      agent.style ?? null,
      (agent.runtimePolicyOverrides ?? null) as Parameters<typeof resolveAgentRuntimePolicy>[1],
      // D6: style-default active hours apply only to trading agents, so the
      // decorated response reflects what the engine will actually enforce.
      { hasTradingCapability: hasSkillCapabilityFamily(agent.skillIds, 'trading') },
    ) as unknown as Record<string, unknown> | null,
    strategy: (agent as Record<string, unknown>)['strategy'] ?? null,
  };
  const effective = resolveEffectiveTickIntervalMs({
    storedTickIntervalMs: agent.tickIntervalMs ?? null,
    hasTradingCapability: hasSkillCapabilityFamily(agent.skillIds, 'trading'),
    nonTradingDefaultTickIntervalMs: tickDefaults.nonTradingDefaultTickIntervalMs,
  });
  result['effectiveTickIntervalMs'] = effective.tickIntervalMs;
  result['tickIntervalSource'] = effective.source;
  delete result['maxDrawdown'];
  return result as Omit<T, 'maxDrawdown' | 'startedConfigSnapshot'> & {
    provider: string | null;
    lightModel: string | null;
    heavyModel: string | null;
    costPreset: CostPreset | null;
    dailySpendBudgetUsd: number | null;
    dailyLlmTokenBudget: number | null;
    dexWatchlistSymbols: string[] | null;
    resolvedRuntimePolicy: Record<string, unknown> | null;
    strategy: unknown;
    effectiveTickIntervalMs: number | null;
    tickIntervalSource: EffectiveTickIntervalSource;
  };
}

/**
 * Validate the invariant that resolved maxHoldDurationMs >= tickIntervalMs.
 * maxHoldDurationMs < tickIntervalMs is semantically meaningless — every tick
 * always finds the hold expired, so the hold backstop is a permanent no-op.
 *
 * Returns validation issues (empty array = valid).
 */
export function validateMaxHoldDurationInvariant(params: {
  tickIntervalMs: number | string | null | undefined;
  style: string | null | undefined;
  runtimePolicyOverrides: Record<string, unknown> | null | undefined;
  skillIds?: string[] | null;
  /**
   * The invariant is checked on the EFFECTIVE tick: an unset (null) tick on a
   * non-trading agent validates as this operator default; an unset tick on a
   * trading agent validates as the style's trading tick.
   */
  nonTradingDefaultTickIntervalMs: number;
}): Array<{ code: 'custom'; path: string[]; message: string }> {
  const storedTickMs = typeof params.tickIntervalMs === 'string'
    ? Number(params.tickIntervalMs)
    : (params.tickIntervalMs ?? null);
  const effective = resolveEffectiveTickIntervalMs({
    storedTickIntervalMs: storedTickMs,
    hasTradingCapability: hasSkillCapabilityFamily(params.skillIds, 'trading'),
    nonTradingDefaultTickIntervalMs: params.nonTradingDefaultTickIntervalMs,
  });
  // 'unset' means a trading agent with no stored tick: the style cadence is the baseline
  // (same function the add-trading-skill path uses), so an override below it is rejected.
  const tickMs = effective.source === 'unset'
    ? resolveStyleTradingTickIntervalMs(AgentStyleSchema.catch('balanced').parse(params.style))
    : effective.tickIntervalMs;
  if (tickMs == null || !Number.isFinite(tickMs) || tickMs <= 0) {
    return [];
  }

  const resolved = resolveAgentRuntimePolicy(
    params.style ?? null,
    (params.runtimePolicyOverrides ?? null) as Parameters<typeof resolveAgentRuntimePolicy>[1],
    // D6: a non-trading agent must not inherit the style's default hours, so
    // its resolved maxHoldDurationMs is validated against the same policy the
    // engine will see.
    { hasTradingCapability: hasSkillCapabilityFamily(params.skillIds, 'trading') },
  );
  // D9: max hold only backstops skipped ticks. When skip-unchanged is off, no
  // tick is ever skipped for being unchanged, so maxHold vs tickInterval is
  // irrelevant — a 24 h interval on a careful-style non-trading agent is fine.
  if (resolved.skipUnchangedTicks === false) {
    return [];
  }

  const maxHoldMs = resolved.maxHoldDurationMs;
  if (maxHoldMs === undefined || maxHoldMs === 0) {
    return [];
  }

  if (maxHoldMs < tickMs) {
    return [{
      code: 'custom',
      path: ['runtimePolicyOverrides', 'maxHoldDurationMs'],
      message: `maxHoldDurationMs (${maxHoldMs}ms) must be >= tickIntervalMs (${tickMs}ms). Set maxHoldDurationMs to at least the tick interval, or reduce tickIntervalMs.`,
    }];
  }

  return [];
}

/**
 * Capital and risk limits for a save that does not touch the trading profile. The agent row has no capital or risk
 * columns, so these come from the unifiedConfig snapshot that an unbound agent is read from.
 */
export function localCapitalAndRisk(unifiedConfig: unknown): {
  capital: string | null;
  risk: { dailyMaxLossPct?: number | null; maxDrawdownPct?: number | null };
} {
  const uc = unifiedConfig !== null && typeof unifiedConfig === 'object' ? unifiedConfig as Record<string, unknown> : {};
  const risk = uc['risk'] !== null && typeof uc['risk'] === 'object' ? uc['risk'] as Record<string, unknown> : {};
  const toNumber = (value: unknown): number | null => {
    const parsedValue = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    return value === '' || value === null || !Number.isFinite(parsedValue) ? null : parsedValue;
  };
  return {
    capital: typeof uc['capital'] === 'string' ? uc['capital'] : null,
    risk: {
      dailyMaxLossPct: toNumber(risk['dailyMaxLossPct']),
      maxDrawdownPct: toNumber(risk['maxDrawdownPct']),
    },
  };
}

/**
 * Validate that dailyLossLimit and maxDrawdownPct require capital.
 *
 * The risk gate enforces daily loss as a percentage of equity (dailyMaxLossPct)
 * and drawdown as a percentage of peak equity (maxDrawdownPct).
 * Without capital there is no equity baseline, so a configured limit
 * is silently ignored by the engine. Reject early to prevent that silent no-op.
 *
 * Returns validation issues (empty array = valid).
 */
export function validateDailyLossRequiresCapital(input: {
  dailyMaxLossPct?: string | number | null;
  maxDrawdownPct?: number | null;
  capital?: string | null;
}): Array<{ code: 'custom'; path: string[]; message: string }> {
  const issues: Array<{ code: 'custom'; path: string[]; message: string }> = [];

  const dailyMaxLossPct = input.dailyMaxLossPct == null || input.dailyMaxLossPct === ''
    ? null
    : Number(input.dailyMaxLossPct);

  if (
    dailyMaxLossPct != null &&
    dailyMaxLossPct > 0 &&
    (!input.capital || input.capital === '')
  ) {
    issues.push({
      code: 'custom',
      path: ['dailyMaxLossPct'],
      message: 'Capital must be set when dailyMaxLossPct is configured. Daily loss enforcement requires an equity baseline.',
    });
  }

  if (
    input.maxDrawdownPct != null &&
    input.maxDrawdownPct > 0 &&
    (!input.capital || input.capital === '')
  ) {
    issues.push({
      code: 'custom',
      path: ['maxDrawdownPct'],
      message: 'Capital must be set when maxDrawdownPct is configured. Drawdown enforcement requires an equity baseline.',
    });
  }

  return issues;
}