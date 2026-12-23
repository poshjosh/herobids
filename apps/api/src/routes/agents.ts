import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { requireAgentKeyCaller, requireDirectChildOfActingAgent, requireSelfAgentOrUser, requireUserCaller } from '../plugins/auth.js';
import { eq, and, inArray, notInArray, desc, sql, asc, isNull, ne } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { TradingProfileReconciliationOutboxRepository, deleteUserAgentConversations, recordAgentAuditEvent, type Database, type DatabaseTransaction } from '@herobids/db';
import {
  agents,
  agentArtifacts,
  agentConnectionAudit,
  agentConnections,
  agentMessages,
  conversationMessages,
  agentRuntimeSessions,
  agentSkills,
  billingUsageEvents,
  blueprints,
  blueprintRevisions,
  blueprintRevisionSkills,
  connections,
  users,
  resolveSkillAssignmentsForUser,
  resolveSkillIdsBySlugOrId,
  syncAgentSkillAssignmentsInTx,
  ensureExternalSkillIds,
} from '@herobids/db';
import { AgentCreationConfigSchema, SKILL_REF_MAX_LENGTH, type AgentCreationConfig, type PlansConfig } from '@herobids/domain';
import { readAgentFocus, readOneAgentFocus, resolveFocusChoice } from '../services/agent-focus.js';
import { childAllowanceForNewAssignment } from '../agents/child-allowance-assignment.js';
import { AgentRepository, DecisionApprovalRepository } from '@herobids/db';
import type { ExternalBackendClient, ExternalBackendClientResult, ExternalBackendSubject } from '@herobids/domain/external-backend';
import {
  createTradertonReadBoundary,
  loadAgentEvidence,
  toPositionRow,
  type TradertonReadBoundary,
  type PositionRow as ReadPositionRow,
} from './exports-traderton.js';
import { loadOperatorRiskDefaults } from '../traderton-operator-defaults.js';
import {
  AgentRiskDefaultsSchema,
  NON_TRADING_DEFAULT_TICK_INTERVAL_MS,
  AgentRuntimePolicyOverridesSchema,
  CapabilityModeSchema,
  ExecutionDefaultsSchema,
  HybridModeSchema,
  PermissionLevelSchema,
  RiskPostureSchema,
  RUNTIME_POLICY_CEILINGS,
  StrategyIdentitySchema,
  TechnicalConfigSchema,
  normalizePersistedAiModelConfig,
  resolveChildAgentLimitCeiling,
  venueTypeFromProvider,
  WakePreferencesSchema,
  type AgentCostEstimatesConfig,
  type ModelDefaults,
} from '@herobids/domain';
import { checkAgentLimit, resolvePlanLimitEntitlements, resolvePlanSkillEntitlements } from '../plan-guards.js';
import {
  AGENT_CHILD_CREATE_FIELDS,
  AgentChildDuplicateError,
  AgentCreatePolicyError,
  consumeAgentCreateToken,
  disallowedAgentCreateFields,
  enforceAgentCreatePolicy,
  preflightAgentCreatePolicy,
  type AgentCreatePolicyInput,
} from '../agents/agent-create-policy.js';
import { prepareAgentCreateFields } from '../agents/agent-create-normalization.js';
import { ChatAddressesInputSchema, applyChatAddresses, withAgentChatAddresses } from '../agents/chat-addresses.js';
import {
  createAgentOutcomeForRule,
  recordCreateAgentAttempt,
  setCreateAgentOutcome,
  takeCreateAgentOutcome,
} from '../agents/agent-create-metrics.js';
import {
  loadActiveTradingProfileConnections,
} from '../agents/trading-profile-reconciliation-adapter.js';
import { proposeTradingProfiles, selectExecutionBinding } from '../agents/trading-profile-reconciliation.js';
import type { TypedTradingProfile } from '../agents/trading-profile-reconciliation.js';
import { TradingProfileReconciliationSaga, TradingProfileCeilingViolationError, TradingProfileScanValidationError } from '../agents/trading-profile-reconciliation-saga.js';
import { resolveAgentStrategyPreset } from '../agents/strategy-preset-resolver.js';
import { deriveProfileScanConfig } from '../agents/profile-scan-config.js';
import { deriveTradingProfileFields } from '../agents/trading-profile-fields.js';
import type { UnifiedAgentConfig } from '@herobids/domain';
import { AgentStyleSchema, deriveStyleMaxHoldDurationMs, resolveTradingTickIntervalMs, userAgentConversationId } from '@herobids/domain';
import { errorPayload } from '../error-payload.js';
import { toAgentUpdateDto } from '../services/agent-update-dto.js';
import { startAgent, pauseAgent, resumeAgent, shutdownAgent, requestAgentUpdate, getAgentUpdateForUser, cancelAgentUpdate, findActiveUpdateId, beginTeardown, endTeardown, markTeardownFailed, DEFAULT_AGENT_UPDATE_TARGET, type AgentLifecycleError, type AgentUpdateTarget } from '../services/agent-lifecycle-service.js';
import { isTeardownInProgress, TEARDOWN_IN_PROGRESS_MESSAGE, AgentTeardownInProgressError } from '@herobids/db';
import { hasUnappliedAgentChanges } from '../services/agent-blueprint-sync-service.js';
import { startCreatedChild } from '../agents/child-start.js';
import { CONVERSATION_TURN_EVENT_WINDOW, deriveSubjectTurnState, TURN_EVENT_TYPES } from '../services/agent-conversation-turn.js';
import { projectAgentToBlueprintPayload } from '../services/blueprint-projection.js';
import { agentRuntimeSessionPublicColumns, agentRuntimeSessionReadColumns, toPublicRuntimeSession, type StartupProgressGate } from '../services/agent-runtime-session-projection.js';
import { cloneAgentAsLive } from '../services/agent-go-live-service.js';
import { buildBlueprintDetail } from './blueprints.js';
import type { LlmCatalogDeps } from '../llm-model-catalog.js';
import {
  CostPresetSchema,
  decorateAgentResponse,
  extractModelSelection,
  hasModelFieldsWithoutProvider,
  hasSkillCapabilityFamily,
  mergeModelPolicy,
  nullablePositiveDecimalStringSchema,
  nullablePositiveIntegerSchema,
  optionalPositiveDecimalStringSchema,
  optionalPositiveIntegerSchema,
  resolveExecutionModeForSkills,
  resolveAuthorizationMode,
  validateConnectionRequirement,
  resolveNotificationPolicy,
  validateAgentModelPolicy,
  validateDailyLossRequiresCapital,
  localCapitalAndRisk,
  validateMaxHoldDurationInvariant,
  isTradingProfileEdit,
  localOnlyProfileWriter,
  TradingEditWhilePausedError,
  tradingEditWhilePausedPayload,
  pausedTradingEditGuard,
} from './agent-config-helpers.js';
import {
  mapProtocolMessage,
  mapRuntimeSession,
  mapConversationMessage,
  mapArtifact,
  isSuppressedProtocolMessageType,
  SUPPRESSED_PROTOCOL_MESSAGE_TYPES,
  resolveSessionStopReasons,
} from './agent-activity-mapper.js';
import type { AgentActivityEntry } from './agent-activity-types.js';

/** Fallback read deadline when the operator boundary timeout is not supplied. */
const DEFAULT_READ_TIMEOUT_MS = 10_000;

/** Returned when the trading read boundary is not configured — mirrors dashboard.ts. */
const boundaryUnconfiguredError = {
  status: 503,
  code: 'precondition.not_ready',
  message: 'The capability service is unavailable — the read could not be produced.',
} as const;

/**
 * Row shape of `get_agent_decisions` over the Traderton read boundary. Each row
 * carries the projected decision columns plus a derived `status` (folded from
 * the agent's owned bots + execution-plan status). Nullable fields pass through
 * as-is; timestamps arrive as ISO strings and are re-serialized verbatim.
 */
type AgentDecisionRow = {
  id: string;
  venueAccountId?: string | null;
  instrumentId?: string | null;
  intent?: string | null;
  targetSize?: string | null;
  limitPrice?: string | null;
  contextHash?: string | null;
  actorType?: string | null;
  actorId?: string | null;
  metadata?: unknown;
  createdAt: string;
  status?: string | null;
};

/** Row shape of `list_owner_bots` — the subset used by the agent-delete cascade. */
type OwnerBotRow = {
  id: string;
  status: string;
  creatorType?: string | null;
  creatorId?: string | null;
  venueAccountId?: string | null;
};

type DeletionScope = 'subtree' | 'agent';
type ProfileConnections = Awaited<ReturnType<typeof loadActiveTradingProfileConnections>>;

/** One agent in a deletion subtree. `level` is its distance from the root (root = 0). */
type DeletionAgent = {
  id: string;
  status: string;
  parentAgentId: string | null;
  depth: number;
  level: number;
};

/**
 * The subtree or a trading-profile connection set changed after the bot teardown and before the platform
 * delete. Thrown inside the delete transaction (which rolls back). The route maps it to a 503 with the step.
 */
class DeletionRevalidationError extends Error {
  constructor(readonly step: 'revalidate_subtree' | 'revalidate_connections', readonly agentId: string) {
    super(`agent deletion could not be committed: ${step}`);
  }
}

const DeleteAgentQuerySchema = z.object({
  scope: z.enum(['subtree', 'agent']).optional(),
});

/** Upper bound on the connections one owner-connections read returns, so a large account cannot flood an agent's context. */
const OWNER_CONNECTIONS_LIST_LIMIT = 200;

const DeleteChildQuerySchema = z.object({
  stopFirst: z.enum(['true', 'false']).optional(),
});

const RUNTIME_REMOVAL_POLL_MS = 500;

/**
 * Signals the worker to remove each agent's runtimes and waits for its answer. Every attempt has its own request ID,
 * and the worker writes its answer under that request's key, so an answer left by an earlier attempt is never read.
 * Returns the agents the worker reported failed, and those still unconfirmed at the deadline. A Redis error leaves all unconfirmed.
 */
async function awaitRuntimeRemoval(
  redis: Redis,
  log: FastifyInstance['log'],
  agentIds: string[],
  timeoutMs: number,
): Promise<{ failed: string[]; unconfirmed: string[] }> {
  const requestId = crypto.randomUUID();
  const keyOf = (agentId: string) => `agent:runtime-removal:${requestId}:${agentId}`;
  const pending = new Set(agentIds);
  const failed: string[] = [];
  try {
    await Promise.all(agentIds.map((agentId) => redis.publish(`agent:cleanup:${agentId}`, JSON.stringify({ agentId, requestId }))));
    const deadline = Date.now() + timeoutMs;
    while (pending.size > 0 && failed.length === 0) {
      const ids = [...pending];
      const results = await redis.mget(...ids.map(keyOf));
      ids.forEach((agentId, index) => {
        if (results[index] === 'removed') pending.delete(agentId);
        else if (results[index] === 'failed') {
          pending.delete(agentId);
          failed.push(agentId);
        }
      });
      const remainingMs = deadline - Date.now();
      if (pending.size === 0 || failed.length > 0 || remainingMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(RUNTIME_REMOVAL_POLL_MS, remainingMs)));
    }
  } catch (err) {
    log.warn({ err }, 'Agent runtime removal could not be confirmed');
  }
  return { failed, unconfirmed: [...pending] };
}

/** A Delete's response. It is sent after its claim is settled: released on success or refusal, kept as failed on a 5xx. */
type DeleteOutcome = { status: number; body?: unknown };

/** Warning on every body that keeps a Delete's claim failed. The flag stays set until a Delete retry succeeds. */
const DELETE_NOT_FINISHED_WARNING = 'agent.delete.not_finished_warning';

/**
 * Marks the claim failed. A write that throws is retried once. If the retry also throws, the error is logged and the
 * caller still returns its response, so the warning reaches the user.
 */
async function markTeardownFailedOrLog(db: Database, log: FastifyInstance['log'], agentIds: string[], claimedAt: Date): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await markTeardownFailed(db, agentIds, claimedAt);
      return;
    } catch (err) {
      if (attempt === 2) log.error({ err, agentIds }, 'agent delete: could not mark the teardown failed; the claim may expire');
    }
  }
}

/** Releases the claim. A write that throws is logged; the response is still sent. */
async function endTeardownOrLog(db: Database, log: FastifyInstance['log'], agentIds: string[], claimedAt: Date): Promise<void> {
  try {
    await endTeardown(db, agentIds, claimedAt);
  } catch (err) {
    log.error({ err, agentIds }, 'agent delete: could not release the teardown claim');
  }
}

/**
 * Runs one Delete attempt and settles its claim. A 5xx keeps the claim as failed, so Start, Edit and the writers stay
 * refused until a Delete retry takes it over, and the body carries the warning. Once `profilesCleared` reports that
 * reconciliation committed a profile clear, any refusal (4xx too) keeps it failed, since the agent is then without its
 * Traderton risk limits. Any other outcome releases the claim.
 */
async function settleTeardownAttempt(
  db: Database,
  log: FastifyInstance['log'],
  agentIds: string[],
  claimedAt: Date,
  profilesCleared: () => boolean,
  attempt: () => Promise<DeleteOutcome>,
): Promise<DeleteOutcome> {
  let outcome: DeleteOutcome;
  try {
    outcome = await attempt();
  } catch (err) {
    const correlationId = crypto.randomUUID();
    log.error({ err, correlationId }, 'agent delete: attempt failed');
    outcome = { status: 500, body: { error: 'internal_error', correlationId } };
  }
  if (outcome.status >= 500 || (profilesCleared() && outcome.status >= 400)) {
    await markTeardownFailedOrLog(db, log, agentIds, claimedAt);
    return { status: outcome.status, body: { ...(outcome.body as Record<string, unknown> | undefined), warning: DELETE_NOT_FINISHED_WARNING } };
  }
  await endTeardownOrLog(db, log, agentIds, claimedAt);
  return outcome;
}

/** 503 body for a Delete whose runtime removal is not confirmed. The rows are kept, so a retry is safe. */
function runtimeNotRemovedBody(shutdown: string[], failed: string[], unconfirmed: string[]) {
  return errorPayload(
    'agent.delete.runtime_not_removed',
    'The agent runtime is not confirmed removed, so no records were deleted. Retry the delete.',
    undefined,
    { shutdown, failed, unconfirmed },
  );
}

/** Body for a Delete that a re-check refused. No rows are purged. A late runtime promotion can start an agent this attempt shut down. */
function revalidationFailedBody(error: DeletionRevalidationError, shutdown: string[]) {
  return errorPayload(
    'agent.delete.revalidation_failed',
    'The agent changed while it was being deleted. No records were removed. An agent this attempt shut down may be running again, so check its status before you retry.',
    undefined,
    { step: error.step, agentId: error.agentId, shutdown },
  );
}

/** HTTP status for a failed Shutdown: 404 when the agent is gone, 409 when an update holds it, otherwise 500. */
function shutdownFailureStatus(code: string): number {
  if (code === 'agent.not_found') return 404;
  if (code === 'agent.update_in_progress') return 409;
  return 500;
}

/**
 * Walks `parentAgentId` down from `rootId` for one owner, one level per query. The visited
 * set guards against a corrupt cycle. Returns null when the owner has no such agent.
 */
async function loadDeletionSubtree(
  conn: Database | DatabaseTransaction,
  ownerId: string,
  rootId: string,
): Promise<{ root: DeletionAgent; members: DeletionAgent[] } | null> {
  const [rootRow] = await conn.select({
    id: agents.id,
    status: agents.status,
    parentAgentId: agents.parentAgentId,
    depth: agents.depth,
  }).from(agents).where(and(eq(agents.id, rootId), eq(agents.userId, ownerId)));
  if (!rootRow) return null;

  const root: DeletionAgent = { ...rootRow, level: 0 };
  const members: DeletionAgent[] = [root];
  const seen = new Set<string>([root.id]);
  let frontier = [root.id];
  let level = 0;
  while (frontier.length > 0) {
    level += 1;
    const children = await conn.select({
      id: agents.id,
      status: agents.status,
      parentAgentId: agents.parentAgentId,
      depth: agents.depth,
    }).from(agents).where(and(eq(agents.userId, ownerId), inArray(agents.parentAgentId, frontier)));
    frontier = [];
    for (const child of children) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      members.push({ ...child, level });
      frontier.push(child.id);
    }
  }
  return { root, members };
}

/** Strict descendants of `agentId` within an already-loaded subtree. */
function collectDescendantIds(subtree: DeletionAgent[], agentId: string): string[] {
  const descendants: string[] = [];
  const seen = new Set<string>([agentId]);
  let frontier = [agentId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const member of subtree) {
      if (member.parentAgentId === null || !frontier.includes(member.parentAgentId)) continue;
      if (seen.has(member.id)) continue;
      seen.add(member.id);
      descendants.push(member.id);
      next.push(member.id);
    }
    frontier = next;
  }
  return descendants;
}

/**
 * Lifts the direct children of `rootId` to top level before the root is deleted (the FK is
 * ON DELETE NO ACTION). Each child's descendants lose the child's old depth.
 */
async function detachChildrenOfDeletedAgent(
  tx: DatabaseTransaction,
  subtree: DeletionAgent[],
  rootId: string,
): Promise<void> {
  for (const child of subtree.filter((member) => member.parentAgentId === rootId)) {
    await tx.update(agents).set({ parentAgentId: null, depth: 0 }).where(eq(agents.id, child.id));
    const descendantIds = collectDescendantIds(subtree, child.id);
    if (descendantIds.length > 0) {
      await tx.update(agents).set({ depth: sql`${agents.depth} - ${child.depth}` }).where(inArray(agents.id, descendantIds));
    }
  }
}

/**
 * Deletes the platform rows of `agentIds` inside the caller's transaction, in FK-safe order.
 * A connection is revoked only when every agent link to it belongs to `agentIds`.
 */
async function purgeAgentRows(tx: DatabaseTransaction, agentIds: string[]): Promise<void> {
  // Conversation participants have no foreign key to agents, so the agents' conversations are removed here.
  await deleteUserAgentConversations(tx, agentIds);
  await tx.delete(agentArtifacts).where(inArray(agentArtifacts.agentId, agentIds));
  // NULL billing_usage_events.sessionId refs before deleting runtime sessions
  // (billing_usage_events has ON DELETE NO ACTION on the session_id FK).
  const sessionRows = await tx.select({ id: agentRuntimeSessions.id })
    .from(agentRuntimeSessions)
    .where(inArray(agentRuntimeSessions.agentId, agentIds));
  const sessionIds = sessionRows.map((row) => row.id);
  if (sessionIds.length > 0) {
    await tx.update(billingUsageEvents)
      .set({ sessionId: null, agentId: null })
      .where(inArray(billingUsageEvents.sessionId, sessionIds));
  }
  await tx.delete(agentRuntimeSessions).where(inArray(agentRuntimeSessions.agentId, agentIds));
  // Catches events with a null sessionId.
  await tx
    .update(billingUsageEvents)
    .set({ sessionId: null, agentId: null })
    .where(and(inArray(billingUsageEvents.agentId, agentIds), isNull(billingUsageEvents.sessionId)));
  // Connections are user-owned and persist after agent deletion; only the linkage is cleaned up.
  // Venue-account/credential teardown is boundary-owned — no local venue_accounts write here.
  const linkRows = await tx
    .select({ connectionId: agentConnections.connectionId })
    .from(agentConnections)
    .where(inArray(agentConnections.agentId, agentIds));
  for (const connectionId of new Set(linkRows.map((row) => row.connectionId))) {
    const allUsersOfConn = await tx
      .select({ agentId: agentConnections.agentId })
      .from(agentConnections)
      .where(eq(agentConnections.connectionId, connectionId));
    if (allUsersOfConn.every((row) => agentIds.includes(row.agentId))) {
      await tx.update(connections)
        .set({ status: 'revoked' })
        .where(eq(connections.id, connectionId));
    }
  }
  // Deletes the agents last: agent_skills, agent_connections and agent_connection_audit cascade.
  await tx.delete(agents).where(inArray(agents.id, agentIds));
}

// --- Request Schemas ---
const AgentNameSchema = z.string().min(1).max(100).refine((value) => {
  const normalized = value.trim().toLowerCase();
  return normalized !== 'all' && normalized !== '*';
}, {
  message: 'Agent name is reserved for Telegram broadcast targeting',
});

const CreateAgentBaseSchema = z.object({
  name: AgentNameSchema,
  prompt: z.string().max(8000).optional(),
  technical: TechnicalConfigSchema.optional(),
  skillIds: z.array(z.string().min(1)).optional(),
  /** The creator's choice of focus skill (ADR 020 §2): one of `skillIds`, not a harness skill. Absent: the platform default applies. */
  focusSkillId: z.string().min(1).max(SKILL_REF_MAX_LENGTH).optional(),
  toolPolicy: z.record(z.unknown()).optional(),
  modelPolicy: z.record(z.unknown()).optional(),
  provider: z.string().min(1).max(200).optional(),
  lightModel: z.string().min(1).max(200).optional(),
  heavyModel: z.string().min(1).max(200).optional(),
  costPreset: CostPresetSchema.optional(),
  // Spend HINT/target, not an enforced cap. See AGENT_STYLE_RUNTIME_DEFAULTS JSDoc in @herobids/domain config/schema.ts.
  dailySpendBudgetUsd: z.number().positive().optional(),
  dexWatchlistSymbols: z.array(z.string().min(1).max(64)).max(25).optional(),
  chatAddresses: ChatAddressesInputSchema.optional(),
  notificationPolicy: z.object({
    sendMessage: z.object({
      email: z.object({
        enabled: z.boolean(),
        source: z.enum(['explicit_prompt', 'explicit_update']),
      }).optional(),
    }).optional(),
  }).nullable().optional(),
  executionVenue: z.string().min(1).optional(),
  // Agent callers only: start the child after it is created. Omitted means start. Ignored for user creations.
  start: z.boolean().optional(),
  // User callers only (agent keys are refused by AGENT_CHILD_CREATE_FIELDS). Both default to false.
  grantAnySkillToChildren: z.boolean().optional(),
  grantAnyConnectionToChildren: z.boolean().optional(),
  maxBots: optionalPositiveIntegerSchema(),
  tickIntervalMs: optionalPositiveIntegerSchema(1000),
  capital: optionalPositiveDecimalStringSchema,
  style: z.enum(['careful', 'balanced', 'bold']).optional(),
  strategyPreset: z.enum([
    'momentum',
    'momentum-position',
    'range',
    'swing',
    'scalper',
    'contrarian',
  ]).optional(),
  runtimePolicyOverrides: AgentRuntimePolicyOverridesSchema.optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  openPositionEscalationToJudgePolicy: z.enum(['never', 'uncovered_or_triggered', 'always']).optional(),
  connectionIds: z.array(z.string().min(1)).max(20).optional(),
  wakePreferences: WakePreferencesSchema.optional(),
  capabilityMode: CapabilityModeSchema.optional(),
  hybridMode: HybridModeSchema.optional(),
  platformAssessment: z.object({
    enabled: z.boolean().optional(),
    reviewIntervalMs: z.number().int().positive().optional(),
  }).optional(),
  authorizationMode: z.enum(['direct', 'approval_required']).optional(),
  skillPresetId: z.enum(['trading', 'direct-trading', 'trading-assistant', 'personal-assistant', 'custom']).optional(),
  // Canonical strategy identity (replaces strategyPreset)
  strategy: StrategyIdentitySchema.nullable().optional(),
  // Canonical creator risk posture (replaces legacy flat risk fields)
  risk: RiskPostureSchema.nullable().optional(),
  // Canonical execution defaults (replaces executionMode + maxSlippageBps)
  executionDefaults: ExecutionDefaultsSchema.nullable().optional(),
});

// Agent callers may omit executionDefaults for a trading child: resolveExecutionModeForSkills supplies paper.
function refineCreateAgent(requireExecutionDefaults: boolean) {
  return (data: z.infer<typeof CreateAgentBaseSchema>, ctx: z.RefinementCtx): void => {
    // A blank prompt is allowed: a no-job agent stays on duty and responds to
    // user messages (see the employee prompt model / EMPTY_JOB_DEFAULT_TEXT).
    // 004: capabilityMode='hybrid' requires technical config (or a strategy preset)
    if (data.capabilityMode === 'hybrid' && !data.technical && !data.strategyPreset) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capabilityMode'],
        message: '"technical" config is required when capabilityMode is "hybrid"',
      });
    }
    // 004: capabilityMode='intelligence' must not set hybridMode
    if (data.capabilityMode === 'intelligence' && data.hybridMode !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hybridMode'],
        message: '"hybridMode" must not be set when capabilityMode is not "hybrid"',
      });
    }
    // Canonical field cross-validation: strategy implies the agent is trading-capable
    const isTradingCapable = hasSkillCapabilityFamily(data.skillIds, 'trading') || data.capabilityMode === 'hybrid';
    if (requireExecutionDefaults && isTradingCapable && !data.executionDefaults) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['executionDefaults'],
        message: 'executionDefaults is required for trading-capable agents',
      });
    }
  };
}

const CreateAgentSchema = CreateAgentBaseSchema.superRefine(refineCreateAgent(true));
const CreateChildAgentSchema = CreateAgentBaseSchema.superRefine(refineCreateAgent(false));

const UpdateTechnicalConfigSchema = TechnicalConfigSchema.partial();

const UpdateAgentSchema = z.object({
  name: AgentNameSchema.optional(),
  prompt: z.string().max(8000).optional(),
  style: z.enum(['careful', 'balanced', 'bold']).nullable().optional(),
  skillIds: z.array(z.string().min(1)).optional(),
  /** Omitted: the stored focus stays. `null`: clear it (the platform default applies). A value: the creator's choice. */
  focusSkillId: z.string().min(1).max(SKILL_REF_MAX_LENGTH).nullable().optional(),
  toolPolicy: z.record(z.unknown()).optional(),
  modelPolicy: z.record(z.unknown()).optional(),
  provider: z.string().min(1).max(200).nullable().optional(),
  lightModel: z.string().min(1).max(200).nullable().optional(),
  heavyModel: z.string().min(1).max(200).nullable().optional(),
  costPreset: CostPresetSchema.nullable().optional(),
  dailySpendBudgetUsd: z.number().positive().nullable().optional(),
  dexWatchlistSymbols: z.array(z.string().min(1).max(64)).max(25).nullable().optional(),
  chatAddresses: ChatAddressesInputSchema.optional(),
  notificationPolicy: z.object({
    sendMessage: z.object({
      email: z.object({
        enabled: z.boolean(),
        source: z.enum(['explicit_prompt', 'explicit_update']),
      }).optional(),
    }).optional(),
  }).nullable().optional(),
  maxBots: nullablePositiveIntegerSchema(),
  tickIntervalMs: nullablePositiveIntegerSchema(1000),
  capital: nullablePositiveDecimalStringSchema,
  technical: UpdateTechnicalConfigSchema.nullable().optional(),
  strategyPreset: z.enum([
    'momentum',
    'momentum-position',
    'range',
    'swing',
    'scalper',
    'contrarian',
  ]).nullable().optional(),
  runtimePolicyOverrides: AgentRuntimePolicyOverridesSchema.nullable().optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  openPositionEscalationToJudgePolicy: z.enum(['never', 'uncovered_or_triggered', 'always']).optional(),
  connectionIds: z.array(z.string().min(1)).max(20).optional(),
  wakePreferences: WakePreferencesSchema.nullable().optional(),
  capabilityMode: CapabilityModeSchema.nullable().optional(),
  hybridMode: HybridModeSchema.nullable().optional(),
  platformAssessment: z.object({
    enabled: z.boolean().optional(),
    reviewIntervalMs: z.number().int().positive().optional(),
  }).nullable().optional(),
  authorizationMode: z.enum(['direct', 'approval_required']).nullable().optional(),
  skillPresetId: z.enum(['trading', 'direct-trading', 'trading-assistant', 'personal-assistant', 'custom']).nullable().optional(),
  // Canonical strategy identity (replaces strategyPreset)
  strategy: StrategyIdentitySchema.nullable().optional(),
  // Canonical creator risk posture (replaces legacy flat risk fields)
  risk: RiskPostureSchema.nullable().optional(),
  // Canonical execution defaults (replaces executionMode + maxSlippageBps)
  executionDefaults: ExecutionDefaultsSchema.nullable().optional(),
});

function mergeTechnicalConfig(
  currentTechnical: unknown,
  technicalUpdate: z.infer<typeof UpdateTechnicalConfigSchema>,
) {
  const current = currentTechnical !== null && typeof currentTechnical === 'object' && !Array.isArray(currentTechnical)
    ? currentTechnical as Record<string, unknown>
    : {};
  return TechnicalConfigSchema.safeParse({ ...current, ...technicalUpdate });
}

const PauseAgentSchema = z.object({
  reason: z.string().min(1).max(500).optional(),
}).optional();

const ResumeAgentSchema = z.object({
  skipPendingEdits: z.boolean().optional(),
}).optional();

const SetChildGrantScopeSchema = z.object({
  grantAnySkillToChildren: z.boolean(),
  grantAnyConnectionToChildren: z.boolean(),
}).strict();

const SetChildAgentLimitSchema = z.object({
  childAgentLimit: z.number().int().min(0),
});

/** Extract preset fields from unifiedConfig.metadata, if present. */
function extractPresetMeta(unifiedConfig: unknown): { strategyPreset: string | null; strategyPresetName: string | null; skillPresetId: string | null } {
  const uc = unifiedConfig as Record<string, unknown> | null;
  const meta = uc?.['metadata'] as Record<string, unknown> | undefined;
  const preset = meta?.['strategyPreset'];
  const name = meta?.['strategyPresetName'];
  const skillPresetId = meta?.['skillPresetId'];
  return {
    strategyPreset: typeof preset === 'string' && preset.length > 0 ? preset : null,
    strategyPresetName: typeof name === 'string' && name.length > 0 ? name : null,
    skillPresetId: typeof skillPresetId === 'string' && skillPresetId.length > 0 ? skillPresetId : null,
  };
}

type AgentTradingStateResponse =
  | {
    tradingProfileAvailable: true;
    capital: string | null;
    risk?: TypedTradingProfile['riskPosture'];
    executionDefaults: TypedTradingProfile['executionDefaults'] | Record<string, unknown> | null;
  }
  | { tradingProfileAvailable: false };

/** Unbound trading agents keep mode/capital in the unifiedConfig snapshot (no venue, so no profile). */
function readUnboundTradingState(unifiedConfig: unknown): AgentTradingStateResponse {
  const uc = unifiedConfig !== null && typeof unifiedConfig === 'object' ? unifiedConfig as Record<string, unknown> : null;
  const capital = uc?.['capital'];
  const execution = uc?.['execution'];
  return {
    tradingProfileAvailable: true,
    capital: typeof capital === 'string' ? capital : null,
    executionDefaults: execution !== null && typeof execution === 'object' && !Array.isArray(execution)
      ? execution as Record<string, unknown>
      : null,
  };
}

/** Build the extra response fields derived from unifiedConfig. */
function enrichAgentResponse(agent: typeof agents.$inferSelect & { skillIds?: string[] }): {
  technical: unknown;
  strategyPreset: string | null;
  strategyPresetName: string | null;
  capabilityMode: string | null;
  hybridMode: string | null;
  platformAssessment: { enabled?: boolean; reviewIntervalMs?: number } | null;
  authorizationMode: string | null;
  skillPresetId: string | null;
  permissionLevel: string;
} {
  const { strategyPreset, strategyPresetName, skillPresetId } = extractPresetMeta(agent.unifiedConfig);
  const uc = agent.unifiedConfig as Record<string, unknown> | null;
  const pa = uc?.['platformAssessment'] as Record<string, unknown> | undefined;
  const authMode = uc?.['authorizationMode'] as string | undefined;
  return {
    technical: uc?.['technical'] ?? null,
    strategyPreset,
    strategyPresetName,
    capabilityMode: (uc?.['capabilityMode'] as string) ?? null,
    hybridMode: (uc?.['hybridMode'] as string) ?? null,
    platformAssessment: pa ? { enabled: pa['enabled'] as boolean | undefined, reviewIntervalMs: pa['reviewIntervalMs'] as number | undefined } : null,
    authorizationMode: typeof authMode === 'string' && authMode.length > 0 ? authMode : null,
    skillPresetId,
    permissionLevel: agent.permissionLevel,
  };
}


class ConnectionValidationError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super('connection validation failed');
  }
}

class AgentNotEditableError extends Error {
  constructor(readonly status: string) {
    super('agent not editable');
  }
}

class AgentUpdateInProgressError extends Error {
  constructor(readonly updateId: string) {
    super('An update is in progress for this agent. Wait for it to finish or cancel it.');
  }
}

function agentNotEditablePayload(status: string) {
  return errorPayload(
    'agent_not_editable',
    `Agent config can only be updated when stopped, crashed, or paused (current status: ${status}).`,
    { status },
  );
}

/** Resolve skill slugs/IDs to canonical IDs. Returns resolved IDs, or null if an error response was sent. */
async function resolveSkillSlugs(db: Database, skillIds: string[], reply: FastifyReply): Promise<string[] | null> {
  // WP7 (D8) fail-soft: the `task-management` system skill was removed and its
  // tools folded into the base skill. Silently drop old client references so
  // create/update is not rejected with "Unknown skills".
  const filteredSkillIds = skillIds.filter(
    (ref) => ref !== 'task-management' && ref !== 'system/task-management',
  );
  // Phase 4 T6: a skills.sh ref may not be catalogued yet — record a placeholder
  // metadata row so creation is never blocked (installed + refreshed at first
  // agent start). This translates external refs → their (ext_) skill ids.
  const ensuredIds = await ensureExternalSkillIds(db, filteredSkillIds);
  const resolved = await resolveSkillIdsBySlugOrId(db, ensuredIds);
  const unresolved = ensuredIds.filter((ref) => !resolved.has(ref));
  if (unresolved.length > 0) {
    reply.status(400).send({
      error: 'validation_error',
      details: [{ code: 'custom', path: ['skillIds'], message: `Unknown skills: ${unresolved.join(', ')}` }],
    });
    return null;
  }
  return ensuredIds.map((ref) => resolved.get(ref)!);
}


async function listSkillIdsForAgent(db: Database, agentId: string): Promise<string[]> {
  const rows = await db.select({ skillId: agentSkills.skillId })
    .from(agentSkills)
    .where(eq(agentSkills.agentId, agentId))
    .orderBy(asc(agentSkills.orderIndex), asc(agentSkills.skillId));
  return rows.map((row) => row.skillId);
}

async function listSkillIdsByAgentId(db: Database, agentIds: string[]): Promise<Map<string, string[]>> {
  if (agentIds.length === 0) {
    return new Map();
  }

  const rows = await db.select({
    agentId: agentSkills.agentId,
    skillId: agentSkills.skillId,
  }).from(agentSkills)
    .where(inArray(agentSkills.agentId, agentIds))
    .orderBy(asc(agentSkills.agentId), asc(agentSkills.orderIndex), asc(agentSkills.skillId));

  const skillIdsByAgentId = new Map<string, string[]>();
  for (const row of rows) {
    const current = skillIdsByAgentId.get(row.agentId) ?? [];
    current.push(row.skillId);
    skillIdsByAgentId.set(row.agentId, current);
  }

  return skillIdsByAgentId;
}

/**
 * True when the running digest differs from the latest digest; null when either side is unknown.
 * Only valid when both values come from the same backend: Docker stores the local image ID while
 * Nomad stores a registry digest, so they never match across backends. Phase 1 has no latest value,
 * so this always returns null from the route. The update flow (Phase 3) must scope the comparison
 * per backend before latest is populated.
 * Exported so the cross-backend rule is tested directly; the route cannot reach the cross-backend branch in Phase 1.
 */
export type ImageDigestBackend = 'docker' | 'nomad';
export type ImageDigestSide = { digest: string | null; backend: ImageDigestBackend | null };

export function compareImageDigests(current: ImageDigestSide, latest: ImageDigestSide): boolean | null {
  if (!current.digest || !latest.digest) return null;
  if (!current.backend || current.backend !== latest.backend) return null;
  return current.digest !== latest.digest;
}

export interface ImageIdentity { ref: string | null; digest: string | null }

/**
 * Whether the latest image differs from the running one. Nomad identity is the operator-pinned image ref (a tag pin
 * has no digest, and no registry lookup resolves one), so Nomad compares refs only. Docker identity is the local
 * image ID, compared when both sides carry a digest, else by ref. Null when either side is unknown.
 */
export function isUpdateAvailable(input: {
  backend: ImageDigestBackend | null;
  current: ImageIdentity;
  latest: ImageIdentity;
}): boolean | null {
  const { backend, current, latest } = input;
  if (backend !== 'nomad') {
    const byDigest = compareImageDigests(
      { digest: current.digest, backend },
      { digest: latest.digest, backend },
    );
    if (byDigest !== null) return byDigest;
  }
  return current.ref && latest.ref ? current.ref !== latest.ref : null;
}

function sendAgentUpdateError(reply: FastifyReply, error: AgentLifecycleError) {
  switch (error.code) {
    case 'agent.not_found':
    case 'agent.update_not_found':
      return reply.status(404).send({ error: 'not_found' });
    case 'agent.update_in_progress':
      return reply.status(409).send(errorPayload(error.code, error.message, { updateId: error.updateId }));
    case 'agent.update_not_running':
    case 'agent.update_no_target':
    case 'agent.update_not_available':
    case 'agent.update_not_cancellable':
    case 'agent.teardown_in_progress':
      return reply.status(409).send(errorPayload(error.code, error.message));
    default:
      return reply.status(500).send({ error: error.code, message: error.message });
  }
}

export async function agentRoutes(
  app: FastifyInstance,
  db: Database,
  plansConfig?: PlansConfig,
  llmCatalogDeps?: LlmCatalogDeps,
  agentCostEstimates?: AgentCostEstimatesConfig,
  redisClient?: Redis,
  operatorModelDefaults?: ModelDefaults,
  tradertonReadClient?: ExternalBackendClient,
  tradertonReadTimeoutMs?: number,
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
  // Operator default tick interval for non-trading agents with no stored tick. Never written
  // to the column; used to resolve the effective tick for validation and responses.
  // Threaded from appConfig.agentRuntime.nonTradingDefaults.
  nonTradingDefaultTickIntervalMs: number = NON_TRADING_DEFAULT_TICK_INTERVAL_MS,
  // Agent-created agents (001-agent-creating-agents §3): rate, depth and the child-create ceiling.
  agentCreation: AgentCreationConfig = AgentCreationConfigSchema.parse({}),
  startupProgressGate: StartupProgressGate | null = null,
  // Operator image pin for the update flow (Q5). Compared only against the current runtime of the same backend.
  agentUpdateTarget: AgentUpdateTarget = DEFAULT_AGENT_UPDATE_TARGET,
  // How long Delete waits for the worker to confirm each deleted agent's runtime is removed (api.runtimeRemovalTimeoutMs).
  // The wiring always passes it. TypeScript cannot make it required after the optional parameters above, so an absent
  // value refuses Delete with 503 instead of guessing a timeout.
  runtimeRemovalTimeoutMs?: number,
): Promise<void> {
  const approvalRepo = new DecisionApprovalRepository(db);
  const tickDefaults = { nonTradingDefaultTickIntervalMs };
  const stagedProfileReconciliationSaga = profileReconciliationSaga ?? new TradingProfileReconciliationSaga(
    new TradingProfileReconciliationOutboxRepository(db),
    {
      invoke: async (input) => ({
        kind: 'transport_error',
        requestId: input.requestId,
        message: 'trading profile reconciliation boundary is not configured',
        retryable: true,
      }),
    },
  );

  // Capital, risk and execution defaults are Traderton profile state (ADR 010), not
  // agent columns. Overlay the selected profile so the edit form can show them; an
  // unbound agent falls back to its unifiedConfig snapshot (Resolution B).
  // When a bound agent's profile cannot be read, report `tradingProfileAvailable: false`
  // instead of guessing: clients must not write these fields back (a blank form value
  // would clear the stored capital). The stale snapshot is deliberately not used here.
  const readTradingStateForResponse = async (
    request: FastifyRequest,
    agent: typeof agents.$inferSelect,
  ): Promise<AgentTradingStateResponse> => {
    try {
      const connections = await loadActiveTradingProfileConnections(db, agent.id);
      const binding = selectExecutionBinding(connections);
      if (!binding) return readUnboundTradingState(agent.unifiedConfig);
      // Only the selected venue is read: one boundary call, and a failing
      // non-selected venue cannot hide the selected profile.
      const selectedConnections = connections.filter((connection) => connection.connectionId === binding.connectionId);
      const profiles = await stagedProfileReconciliationSaga.readCurrentProfiles(request.userId, agent.id, selectedConnections);
      const profile = profiles.get(binding.venueAccountId);
      if (!profile) throw new Error('selected trading profile missing from boundary read');
      return {
        tradingProfileAvailable: true,
        capital: profile.capital,
        risk: profile.riskPosture,
        executionDefaults: profile.executionDefaults,
      };
    } catch (error) {
      request.log.warn({ err: error, agentId: agent.id }, 'agent.trading_profile_read_failed: trading profile fields unavailable');
      return { tradingProfileAvailable: false };
    }
  };

  // Fallback read deadline when the operator boundary timeout is not supplied.
  const readDeadlineMs = tradertonReadTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;

  // Build a read boundary bound to a specific agent's actor subject. Agent-scoped
  // trading reads (positions/decisions/failures) fold the agent's own bots, so a
  // per-agent boundary replaces the old local bots-scoping + union joins.
  const agentBoundary = (userId: string, agentId: string): TradertonReadBoundary => {
    const subject: ExternalBackendSubject = { ownerId: userId, actor: { type: 'agent', id: agentId } };
    return createTradertonReadBoundary(tradertonReadClient!, subject, readDeadlineMs);
  };

  // Build a read boundary bound to the requesting user's actor subject — used by
  // the owner-scoped read tools (`list_owner_bots`) during the delete cascade.
  const userBoundary = (userId: string): TradertonReadBoundary => {
    const subject: ExternalBackendSubject = { ownerId: userId, actor: { type: 'user', id: userId } };
    return createTradertonReadBoundary(tradertonReadClient!, subject, readDeadlineMs);
  };

  // Route a user-initiated bot side effect to the Traderton boundary, injecting
  // ownerId + actor(type:'user') ONLY (mirrors bots.ts `invokeBoundary`). Used by
  // the agent-delete cascade to stop/delete an agent's owned bots. NO silent
  // fallback — an absent client surfaces a retryable transport_error so the
  // caller fails closed.
  const invokeBotWrite = async (
    toolName: 'stop_bot' | 'delete_bot',
    payload: Record<string, unknown>,
    userId: string,
  ): Promise<ExternalBackendClientResult> => {
    if (!tradertonReadClient) {
      return { kind: 'transport_error', requestId: '', retryable: true, message: 'trading boundary not configured' };
    }
    return tradertonReadClient.invoke({
      toolName,
      payload,
      subject: { ownerId: userId, actor: { type: 'user', id: userId } },
      deadlineMs: readDeadlineMs,
    });
  };

  // Tears down one agent's bots over the boundary, reused by both delete scopes. Fails
  // closed: a non-success result tells the caller which step stopped, and the caller then
  // removes no platform rows. The bot list is re-read per call, so a retry resumes cleanly.
  type BotTeardown =
    | { ok: true; botsRemoved: number }
    | { ok: false; status: number; body: ReturnType<typeof errorPayload>; step: string; botsRemoved: number };
  const tearDownAgentBots = async (ownerId: string, agentId: string): Promise<BotTeardown> => {
    // Bots this call has already removed when it fails. The caller audits a failed delete that removed any.
    let botsRemoved = 0;
    const unavailable = (step: string): BotTeardown => ({
      ok: false,
      status: boundaryUnconfiguredError.status,
      body: errorPayload(
        boundaryUnconfiguredError.code,
        'Trading service is unavailable — the agent could not be deleted.',
        undefined,
        { step, agentId },
      ),
      step,
      botsRemoved,
    });
    // 0. The local `bots` table is gone; Traderton owns bots, so the boundary is required.
    //    Agents' bots are not guaranteed stopped (the worker health-monitor stops them
    //    asynchronously), so each running bot is stopped before it is deleted.
    if (!tradertonReadClient) return unavailable('boundary_unconfigured');
    const listed = await loadAgentEvidence<OwnerBotRow>(
      userBoundary(ownerId),
      'list_owner_bots',
      {},
      'bots',
      (r) => r as OwnerBotRow,
    );
    if (!listed.ok) {
      return {
        ok: false,
        status: listed.error.status,
        body: errorPayload(listed.error.code, listed.error.message, undefined, { step: 'list_bots', agentId }),
        step: 'list_bots',
        botsRemoved,
      };
    }
    const agentOwnedBots = listed.rows.filter((b) => b.creatorType === 'agent' && b.creatorId === agentId);
    for (const bot of agentOwnedBots) {
      if (bot.status === 'running') {
        const stopResult = await invokeBotWrite('stop_bot', { botId: bot.id }, ownerId);
        // Cannot stop → cannot safely delete. Fail closed.
        if (stopResult.kind !== 'success') return unavailable('stop_bot');
      }
      const deleteResult = await invokeBotWrite('delete_bot', { botId: bot.id }, ownerId);
      // A transport/absent boundary, or a `bot.running` 409 racing a just-issued stop, means
      // the cascade cannot complete. Abort rather than orphan the bot.
      if (deleteResult.kind !== 'success') return unavailable('delete_bot');
      botsRemoved += 1;
    }
    return { ok: true, botsRemoved };
  };

  const profileDeletionInput = (ownerId: string, agentId: string, priorProfileConnections: ProfileConnections) =>
    async () => {
      const profiles = await stagedProfileReconciliationSaga.readCurrentProfiles(ownerId, agentId, priorProfileConnections);
      return {
        prior: { profiles, connections: priorProfileConnections },
        proposed: { profiles: new Map(), connections: [] },
      };
    };

  function resolveSkillPlanPolicy(planId: string, isAdmin: boolean) {
    if (!plansConfig) {
      return { canViewMarketplaceSkills: true };
    }
    return resolvePlanSkillEntitlements(plansConfig, planId, isAdmin);
  }

  app.get('/agents/risk-defaults', async (request, reply) => {
    // Display-only auto-fill. Enforcement is the traderton boundary's
    // `set_agent_trading_profile` (ADR 011 / C2.1); the schema defaults are the
    // fallback when the boundary read is unavailable.
    const costPerTickEstimates = agentCostEstimates ?? { minimal: 0.12, standard: 0.21, premium: 0.31 };

    // Source the 7 web-facing risk fields from the boundary when configured.
    let risk = AgentRiskDefaultsSchema.parse({});
    if (tradertonReadClient) {
      const read = await loadOperatorRiskDefaults(
        createTradertonReadBoundary(tradertonReadClient, { ownerId: request.userId, actor: { type: 'user', id: request.userId } }, readDeadlineMs),
      );
      if (read.ok) risk = read.data;
      else {
        // Display-fallback: serve schema defaults rather than failing. The
        // endpoint is auto-fill, not enforcement — a boundary hiccup must not
        // break agent creation UX.
        request.log.warn({ error: read.error }, 'risk-defaults: falling back to schema defaults');
      }
    }

    return reply.send({
      dailyLossLimitDefaultRatio: risk.dailyLossLimitDefaultRatio,
      maxOpenPositions: risk.maxOpenPositions,
      maxPositionSizePct: risk.maxPositionSizePct,
      stopLossPct: risk.stopLossPct,
      stopLossCooldownMs: risk.stopLossCooldownMs,
      dailyMaxLossPct: risk.dailyMaxLossPct,
      maxDrawdownPct: risk.maxDrawdownPct,
      costPerTickEstimates,
      runtimePolicyCeilings: RUNTIME_POLICY_CEILINGS,
    });
  });

  // --- CRUD ---

  // Create agent. Agent keys may create a child agent: the lineage comes from the key, never the body.
  app.post('/agents', {
    config: { agentAccess: 'child-create' },
    // One metrics line per attempt, whichever branch below answered it.
    onResponse: (request, _reply, done) => {
      recordCreateAgentAttempt(request.log, takeCreateAgentOutcome(request));
      done();
    },
  }, async (request, reply) => {
    const parentAgentId = request.actingAgentId;
    // Every agent-key attempt takes a token, including attempts rejected below.
    if (parentAgentId) {
      const rateError = await consumeAgentCreateToken(redisClient, request.log, request.userId, agentCreation.agentCreateRatePerMinute);
      if (rateError) {
        setCreateAgentOutcome(request, createAgentOutcomeForRule(rateError.rule));
        return reply.status(rateError.status).send(rateError.body);
      }

      // Refused, not stripped: an agent asking for a field it may not set learns so from the response.
      const disallowed = disallowedAgentCreateFields(request.body);
      if (disallowed.length > 0) {
        setCreateAgentOutcome(request, 'field_refused');
        return reply.status(400).send(errorPayload(
          'agent.create.field_not_allowed',
          `Agent callers may only set ${AGENT_CHILD_CREATE_FIELDS.join(', ')}. Not allowed: ${disallowed.join(', ')}.`,
          { fields: disallowed },
        ));
      }
    }

    const parsed = (parentAgentId ? CreateChildAgentSchema : CreateAgentSchema).safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    // Live is not supported for agent-created children yet. Fixed rule: no parent data is read.
    if (parentAgentId && parsed.data.executionDefaults?.mode === 'live') {
      setCreateAgentOutcome(request, 'live_refused');
      return reply.status(403).send(errorPayload(
        'agent.create.live_not_supported',
        'Live execution is not yet supported for agent-created children. Create the child in paper or shadow mode; the user can change the mode once the child exists.',
      ));
    }

    if (hasModelFieldsWithoutProvider(parsed.data)) {
      return reply.status(400).send({
        error: 'validation_error',
        details: [{ code: 'custom', path: ['provider'], message: 'Provider is required when economy or premium model fields are set' }],
      });
    }

    // Resolve skill slugs to IDs so downstream logic works with canonical IDs
    if (parsed.data.skillIds) {
      const resolvedIds = await resolveSkillSlugs(db, parsed.data.skillIds, reply);
      if (!resolvedIds) return;
      parsed.data.skillIds = resolvedIds;
    }
    // The creator's focus must be one of the granted skills (ADR 020 §2).
    let createFocusSkillId: string | undefined;
    if (parsed.data.focusSkillId !== undefined) {
      const focus = await resolveFocusChoice(db, parsed.data.focusSkillId, parsed.data.skillIds ?? []);
      if (!focus.ok) return reply.status(400).send(focus.body);
      createFocusSkillId = focus.skillId;
    }

    // Fast-fail for user creations before any profile-boundary write. The same plan check runs again
    // under the user's lock inside the creation transaction, which is the authoritative one.
    // Agent callers skip this: their plan bypass follows the owner's admin flag, read in the transaction.
    if (plansConfig && !parentAgentId) {
      const planCheck = await checkAgentLimit(db, plansConfig, request.userId, request.userPlanId || 'free', request.isAdmin);
      if (!planCheck.ok) {
        setCreateAgentOutcome(request, 'plan_total');
        return reply.status(403).send(errorPayload(planCheck.error.code, planCheck.error.message, planCheck.error.params));
      }
    }

    // Agent keys carry no admin rights (request.isAdmin is false), so a child of an admin owner takes the
    // owner's entitlements. Read once here and used for the maxBots and skill plan checks below.
    let entitlementIsAdmin = request.isAdmin;
    if (parentAgentId) {
      const [owner] = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, request.userId)).limit(1);
      entitlementIsAdmin = owner?.isAdmin ?? false;
    }

    // Resolve maxBots from plan — if not provided, default to plan limit; if provided, validate ≤ plan limit
    let resolvedMaxBots: number | null = null;
    if (plansConfig) {
      const planLimits = resolvePlanLimitEntitlements(plansConfig, request.userPlanId || 'free', entitlementIsAdmin);
      if (parsed.data.maxBots != null) {
        if (parsed.data.maxBots > planLimits.maxBots) {
          return reply.status(400).send(errorPayload(
            'plan.max_bots_exceeded',
            `maxBots (${parsed.data.maxBots}) exceeds your plan limit of ${planLimits.maxBots}.`,
            { limit: planLimits.maxBots, requested: parsed.data.maxBots },
          ));
        }
        resolvedMaxBots = parsed.data.maxBots;
      } else {
        resolvedMaxBots = planLimits.maxBots;
      }
    } else {
      resolvedMaxBots = parsed.data.maxBots ?? null;
    }

    const agentId = crypto.randomUUID();
    const now = new Date();
    // A user who creates the agent with the children skill gets the plan ceiling as its child limit.
    const childAllowance = parentAgentId
      ? null
      : childAllowanceForNewAssignment({
        plansConfig,
        planId: request.userPlanId || 'free',
        isAdmin: entitlementIsAdmin,
        previousSkillIds: [],
        nextSkillIds: parsed.data.skillIds ?? [],
      });

    const effectiveModelPolicy = mergeModelPolicy(parsed.data.modelPolicy ?? null, parsed.data);
    const modelIssues = await validateAgentModelPolicy(effectiveModelPolicy, llmCatalogDeps);
    if (modelIssues.length > 0) {
      return reply.status(400).send({ error: 'validation_error', details: modelIssues });
    }

    // Reject creation when neither the agent policy, the user's saved AI defaults,
    // nor the operator's modelDefaults have models.
    // Without any model configured, the agent would fail to start immediately.
    const agentModelSelection = extractModelSelection(effectiveModelPolicy);
    if (!agentModelSelection.provider) {
      const [userRow] = await db.select({ aiModelConfig: users.aiModelConfig })
        .from(users)
        .where(eq(users.id, request.userId))
        .limit(1);
      const userAiConfig = normalizePersistedAiModelConfig(userRow?.aiModelConfig);
      if (!userAiConfig && !operatorModelDefaults?.provider) {
        return reply.status(400).send({
          error: 'validation_error',
          details: [{ code: 'custom', path: ['provider'], message: 'Provider is required — set it here or configure your AI settings in Settings' }],
        });
      }
    }

    // Validate maxHoldDurationMs >= tickIntervalMs invariant.
    // maxHoldDurationMs < tickIntervalMs is meaningless — every tick always finds
    // the hold expired, so the backstop is a permanent no-op.
    const holdInvariantIssues = validateMaxHoldDurationInvariant({
      tickIntervalMs: parsed.data.tickIntervalMs,
      style: parsed.data.style,
      runtimePolicyOverrides: parsed.data.runtimePolicyOverrides ?? null,
      skillIds: parsed.data.skillIds,
      nonTradingDefaultTickIntervalMs,
    });
    if (holdInvariantIssues.length > 0) {
      return reply.status(400).send({ error: 'validation_error', details: holdInvariantIssues });
    }

    const connectionIds = parsed.data.connectionIds ?? [];

    // Read execution mode from canonical executionDefaults; resolve for trading-capable agents
    const rawExecutionMode = parsed.data.executionDefaults?.mode;
    const executionMode = resolveExecutionModeForSkills({
      skillIds: parsed.data.skillIds ?? [],
      submittedExecutionMode: rawExecutionMode as 'paper' | 'shadow' | 'live' | undefined,
      executionModeProvided: rawExecutionMode !== undefined,
      currentExecutionMode: null,
      hasConnections: connectionIds.length > 0,
      hasVenue: parsed.data.executionVenue !== undefined,
    });
    if (executionMode.issue) {
      return reply.status(400).send({ error: 'validation_error', details: [executionMode.issue] });
    }

    const connectionRequirementIssue = validateConnectionRequirement(executionMode.value, connectionIds.length > 0);
    if (connectionRequirementIssue) {
      return reply.status(400).send({ error: 'validation_error', details: [connectionRequirementIssue] });
    }

    // Persist the resolved execution mode so trading-capable agents always have a concrete mode stored.
    // resolveExecutionModeForSkills may default or upgrade the mode (e.g. paper → shadow),
    // and the resolved value must be what gets persisted, not the raw parsed input.
    if (executionMode.value !== null) {
      parsed.data.executionDefaults = {
        ...(parsed.data.executionDefaults ?? {}),
        mode: executionMode.value,
      };
    }

    const authorizationMode = resolveAuthorizationMode({
      skillIds: parsed.data.skillIds ?? [],
      submittedAuthorizationMode: parsed.data.authorizationMode,
      authorizationModeProvided: parsed.data.authorizationMode !== undefined,
    });
    if (authorizationMode.issue) {
      return reply.status(400).send({ error: 'validation_error', details: [authorizationMode.issue] });
    }

    const skillPlanPolicy = resolveSkillPlanPolicy(request.userPlanId || 'free', entitlementIsAdmin);
    // `parsed.data.skillIds` were already ensured + resolved to ids by
    // resolveSkillSlugs above (Phase 4 T6 — unknown skills.sh refs get a
    // placeholder row there, so creation is never blocked).
    const assignmentResolution = await resolveSkillAssignmentsForUser(
      db,
      request.userId,
      parsed.data.skillIds ?? [],
      new Set(),
      skillPlanPolicy.canViewMarketplaceSkills,
    );
    if (assignmentResolution.error) {
      return reply.status(400).send({ error: assignmentResolution.error.code, details: assignmentResolution.error.details ?? [], message: assignmentResolution.error.message });
    }

    // ── Shared create-time normalization ──────────────────────────────────
    const agentName = parsed.data.name;
    const createFields = await prepareAgentCreateFields({
      name: agentName,
      prompt: parsed.data.prompt ?? '',
      skillIds: parsed.data.skillIds ?? [],
      style: parsed.data.style,
      capabilityMode: parsed.data.capabilityMode,
      hybridMode: parsed.data.hybridMode,
      strategyPreset: parsed.data.strategyPreset,
      capital: parsed.data.capital ?? null,
      skillPresetId: parsed.data.skillPresetId ?? null,
      connectionIds,
      toolPolicy: parsed.data.toolPolicy ?? null,
      platformAssessment: parsed.data.platformAssessment,
      authorizationMode: authorizationMode.value,
      maxBots: resolvedMaxBots,
      technical: parsed.data.technical ?? null,
      executionDefaults: parsed.data.executionDefaults ?? null,
      risk: parsed.data.risk ?? null,
      strategy: parsed.data.strategy,
      executionVenue: parsed.data.executionVenue,
      runtimePolicyOverrides: parsed.data.runtimePolicyOverrides ?? null,
      notificationPolicy: parsed.data.notificationPolicy !== undefined
        ? (parsed.data.notificationPolicy === null ? null : parsed.data.notificationPolicy)
        : null,
      db,
      userId: request.userId,
    });

    // ── Build canonical JSONB fields ─────────────────────────────────────
    // Resolve capabilityMode for strategy derivation
    const capabilityMode = parsed.data.capabilityMode ?? 'intelligence';

    // Build risk JSONB (RiskPosture shape) from creator input.
    const riskJsonb: import('@herobids/domain').RiskPosture | null = createFields.risk;

    // Build strategy JSONB (StrategyIdentity shape) — absent for non-trading agents.
    // Canonical strategy field takes precedence over legacy strategyPreset.
    let strategyJsonb: import('@herobids/domain').StrategyIdentity | null = null;
    if (parsed.data.strategy !== undefined) {
      strategyJsonb = parsed.data.strategy ?? null;
    } else {
      const isTradingAgent = capabilityMode === 'hybrid';
      if (isTradingAgent && parsed.data.strategyPreset) {
        const strategyType = parsed.data.strategyPreset;
        const decisionMode = capabilityMode === 'hybrid' ? 'hybrid' : undefined;
        strategyJsonb = {
          type: strategyType,
          ...(decisionMode ? { decisionMode } : {}),
        } as import('@herobids/domain').StrategyIdentity;
      }
    }

    // Build executionDefaults JSONB (ExecutionDefaults shape).
    const executionDefaultsJsonb: import('@herobids/domain').ExecutionDefaults | null = createFields.executionDefaults;

    // Resolution B (bug 2026/09/21/001): an unbound trading agent has no venue
    // account, so the C1 profile (keyed by venueAccountId) does not exist yet and
    // its mode/capital would be ephemeral. Stamp the resolved mode + capital into
    // unifiedConfig so they survive the create-before-bind window and seed the
    // profile when the first connection is bound. For bound agents the profile
    // remains authoritative; this is only the unbound fallback snapshot.
    const isTradingCapable = hasSkillCapabilityFamily(parsed.data.skillIds ?? [], 'trading') || capabilityMode === 'hybrid';

    if (isTradingCapable && (executionDefaultsJsonb?.mode != null || parsed.data.capital != null)) {
      const uc = (createFields.unifiedConfig ?? {}) as Record<string, unknown>;
      if (executionDefaultsJsonb?.mode != null) {
        const exec = (uc['execution'] as Record<string, unknown> | undefined) ?? {};
        exec['mode'] = executionDefaultsJsonb.mode;
        uc['execution'] = exec;
      }
      if (parsed.data.capital != null) {
        uc['capital'] = parsed.data.capital;
      }
      createFields.unifiedConfig = Object.keys(uc).length > 0 ? uc : null;
    }

    const prepareCreateProfilePlan = async () => {
      const connRows = connectionIds.length === 0
        ? []
        : await db.select({
          id: connections.id,
          userId: connections.userId,
          status: connections.status,
          resolvedVenueAccountId: connections.resolvedVenueAccountId,
        }).from(connections).where(inArray(connections.id, connectionIds));
      const connById = new Map(connRows.map((row) => [row.id, row]));
      for (const connectionId of connectionIds) {
        const connection = connById.get(connectionId);
        if (!connection) throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} does not exist` }] });
        if (connection.userId !== request.userId) throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} does not belong to you` }] });
        if (connection.status !== 'active') throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} is not active (status: ${connection.status})` }] });
      }
      const assignments = connectionIds.map((connectionId) => ({
        connectionId,
        venueAccountId: connById.get(connectionId)!.resolvedVenueAccountId,
        assignmentId: crypto.randomUUID(),
      }));
      const defaultAssignmentId = assignments
        .sort((left, right) => right.assignmentId.localeCompare(left.assignmentId))[0]?.assignmentId;
      const proposedConnections = assignments.map((connection) => ({
            connectionId: connection.connectionId,
            venueAccountId: connection.venueAccountId,
            active: true,
            ready: true,
            isDefault: connection.assignmentId === defaultAssignmentId,
          }));
      const resolvableConnections = proposedConnections
        .filter((connection): connection is typeof connection & { venueAccountId: string } => connection.venueAccountId !== null);
      // Only derive the scan config when at least one venue account exists to
      // stamp it onto — an unbound create has no profile yet, and its technical
      // config has no resolved venue/venueType to parse against.
      const scanConfig = resolvableConnections.length === 0
        ? { scanMode: null, creatorStrategy: null, presetPolicy: null }
        : deriveProfileScanConfig({
          unifiedConfig: (createFields.unifiedConfig as UnifiedAgentConfig | null) ?? null,
          style: parsed.data.style ?? null,
        });
      const profiles = new Map(resolvableConnections
        .map((connection) => [connection.venueAccountId, {
          actorId: agentId,
          venueAccountId: connection.venueAccountId,
          capital: parsed.data.capital ?? null,
          riskPosture: riskJsonb,
          executionDefaults: executionDefaultsJsonb,
          scanMode: scanConfig.scanMode,
          creatorStrategy: scanConfig.creatorStrategy,
          presetPolicy: scanConfig.presetPolicy,
        }] as const));
      return {
        prior: { profiles: new Map(), connections: [] },
        proposed: { profiles, connections: proposedConnections },
      };
    };

    const agentCreatePolicyInput: AgentCreatePolicyInput = {
      caller: { userId: request.userId, planId: request.userPlanId || 'free', isAdmin: request.isAdmin, parentAgentId },
      plansConfig,
      maxAgentDepth: agentCreation.maxAgentDepth,
      childName: agentName,
      duplicateChildWindowSeconds: agentCreation.duplicateChildWindowSeconds,
      skillIds: parsed.data.skillIds ?? [],
      connectionIds,
      permissionLevel: parsed.data.permissionLevel,
    };

    try {
      // Agent callers: refuse before any profile-boundary write. The authoritative check runs under the lock in commitLocal.
      if (parentAgentId) await preflightAgentCreatePolicy(db, agentCreatePolicyInput);
      await stagedProfileReconciliationSaga.executeStaged({
      ownerId: request.userId,
      actorId: agentId,
      localMutationId: crypto.randomUUID(),
      preparePlannerInput: prepareCreateProfilePlan,
      commitLocal: async (tx: DatabaseTransaction, markLocalCommitted): Promise<{ kind: 'ok' }> => {
        // Plan, allowance, depth, grant and permission checks run under the user's lock, in the same transaction as the insert.
        const lineage = await enforceAgentCreatePolicy(tx, agentCreatePolicyInput);
        // A child never inherits the settings: only a user-created root agent can start with them on.
        // Computed once so the stored row and the audit detail cannot drift apart.
        const grantAnySkill = parentAgentId ? false : (parsed.data.grantAnySkillToChildren ?? false);
        const grantAnyConnection = parentAgentId ? false : (parsed.data.grantAnyConnectionToChildren ?? false);
        await tx.insert(agents).values({
          id: agentId,
          userId: request.userId,
          name: agentName,
          creatorType: lineage.creatorType,
          creatorId: lineage.creatorId,
          parentAgentId: lineage.parentAgentId,
          depth: lineage.depth,
          childAgentLimit: childAllowance?.childAgentLimit ?? 0,
          grantAnySkillToChildren: grantAnySkill,
          grantAnyConnectionToChildren: grantAnyConnection,
          prompt: parsed.data.prompt ?? '',
          status: 'stopped',
          toolPolicy: createFields.toolPolicy,
          modelPolicy: effectiveModelPolicy,
          notificationPolicy: createFields.notificationPolicy,
          maxBots: createFields.maxBots,
          // Unset stays null for trading and non-trading alike; the effective tick is resolved at read/launch time.
          tickIntervalMs: parsed.data.tickIntervalMs ?? null,
          style: parsed.data.style ?? null,
          permissionLevel: lineage.permissionLevel,
          runtimePolicyOverrides: createFields.runtimePolicyOverrides,
          openPositionEscalationToJudgePolicy: parsed.data.openPositionEscalationToJudgePolicy ?? undefined,
          ...(createFields.unifiedConfig ? { unifiedConfig: createFields.unifiedConfig } : {}),
          wakePreferences: parsed.data.wakePreferences ?? null,
          strategy: strategyJsonb,
          createdAt: now,
          updatedAt: now,
        } as never);
        // Same transaction as the insert: a refused creation rolls back and leaves no event.
        if (parentAgentId) {
          await recordAgentAuditEvent(tx, {
            userId: request.userId,
            actorType: 'agent',
            actorId: parentAgentId,
            action: 'agent.child_created',
            targetId: agentId,
            detail: { parentAgentId, depth: lineage.depth, executionMode: executionMode.value, grantedNotHeld: lineage.grantedNotHeld },
          });
        } else {
          await recordAgentAuditEvent(tx, {
            userId: request.userId,
            actorType: 'user',
            actorId: request.userId,
            action: 'agent.created',
            targetId: agentId,
            // Record a widened grant scope set at creation, so it is as visible as one set by the PUT route.
            detail: {
              depth: lineage.depth,
              ...(grantAnySkill || grantAnyConnection
                ? { grantAnySkillToChildren: grantAnySkill, grantAnyConnectionToChildren: grantAnyConnection }
                : {}),
            },
          });
        }
        if (childAllowance) {
          await recordAgentAuditEvent(tx, {
            userId: request.userId,
            actorType: 'user',
            actorId: request.userId,
            action: 'agent.child_limit_set',
            targetId: agentId,
            detail: { childAgentLimit: childAllowance.childAgentLimit, source: 'skill_assigned' },
          });
        }
        await syncAgentSkillAssignmentsInTx(tx, agentId, request.userId, assignmentResolution.assignments ?? [], 'user_select', { focusSkillId: createFocusSkillId });
        if (parsed.data.chatAddresses !== undefined) {
          await applyChatAddresses(tx, { userId: request.userId, agentId }, parsed.data.chatAddresses);
        }

        let proposedConnections: Array<{
          connectionId: string;
          venueAccountId: string | null;
          active: boolean;
          ready: boolean;
          isDefault: boolean;
          grantedAt: Date;
          assignmentId: string;
        }> = [];
        if (connectionIds.length > 0) {
          // Validate connectionIds inside the transaction for a consistent view
          const connRows = await tx.select({
            id: connections.id,
            userId: connections.userId,
            status: connections.status,
            resolvedVenueAccountId: connections.resolvedVenueAccountId,
          }).from(connections).where(inArray(connections.id, connectionIds));

          const connById = new Map(connRows.map((r) => [r.id, r]));
          for (const cid of connectionIds) {
            const conn = connById.get(cid);
            if (!conn) {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} does not exist` }] });
            }
            if (conn.userId !== request.userId) {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} does not belong to you` }] });
            }
            if (conn.status !== 'active') {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} is not active (status: ${conn.status})` }] });
            }
          }

          const now = new Date();
          proposedConnections = connectionIds.map((connectionId) => {
            const connection = connById.get(connectionId)!;
            return {
              connectionId,
              venueAccountId: connection.resolvedVenueAccountId,
              active: true,
              ready: connection.status === 'active',
              isDefault: false,
              grantedAt: now,
              assignmentId: crypto.randomUUID(),
            };
          });
          const defaultAssignmentId = proposedConnections
            .filter((connection) => connection.ready)
            .sort((left, right) => right.assignmentId.localeCompare(left.assignmentId))[0]?.assignmentId;
          for (const connection of proposedConnections) {
            connection.isDefault = connection.assignmentId === defaultAssignmentId;
          }
        }

        if (connectionIds.length > 0) {
          for (const connection of proposedConnections) {
            await tx.insert(agentConnections).values({
              id: connection.assignmentId,
              agentId,
              connectionId: connection.connectionId,
              status: 'active',
              grantedBy: request.userId,
              grantedAt: connection.grantedAt,
              createdAt: now,
              updatedAt: now,
            });
          }
        }
        await markLocalCommitted();
        return { kind: 'ok' as const };
      },
      });
    } catch (error) {
      if (error instanceof AgentCreatePolicyError) {
        setCreateAgentOutcome(request, createAgentOutcomeForRule(error.rule));
        return reply.status(error.status).send(error.body);
      }
      if (error instanceof AgentChildDuplicateError) {
        // Nothing was created or started. The retry gets the child the earlier create made, with its current status.
        setCreateAgentOutcome(request, 'duplicate');
        const [existing] = await db.select().from(agents).where(eq(agents.id, error.childId));
        if (!existing) {
          return reply.status(409).send(errorPayload('agent.create.duplicate_gone', 'The child created moments ago was removed. Retry the create.'));
        }
        const existingSkillIds = await listSkillIdsForAgent(db, error.childId);
        const [existingOut] = await withAgentChatAddresses(db, request.userId, [{ ...decorateAgentResponse({ ...existing, skillIds: existingSkillIds }, tickDefaults), ...enrichAgentResponse(existing) }]);
        return reply.status(200).send({ ...existingOut, duplicate: true, started: false, startError: null });
      }
      if (error instanceof ConnectionValidationError) return reply.status(error.status).send(error.body);
      if (error instanceof TradingProfileCeilingViolationError) return reply.status(400).send({ error: 'validation_error', message: error.message });
      if (error instanceof TradingProfileScanValidationError) return reply.status(400).send({ error: 'validation_error', message: error.message });
      throw error;
    }

    // A child is started by default, through the same start the user uses. A refused start leaves the
    // child created and stopped, and the response says why. Run before the read so the status is current.
    const childStart = parentAgentId
      ? await startCreatedChild(
        () => startAgent(db, agentId, request.userId, tradertonReadClient, tradertonReadTimeoutMs, operatorModelDefaults),
        parsed.data.start !== false,
      )
      : null;

    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const skillIds = await listSkillIdsForAgent(db, agentId);
    const focusFields = await readOneAgentFocus(db, agentId);
    setCreateAgentOutcome(request, 'success');
    const [createdOut] = await withAgentChatAddresses(db, request.userId, [{ ...decorateAgentResponse({ ...agent!, skillIds, ...focusFields }, tickDefaults), ...enrichAgentResponse(agent!) }]);
    return reply.status(201).send({
      ...createdOut,
      ...(childAllowance?.notice ? { childAgentLimitNotice: childAllowance.notice } : {}),
      ...(childStart ? { duplicate: false, started: childStart.started, startError: childStart.startError } : {}),
    });
  });

  // List user's agents
  app.get('/agents', async (request, reply) => {
    const rows = await db.select().from(agents)
      .where(eq(agents.userId, request.userId))
      .orderBy(agents.createdAt);
    const skillIdsByAgentId = await listSkillIdsByAgentId(db, rows.map((row) => row.id));
    const focusByAgentId = await readAgentFocus(db, rows.map((row) => row.id));
    // One query returns the chat addresses for every listed agent.
    return reply.send(await withAgentChatAddresses(db, request.userId, rows.map((agent) => ({
      ...decorateAgentResponse({
        ...agent,
        skillIds: skillIdsByAgentId.get(agent.id) ?? [],
        ...(focusByAgentId.get(agent.id) ?? { focusSkillId: null, focusSource: null }),
      }, tickDefaults),
      ...enrichAgentResponse(agent),
    }))));
  });

  // ─── GET /agents/outcomes ──────────────────────────────────────────────────
  // Capability-keyed outcomes for all of the user's agents in a single query.
  // Each capability family contributes its own outcome shape; the frontend
  // renders whichever families are present rather than assuming trading.
  //
  // Trading outcomes: realized PnL, trade counts, win-rate inputs. Per agent,
  // `get_agent_positions` returns BOTH agent-native positions AND agent-owned-bot
  // positions over the Traderton read boundary — folding the old two-part union
  // (agent-direct + bot-owned via agent_connections) into one agent-scoped read.
  app.get('/agents/outcomes', async (request, reply) => {
    const userId = request.userId;
    const agentRows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.userId, userId));

    const agentIds = agentRows.map((a) => a.id);

    if (agentIds.length === 0) {
      return reply.send({ outcomes: [] });
    }

    // The read is core to this endpoint — without a boundary client there is
    // nothing to assemble, so degrade to 503 rather than serve a hollow read.
    if (!tradertonReadClient) {
      return reply.status(boundaryUnconfiguredError.status).send(
        errorPayload(boundaryUnconfiguredError.code, boundaryUnconfiguredError.message),
      );
    }

    // Fan the per-agent position reads out in parallel rather than serially —
    // the old endpoint was a single all-agents query, so there is no per-agent
    // partial-failure concept: any read failure fails the whole response (503
    // or its terminal boundary status), preserving that all-or-nothing shape.
    const loaded = await Promise.all(
      agentIds.map((agentId) =>
        loadAgentEvidence<ReadPositionRow>(
          agentBoundary(userId, agentId),
          'get_agent_positions',
          {},
          'positions',
          toPositionRow,
        ).then((res) => ({ agentId, res })),
      ),
    );

    const firstFailure = loaded.find((l) => !l.res.ok);
    if (firstFailure && !firstFailure.res.ok) {
      const { error } = firstFailure.res;
      return reply.status(error.status).send(errorPayload(error.code, error.message));
    }

    const outcomes: Array<{
      agentId: string;
      outcomes: { trading?: { totalRealizedPnl: string; openPositionCount: number; closedPositionCount: number; winningClosedCount: number } };
    }> = [];

    for (const { agentId, res } of loaded) {
      // Guarded above: every entry is ok here.
      const rows = res.ok ? res.rows : [];
      const agentOutcomes: { trading?: { totalRealizedPnl: string; openPositionCount: number; closedPositionCount: number; winningClosedCount: number } } = {};

      // Only agents with positions get a `trading` block — matching the prior
      // behaviour where only agents with a tradingByAgent entry got it.
      if (rows.length > 0) {
        let openPositionCount = 0;
        let closedPositionCount = 0;
        let winningClosedCount = 0;
        let totalRealizedPnl = 0;
        for (const pos of rows) {
          const realized = Number(pos.realizedPnl ?? '0');
          totalRealizedPnl += realized;
          if (pos.closedAt === null) {
            openPositionCount += 1;
          } else {
            closedPositionCount += 1;
            if (realized > 0) winningClosedCount += 1;
          }
        }
        agentOutcomes.trading = {
          totalRealizedPnl: totalRealizedPnl.toFixed(6),
          openPositionCount,
          closedPositionCount,
          winningClosedCount,
        };
      }

      outcomes.push({ agentId, outcomes: agentOutcomes });
    }

    return reply.send({ outcomes });
  });

  // Get single agent
  app.get<{ Params: { id: string } }>('/agents/:id', async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    // Include active session (starting/launching/running/unhealthy).
    // Do not return lingering sessions for stopped/crashed agents — any such session is stale.
    const isTerminalState = agent.status === 'stopped' || agent.status === 'crashed';
    const [session] = isTerminalState ? [] : await db.select(agentRuntimeSessionReadColumns).from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.agentId, id),
        inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
      ))
      .orderBy(desc(agentRuntimeSessions.startedAt));

    const skillIds = await listSkillIdsForAgent(db, id);
    const focusFields = await readOneAgentFocus(db, id);
    const tradingState = await readTradingStateForResponse(request, agent);
    // Only paused agents can hold edits that are waiting for the next start.
    const hasPendingConfigChanges = agent.status === 'paused' && await hasUnappliedAgentChanges(db, agent);
    const [agentOut] = await withAgentChatAddresses(db, request.userId, [{ ...decorateAgentResponse({ ...agent, ...tradingState, skillIds, ...focusFields }, tickDefaults), ...enrichAgentResponse(agent), activeSession: session ? toPublicRuntimeSession(session, startupProgressGate) : null, hasPendingConfigChanges }]);
    return reply.send(agentOut);
  });

  // GET /agents/:id/connections — returns all assigned connections across all providers
  app.get<{ Params: { id: string } }>('/agents/:id/connections', async (request, reply) => {
    const { id: agentId } = request.params;

    // Verify agent exists and belongs to the user
    const [agent] = await db.select({ id: agents.id, userId: agents.userId })
      .from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent) {
      return reply.status(404).send(errorPayload('agent.not_found', 'Agent not found'));
    }
    if (agent.userId !== request.userId) {
      return reply.status(403).send(errorPayload('agent.forbidden', 'Agent does not belong to this user'));
    }

    const rows = await db
      .select({
        connectionId: connections.id,
        provider: connections.provider,
        label: connections.label,
        status: agentConnections.status,
        credentialId: connections.credentialId,
        profile: connections.profile,
        grantedAt: agentConnections.grantedAt,
      })
      .from(agentConnections)
      .innerJoin(connections, eq(connections.id, agentConnections.connectionId))
      .where(and(
        eq(agentConnections.agentId, agentId),
        eq(agentConnections.status, 'active'),
      ));

    return reply.send({ connections: rows });
  });

  // Update agent
  app.patch<{ Params: { id: string } }>('/agents/:id', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const parsed = UpdateAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    if (hasModelFieldsWithoutProvider(parsed.data)) {
      return reply.status(400).send({
        error: 'validation_error',
        details: [{ code: 'custom', path: ['provider'], message: 'Provider is required when economy or premium model fields are set' }],
      });
    }

    // Resolve skill slugs to IDs so downstream logic works with canonical IDs
    if (parsed.data.skillIds) {
      const resolvedIds = await resolveSkillSlugs(db, parsed.data.skillIds, reply);
      if (!resolvedIds) return;
      parsed.data.skillIds = resolvedIds;
    }

    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (isTeardownInProgress(agent.teardownStartedAt, agent.teardownFailedAt)) {
      return reply.status(409).send(errorPayload('agent.teardown_in_progress', TEARDOWN_IN_PROGRESS_MESSAGE));
    }

    const preparedPatchPriorConnections = await loadActiveTradingProfileConnections(db, id);
    // Decided before anything is read from Traderton or filled into parsed.data below. Also decides the profile saga and the paused refusal.
    const existingSkillIds = await listSkillIdsForAgent(db, id);
    const mergedSkillIds = parsed.data.skillIds ?? existingSkillIds;
    const tradingEdit = isTradingProfileEdit(parsed.data, existingSkillIds, mergedSkillIds);
    // Only a trading save reads the Traderton profile. Any other save leaves it unread.
    const preparedPatchPriorProfiles = tradingEdit && typeof stagedProfileReconciliationSaga.readCurrentProfiles === 'function'
      ? await stagedProfileReconciliationSaga.readCurrentProfiles(
        request.userId,
        id,
        preparedPatchPriorConnections,
      )
      : new Map();
    const selectedProfile = selectExecutionBinding(preparedPatchPriorConnections);
    const currentProfile = selectedProfile
      ? preparedPatchPriorProfiles.get(selectedProfile.venueAccountId)
      : undefined;

    // A trading save validates against the selected remote profile. Any other save leaves capital and risk unchanged,
    // so it validates against the local snapshot.
    const stored = tradingEdit
      ? { capital: currentProfile?.capital, risk: currentProfile?.riskPosture }
      : localCapitalAndRisk(agent.unifiedConfig);
    const effectiveCapitalForCheck = parsed.data.capital !== undefined ? parsed.data.capital : stored.capital;
    const preMergeRisk = (parsed.data.risk ?? stored.risk ?? {}) as Record<string, unknown>;
    // A bound agent's unifiedConfig is stale, and a non-trading save cannot change remote capital or risk, so skip the check.
    const capitalIssues = selectedProfile && !tradingEdit ? [] : validateDailyLossRequiresCapital({
      dailyMaxLossPct: preMergeRisk['dailyMaxLossPct'] != null ? preMergeRisk['dailyMaxLossPct'] as string | number : undefined,
      maxDrawdownPct: preMergeRisk['maxDrawdownPct'] != null ? Number(preMergeRisk['maxDrawdownPct']) : null,
      capital: effectiveCapitalForCheck,
    });
    if (capitalIssues.length > 0) {
      return reply.status(400).send({ error: 'validation_error', details: capitalIssues });
    }

    // Config changes are only safe when the agent is not running.
    // Mutating prompt, skills, or limits while a session is active would produce
    // inconsistent behaviour — the running process has already loaded its config.
    // Paused edits are persisted and take effect on the next start, which rebuilds config from the row.
    if (!['stopped', 'crashed', 'paused'].includes(agent.status)) {
      return reply.status(409).send(agentNotEditablePayload(agent.status));
    }

    // Re-derive toolPolicy from the effective skillIds — same logic as the create path —
    // so that capability grants stay consistent whenever skills are added or removed via PATCH.
    if (tradingEdit && agent.status === 'paused') {
      return reply.status(409).send(tradingEditWhilePausedPayload());
    }
    // Newly assigning the children skill sets the child limit to the plan ceiling, in the assignment's transaction.
    const childAllowance = childAllowanceForNewAssignment({
      plansConfig,
      planId: request.userPlanId || 'free',
      isAdmin: request.isAdmin,
      previousSkillIds: existingSkillIds,
      nextSkillIds: mergedSkillIds,
    });
    // If toolPolicy is explicitly provided in the PATCH body, replace the stored policy entirely
    // (allow callers to remove overrides). If omitted, preserve the existing stored policy.
    const basePolicy: Record<string, unknown> = parsed.data.toolPolicy !== undefined
      ? { ...parsed.data.toolPolicy }
      : { ...((agent.toolPolicy as Record<string, unknown> | null) ?? {}) };
    const mergedIsTradingCapable = hasSkillCapabilityFamily(mergedSkillIds, 'trading');
    if (mergedIsTradingCapable && !basePolicy['manage_bot']) {
      basePolicy['manage_bot'] = {
        capability: 'manage_bot',
        tier: 'brokered',
        enabled: true,
        limits: { maxPerMinute: 5, maxConcurrent: 1, timeoutMs: 30_000 },
      };
    } else if (
      !mergedIsTradingCapable &&
      // Only auto-remove if the caller did not explicitly supply a grant entry.
      !(parsed.data.toolPolicy && 'manage_bot' in parsed.data.toolPolicy)
    ) {
      delete basePolicy['manage_bot'];
    }
    const effectiveToolPolicy = Object.keys(basePolicy).length > 0 ? basePolicy : null;

    const effectiveModelPolicy = mergeModelPolicy(
      (agent.modelPolicy as Record<string, unknown> | null | undefined) ?? null,
      {
        modelPolicy: parsed.data.modelPolicy,
        provider: parsed.data.provider,
        lightModel: parsed.data.lightModel,
        heavyModel: parsed.data.heavyModel,
        costPreset: parsed.data.costPreset,
        dailySpendBudgetUsd: parsed.data.dailySpendBudgetUsd,
        dexWatchlistSymbols: parsed.data.dexWatchlistSymbols,
      },
    );
    const modelIssues = await validateAgentModelPolicy(effectiveModelPolicy, llmCatalogDeps);
    if (modelIssues.length > 0) {
      return reply.status(400).send({ error: 'validation_error', details: modelIssues });
    }

    // Determine whether the agent has trading connections — used to resolve
    // the `test` input alias to the correct concrete simulation mode.
    let hasAgentConnections: boolean;
    if (parsed.data.connectionIds !== undefined) {
      hasAgentConnections = parsed.data.connectionIds.length > 0;
    } else {
      const [existingActiveConn] = await db.select({ id: agentConnections.id })
        .from(agentConnections)
        .where(and(eq(agentConnections.agentId, id), eq(agentConnections.status, 'active')))
        .limit(1);
      hasAgentConnections = !!existingActiveConn;
    }

    // Adding a trading skill moves a non-trading default tick to the style's trading tick.
    // A tick sent in the request is never replaced (clients must omit an untouched tick; an explicit value,
    // even one equal to the stored one, is a deliberate choice), and an unset (null) tick stays unset:
    // the style cadence applies at launch, and writing it would turn a default into a user value.
    // The max-hold validation below runs on the post-replacement tick.
    const addsTradingSkill = mergedIsTradingCapable && !hasSkillCapabilityFamily(existingSkillIds, 'trading');
    if (addsTradingSkill && parsed.data.tickIntervalMs === undefined && agent.tickIntervalMs !== null) {
      const scheduleStyle = AgentStyleSchema.catch('balanced').parse(parsed.data.style ?? agent.style);
      const tradingTickIntervalMs = resolveTradingTickIntervalMs({
        style: scheduleStyle,
        currentTickIntervalMs: agent.tickIntervalMs,
        nonTradingDefaultTickIntervalMs,
      });
      if (tradingTickIntervalMs !== agent.tickIntervalMs) {
        parsed.data.tickIntervalMs = tradingTickIntervalMs;
        const storedMaxHoldMs = (agent.runtimePolicyOverrides as Record<string, unknown> | null)?.['maxHoldDurationMs'];
        const storedMaxHoldCoversTick = typeof storedMaxHoldMs === 'number' && storedMaxHoldMs >= tradingTickIntervalMs;
        if (parsed.data.runtimePolicyOverrides === undefined && !storedMaxHoldCoversTick) {
          parsed.data.runtimePolicyOverrides = {
            ...((agent.runtimePolicyOverrides as Record<string, unknown> | null) ?? {}),
            maxHoldDurationMs: deriveStyleMaxHoldDurationMs(scheduleStyle, tradingTickIntervalMs),
          };
        }
      }
    }

    // Validate maxHoldDurationMs >= tickIntervalMs invariant (effective after PATCH merge).
    // PATCH semantics: use new value if explicitly provided, otherwise keep the existing one.
    const holdInvariantIssues = validateMaxHoldDurationInvariant({
      tickIntervalMs: parsed.data.tickIntervalMs !== undefined
        ? parsed.data.tickIntervalMs
        : agent.tickIntervalMs,
      style: parsed.data.style !== undefined
        ? parsed.data.style
        : agent.style,
      runtimePolicyOverrides: parsed.data.runtimePolicyOverrides !== undefined
        ? (parsed.data.runtimePolicyOverrides as Record<string, unknown> | null)
        : (agent.runtimePolicyOverrides as Record<string, unknown> | null),
      skillIds: mergedSkillIds,
      nonTradingDefaultTickIntervalMs,
    });
    if (holdInvariantIssues.length > 0) {
      return reply.status(400).send({ error: 'validation_error', details: holdInvariantIssues });
    }

    const submittedMode = parsed.data.executionDefaults?.mode as 'paper' | 'shadow' | 'live' | undefined;
    // Resolution B: an unbound trading agent's mode/capital live in the
    // unifiedConfig snapshot (no venue → no profile). Fall back to it so the
    // paper→shadow upgrade fires on first bind and capital is preserved.
    const ucSnapshot = agent.unifiedConfig as Record<string, unknown> | null;
    const unboundMode = (ucSnapshot?.['execution'] as Record<string, unknown> | undefined)?.['mode'] as string | undefined;
    const currentMode = currentProfile?.executionDefaults?.mode ?? unboundMode;
    const executionMode = resolveExecutionModeForSkills({
      skillIds: mergedSkillIds,
      submittedExecutionMode: submittedMode !== undefined ? submittedMode : null,
      executionModeProvided: parsed.data.executionDefaults !== undefined && submittedMode !== undefined,
      currentExecutionMode: currentMode,
      hasConnections: hasAgentConnections,
    });
    if (executionMode.issue) {
      return reply.status(400).send({ error: 'validation_error', details: [executionMode.issue] });
    }

    const connectionRequirementIssue = validateConnectionRequirement(executionMode.value, hasAgentConnections);
    if (connectionRequirementIssue) {
      return reply.status(400).send({ error: 'validation_error', details: [connectionRequirementIssue] });
    }

    // B1.2: the local execution-capability pre-check (paper+swap for the agent
    // path) is DROPPED — traderton's set_agent_trading_profile now enforces it
    // behind the boundary (execution_capability.paper_swap_not_supported).

    // Ensure trading-capable agents always persist a concrete execution mode.
    // If the caller omitted executionDefaults (or explicitly nulled it),
    // fall back to the resolved mode from resolveExecutionModeForSkills.
    // This prevents regression: a trading agent must never have null executionDefaults.
    if (executionMode.value !== null) {
      if (!parsed.data.executionDefaults) {
        parsed.data.executionDefaults = { mode: executionMode.value };
      } else if (!parsed.data.executionDefaults.mode) {
        parsed.data.executionDefaults = { ...parsed.data.executionDefaults, mode: executionMode.value };
      }
    }

    const authorizationMode = resolveAuthorizationMode({
      skillIds: mergedSkillIds,
      submittedAuthorizationMode: parsed.data.authorizationMode,
      authorizationModeProvided: parsed.data.authorizationMode !== undefined,
    });
    if (authorizationMode.issue) {
      return reply.status(400).send({ error: 'validation_error', details: [authorizationMode.issue] });
    }

    const skillPlanPolicy = resolveSkillPlanPolicy(request.userPlanId || 'free', request.isAdmin);
    // `mergedSkillIds` are already-resolved ids (resolveSkillSlugs ran above and
    // ensured any external refs). No further translation needed here.
    const assignmentResolution = await resolveSkillAssignmentsForUser(
      db,
      request.userId,
      mergedSkillIds,
      new Set(existingSkillIds),
      skillPlanPolicy.canViewMarketplaceSkills,
    );
    if (assignmentResolution.error) {
      return reply.status(400).send({ error: assignmentResolution.error.code, details: assignmentResolution.error.details ?? [], message: assignmentResolution.error.message });
    }
    // The creator's focus (ADR 020 §2). Omitted keeps the stored one; a skill removed above takes its focus with it.
    let patchFocusSkillId: string | null | undefined;
    if (typeof parsed.data.focusSkillId === 'string') {
      const focus = await resolveFocusChoice(db, parsed.data.focusSkillId, mergedSkillIds);
      if (!focus.ok) return reply.status(400).send(focus.body);
      patchFocusSkillId = focus.skillId;
    } else if (parsed.data.focusSkillId === null) {
      patchFocusSkillId = null;
    }

    const {
      provider: _provider,
      lightModel: _lightModel,
      heavyModel: _heavyModel,
      costPreset: _costPreset,
      dailySpendBudgetUsd: _dailySpendBudgetUsd,
      dexWatchlistSymbols: _dexWatchlistSymbols,
      modelPolicy: _modelPolicy,
      focusSkillId: _focusSkillId,
      skillIds: _skillIds,
      capital: _capital,
      risk: _risk,
      executionDefaults: _executionDefaults,
      notificationPolicy: notificationPolicyInput,
      chatAddresses: chatAddressesUpdate,
      maxBots: rawMaxBots,
      technical: technicalUpdate,
      strategyPreset: strategyPresetUpdate,
      capabilityMode: capabilityModeUpdate,
      hybridMode: hybridModeUpdate,
      permissionLevel: rawPermissionLevel,
      ...agentUpdates
    } = parsed.data;
    void _skillIds;
    void _focusSkillId;
    void _capital;
    void _risk;
    void _executionDefaults;

    // Legacy risk fields now sourced from canonical risk JSONB
    const rawMaxDrawdownPct = parsed.data.risk?.maxDrawdownPct ?? undefined;
    const rawStopLossPct = parsed.data.risk?.stopLossPct ?? undefined;
    const rawMaxPositionSizePct = parsed.data.risk?.maxPositionSizePct ?? undefined;

    // Stamp adaptive reasoning flags from user's AI model settings into runtimePolicyOverrides.
    // This happens on every edit — the user's current adaptive preferences are always stamped.
    // User-provided values win over stamped defaults.
    const [stampUserRow] = await db.select({ aiModelConfig: users.aiModelConfig })
      .from(users)
      .where(eq(users.id, request.userId))
      .limit(1);
    const stampUserAiConfig = normalizePersistedAiModelConfig(stampUserRow?.aiModelConfig);
    if (stampUserAiConfig) {
      // Resolve the base: user-provided overrides, or agent's existing overrides, or empty
      let baseOverrides: Record<string, unknown>;
      if (agentUpdates.runtimePolicyOverrides !== undefined && agentUpdates.runtimePolicyOverrides !== null) {
        baseOverrides = agentUpdates.runtimePolicyOverrides as Record<string, unknown>;
      } else if (agentUpdates.runtimePolicyOverrides === null) {
        // User explicitly cleared — start fresh, but stamp adaptive flags
        baseOverrides = {};
      } else {
        // Not provided — use agent's existing overrides as base
        baseOverrides = (agent.runtimePolicyOverrides as Record<string, unknown> | null) ?? {};
      }
      if (stampUserAiConfig.adaptScoutReasoning !== undefined && baseOverrides['adaptScoutReasoning'] === undefined) {
        baseOverrides['adaptScoutReasoning'] = stampUserAiConfig.adaptScoutReasoning;
      }
      if (stampUserAiConfig.adaptJudgeReasoning !== undefined && baseOverrides['adaptJudgeReasoning'] === undefined) {
        baseOverrides['adaptJudgeReasoning'] = stampUserAiConfig.adaptJudgeReasoning;
      }
      agentUpdates.runtimePolicyOverrides = Object.keys(baseOverrides).length > 0 ? baseOverrides : null;
    }

    // Resolve maxBots from plan — if not provided, default to plan limit; if provided, validate ≤ plan limit
    let resolvedMaxBotsPatch: { maxBots: number | null } | Record<string, never> = {};
    if (rawMaxBots !== undefined) {
      // Caller explicitly provided a value (including null to clear)
      if (rawMaxBots !== null && plansConfig) {
        const planLimits = resolvePlanLimitEntitlements(plansConfig, request.userPlanId || 'free', request.isAdmin);
        if (rawMaxBots > planLimits.maxBots) {
          return reply.status(400).send(errorPayload(
            'plan.max_bots_exceeded',
            `maxBots (${rawMaxBots}) exceeds your plan limit of ${planLimits.maxBots}.`,
            { limit: planLimits.maxBots, requested: rawMaxBots },
          ));
        }
      }
      resolvedMaxBotsPatch = { maxBots: rawMaxBots };
    }
    // If not provided, leave existing value unchanged (no-op for PATCH)

    // Resolve style-based strategy preset for update
    // - omitted: leave existing preset-managed config unchanged
    // - provided with value: re-apply preset using effective style after merge
    // - null: clear preset-managed config
    let presetUnifiedConfigUpdate: Record<string, unknown> | null | undefined = undefined;
    let presetRiskStopLossPctUpdate: string | null | undefined = undefined;
    let presetRiskMaxPositionSizePctUpdate: string | null | undefined = undefined;

    if (strategyPresetUpdate !== undefined && strategyPresetUpdate !== null) {
      // Re-apply preset using the effective style after merge
      const effectiveStyle = parsed.data.style !== undefined ? parsed.data.style : agent.style;
      const resolution = resolveAgentStrategyPreset({
        strategyPreset: strategyPresetUpdate,
        style: effectiveStyle,
        explicitStopLossPct: rawStopLossPct,
        explicitMaxPositionSizePct: rawMaxPositionSizePct,
      });

      if (!resolution) {
        return reply.status(400).send({
          error: 'preset_not_found',
          message: `Preset "${strategyPresetUpdate}" not found for the resolved style tier.`,
        });
      }

      presetUnifiedConfigUpdate = resolution.unifiedConfigPatch;
      presetRiskStopLossPctUpdate = resolution.riskOverrides.stopLossPct;
      presetRiskMaxPositionSizePctUpdate = resolution.riskOverrides.maxPositionSizePct;
    } else if (strategyPresetUpdate === null) {
      // Clear preset-managed config — remove metadata and execution blocks
      presetUnifiedConfigUpdate = null;
    }

    // Merge technical into unifiedConfig — only touch the 'technical' key, preserve other keys.
    //
    // technicalUpdate semantics by agent type (documentation guard — do not remove):
    // ┌─────────────────────────┬──────────────────────────┬────────────────────────────────────┐
    // │ Agent type              │ technical sent by client │ Backend handling                   │
    // ├─────────────────────────┼──────────────────────────┼────────────────────────────────────┤
    // │ intelligence (create)   │ omitted                  │ no preset → no technical, correct  │
    // │ intelligence (update)   │ null                     │ deletes any existing technical     │
    // │ hybrid (create)         │ omitted                  │ preset fills technical ✅          │
    // │ hybrid (update)         │ null (no manual config)  │ preset fills → null must NOT delete│
    // │ hybrid (update)         │ {…} (manual config)     │ explicit object overrides preset   │
    // └─────────────────────────┴──────────────────────────┴────────────────────────────────────┘
    // Key invariant: when a strategy preset is active and client sends technical:null,
    // the null means "I didn't set a manual technical config" — NOT "delete it".
    // Preserve the preset's technical and let the filters-population code below run.
    let unifiedConfigPatch: Record<string, unknown> | null | undefined = undefined;
    if (technicalUpdate !== undefined || presetUnifiedConfigUpdate !== undefined) {
      const current = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};

      if (presetUnifiedConfigUpdate === null) {
        // Explicit clear (strategyPreset: null) — strip preset-managed keys
        // (metadata + execution) while preserving unrelated keys and any
        // technical config. Manual config stays; the agent becomes 'custom'.
        const { metadata: _meta, execution: _exec, ...rest } = current;
        void _meta;
        void _exec;
        if (technicalUpdate === null) {
          // Also clear technical when explicitly nulled (no preset active).
          const { technical: _t, ...withoutTechnical } = rest;
          void _t;
          unifiedConfigPatch = Object.keys(withoutTechnical).length > 0 ? withoutTechnical : null;
        } else if (technicalUpdate !== undefined) {
          const mergedTechnical = mergeTechnicalConfig(rest['technical'], technicalUpdate);
          if (!mergedTechnical.success) {
            return reply.status(400).send({ error: 'validation_error', details: mergedTechnical.error.issues });
          }
          unifiedConfigPatch = { ...rest, technical: mergedTechnical.data };
        } else {
          unifiedConfigPatch = Object.keys(rest).length > 0 ? rest : null;
        }
      } else if (presetUnifiedConfigUpdate) {
        // Preset provided — merge with current, explicit technical wins.
        // technical:null from the client means "no manual config" — do NOT delete
        // the preset's technical. Only an explicit {…} object overrides the preset.
        const merged = { ...current, ...presetUnifiedConfigUpdate };
        if (technicalUpdate !== undefined && technicalUpdate !== null) {
          const mergedTechnical = mergeTechnicalConfig(merged['technical'], technicalUpdate);
          if (!mergedTechnical.success) {
            return reply.status(400).send({ error: 'validation_error', details: mergedTechnical.error.issues });
          }
          merged['technical'] = mergedTechnical.data;
        }
        unifiedConfigPatch = Object.keys(merged).length > 0 ? merged : null;
      } else {
        // No preset change — handle technical update as before.
        // In this branch technical:null IS honored because there is no preset to fill.
        if (technicalUpdate === null) {
          const { technical: _t, ...rest } = current;
          void _t;
          unifiedConfigPatch = Object.keys(rest).length > 0 ? rest : null;
        } else if (technicalUpdate !== undefined) {
          const mergedTechnical = mergeTechnicalConfig(current['technical'], technicalUpdate);
          if (!mergedTechnical.success) {
            return reply.status(400).send({ error: 'validation_error', details: mergedTechnical.error.issues });
          }
          unifiedConfigPatch = { ...current, technical: mergedTechnical.data };
        }
        // else: neither preset nor technical changed → undefined (don't update)
      }
    }

    // 004: Merge capabilityMode and hybridMode into unifiedConfigPatch.
    if (capabilityModeUpdate !== undefined || hybridModeUpdate !== undefined) {
      const current = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};

      if (unifiedConfigPatch === undefined) {
        // No other unifiedConfig changes — start from current
        unifiedConfigPatch = { ...current };
      } else if (unifiedConfigPatch === null) {
        // Previous logic explicitly cleared unifiedConfig — start fresh
        unifiedConfigPatch = {};
      }

      if (capabilityModeUpdate !== undefined) {
        if (capabilityModeUpdate === null) {
          delete (unifiedConfigPatch as Record<string, unknown>)['capabilityMode'];
          // MEDIUM-4: clearing capabilityMode also removes hybridMode — hybridMode
          // is meaningless without capabilityMode.
          delete (unifiedConfigPatch as Record<string, unknown>)['hybridMode'];
        } else {
          unifiedConfigPatch['capabilityMode'] = capabilityModeUpdate;
        }
      }

      if (hybridModeUpdate !== undefined) {
        if (hybridModeUpdate === null) {
          delete (unifiedConfigPatch as Record<string, unknown>)['hybridMode'];
        } else {
          unifiedConfigPatch['hybridMode'] = hybridModeUpdate;
        }
      }

      // Default hybridMode to 'mixed' for hybrid agents when not explicitly set.
      // Uses the *new* capabilityMode if provided, otherwise falls back to existing.
      const effectiveCapability = capabilityModeUpdate !== undefined
        ? capabilityModeUpdate
        : current['capabilityMode'] as string | undefined;
      const explicitHybridMode =
        hybridModeUpdate !== undefined
          ? hybridModeUpdate
          : current['hybridMode'];

      if (effectiveCapability === 'hybrid' && explicitHybridMode === undefined) {
        unifiedConfigPatch['hybridMode'] = 'mixed';
      }

      // HIGH-1: Strip hybridMode whenever the effective capability is not 'hybrid'.
      // This prevents orphaned hybridMode when patching capabilityMode from
      // 'hybrid' → 'intelligence' without also explicitly clearing hybridMode.
      if (effectiveCapability !== 'hybrid') {
        delete (unifiedConfigPatch as Record<string, unknown>)['hybridMode'];
      }
    }

    // 002: Stamp platformAssessment into unifiedConfigPatch if provided.
    if (parsed.data.platformAssessment !== undefined) {
      if (unifiedConfigPatch === undefined) {
        const current = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};
        unifiedConfigPatch = { ...current };
      } else if (unifiedConfigPatch === null) {
        unifiedConfigPatch = {};
      }
      if (parsed.data.platformAssessment === null) {
        delete (unifiedConfigPatch as Record<string, unknown>)['platformAssessment'];
      } else {
        unifiedConfigPatch['platformAssessment'] = parsed.data.platformAssessment;
      }
    }

    // 002: Stamp authorizationMode into unifiedConfigPatch.
    // Always update when skills changed (to clear stale values on non-trading agents)
    // or when authorizationMode is explicitly provided.
    if (parsed.data.authorizationMode !== undefined || parsed.data.skillIds !== undefined) {
      if (unifiedConfigPatch === undefined) {
        const current = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};
        unifiedConfigPatch = { ...current };
      } else if (unifiedConfigPatch === null) {
        unifiedConfigPatch = {};
      }
      if (authorizationMode.value) {
        unifiedConfigPatch['authorizationMode'] = authorizationMode.value;
      } else {
        delete (unifiedConfigPatch as Record<string, unknown>)['authorizationMode'];
      }
    }

    // 002: Stamp skillPresetId into unifiedConfigPatch.metadata if provided.
    if (parsed.data.skillPresetId !== undefined) {
      if (unifiedConfigPatch === undefined) {
        const current = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};
        unifiedConfigPatch = { ...current };
      } else if (unifiedConfigPatch === null) {
        unifiedConfigPatch = {};
      }
      const meta = (unifiedConfigPatch['metadata'] as Record<string, unknown> | null) ?? {};
      if (parsed.data.skillPresetId === null) {
        delete meta['skillPresetId'];
      } else {
        meta['skillPresetId'] = parsed.data.skillPresetId;
      }
      if (Object.keys(meta).length > 0) {
        unifiedConfigPatch['metadata'] = meta;
      } else {
        delete (unifiedConfigPatch as Record<string, unknown>)['metadata'];
      }
    }

    // Populate technical.filters from the agent's connections during PATCH.
    // Three sources for the effective connection IDs, in priority order:
    //   1. connectionIds explicitly provided in the request
    //   2. existing active agent_connections for this agent (when connectionIds omitted)
    //   3. None — leave filters alone (worker's Fix 2 guard handles gracefully)
    if (unifiedConfigPatch?.technical) {
      let effectiveConnectionIds: string[];

      if (parsed.data.connectionIds !== undefined) {
        // Explicitly provided — use those (even if empty, which clears filters)
        effectiveConnectionIds = parsed.data.connectionIds;
      } else {
        // Omitted — fall back to existing active connections
        const existingRows = await db
          .select({ connectionId: agentConnections.connectionId })
          .from(agentConnections)
          .where(and(
            eq(agentConnections.agentId, id),
            eq(agentConnections.status, 'active'),
          ));
        effectiveConnectionIds = existingRows.map((r) => r.connectionId);
      }

      if (effectiveConnectionIds.length > 0) {
        const providerRows = await db
          .select({ provider: connections.provider })
          .from(connections)
          .where(and(inArray(connections.id, effectiveConnectionIds), eq(connections.status, 'active')))
          .limit(1);
        if (providerRows.length > 0) {
          const venueType = venueTypeFromProvider(providerRows[0]!.provider) ?? 'orderbook';
          // Merge, don't replace: the connection is authoritative for venue/venueType,
          // but client-supplied filter fields (symbols, excludeSymbols, minVolume24hUsd,
          // minLiquidityUsd, networks, quoteAssetSymbol) must be preserved.
          const existingFilters = (unifiedConfigPatch.technical as Record<string, unknown>).filters as
            | Record<string, unknown>
            | undefined;
          (unifiedConfigPatch.technical as Record<string, unknown>).filters = {
            ...(existingFilters ?? {}),
            venue: providerRows[0]!.provider,
            venueType,
          };
        }
      }
    }

    // Apply TechnicalConfigSchema defaults to the merged technical block so the
    // stored JSONB is self-describing (scanBatchSize, autonomousExit, etc.).
    if (unifiedConfigPatch?.technical) {
      try {
        unifiedConfigPatch.technical = TechnicalConfigSchema.parse(unifiedConfigPatch.technical);
      } catch {
        // If parse fails, leave as-is — downstream validation catches issues.
      }
    }

    // 004: Validate cross-field constraints for capabilityMode/hybridMode.
    // Setting hybridMode on an intelligence agent is invalid.
    if (hybridModeUpdate !== undefined && hybridModeUpdate !== null) {
      const existingConfig = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};
      const effectiveCapability = capabilityModeUpdate !== undefined && capabilityModeUpdate !== null
        ? capabilityModeUpdate
        : existingConfig['capabilityMode'] as string | undefined;
      if (effectiveCapability !== 'hybrid') {
        return reply.status(400).send({
          error: 'validation_error',
          details: [{
            code: 'custom',
            path: ['hybridMode'],
            message: '"hybridMode" must not be set when capabilityMode is not "hybrid"',
          }],
        });
      }
    }

    // Resolve final risk fields for update: explicit values win, then preset, then existing
    const finalStopLossPctUpdate: string | null | undefined =
      rawStopLossPct !== undefined
        ? (rawStopLossPct != null ? String(rawStopLossPct) : null)
        : presetRiskStopLossPctUpdate;

    const finalMaxPositionSizePctUpdate: string | null | undefined =
      rawMaxPositionSizePct !== undefined
        ? (rawMaxPositionSizePct != null ? String(rawMaxPositionSizePct) : null)
        : presetRiskMaxPositionSizePctUpdate;

    const effectiveNotificationPolicy = notificationPolicyInput !== undefined
      ? (notificationPolicyInput === null ? null : resolveNotificationPolicy(notificationPolicyInput, agent.notificationPolicy as Parameters<typeof resolveNotificationPolicy>[1]))
      : undefined;

    // Build risk JSONB (RiskPosture shape) from the effective update values.
    // Canonical risk field takes full precedence — when provided, it replaces the entire column.
    // When absent, build from legacy flat fields for backward compat.
    let riskUpdateJsonb: Record<string, unknown> | null | undefined;
    if (parsed.data.risk !== undefined) {
      // Canonical risk provided — null clears it, value replaces entirely
      riskUpdateJsonb = parsed.data.risk ?? null;
    } else {
      // Read existing risk JSONB and spread it so partial updates don't wipe other fields.
      // Drizzle's jsonb.set() replaces the entire column — it does not deep-merge.
      // Use the selected remote profile so partial updates preserve other limits.
      const existingRisk = (currentProfile?.riskPosture as Record<string, unknown> | null) ?? {};

      // Resolve effective values: explicit update wins, then preset resolution, then existing risk JSONB.
      const effectiveMaxDrawdownPct =
        rawMaxDrawdownPct !== undefined
          ? rawMaxDrawdownPct
          : (existingRisk['maxDrawdownPct'] != null ? Number(existingRisk['maxDrawdownPct']) : null);
      const effectiveMaxPositionSizePct =
        finalMaxPositionSizePctUpdate !== undefined
          ? (finalMaxPositionSizePctUpdate != null ? Number(finalMaxPositionSizePctUpdate) : null)
          : (existingRisk['maxPositionSizePct'] != null ? Number(existingRisk['maxPositionSizePct']) : null);
      const effectiveStopLossPct =
        finalStopLossPctUpdate !== undefined
          ? (finalStopLossPctUpdate != null ? Number(finalStopLossPctUpdate) : null)
          : (existingRisk['stopLossPct'] != null ? Number(existingRisk['stopLossPct']) : null);
      const riskPostureUpdate: Record<string, unknown> = { ...existingRisk };
      if (rawMaxDrawdownPct !== undefined) riskPostureUpdate['maxDrawdownPct'] = effectiveMaxDrawdownPct;
      if (finalMaxPositionSizePctUpdate !== undefined) riskPostureUpdate['maxPositionSizePct'] = effectiveMaxPositionSizePct;
      if (finalStopLossPctUpdate !== undefined) riskPostureUpdate['stopLossPct'] = effectiveStopLossPct;
      riskUpdateJsonb = Object.keys(riskPostureUpdate).length > 0 ? riskPostureUpdate : undefined;
    }

    // Build strategy JSONB (StrategyIdentity shape) — absent for non-trading agents.
    // Canonical strategy field takes full precedence — when provided, replaces entirely.
    let strategyUpdateJsonb: Record<string, unknown> | null | undefined;
    if (parsed.data.strategy !== undefined) {
      strategyUpdateJsonb = parsed.data.strategy ?? null;
    } else {
      const existingConfig = (agent.unifiedConfig as Record<string, unknown> | null) ?? {};
      const effectiveCapabilityMode = capabilityModeUpdate !== undefined && capabilityModeUpdate !== null
        ? capabilityModeUpdate
        : existingConfig['capabilityMode'] as string | undefined;
      const effectiveStrategyPreset = strategyPresetUpdate !== undefined
        ? strategyPresetUpdate
        : extractPresetMeta(agent.unifiedConfig).strategyPreset;
      if (strategyPresetUpdate !== undefined || capabilityModeUpdate !== undefined) {
        if (effectiveCapabilityMode === 'hybrid' && effectiveStrategyPreset) {
          strategyUpdateJsonb = {
            type: effectiveStrategyPreset,
            decisionMode: effectiveCapabilityMode === 'hybrid' ? 'hybrid' : undefined,
          };
        } else {
          strategyUpdateJsonb = null;
        }
      }
    }

    // Build executionDefaults JSONB update.
    // Canonical executionDefaults field takes full precedence — when provided, replaces entirely.
    let executionDefaultsUpdateJsonb: Record<string, unknown> | null | undefined;
    if (parsed.data.executionDefaults !== undefined) {
      executionDefaultsUpdateJsonb = parsed.data.executionDefaults ?? null;
    }

    const preparePatchProfilePlan = async () => {
      const priorProfiles = preparedPatchPriorProfiles;
      // The post-mutation unified config: the merged patch when the request
      // touched config (unifiedConfigPatch is an object or an explicit null),
      // otherwise the stored config unchanged. Style follows the same rule.
      const patchedUnifiedConfig = (unifiedConfigPatch !== undefined
        ? (unifiedConfigPatch as UnifiedAgentConfig | null)
        : (agent.unifiedConfig as UnifiedAgentConfig | null)) ?? null;
      const patchedStyle = parsed.data.style !== undefined ? (parsed.data.style ?? null) : (agent.style ?? null);
      // Resolution B: seed a newly-created (first-bind) profile from the unbound
      // unifiedConfig snapshot so mode (paper→shadow via resolveExecutionModeForSkills)
      // and capital survive the create-before-bind window. Explicit request fields
      // always win; the snapshot only fills what the caller omitted.
      const unboundCapital = ucSnapshot?.['capital'] as string | null | undefined;
      const resolvedExecutionDefaults = executionMode.value !== null
        ? { ...(executionDefaultsUpdateJsonb ?? (currentProfile?.executionDefaults ?? {}) as Record<string, unknown>), mode: executionMode.value }
        : executionDefaultsUpdateJsonb;
      const { changes, scanConfig } = deriveTradingProfileFields({
        unifiedConfig: patchedUnifiedConfig,
        style: patchedStyle,
        preserveUnspecified: true,
        overrides: {
          capital: parsed.data.capital !== undefined ? parsed.data.capital : unboundCapital,
          riskPosture: riskUpdateJsonb as import('@herobids/domain').RiskPosture | null | undefined,
          executionDefaults: resolvedExecutionDefaults as import('@herobids/domain').ExecutionDefaults | null | undefined,
        },
      });
      if (parsed.data.connectionIds === undefined) {
        return {
          prior: { profiles: priorProfiles, connections: preparedPatchPriorConnections },
          proposed: { profiles: proposeTradingProfiles({ actorId: id, priorProfiles, priorConnections: preparedPatchPriorConnections, proposedConnections: preparedPatchPriorConnections, changes, scanConfig }), connections: preparedPatchPriorConnections },
        };
      }

      const requestedConnectionIds = new Set(parsed.data.connectionIds);
      const connRows = parsed.data.connectionIds.length === 0 ? [] : await db.select({
        id: connections.id,
        userId: connections.userId,
        status: connections.status,
        venueAccountId: connections.resolvedVenueAccountId,
      }).from(connections).where(inArray(connections.id, parsed.data.connectionIds));
      const connById = new Map(connRows.map((row) => [row.id, row]));
      for (const connectionId of parsed.data.connectionIds) {
        const connection = connById.get(connectionId);
        if (!connection) throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} does not exist` }] });
        if (connection.userId !== request.userId) throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} does not belong to you` }] });
        if (connection.status !== 'active') throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${connectionId} is not active (status: ${connection.status})` }] });
      }
      const additions = parsed.data.connectionIds
        .filter((connectionId) => !preparedPatchPriorConnections.some((connection) => connection.connectionId === connectionId))
        .map((connectionId) => ({ connectionId, venueAccountId: connById.get(connectionId)!.venueAccountId, assignmentId: crypto.randomUUID() }));
      const defaultAddition = additions.slice().sort((left, right) => right.assignmentId.localeCompare(left.assignmentId))[0]?.assignmentId;
      const proposedConnections = [
            ...preparedPatchPriorConnections.filter((connection) => requestedConnectionIds.has(connection.connectionId)),
            ...additions.map((connection) => ({ connectionId: connection.connectionId, venueAccountId: connection.venueAccountId, active: true, ready: true, isDefault: connection.assignmentId === defaultAddition })),
          ];
      return {
        prior: { profiles: priorProfiles, connections: preparedPatchPriorConnections },
        proposed: { profiles: proposeTradingProfiles({ actorId: id, priorProfiles, priorConnections: preparedPatchPriorConnections, proposedConnections, changes, scanConfig }), connections: proposedConnections },
      };
    };

    // Only a trading edit touches the trading profile. Any other edit writes the agent row alone.
    const profileWriter = tradingEdit ? stagedProfileReconciliationSaga : localOnlyProfileWriter(db);
    let committed: { kind: 'ok'; status: string };
    try {
      committed = await profileWriter.executeStaged({
      ownerId: request.userId,
      actorId: id,
      localMutationId: crypto.randomUUID(),
      preparePlannerInput: preparePatchProfilePlan,
      assertBeforeApply: tradingEdit ? pausedTradingEditGuard(db, id, request.userId) : undefined,
      commitLocal: async (tx: DatabaseTransaction, markLocalCommitted): Promise<{ kind: 'ok'; status: string }> => {
        // Declarative sync of agent_connections when connectionIds is explicitly provided.
        // This is a batch diff (add/revoke) performed inside the PATCH transaction —
        // intentionally separate from agent-config-service's grantConnection/revokeConnection
        // which are single-operation functions used by Telegram slash commands.
        // The row is locked and its flag read here, so a Shutdown or Delete claimed after this PATCH was prepared refuses it.
        const [currentAgent] = await tx.select().from(agents)
          .where(and(eq(agents.id, id), eq(agents.userId, request.userId)))
          .for('update');
        if (!currentAgent) {
          throw new Error('agent changed before update could be committed');
        }
        if (isTeardownInProgress(currentAgent.teardownStartedAt, currentAgent.teardownFailedAt)) throw new AgentTeardownInProgressError();
        // Checked under the same row lock, so an update created after this read waits for this commit (D7).
        const activeUpdateId = await findActiveUpdateId(tx, id);
        if (activeUpdateId) throw new AgentUpdateInProgressError(activeUpdateId);
        // The pre-transaction status check can be stale: a Resume may have committed since. Re-check under the lock.
        if (!['stopped', 'crashed', 'paused'].includes(currentAgent.status)) throw new AgentNotEditableError(currentAgent.status);
        // Same rule as the pre-check, on the locked status: a Resume that committed after the pre-check cannot slip a trading edit past it.
        if (tradingEdit && currentAgent.status === 'paused') throw new TradingEditWhilePausedError();
        const priorProfileConnections = await loadActiveTradingProfileConnections(tx, id);
        if (JSON.stringify(priorProfileConnections) !== JSON.stringify(preparedPatchPriorConnections)) {
          throw new Error('agent connections changed before update could be committed');
        }
        if (parsed.data.connectionIds !== undefined) {
          const patchConnectionIds = parsed.data.connectionIds;

          // Fetch existing active agent_connections for this agent
          const existingRows = await tx.select({
            id: agentConnections.id,
            connectionId: agentConnections.connectionId,
          }).from(agentConnections)
            .where(and(
              eq(agentConnections.agentId, id),
              eq(agentConnections.status, 'active'),
            ));

          const existingConnectionIds = new Set(existingRows.map((r) => r.connectionId));
          const newConnectionIds = new Set(patchConnectionIds);

          const toAdd = patchConnectionIds.filter((cid) => !existingConnectionIds.has(cid));
          const toRevoke = existingRows.filter((r) => !newConnectionIds.has(r.connectionId));

          // Validate all requested connectionIds inside the transaction.
          const connRows = patchConnectionIds.length === 0
            ? []
            : await tx.select({
              id: connections.id,
              userId: connections.userId,
              status: connections.status,
              venueAccountId: connections.resolvedVenueAccountId,
            }).from(connections).where(inArray(connections.id, patchConnectionIds));

          const connById = new Map(connRows.map((r) => [r.id, r]));
          for (const cid of patchConnectionIds) {
            const conn = connById.get(cid);
            if (!conn) {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} does not exist` }] });
            }
            if (conn.userId !== request.userId) {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} does not belong to you` }] });
            }
            if (conn.status !== 'active') {
              throw new ConnectionValidationError(400, { error: 'validation_error', details: [{ code: 'custom', path: ['connectionIds'], message: `Connection ${cid} is not active (status: ${conn.status})` }] });
            }
          }

          const addedAt = new Date();
          const addedProfileConnections: Array<{
            connectionId: string;
            venueAccountId: string | null;
            assignmentId: string;
            grantedAt: Date;
          }> = [];
          for (const connectionId of toAdd) {
            const connection = connById.get(connectionId)!;
            addedProfileConnections.push({
              connectionId,
              venueAccountId: connection.venueAccountId ?? null,
              grantedAt: addedAt,
              assignmentId: crypto.randomUUID(),
            });
          }
          const now = new Date();

          // Insert rows for newly added connections
          for (const cid of toAdd) {
            const proposedConnection = addedProfileConnections.find((connection) => connection.connectionId === cid)!;
            const acId = proposedConnection.assignmentId;
            await tx.insert(agentConnections).values({
              id: acId,
              agentId: id,
              connectionId: cid,
              status: 'active',
              grantedBy: request.userId,
              grantedAt: proposedConnection.grantedAt,
              createdAt: now,
              updatedAt: now,
            });
            await tx.insert(agentConnectionAudit).values({
              id: crypto.randomUUID(),
              agentConnectionId: acId,
              action: 'granted',
              actorType: 'user',
              actorId: request.userId,
              createdAt: now,
            });
          }

          // Revoke rows that are no longer in the list
          for (const row of toRevoke) {
            await tx.update(agentConnections).set({
              status: 'revoked',
              revokedAt: now,
              updatedAt: now,
            }).where(eq(agentConnections.id, row.id));
            await tx.insert(agentConnectionAudit).values({
              id: crypto.randomUUID(),
              agentConnectionId: row.id,
              action: 'revoked',
              actorType: 'user',
              actorId: request.userId,
              createdAt: now,
            });
          }
        }
        await tx.update(agents).set({
          ...agentUpdates,
          ...(rawPermissionLevel !== undefined ? { permissionLevel: rawPermissionLevel ?? 'standard' } : {}),
          ...resolvedMaxBotsPatch,
          ...(effectiveNotificationPolicy !== undefined ? { notificationPolicy: effectiveNotificationPolicy } : {}),
          ...(unifiedConfigPatch !== undefined ? { unifiedConfig: unifiedConfigPatch } : {}),
          ...(strategyUpdateJsonb !== undefined ? { strategy: strategyUpdateJsonb as never } : {}),
          ...(childAllowance ? { childAgentLimit: childAllowance.childAgentLimit } : {}),
          toolPolicy: effectiveToolPolicy,
          modelPolicy: effectiveModelPolicy,
          updatedAt: new Date(),
        } as never).where(eq(agents.id, id));
        if (childAllowance) {
          await recordAgentAuditEvent(tx, {
            userId: request.userId,
            actorType: 'user',
            actorId: request.userId,
            action: 'agent.child_limit_set',
            targetId: id,
            detail: { childAgentLimit: childAllowance.childAgentLimit, source: 'skill_assigned' },
          });
        }
        await syncAgentSkillAssignmentsInTx(tx, id, request.userId, assignmentResolution.assignments ?? [], 'user_select', { focusSkillId: patchFocusSkillId });
        if (chatAddressesUpdate !== undefined) {
          await applyChatAddresses(tx, { userId: request.userId, agentId: id }, chatAddressesUpdate);
        }
        await markLocalCommitted();
        return { kind: 'ok' as const, status: currentAgent.status };
      },
    });
    } catch (error) {
      if (error instanceof ConnectionValidationError) return reply.status(error.status).send(error.body);
      if (error instanceof AgentTeardownInProgressError) return reply.status(409).send(errorPayload('agent.teardown_in_progress', TEARDOWN_IN_PROGRESS_MESSAGE));
      if (error instanceof AgentNotEditableError) return reply.status(409).send(agentNotEditablePayload(error.status));
      if (error instanceof TradingEditWhilePausedError) return reply.status(409).send(tradingEditWhilePausedPayload());
      if (error instanceof AgentUpdateInProgressError) return reply.status(409).send(errorPayload('agent.update_in_progress', error.message, { updateId: error.updateId }));
      if (error instanceof TradingProfileCeilingViolationError) return reply.status(400).send({ error: 'validation_error', message: error.message });
      if (error instanceof TradingProfileScanValidationError) return reply.status(400).send({ error: 'validation_error', message: error.message });
      throw error;
    }

    // Sync wake preferences to Redis so the market monitor picks up changes
    // immediately (no restart required). null = all sources = delete the key
    // so the monitor treats the agent as "subscribed to everything".
    // Paused agents have no live session; the worker rebuilds this key from the row on start.
    // Use the status read under the row lock in commitLocal: a Resume may have committed after the pre-transaction read.
    if (redisClient && committed.status !== 'paused' && 'wakePreferences' in parsed.data) {
      const prefsKey = `agent:wake:prefs:${id}`;
      try {
        if (parsed.data.wakePreferences === null) {
          await redisClient.del(prefsKey);
        } else {
          await redisClient.set(prefsKey, JSON.stringify(parsed.data.wakePreferences));
        }
      } catch (err) {
        request.log.warn({ err, agentId: id }, 'Failed to sync wake preferences to Redis');
      }
    }

    const [updated] = await db.select().from(agents).where(eq(agents.id, id));
    const skillIds = await listSkillIdsForAgent(db, id);
    const focusFields = await readOneAgentFocus(db, id);
    const [updatedOut] = await withAgentChatAddresses(db, request.userId, [{ ...decorateAgentResponse({ ...updated!, skillIds, ...focusFields }, tickDefaults), ...enrichAgentResponse(updated!) }]);
    return reply.send({ ...updatedOut, ...(childAllowance?.notice ? { childAgentLimitNotice: childAllowance.notice } : {}) });
  });

  // Delete agent. User-only and owner-only. Scope 'subtree' removes the agent and all of its
  // descendants; scope 'agent' lifts the direct children to top level and keeps their bots.
  // Default: 'subtree' when the agent has children, otherwise 'agent'.
  app.delete<{ Params: { id: string }; Querystring: { scope?: string } }>('/agents/:id', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const query = DeleteAgentQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({ error: 'validation_error', details: query.error.issues });
    }
    const ownerId = request.userId;
    const walk = await loadDeletionSubtree(db, ownerId, id);
    if (!walk) {
      return reply.status(404).send({ error: 'not_found' });
    }
    const { root, members } = walk;
    const hasChildren = members.some((member) => member.level === 1);
    const scope: DeletionScope = query.data.scope ?? (hasChildren ? 'subtree' : 'agent');

    // Scope 'agent' keeps its children running, so a non-stopped child still refuses. The agents this delete
    // removes are shut down below instead of refused.
    const memberIds = members.map((member) => member.id);
    const deletedIds = scope === 'subtree' ? memberIds : [id];
    const keptNonStopped = members.filter((member) => !deletedIds.includes(member.id) && member.status !== 'stopped');
    if (keptNonStopped.length > 0) {
      return reply.status(409).send(errorPayload(
        'agent_subtree_not_stopped',
        'Agents this delete keeps must be stopped before deletion',
        undefined,
        { nonStoppedAgents: keptNonStopped.map((member) => ({ id: member.id, status: member.status })) },
      ));
    }

    // Without Redis, or without a removal timeout, the worker's answer cannot be awaited. The rows would be purged
    // unconfirmed, so Delete is refused before any change.
    if (!redisClient || runtimeRemovalTimeoutMs === undefined) {
      return reply.status(503).send(runtimeNotRemovedBody([], [], deletedIds));
    }
    // Refused before any change. Start, Edit, Update and a second Delete see the flag until it is settled below.
    const claim = await beginTeardown(db, deletedIds, ownerId);
    if (claim.kind === 'not_found') {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (claim.kind === 'in_progress') {
      return reply.status(409).send(errorPayload('agent.teardown_in_progress', TEARDOWN_IN_PROGRESS_MESSAGE));
    }
    const teardownClaimedAt = claim.claimedAt;
    // Set once a reconciliation commits a profile clear. From then on a refusal keeps the claim failed.
    let profilesCleared = false;
    const teardown = async (): Promise<DeleteOutcome> => {
      // An in-flight update holds the agent's runtime. The gate runs after the claim: requestAgentUpdate checks the flag
      // under the agent's row lock, so an update created before the claim is found here and a later one is refused.
      for (const member of members) {
        const updateId = await findActiveUpdateId(db, member.id);
        if (updateId) {
          return { status: 409, body: errorPayload(
            'agent.update_in_progress',
            'An update is in progress for an agent in this subtree',
            { updateId },
          ) };
        }
      }
      const shutdownIds: string[] = [];

      // 1. Bots over the boundary, per agent, deepest first. Any failure returns 503 with the
      //    step reached and removes no platform rows. A retry re-lists bots and resumes.
      const teardownOrder = scope === 'subtree' ? [...members].sort((a, b) => b.level - a.level) : [root];
      const priorConnections = new Map<string, ProfileConnections>();
      let botsRemoved = 0;
      let agentsTornDown = 0;
      // A delete that fails after the first bot teardown is audited with the step reached. Counts only.
      const refuseDelete = async (status: number, body: ReturnType<typeof errorPayload>, step: string): Promise<DeleteOutcome> => {
        if (agentsTornDown > 0 || botsRemoved > 0) {
          await recordAgentAuditEvent(db, {
            userId: ownerId,
            actorType: 'user',
            actorId: ownerId,
            action: 'agent.delete_failed',
            targetId: id,
            detail: { scope, step, botCount: botsRemoved },
          });
        }
        return { status, body };
      };
      // Membership, the stopped state of kept agents, and the trading connections of every agent reconciled so far are
      // checked inside each reconciliation's commit, before that reconciliation is finalised. A refusal there rolls the
      // profile change back. Deleted agents may still run at this point, and each is shut down after the checks.
      // The same check runs in the purge transaction, after Shutdown, where deleted agents must also read stopped.
      const assertSubtreeUnchanged = async (reader: Database | DatabaseTransaction, afterShutdown: boolean): Promise<DeletionAgent[]> => {
        const current = await loadDeletionSubtree(reader, ownerId, id);
        // After Shutdown every member must read stopped. Before it, only the agents that are kept must.
        const mustBeStopped = (member: DeletionAgent) => afterShutdown || !deletedIds.includes(member.id);
        if (
          !current
          || current.members.length !== members.length
          || current.members.some((member) => !memberIds.includes(member.id) || (mustBeStopped(member) && member.status !== 'stopped'))
        ) {
          throw new DeletionRevalidationError('revalidate_subtree', id);
        }
        for (const [agentId, prior] of priorConnections) {
          const currentConnections = await loadActiveTradingProfileConnections(reader, agentId);
          if (JSON.stringify(currentConnections) !== JSON.stringify(prior)) {
            throw new DeletionRevalidationError('revalidate_connections', agentId);
          }
        }
        return current.members;
      };
      for (const target of teardownOrder) {
        const torn = await tearDownAgentBots(ownerId, target.id);
        botsRemoved += torn.botsRemoved;
        if (!torn.ok) {
          return await refuseDelete(torn.status, torn.body, torn.step);
        }
        agentsTornDown += 1;

        // Reconcile each deleted agent's trading profiles before any Shutdown. executeStaged commits one local
        // transaction per call, so the platform rows are removed afterwards in one transaction.
        const prior = await loadActiveTradingProfileConnections(db, target.id);
        priorConnections.set(target.id, prior);
        try {
          await stagedProfileReconciliationSaga.executeStaged({
            ownerId,
            actorId: target.id,
            localMutationId: crypto.randomUUID(),
            preparePlannerInput: profileDeletionInput(ownerId, target.id, prior),
            commitLocal: async (tx, markLocalCommitted) => {
              await assertSubtreeUnchanged(tx, false);
              await markLocalCommitted();
            },
          });
          profilesCleared = true;
        } catch (err) {
          if (err instanceof DeletionRevalidationError) {
            return await refuseDelete(boundaryUnconfiguredError.status, revalidationFailedBody(err, shutdownIds), err.step);
          }
          request.log.warn({ err, agentId: target.id }, 'agent delete: profile reconciliation failed');
          return await refuseDelete(boundaryUnconfiguredError.status, errorPayload(
            boundaryUnconfiguredError.code,
            'Trading service is unavailable — the agent could not be deleted.',
            undefined,
            { step: 'profile_reconciliation', agentId: target.id },
          ), 'profile_reconciliation');
        }
      }

      // Shut down each deleted agent after every check above. Shutdown returns wasRunning=false for an agent already
      // stopped, which is not listed. Shutdown can still refuse, for example when an update starts in the meantime.
      // The agents shut down before that are listed, and a retry skips them, since they are stopped.
      for (const member of members) {
        if (!deletedIds.includes(member.id)) continue;
        const shutdown = await shutdownAgent(db, member.id, ownerId, tradertonReadClient, tradertonReadTimeoutMs);
        if (!shutdown.ok) {
          const { error } = shutdown;
          const params = error.code === 'agent.update_in_progress' ? { updateId: error.updateId } : undefined;
          return { status: shutdownFailureStatus(error.code), body: errorPayload(error.code, error.message, params, { shutdown: shutdownIds }) };
        }
        if (shutdown.data.wasRunning) shutdownIds.push(member.id);
      }

      // Delete waits for the worker to confirm every deleted agent's runtime is removed before any row is purged.
      // A timeout or a worker failure returns 503 and keeps the rows. A retry waits again for a new answer.
      const { failed, unconfirmed } = await awaitRuntimeRemoval(redisClient, app.log, deletedIds, runtimeRemovalTimeoutMs);
      if (failed.length > 0 || unconfirmed.length > 0) {
        return await refuseDelete(503, runtimeNotRemovedBody(shutdownIds, failed, unconfirmed), 'runtime_removal');
      }

      // 2. Platform rows, in one transaction. The re-check after Shutdown covers membership and stopped state only.
      //    A concurrent change in this window can still refuse here. The agents are then already shut down and listed.
      const auditDeletion = (tx: DatabaseTransaction): Promise<void> => recordAgentAuditEvent(tx, {
        userId: ownerId,
        actorType: 'user',
        actorId: ownerId,
        action: 'agent.deleted',
        targetId: id,
        detail: { scope, agentCount: deletedIds.length, botCount: botsRemoved },
      });
      try {
        await db.transaction(async (tx) => {
          const current = await assertSubtreeUnchanged(tx, true);
          // Re-parent before the delete: the parent FK is ON DELETE NO ACTION. Only a lone-agent delete keeps children.
          if (scope === 'agent') await detachChildrenOfDeletedAgent(tx, current, id);
          await purgeAgentRows(tx, deletedIds);
          await auditDeletion(tx);
        });
      } catch (error) {
        if (error instanceof DeletionRevalidationError) {
          return await refuseDelete(boundaryUnconfiguredError.status, revalidationFailedBody(error, shutdownIds), error.step);
        }
        throw error;
      }

      // A lone agent keeps the original empty 204. Any delete that touched children returns counts.
      if (members.length === 1) {
        return { status: 204 };
      }
      return { status: 200, body: { scope, agentCount: deletedIds.length, botCount: botsRemoved } };
    };
    const outcome = await settleTeardownAttempt(db, request.log, deletedIds, teardownClaimedAt, () => profilesCleared, teardown);
    return reply.status(outcome.status).send(outcome.body);
  });

  // Counts for the delete confirmation dialog. Same owner and user-only guards as DELETE.
  app.get<{ Params: { id: string } }>('/agents/:id/delete-preview', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const walk = await loadDeletionSubtree(db, request.userId, id);
    if (!walk) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (!tradertonReadClient) {
      return reply.status(boundaryUnconfiguredError.status).send(errorPayload(
        boundaryUnconfiguredError.code,
        'Trading service is unavailable — the agent could not be deleted.',
        undefined,
        { step: 'boundary_unconfigured' },
      ));
    }
    const listed = await loadAgentEvidence<OwnerBotRow>(
      userBoundary(request.userId),
      'list_owner_bots',
      {},
      'bots',
      (r) => r as OwnerBotRow,
    );
    if (!listed.ok) {
      return reply.status(listed.error.status).send(errorPayload(listed.error.code, listed.error.message));
    }
    const ownerBots = listed.rows;
    const countBots = (agentIds: string[]): number =>
      ownerBots.filter((bot) => bot.creatorType === 'agent' && bot.creatorId != null && agentIds.includes(bot.creatorId)).length;

    const { root, members } = walk;
    // Counts for one scope. A deleted agent that is not stopped is shut down first. A kept agent that is not stopped
    // refuses the delete, so the dialog must block it.
    const summarize = (deleted: DeletionAgent[], kept: DeletionAgent[]) => ({
      agentCount: deleted.length,
      botCount: countBots(deleted.map((member) => member.id)),
      shutdownAgents: deleted.filter((member) => member.status !== 'stopped').map((member) => ({ id: member.id, status: member.status })),
      blockingAgents: kept.filter((member) => member.status !== 'stopped').map((member) => ({ id: member.id, status: member.status })),
    });
    const agentOnly = summarize([root], members.filter((member) => member.id !== id));
    const subtreeOnly = members.some((member) => member.level === 1) ? summarize(members, []) : null;
    const defaults = subtreeOnly ?? agentOnly;
    return reply.send({
      availableScopes: subtreeOnly ? ['subtree', 'agent'] : ['agent'],
      defaultScope: subtreeOnly ? 'subtree' : 'agent',
      agentCount: defaults.agentCount,
      botCount: defaults.botCount,
      scopes: subtreeOnly ? { subtree: subtreeOnly, agent: agentOnly } : { agent: agentOnly },
    });
  });

  // --- Lifecycle ---

  // Pause agent. A creator agent key may pause its direct children; pauseState records who asked.
  app.post<{ Params: { id: string } }>('/agents/:id/pause', {
    config: { agentAccess: 'creator' },
    preHandler: requireDirectChildOfActingAgent(db),
  }, async (request, reply) => {
    const { id } = request.params;
    const parsed = PauseAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    const requestedBy = request.actingAgentId ? `agent:${request.actingAgentId}` : 'user';
    const result = await pauseAgent(db, id, request.userId, parsed.data?.reason, requestedBy);
    if (!result.ok) {
      if (result.error.code === 'agent.not_found') {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (result.error.code === 'agent.update_in_progress') {
        return reply.status(409).send(errorPayload('agent.update_in_progress', result.error.message, { updateId: result.error.updateId }));
      }
      return reply.status(500).send({ error: result.error.code, message: result.error.message });
    }

    // Creator actions only. User pause and stop stay unaudited in this step.
    if (request.actingAgentId) {
      await recordAgentAuditEvent(db, {
        userId: request.userId,
        actorType: 'agent',
        actorId: request.actingAgentId,
        action: 'agent.creator_paused_child',
        targetId: id,
      });
    }

    return reply.send({ status: result.data.status });
  });

  // Set how many child agents this agent may create (001-agent-creating-agents §3, §6). User-only.
  // Lowering below the current child count keeps existing children, so the count is not read here.
  app.put<{ Params: { id: string } }>('/agents/:id/child-limit', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const parsed = SetChildAgentLimitSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    // Without a plan config there is no ceiling to grant against, so fail closed at 0.
    const ceiling = plansConfig
      ? resolveChildAgentLimitCeiling(resolvePlanLimitEntitlements(plansConfig, request.userPlanId || 'free', request.isAdmin))
      : 0;
    if (parsed.data.childAgentLimit > ceiling) {
      return reply.status(400).send(errorPayload(
        'agent.child_limit.exceeds_ceiling',
        `childAgentLimit (${parsed.data.childAgentLimit}) exceeds your plan ceiling of ${ceiling}.`,
        { ceiling, requested: parsed.data.childAgentLimit },
      ));
    }

    // Ownership is part of the single UPDATE, so another user's agent matches no row and returns 404.
    // The audit row shares the transaction: no row updated means no event.
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(agents)
        .set({ childAgentLimit: parsed.data.childAgentLimit, updatedAt: new Date() })
        .where(and(eq(agents.id, id), eq(agents.userId, request.userId)))
        .returning({ childAgentLimit: agents.childAgentLimit });
      if (row) {
        await recordAgentAuditEvent(tx, {
          userId: request.userId,
          actorType: 'user',
          actorId: request.userId,
          action: 'agent.child_limit_set',
          targetId: id,
          detail: { childAgentLimit: row.childAgentLimit },
        });
      }
      return row;
    });
    if (!updated) {
      return reply.status(404).send({ error: 'not_found' });
    }

    return reply.send({ childAgentLimit: updated.childAgentLimit });
  });

  // Set whether this agent may give children skills / connections it does not hold (agent-child-grant-scope §6).
  // User-only, so an agent cannot widen its own reach. Same shape as child-limit: owner-scoped UPDATE, audit in the same transaction.
  app.put<{ Params: { id: string } }>('/agents/:id/child-grant-scope', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const parsed = SetChildGrantScopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(agents)
        .set({
          grantAnySkillToChildren: parsed.data.grantAnySkillToChildren,
          grantAnyConnectionToChildren: parsed.data.grantAnyConnectionToChildren,
          updatedAt: new Date(),
        })
        .where(and(eq(agents.id, id), eq(agents.userId, request.userId)))
        .returning({
          grantAnySkillToChildren: agents.grantAnySkillToChildren,
          grantAnyConnectionToChildren: agents.grantAnyConnectionToChildren,
        });
      if (row) {
        await recordAgentAuditEvent(tx, {
          userId: request.userId,
          actorType: 'user',
          actorId: request.userId,
          action: 'agent.child_grant_scope_set',
          targetId: id,
          detail: { ...row },
        });
      }
      return row;
    });
    if (!updated) {
      return reply.status(404).send({ error: 'not_found' });
    }

    return reply.send(updated);
  });

  // Resume agent
  app.post<{ Params: { id: string } }>('/agents/:id/resume', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const parsed = ResumeAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    const result = await resumeAgent(db, id, request.userId, agentUpdateTarget, { skipPendingEdits: parsed.data?.skipPendingEdits === true });
    if (!result.ok) {
      if (result.error.code === 'agent.not_found') {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (result.error.code === 'agent.invalid_status') {
        return reply.status(409).send(errorPayload('not_paused', 'Agent is not paused', { status: result.error.currentStatus }));
      }
      if (result.error.code === 'agent.update_in_progress') {
        return reply.status(409).send(errorPayload('agent.update_in_progress', result.error.message, { updateId: result.error.updateId }));
      }
      // The apply-edits refusals (no target, not available, not running, teardown) use the update route's mapping.
      if (result.error.code.startsWith('agent.update_') || result.error.code === 'agent.teardown_in_progress') {
        return sendAgentUpdateError(reply, result.error);
      }
      return reply.status(500).send({ error: result.error.code, message: result.error.message });
    }

    if (result.data.kind === 'applying_edits') {
      return reply.status(202).send({ status: 'applying_edits', updateId: result.data.updateId });
    }
    return reply.send({ status: result.data.status });
  });

  // Start agent (stopped → starting) — records the request durably.
  app.post<{ Params: { id: string } }>('/agents/:id/start', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;

    const result = await startAgent(db, id, request.userId, tradertonReadClient, tradertonReadTimeoutMs, operatorModelDefaults);
    if (!result.ok) {
      if (result.error.code === 'agent.not_found') {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (result.error.code === 'agent.invalid_status') {
        return reply.status(409).send(errorPayload('not_stopped', 'Agent is not stopped', { status: result.error.currentStatus }));
      }
      if (result.error.code === 'agent.update_in_progress') {
        return reply.status(409).send(errorPayload('agent.update_in_progress', result.error.message, { updateId: result.error.updateId }));
      }
      if (result.error.code === 'agent.teardown_in_progress') {
        return reply.status(409).send(errorPayload('agent.teardown_in_progress', result.error.message));
      }
      if (result.error.code === 'agent.model_selection_incomplete') {
        return reply.status(422).send(errorPayload(
          'config.model_selection_incomplete',
          'Agent cannot start — set provider, lightModel, and heavyModel in agent config or user AI settings',
        ));
      }
      if (result.error.code === 'agent.not_owned') {
        return reply.status(403).send({ error: 'not_owned' });
      }
      if (result.error.code === 'agent.skill_portability') {
        return reply.status(422).send(errorPayload(
          'blueprint.skill_portability',
          result.error.message,
        ));
      }
      return reply.status(500).send({ error: result.error.code, message: result.error.message });
    }

    return reply.status(202).send({ status: result.data.status, sessionId: result.data.sessionId });
  });

  // --- Views ---

  // Get agent activity (recent messages)
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/agents/:id/activity', async (request, reply) => {
    const { id } = request.params;
    const limit = parseInt(request.query.limit ?? '50', 10);

    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const messages = await db.select().from(agentMessages)
      .where(eq(agentMessages.agentId, id))
      .orderBy(desc(agentMessages.createdAt))
      .limit(limit);

    return reply.send(messages);
  });

  // Get agent artifacts
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/agents/:id/artifacts', async (request, reply) => {
    const { id } = request.params;
    const limit = parseInt(request.query.limit ?? '50', 10);

    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const artifacts = await db.select().from(agentArtifacts)
      .where(eq(agentArtifacts.agentId, id))
      .orderBy(desc(agentArtifacts.createdAt))
      .limit(limit);

    return reply.send(artifacts);
  });

  // Get single artifact with full detail (including location ref for content retrieval)
  app.get<{ Params: { id: string; artifactId: string } }>('/agents/:id/artifacts/:artifactId', async (request, reply) => {
    const { id, artifactId } = request.params;

    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) return reply.status(404).send({ error: 'not_found' });

    const [artifact] = await db.select().from(agentArtifacts)
      .where(and(eq(agentArtifacts.id, artifactId), eq(agentArtifacts.agentId, id)));

    if (!artifact) return reply.status(404).send({ error: 'not_found' });

    return reply.send(artifact);
  });

  // Download agent artifact content (serves inline body or proxies from location.url)
  app.get<{ Params: { id: string; artifactId: string } }>('/agents/:id/artifacts/:artifactId/download', async (request, reply) => {
    const { id, artifactId } = request.params;

    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) return reply.status(404).send({ error: 'not_found' });

    const [artifact] = await db.select().from(agentArtifacts)
      .where(and(eq(agentArtifacts.id, artifactId), eq(agentArtifacts.agentId, id)));

    if (!artifact) return reply.status(404).send({ error: 'not_found' });

    const filename = `${artifact.artifactType}-${artifact.id.slice(0, 8)}`;

    // Serve inline body if present
    if (artifact.location?.body) {
      const bodyBuffer = Buffer.from(artifact.location.body, 'utf-8');
      void reply.header('Content-Type', artifact.contentType);
      void reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      void reply.header('Content-Length', bodyBuffer.byteLength);
      return reply.send(bodyBuffer);
    }

    // Proxy from location.url if present
    const locationUrl = artifact.location?.url;
    if (!locationUrl) {
      return reply.status(404).send({ error: 'no_downloadable_content', message: 'This artifact has no downloadable content.' });
    }

    try {
      const response = await fetch(locationUrl);
      if (!response.ok) {
        request.log.warn({ status: response.status, locationUrl }, 'Failed to fetch artifact content from location');
        return reply.status(502).send({ error: 'fetch_failed', message: 'Failed to retrieve artifact content from storage.' });
      }

      const contentBuffer = await response.arrayBuffer();

      void reply.header('Content-Type', artifact.contentType);
      void reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      void reply.header('Content-Length', contentBuffer.byteLength);
      return reply.send(Buffer.from(contentBuffer));
    } catch (err) {
      request.log.error({ err, locationUrl }, 'Error fetching artifact content');
      return reply.status(502).send({ error: 'fetch_failed', message: 'Failed to retrieve artifact content from storage.' });
    }
  });

  // Get agent sessions history
  app.get<{ Params: { id: string } }>('/agents/:id/sessions', async (request, reply) => {
    const { id } = request.params;

    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const sessions = await db.select(agentRuntimeSessionReadColumns).from(agentRuntimeSessions)
      .where(eq(agentRuntimeSessions.agentId, id))
      .orderBy(agentRuntimeSessions.startedAt);

    return reply.send(sessions.map((row) => toPublicRuntimeSession(row, startupProgressGate)));
  });

  // Get recent decisions initiated by this agent directly or through its bots.
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/agents/:id/decisions', {
    config: { agentAccess: 'creator' },
    preHandler: requireDirectChildOfActingAgent(db),
  }, async (request, reply) => {
    const { id } = request.params;
    const limit = Math.min(parseInt(request.query.limit ?? '20', 10), 100);

    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) return reply.status(404).send({ error: 'not_found' });

    // The decisions read is core to this endpoint — without a boundary client
    // there is nothing to return, so degrade to 503.
    if (!tradertonReadClient) {
      return reply.status(boundaryUnconfiguredError.status).send(
        errorPayload(boundaryUnconfiguredError.code, boundaryUnconfiguredError.message),
      );
    }

    // `get_agent_decisions` folds the agent's own bots and derives per-row
    // `status` over the boundary — replacing the old local bots-scoping +
    // decisions read + execution_plans status subquery.
    const boundary = agentBoundary(request.userId, id);
    const loaded = await loadAgentEvidence<AgentDecisionRow>(
      boundary,
      'get_agent_decisions',
      { limit },
      'decisions',
      (r) => r as AgentDecisionRow,
    );
    if (!loaded.ok) {
      return reply.status(loaded.error.status).send(errorPayload(loaded.error.code, loaded.error.message));
    }

    const agentDecisions = loaded.rows.map((d) => ({
      id: d.id,
      venueAccountId: d.venueAccountId ?? null,
      instrumentId: d.instrumentId ?? null,
      intent: d.intent ?? null,
      targetSize: d.targetSize ?? null,
      limitPrice: d.limitPrice ?? null,
      contextHash: d.contextHash ?? null,
      actorType: d.actorType ?? null,
      actorId: d.actorId ?? null,
      metadata: d.metadata ?? null,
      createdAt: d.createdAt,
      status: d.status ?? null,
    }));

    return reply.send(agentDecisions);
  });

  // Shut down agent (active/paused/starting → stopped). Destructive: removes the container and clears the workspace.
  // Kept on the /stop path because the creator route shares it. The user-facing Stop will reuse this path.
  // The worker's health monitor cleans up any in-memory runtime handles on the next check cycle.
  app.post<{ Params: { id: string } }>('/agents/:id/stop', {
    config: { agentAccess: 'creator' },
    preHandler: requireDirectChildOfActingAgent(db),
  }, async (request, reply) => {
    const { id } = request.params;

    const result = await shutdownAgent(db, id, request.userId, tradertonReadClient, tradertonReadTimeoutMs);
    if (!result.ok) {
      if (result.error.code === 'agent.not_found') {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (result.error.code === 'agent.update_in_progress') {
        return reply.status(409).send(errorPayload('agent.update_in_progress', result.error.message, { updateId: result.error.updateId }));
      }
      return reply.status(500).send({ error: result.error.code, message: result.error.message });
    }

    // Creator actions only. User pause and stop stay unaudited in this step.
    if (request.actingAgentId) {
      await recordAgentAuditEvent(db, {
        userId: request.userId,
        actorType: 'agent',
        actorId: request.actingAgentId,
        action: 'agent.creator_stopped_child',
        targetId: id,
      });
    }

    return reply.send({ status: result.data.status });
  });

  // Status of an agent a creator agent may read (direct children only). Selects an explicit column
  // list so the prompt, config, skills and API key hash never leave the server.
  app.get<{ Params: { id: string } }>('/agents/:id/status', {
    config: { agentAccess: 'creator' },
    preHandler: requireDirectChildOfActingAgent(db),
  }, async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select({
      id: agents.id,
      name: agents.name,
      status: agents.status,
      depth: agents.depth,
      parentAgentId: agents.parentAgentId,
      childAgentLimit: agents.childAgentLimit,
      lastStartRefusal: agents.lastStartRefusal,
    }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    // Same rule as GET /agents/:id: a stopped or crashed agent has no live session.
    const isTerminalState = agent.status === 'stopped' || agent.status === 'crashed';
    const [session] = isTerminalState ? [] : await db.select({ status: agentRuntimeSessions.status }).from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.agentId, id),
        inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
      ))
      .orderBy(desc(agentRuntimeSessions.startedAt))
      .limit(1);

    return reply.send({ ...agent, runtimeStatus: session?.status ?? null });
  });

  // Read-only image update status. Current image comes from the agent's live runtime session.
  // The latest image is the operator pin (see agentUpdateTarget in index.ts).
  app.get<{ Params: { id: string } }>('/agents/:id/update', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select({ id: agents.id, status: agents.status }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    // Standby sessions are not the current runtime, so they never report a current image.
    const [session] = await db.select({
      imageRef: agentRuntimeSessions.imageRef,
      imageDigest: agentRuntimeSessions.imageDigest,
    }).from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.agentId, id),
        inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
      ))
      .orderBy(desc(agentRuntimeSessions.startedAt))
      .limit(1);

    const currentImageRef = session?.imageRef ?? null;
    const currentImageDigest = session?.imageDigest ?? null;
    const latestImageRef = agentUpdateTarget.latestImageRef;
    // A pinned ref may carry its digest as `@sha256:...`; an unpinned tag has none to compare.
    const latestImageDigest = latestImageRef?.split('@')[1] ?? null;
    const backend = agentUpdateTarget.runtimeBackend === 'docker' || agentUpdateTarget.runtimeBackend === 'nomad'
      ? agentUpdateTarget.runtimeBackend
      : null;
    const updateAvailable = isUpdateAvailable({
      backend,
      current: { ref: currentImageRef, digest: currentImageDigest },
      latest: { ref: latestImageRef, digest: latestImageDigest },
    });
    // Only an active agent with a current session can be updated: the update pauses the agent itself, so a
    // paused one (the user's, or the update's own while it runs) is refused. The reason matches the POST refusal code.
    const updateAllowed = agent.status === 'active' && Boolean(session);
    // The in-flight update, else the latest one, so a reload (or a failure that ended while the page was
    // closed) still shows progress or the outcome. Plan section 6.2.
    const lastUpdate = await new AgentRepository(db).getActiveOrLatestAgentUpdate(id);
    return reply.send({
      currentImageRef,
      currentImageDigest,
      latestImageRef,
      latestImageDigest,
      updateAvailable,
      updateAllowed,
      updateBlockedReason: updateAllowed ? null : 'agent.update_not_running',
      update: lastUpdate ? toAgentUpdateDto(lastUpdate) : null,
    });
  });

  // Start an in-place update. Idempotent: a request while an update is in flight returns that update.
  app.post<{ Params: { id: string } }>('/agents/:id/update', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id } = request.params;
    const result = await requestAgentUpdate(db, id, request.userId, agentUpdateTarget);
    if (!result.ok) return sendAgentUpdateError(reply, result.error);
    return reply.status(result.data.created ? 201 : 200).send({ update: toAgentUpdateDto(result.data.update) });
  });

  app.get<{ Params: { id: string; updateId: string } }>('/agents/:id/update/:updateId', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id, updateId } = request.params;
    const result = await getAgentUpdateForUser(db, id, request.userId, updateId);
    if (!result.ok) return sendAgentUpdateError(reply, result.error);
    return reply.send({ update: toAgentUpdateDto(result.data.update) });
  });

  app.post<{ Params: { id: string; updateId: string } }>('/agents/:id/update/:updateId/cancel', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id, updateId } = request.params;
    const result = await cancelAgentUpdate(db, id, request.userId, updateId);
    if (!result.ok) return sendAgentUpdateError(reply, result.error);
    return reply.send({ update: toAgentUpdateDto(result.data.update) });
  });

  // The agent's own child allowance. An agent key may read only its own agent (requireSelfAgentOrUser);
  // a user reads an agent they own. Counts every direct child, whatever its status.
  app.get<{ Params: { id: string } }>('/agents/:id/child-allowance', {
    config: { agentAccess: 'self' },
    preHandler: requireSelfAgentOrUser,
  }, async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select({
      id: agents.id,
      childAgentLimit: agents.childAgentLimit,
      grantAnySkillToChildren: agents.grantAnySkillToChildren,
      grantAnyConnectionToChildren: agents.grantAnyConnectionToChildren,
    })
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const [countRow] = await db.select({ childCount: sql<number>`count(*)::int` })
      .from(agents)
      .where(eq(agents.parentAgentId, id));
    const childCount = countRow?.childCount ?? 0;
    return reply.send({
      id: agent.id,
      childAgentLimit: agent.childAgentLimit,
      grantAnySkillToChildren: agent.grantAnySkillToChildren,
      grantAnyConnectionToChildren: agent.grantAnyConnectionToChildren,
      childCount,
      remainingChildAllowance: Math.max(0, agent.childAgentLimit - childCount),
    });
  });

  // The owner's active connections, so an agent the user allowed to grant any connection (agent-child-grant-scope §7)
  // can find ids to pass to create_child_agent. Agent keys only, and only for the agent's own row: 403 unless that
  // agent has grantAnyConnectionToChildren. Explicit columns, so no credential reference, provider ref or profile leaves.
  app.get<{ Params: { id: string } }>('/agents/:id/owner-connections', {
    config: { agentAccess: 'self' },
    preHandler: [requireAgentKeyCaller, requireSelfAgentOrUser],
  }, async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select({ grantAnyConnectionToChildren: agents.grantAnyConnectionToChildren })
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (!agent.grantAnyConnectionToChildren) {
      return reply.status(403).send(errorPayload(
        'agent.owner_connections.not_enabled',
        'The user has not allowed this agent to grant any of their connections to children.',
      ));
    }

    const rows = await db.select({
      id: connections.id,
      provider: connections.provider,
      status: connections.status,
      label: connections.label,
    })
      .from(connections)
      .where(and(eq(connections.userId, request.userId), eq(connections.status, 'active')))
      .orderBy(asc(connections.createdAt), asc(connections.id))
      .limit(OWNER_CONNECTIONS_LIST_LIMIT);
    return reply.send({ connections: rows });
  });

  // The agent's direct children, so it can learn their IDs. One query: each child's own child count is a
  // correlated subquery, so the cost does not grow with the number of children. Zero children is a valid answer.
  app.get<{ Params: { id: string } }>('/agents/:id/children', {
    config: { agentAccess: 'self' },
    preHandler: requireSelfAgentOrUser,
  }, async (request, reply) => {
    const { id } = request.params;
    const ownedChildCounts = db.select({
      parentAgentId: agents.parentAgentId,
      childCount: sql<number>`count(*)::int`.as('child_count'),
    })
      .from(agents)
      .where(eq(agents.userId, request.userId))
      .groupBy(agents.parentAgentId)
      .as('owned_child_counts');
    const children = await db.select({
      id: agents.id,
      name: agents.name,
      status: agents.status,
      depth: agents.depth,
      childCount: sql<number>`coalesce(${ownedChildCounts.childCount}, 0)`,
      lastStartRefusal: agents.lastStartRefusal,
    })
      .from(agents)
      .leftJoin(ownedChildCounts, eq(ownedChildCounts.parentAgentId, agents.id))
      .where(and(eq(agents.parentAgentId, id), eq(agents.userId, request.userId)))
      .orderBy(asc(agents.createdAt), asc(agents.id));
    return reply.send({ children });
  });

  // An agent deletes one of its own direct children. Same rules as the user's delete of a lone agent: the
  // child must be stopped, its bots are torn down, and its trading profile is reconciled before the platform
  // rows go. A child that has children of its own is refused, because a creator cannot reach grandchildren;
  // the user deletes that subtree. A running child is shut down first by the same shutdown the creator's stop route uses,
  // unless stopFirst=false, which refuses instead. The child-has-children check runs before any shutdown.
  app.delete<{ Params: { id: string; childId: string }; Querystring: { stopFirst?: string } }>('/agents/:id/children/:childId', {
    config: { agentAccess: 'self' },
    preHandler: [requireAgentKeyCaller, requireSelfAgentOrUser, requireDirectChildOfActingAgent(db, 'childId')],
  }, async (request, reply) => {
    const { id, childId } = request.params;
    const actingAgentId = request.actingAgentId!;
    const ownerId = request.userId;
    const query = DeleteChildQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({ error: 'validation_error', details: query.error.issues });
    }
    const stopFirst = query.data.stopFirst !== 'false';

    const walk = await loadDeletionSubtree(db, ownerId, childId);
    if (!walk) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (walk.members.length > 1) {
      return reply.status(409).send(errorPayload(
        'agent.child.has_children',
        'This child agent has children of its own. Ask the user to delete it.',
        { childCount: walk.members.length - 1 },
      ));
    }
    // Without Redis, or without a removal timeout, the worker's answer cannot be awaited. The row would be purged unconfirmed.
    if (!redisClient || runtimeRemovalTimeoutMs === undefined) {
      return reply.status(503).send(runtimeNotRemovedBody([], [], [childId]));
    }

    // Refused before any change. The claim is settled below before the response is sent: released on success or refusal, kept on a 5xx.
    const claim = await beginTeardown(db, [childId], ownerId);
    if (claim.kind === 'not_found') {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (claim.kind === 'in_progress') {
      return reply.status(409).send(errorPayload('agent.teardown_in_progress', TEARDOWN_IN_PROGRESS_MESSAGE));
    }
    const teardownClaimedAt = claim.claimedAt;
    // Set once the reconciliation commits a profile clear. From then on a refusal keeps the claim failed.
    let profilesCleared = false;
    const teardown = async (): Promise<DeleteOutcome> => {
      // Runs after the claim, so these checks read the child as it is now. An update created before the claim is found
      // here, and one attempted after it is refused by requestAgentUpdate under the same flag.
      const updateId = await findActiveUpdateId(db, childId);
      if (updateId) {
        return { status: 409, body: errorPayload(
          'agent.update_in_progress',
          'An update is in progress for this child agent',
          { updateId },
        ) };
      }
      const current = await loadDeletionSubtree(db, ownerId, childId);
      if (!current) {
        return { status: 404, body: { error: 'not_found' } };
      }
      if (!stopFirst && current.root.status !== 'stopped') {
        return { status: 409, body: errorPayload(
          'agent.child.running',
          'child is running; stop it first or pass stopFirst: true',
          { status: current.root.status },
        ) };
      }

      // Bots are torn down before the child is shut down, so a refused teardown leaves the child running.
      const torn = await tearDownAgentBots(ownerId, childId);
      if (!torn.ok) {
        if (torn.botsRemoved > 0) {
          await recordAgentAuditEvent(db, {
            userId: ownerId,
            actorType: 'agent',
            actorId: actingAgentId,
            action: 'agent.delete_failed',
            targetId: childId,
            detail: { scope: 'agent', step: torn.step, botCount: torn.botsRemoved },
          });
        }
        return { status: torn.status, body: torn.body };
      }

      // Reconciles the child's trading profiles before Shutdown, in the same order as the user's delete.
      const priorConnections = await loadActiveTradingProfileConnections(db, childId);
      // Checked inside the reconciliation commit and in the purge transaction. The child must still be a lone agent with
      // the trading connections reconciled above. After Shutdown it must also read stopped.
      const assertChildUnchanged = async (reader: Database | DatabaseTransaction, afterShutdown: boolean): Promise<void> => {
        const current = await loadDeletionSubtree(reader, ownerId, childId);
        if (!current || current.members.length !== 1 || (afterShutdown && current.root.status !== 'stopped')) {
          throw new DeletionRevalidationError('revalidate_subtree', childId);
        }
        if (JSON.stringify(await loadActiveTradingProfileConnections(reader, childId)) !== JSON.stringify(priorConnections)) {
          throw new DeletionRevalidationError('revalidate_connections', childId);
        }
      };
      try {
        await stagedProfileReconciliationSaga.executeStaged({
          ownerId,
          actorId: childId,
          localMutationId: crypto.randomUUID(),
          preparePlannerInput: profileDeletionInput(ownerId, childId, priorConnections),
          commitLocal: async (tx, markLocalCommitted) => {
            await assertChildUnchanged(tx, false);
            await markLocalCommitted();
          },
        });
        profilesCleared = true;
      } catch (error) {
        if (error instanceof DeletionRevalidationError) {
          return { status: boundaryUnconfiguredError.status, body: revalidationFailedBody(error, []) };
        }
        throw error;
      }

      // Shutdown of a child that is already stopped changes nothing and reports wasRunning=false.
      const shutdown = await shutdownAgent(db, childId, ownerId, tradertonReadClient, tradertonReadTimeoutMs);
      if (!shutdown.ok) {
        const { error } = shutdown;
        const params = error.code === 'agent.update_in_progress' ? { updateId: error.updateId } : undefined;
        return { status: shutdownFailureStatus(error.code), body: errorPayload(error.code, error.message, params) };
      }
      const stopped = shutdown.data.wasRunning;
      if (stopped) {
        // Same audit as the creator's own stop route, so a delete that shut the child down first leaves that trace.
        await recordAgentAuditEvent(db, {
          userId: ownerId,
          actorType: 'agent',
          actorId: actingAgentId,
          action: 'agent.creator_stopped_child',
          targetId: childId,
        });
      }
      const shutdownIds = stopped ? [childId] : [];

      // Same gate as the user's delete: the runtime must be confirmed removed before the child's row is purged.
      const { failed, unconfirmed } = await awaitRuntimeRemoval(redisClient, app.log, [childId], runtimeRemovalTimeoutMs);
      if (failed.length > 0 || unconfirmed.length > 0) {
        return { status: 503, body: runtimeNotRemovedBody(shutdownIds, failed, unconfirmed) };
      }

      try {
        await db.transaction(async (tx) => {
          await assertChildUnchanged(tx, true);
          await purgeAgentRows(tx, [childId]);
          await recordAgentAuditEvent(tx, {
            userId: ownerId,
            actorType: 'agent',
            actorId: actingAgentId,
            action: 'agent.child_deleted',
            targetId: childId,
            detail: { parentAgentId: id, botCount: torn.botsRemoved },
          });
        });
      } catch (error) {
        if (error instanceof DeletionRevalidationError) {
          return { status: boundaryUnconfiguredError.status, body: revalidationFailedBody(error, shutdownIds) };
        }
        throw error;
      }

      return { status: 200, body: { deleted: true, stopped } };
    };
    const outcome = await settleTeardownAttempt(db, request.log, [childId], teardownClaimedAt, () => profilesCleared, teardown);
    return reply.status(outcome.status).send(outcome.body);
  });

  // ─── GET /agents/:id/conversation-turn ────────────────────────────────────
  // Where the agent is with the latest user message and, when given, one connection request.
  app.get<{ Params: { id: string }; Querystring: { connectionRequestId?: string } }>('/agents/:id/conversation-turn', async (request, reply) => {
    const { id } = request.params;
    const connectionRequestId = request.query.connectionRequestId?.trim().slice(0, 200) || null;

    const [agent] = await db.select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) return reply.status(404).send({ error: 'not_found' });

    // The user's newest message in the agent's conversation (web or chat), newest by (created_at, id).
    const [latestUserMessage] = await db.select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, userAgentConversationId(id)), eq(conversationMessages.senderType, 'user')))
      .orderBy(desc(conversationMessages.createdAt), desc(conversationMessages.id))
      .limit(1);

    const events = await db.select({
      type: agentMessages.type,
      payload: agentMessages.payload,
      createdAt: agentMessages.createdAt,
    })
      .from(agentMessages)
      .where(and(eq(agentMessages.agentId, id), inArray(agentMessages.type, [...TURN_EVENT_TYPES])))
      .orderBy(desc(agentMessages.createdAt))
      .limit(CONVERSATION_TURN_EVENT_WINDOW);

    const now = new Date();
    return reply.send({
      message: deriveSubjectTurnState({ subjectId: latestUserMessage?.id ?? null, handledKey: 'userMessageIds', events, now }),
      connection: deriveSubjectTurnState({ subjectId: connectionRequestId, handledKey: 'connectionRequestIds', events, now }),
    });
  });

  // ─── GET /agents/:id/activity-feed ────────────────────────────────────────
  // Canonical agent activity feed — merges protocol messages, runtime sessions,
  // outbound messages, and artifacts into a normalized operator-facing timeline.
  app.get<{ Params: { id: string }; Querystring: { limit?: string; before?: string } }>('/agents/:id/activity-feed', async (request, reply) => {
    const { id } = request.params;
    const limit = Math.min(parseInt(request.query.limit ?? '50', 10), 200);
    const before = request.query.before;

    const [agent] = await db.select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) return reply.status(404).send({ error: 'not_found' });

    // Fetch all data sources in parallel
    const beforeFilter = before ? new Date(before) : undefined;

    const [protocolRows, sessionRows, outboundRows, artifactRows] = await Promise.all([
      db.select().from(agentMessages)
        .where(
          beforeFilter
            ? and(
                eq(agentMessages.agentId, id),
                notInArray(agentMessages.type, [...SUPPRESSED_PROTOCOL_MESSAGE_TYPES]),
                sql`${agentMessages.createdAt} < ${beforeFilter.toISOString()}::timestamptz`,
              )
            : and(
                eq(agentMessages.agentId, id),
                notInArray(agentMessages.type, [...SUPPRESSED_PROTOCOL_MESSAGE_TYPES]),
              ),
        )
        .orderBy(desc(agentMessages.createdAt))
        .limit(limit),
      db.select(agentRuntimeSessionPublicColumns).from(agentRuntimeSessions)
        .where(eq(agentRuntimeSessions.agentId, id))
        .orderBy(desc(agentRuntimeSessions.startedAt))
        .limit(10),
      // User-authored rows are chat messages, not feed entries.
      db.select().from(conversationMessages)
        .where(
          beforeFilter
            ? and(eq(conversationMessages.conversationId, userAgentConversationId(id)), ne(conversationMessages.senderType, 'user'), sql`${conversationMessages.createdAt} < ${beforeFilter.toISOString()}::timestamptz`)
            : and(eq(conversationMessages.conversationId, userAgentConversationId(id)), ne(conversationMessages.senderType, 'user')),
        )
        .orderBy(desc(conversationMessages.createdAt))
        .limit(limit),
      db.select().from(agentArtifacts)
        .where(
          beforeFilter
            ? and(eq(agentArtifacts.agentId, id), sql`${agentArtifacts.createdAt} < ${beforeFilter.toISOString()}::timestamptz`)
            : eq(agentArtifacts.agentId, id),
        )
        .orderBy(desc(agentArtifacts.createdAt))
        .limit(limit),
    ]);

    // Map each data source to normalized entries
    const entries: AgentActivityEntry[] = [];

    for (const row of protocolRows) {
      if (isSuppressedProtocolMessageType(String((row as { type?: unknown }).type ?? ''))) {
        continue;
      }
      entries.push(mapProtocolMessage(row as Parameters<typeof mapProtocolMessage>[0]));
    }

    // Resolve stop reasons from protocol messages (guardrails, session-ended, etc.)
    const sessionStopReasons = resolveSessionStopReasons(
      protocolRows as Parameters<typeof resolveSessionStopReasons>[0],
      sessionRows as Parameters<typeof resolveSessionStopReasons>[1],
    );

    for (const session of sessionRows) {
      const sessionWithReason = {
        ...session,
        stopReason: sessionStopReasons.get(session.id) ?? null,
      } as Parameters<typeof mapRuntimeSession>[0];
      const sessionEntries = mapRuntimeSession(sessionWithReason);
      for (const entry of sessionEntries) {
        if (!beforeFilter || new Date(entry.timestamp) < beforeFilter) {
          entries.push(entry);
        }
      }
    }

    for (const msg of outboundRows) {
      entries.push(mapConversationMessage(id, msg));
    }

    for (const artifact of artifactRows) {
      entries.push(mapArtifact(artifact as Parameters<typeof mapArtifact>[0]));
    }

    // Sort by timestamp descending, then slice to limit
    entries.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    const fetchedOverLimit = entries.length > limit;
    const trimmed = entries.slice(0, limit);

    return reply.send({ entries: trimmed, hasMore: fetchedOverLimit });
  });

  // --- Decision Failures ---

  // GET /agents/:id/decision-failures — query durable failed-decision records
  app.get<{ Params: { id: string }; Querystring: { limit?: string; since?: string } }>('/agents/:id/decision-failures', async (request, reply) => {
    const { id } = request.params;
    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, id), eq(agents.userId, request.userId)));
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 200);
    const sinceFilter = request.query.since ? new Date(request.query.since) : undefined;
    const since = sinceFilter && !isNaN(sinceFilter.getTime()) ? sinceFilter.toISOString() : undefined;

    // The failure read is core to this endpoint — without a boundary client
    // there is nothing to return, so degrade to 503.
    if (!tradertonReadClient) {
      return reply.status(boundaryUnconfiguredError.status).send(
        errorPayload(boundaryUnconfiguredError.code, boundaryUnconfiguredError.message),
      );
    }

    // `get_agent_decision_failures` is agent-actor scoped (actorType='agent').
    const boundary = agentBoundary(request.userId, id);
    const loaded = await loadAgentEvidence<Record<string, unknown>>(
      boundary,
      'get_agent_decision_failures',
      { since, limit },
      'failures',
      (r) => r as Record<string, unknown>,
    );
    if (!loaded.ok) {
      return reply.status(loaded.error.status).send(errorPayload(loaded.error.code, loaded.error.message));
    }

    return reply.send({ agentId: id, failures: loaded.rows });
  });

  // --- Approvals ---

  // GET /agents/:id/approvals?status=pending — list approvals for an agent
  app.get<{ Params: { id: string }; Querystring: { status?: string } }>('/agents/:id/approvals', async (request, reply) => {
    const { id } = request.params;

    // Verify the agent belongs to the requesting user
    const [agent] = await db.select({ id: agents.id, userId: agents.userId })
      .from(agents).where(eq(agents.id, id)).limit(1);
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (agent.userId !== request.userId) {
      return reply.status(403).send({ error: 'forbidden', message: 'Agent does not belong to this user' });
    }

    const statusFilter = request.query.status;
    if (statusFilter === 'pending') {
      const rows = await approvalRepo.findPendingByAgentId(id);
      return reply.send({ approvals: rows });
    }

    // Default: return pending
    const rows = await approvalRepo.findPendingByAgentId(id);
    return reply.send({ approvals: rows });
  });

  // POST /agents/:id/approvals/:approvalId/approve — approve a pending approval
  app.post<{ Params: { id: string; approvalId: string } }>('/agents/:id/approvals/:approvalId/approve', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id: agentId, approvalId } = request.params;

    // Verify the agent belongs to the requesting user
    const [agent] = await db.select({ id: agents.id, userId: agents.userId })
      .from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (agent.userId !== request.userId) {
      return reply.status(403).send({ error: 'forbidden', message: 'Agent does not belong to this user' });
    }

    // Look up the approval
    const approval = await approvalRepo.findById(approvalId);
    if (!approval) {
      return reply.status(404).send({ error: 'not_found', message: 'Approval not found' });
    }
    if (approval.agentId !== agentId) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (approval.userId !== request.userId) {
      return reply.status(403).send({ error: 'forbidden', message: 'Approval does not belong to this user' });
    }
    if (approval.status !== 'pending') {
      return reply.status(409).send({ error: 'already_resolved', status: approval.status, message: `Approval is already ${approval.status}` });
    }
    if (new Date() > new Date(approval.expiresAt)) {
      await approvalRepo.updateExpired([approvalId]);
      return reply.status(410).send({ error: 'expired', message: 'Approval has expired' });
    }

    // Publish to Redis to trigger worker-side execution.
    // The worker will validate execution context before transitioning status
    // to 'approved'. This ensures the approval is only consumed on successful execution.
    if (!redisClient) {
      return reply.status(503).send({
        error: 'service_unavailable',
        message: 'Execution dispatch unavailable. Please try again later.',
      });
    }

    try {
      const message = JSON.stringify({
        userId: request.userId,
        resolutionSource: 'web',
        effectiveAgentId: agentId,
        effectiveBotId: agentId,
      });
      await redisClient.publish(`approval:execute:${approvalId}`, message);
    } catch (err) {
      request.log.error({ err, approvalId }, 'Failed to publish approval execution message');
      const errMsg = err instanceof Error ? err.message : String(err);
      await approvalRepo.recordResolutionAttempt(approvalId, 'redis.publish_failed', errMsg);
      return reply.status(202).send({
        status: 'pending',
        approvalId,
        executionStatus: approval.executionStatus ?? null,
        message: 'Approval submitted but execution could not be dispatched. The approval remains pending and can be retried.',
      });
    }

    return reply.send({
      status: 'pending',
      approvalId,
      executionStatus: approval.executionStatus ?? null,
      message: 'Approval submitted for execution.',
    });
  });

  // POST /agents/:id/approvals/:approvalId/reject — reject a pending approval
  app.post<{ Params: { id: string; approvalId: string } }>('/agents/:id/approvals/:approvalId/reject', { preHandler: requireUserCaller }, async (request, reply) => {
    const { id: agentId, approvalId } = request.params;

    // Verify the agent belongs to the requesting user
    const [agent] = await db.select({ id: agents.id, userId: agents.userId })
      .from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!agent) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (agent.userId !== request.userId) {
      return reply.status(403).send({ error: 'forbidden', message: 'Agent does not belong to this user' });
    }

    // Look up the approval
    const approval = await approvalRepo.findById(approvalId);
    if (!approval) {
      return reply.status(404).send({ error: 'not_found', message: 'Approval not found' });
    }
    if (approval.agentId !== agentId) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (approval.userId !== request.userId) {
      return reply.status(403).send({ error: 'forbidden', message: 'Approval does not belong to this user' });
    }
    if (approval.status !== 'pending') {
      return reply.status(409).send({ error: 'already_resolved', status: approval.status, message: `Approval is already ${approval.status}` });
    }
    if (new Date() > new Date(approval.expiresAt)) {
      await approvalRepo.updateExpired([approvalId]);
      return reply.status(410).send({ error: 'expired', message: 'Approval has expired' });
    }

    // Mark the approval as rejected.
    // Guard against race with expiry sweep: only update if still 'pending'.
    const rejectedRows = await approvalRepo.updateStatus(approvalId, 'rejected', {
      resolvedByUserId: request.userId,
      resolutionSource: 'web',
    });
    if (rejectedRows === 0) {
      return reply.status(409).send({ error: 'already_resolved', message: 'Approval status changed before it could be rejected.' });
    }

    return reply.send({
      status: 'rejected',
      approvalId,
      executionStatus: approval.executionStatus ?? null,
      message: 'Trade proposal rejected.',
    });
  });

  // POST /agents/:id/go-live — clone a test agent as a new live agent
  app.post<{ Params: { id: string }; Body: unknown }>('/agents/:id/go-live', async (request, reply) => {
    const { id } = request.params;

    const parsed = z.object({
      name: AgentNameSchema.optional(),
    }).safeParse(request.body ?? {});

    if (!parsed.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsed.error.issues });
    }

    const result = await cloneAgentAsLive({
      sourceAgentId: id,
      userId: request.userId,
      nameOverride: parsed.data.name,
      db,
      plansConfig,
      userPlanId: request.userPlanId || 'free',
      isAdmin: request.isAdmin,
      llmCatalogDeps,
      operatorModelDefaults,
      profileReconciliationSaga: stagedProfileReconciliationSaga,
    });

    if (!result.ok) {
      return reply.status(result.status).send(
        result.params
          ? errorPayload(result.error, result.message, result.params)
          : { error: result.error, message: result.message },
      );
    }

    const [newAgent] = await db.select().from(agents).where(eq(agents.id, result.agentId));
    const skillIds = await listSkillIdsForAgent(db, result.agentId);
    const [newAgentOut] = await withAgentChatAddresses(db, request.userId, [{ ...decorateAgentResponse({ ...newAgent!, skillIds }, tickDefaults), ...enrichAgentResponse(newAgent!) }]);
    return reply.status(201).send(newAgentOut);
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/agents/:id/blueprints', async (request, reply) => {
    const parsing = z.object({
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      tags: z.array(z.string()).optional(),
    }).safeParse(request.body ?? {});
    if (!parsing.success) {
      return reply.status(400).send({ error: 'validation_error', details: parsing.error.issues });
    }

    // Find agent owned by user
    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, request.params.id), eq(agents.userId, request.userId)))
      .limit(1);
    if (!agent) {
      return reply.status(404).send({ error: 'not_found', message: 'Agent not found' });
    }

    // Project agent to blueprint payload
    const payload = projectAgentToBlueprintPayload(agent);

    // Override name/description/tags from request body if provided
    if (parsing.data.name) payload.name = parsing.data.name;
    if (parsing.data.description) payload.description = parsing.data.description;
    if (parsing.data.tags) payload.tags = parsing.data.tags;

    // Get agent's skill references
    const skillRows = await db.select({
      skillId: agentSkills.skillId,
      skillRevisionId: agentSkills.skillRevisionId,
      focusSource: agentSkills.focusSource,
    }).from(agentSkills)
      .where(eq(agentSkills.agentId, agent.id))
      .orderBy(agentSkills.orderIndex);

    // Only the creator's own choice of focus travels with the blueprint; an agent-set or default focus does not.
    const skillRefs = skillRows.map((s) => ({
      skillId: s.skillId,
      skillRevisionId: s.skillRevisionId,
      focus: s.focusSource === 'creator',
    }));

    const blueprintId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    const now = new Date();

    // Derive facets from payload
    const bpName = payload.name;
    const bpDescription = payload.description;
    const bpTags = payload.tags;
    const bpStrategyType = (payload.strategy?.type as string | undefined) ?? null;
    const bpStyle = payload.style;

    await db.transaction(async (tx) => {
      // Insert blueprint (draft)
      await tx.insert(blueprints).values({
        id: blueprintId,
        authorId: request.userId,
        publicationStatus: 'draft',
        kind: 'agent',
        name: bpName,
        description: bpDescription,
        strategyType: bpStrategyType,
        style: bpStyle,
        tags: bpTags,
        venueType: null,
        currentRevisionId: revisionId,
        createdAt: now,
        updatedAt: now,
      });

      // Insert revision 1
      await tx.insert(blueprintRevisions).values({
        id: revisionId,
        blueprintId,
        version: 1,
        kind: 'agent',
        name: bpName,
        description: bpDescription,
        strategyType: bpStrategyType,
        style: bpStyle,
        tags: bpTags,
        venueType: null,
        payload,
        createdByUserId: request.userId,
        createdAt: now,
      });

      // Insert skill dependencies
      if (skillRefs.length > 0) {
        await tx.insert(blueprintRevisionSkills).values(
          skillRefs.map((s, i) => ({
            blueprintRevisionId: revisionId,
            skillId: s.skillId,
            skillRevisionId: s.skillRevisionId,
            orderIndex: i,
            isFocus: s.focus,
          })),
        );
      }
    });

    const [bp] = await db.select().from(blueprints).where(eq(blueprints.id, blueprintId)).limit(1);
    const [rev] = await db.select().from(blueprintRevisions).where(eq(blueprintRevisions.id, revisionId)).limit(1);
    if (!bp || !rev) {
      return reply.status(500).send({ error: 'internal_error', message: 'Failed to create blueprint' });
    }
    const detail = await buildBlueprintDetail(db, bp, rev);
    return reply.status(201).send(detail);
  });
}
