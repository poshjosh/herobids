import crypto from 'node:crypto';
import { eq, and, or, desc, inArray, notInArray, asc, ne, isNull, isNotNull, gt, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from './index.js';
import type { DatabaseTransaction } from './trading-profile-reconciliation-outbox-repository.js';
import type { AgentUpdateState } from './schema/agent-updates.js';
import {
  agentArtifacts,
  agentMessages,
  agentRuntimeSessions,
  agentSkills,
  agentUpdates,
  agents,
  blueprintRevisionSkills,
  blueprintRevisions,
  blueprints,
  chatAddresses,
  chatSuppressions,
  conversationMessages,
  conversationParticipants,
  conversations,
  skills,
  skillUsageEvents,
  users,
  type AgentStartRefusal,
  type AgentStartedConfigSnapshot,
} from './schema/index.js';
import { resolveRuntimeCapabilityDescriptor } from './agent-runtime-descriptor.js';
import { normalizePersistedAiModelConfig, type AgentBlueprintRevisionPayload, type PersistedAiModelConfig, type UnifiedAgentConfig, type ProvidersYaml, TechnicalConfigSchema, IntelligenceConfigSchema, type ChatAddress, type ChatAddressValue, type ChatProvider, isUserAgentChannel, type StartupDeadlineReason } from '@herobids/domain';

// --- Helpers ---

/** Safety cap on candidate messages for a reply; the address predicate is applied in SQL, before the cap. */
const REPLY_CANDIDATE_LIMIT = 20;

/**
 * 004: Canonical location for stamping `capabilityMode` (and `hybridMode` for
 * hybrid agents) on raw unifiedConfig JSONB blobs read from the database.
 * The SQL migration (0040_stamp_capability_mode) handles this at rest, but
 * this guards in-flight reads before the migration runs or if it was skipped.
 *
 * This is also the authoritative default for `hybridMode: 'mixed'` — because
 * the Zod schema cannot express `.default('mixed')` without breaking
 * intelligence agents (`.default()` runs before `.superRefine()`, which
 * discriminates between hybrid and intelligence shapes).
 *
 * - Agents with `technical` config → `capabilityMode: 'hybrid'`, `hybridMode: 'mixed'`
 * - Agents without `technical` config → `capabilityMode: 'intelligence'`
 * - Idempotent when `capabilityMode` is present:
 *   - intelligence agents → returned unchanged
 *   - hybrid agents → still stamps `hybridMode: 'mixed'` if missing
 */
function applyCapabilityModeMigrationDefaults(raw: Record<string, unknown>): Record<string, unknown> {
  if ('capabilityMode' in raw) {
    // Still need to stamp hybridMode for hybrid agents missing it
    if (raw.capabilityMode === 'hybrid' && !('hybridMode' in raw)) {
      return { ...raw, hybridMode: 'mixed' };
    }
    return raw;
  }
  const config = { ...raw };
  if ('technical' in config && config.technical != null) {
    config.capabilityMode = 'hybrid';
    config.hybridMode = 'mixed';
  } else {
    config.capabilityMode = 'intelligence';
  }
  return config;
}

/**
 * Apply Zod schema defaults to technical and intelligence config blocks
 * at the DB read boundary. Without this, fields like scanBatchSize,
 * scanIntervalMs, candles, signalBias, and autonomousExit return undefined
 * when absent from the stored JSONB, even though they have .default()
 * in TechnicalConfigSchema.
 *
 * - If the technical block exists, parse it through TechnicalConfigSchema
 *   to inject all Zod-level defaults.
 * - If the intelligence block exists, parse it through IntelligenceConfigSchema.
 *   (Currently all fields are .optional(), so no defaults are injected yet,
 *   but this future-proofs the read path.)
 * - On parse failure, leave the block as-is — callers handle invalid config
 *   elsewhere.
 */
function applyConfigDefaults(raw: Record<string, unknown>): Record<string, unknown> {
  const result = { ...raw };
  const capabilityMode = result['capabilityMode'] as string | undefined;

  if (result['technical'] && typeof result['technical'] === 'object') {
    try {
      result['technical'] = TechnicalConfigSchema.parse(result['technical']);
    } catch {
      // Leave as-is on parse failure.
    }
  } else if (capabilityMode === 'hybrid' && !result['technical']) {
    // Hybrid agents need a technical block to operate. If it's missing
    // (e.g. from a pre-fix agent created before defaults were applied at
    // write time), inject an empty object through the schema so the worker
    // gets all Zod defaults (scanBatchSize, autonomousExit, etc.).
    // Filters will be populated separately by the worker from connections.
    try {
      result['technical'] = TechnicalConfigSchema.parse({});
    } catch {
      // TechnicalConfigSchema requires filters.venue/venueType — if missing,
      // the worker's Fix 2 guard handles it gracefully.
    }
  }

  if (result['intelligence'] && typeof result['intelligence'] === 'object') {
    try {
      result['intelligence'] = IntelligenceConfigSchema.parse(result['intelligence']);
    } catch {
      // Leave as-is on parse failure.
    }
  }

  return result;
}

// --- Agent ---

/** One system skill pin moved from one revision to another. */
export interface SkillPinMove {
  skillId: string;
  fromRevisionId: string;
  toRevisionId: string;
}

export interface InsertAgent {
  userId: string;
  name: string;
  prompt: string;
  toolPolicy?: Record<string, unknown>;
  modelPolicy?: Record<string, unknown>;
  notificationPolicy?: {
    sendMessage?: {
      email?: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update'; enabledAt?: string };
    };
  } | null;
  maxBots?: number;
  openPositionEscalationToJudgePolicy?: string;
}

export interface UpdateAgent {
  name?: string;
  prompt?: string;
  status?: string;
  pauseState?: { reason: string; requestedBy: string; pausedAt: string } | null;
  toolPolicy?: Record<string, unknown>;
  modelPolicy?: Record<string, unknown>;
  notificationPolicy?: {
    sendMessage?: {
      email?: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update'; enabledAt?: string };
    };
  } | null;
  maxBots?: number;
  openPositionEscalationToJudgePolicy?: string;
  lastStartRefusal?: AgentStartRefusal | null;
}

// agent_instance_links REMOVED — replaced by bots.creatorType/creatorId

// --- Agent Runtime Session ---

export interface InsertAgentRuntimeSession {
  id?: string;
  agentId: string;
  /** `standby` creates a candidate that is not the current session until promoted. */
  status?: 'starting' | 'standby';
  // tradingInstanceId REMOVED — sessions are agent-scoped
}

export interface PromoteStandbySessionInput {
  agentId: string;
  fromSessionId: string;
  toSessionId: string;
  /** Image the candidate runs. Nomad compares versions by this ref. */
  imageRef: string | null;
  /** Docker image ID, or the digest a Nomad ref carries. Null for a Nomad tag pin. */
  imageDigest: string | null;
  runtimeRef: string;
}

export type PromoteStandbySessionResult =
  | { ok: true }
  | { ok: false; reason: 'stale_from_session' | 'candidate_not_standby' };

/** Thrown inside the promotion transaction so both writes roll back together. */
class StandbyPromotionRejectedError extends Error {
  constructor(readonly reason: 'stale_from_session' | 'candidate_not_standby') {
    super(reason);
  }
}

export interface UpdateAgentRuntimeSession {
  status?: string;
  lastHeartbeatAt?: Date;
  cpuPct?: number;
  memoryBytes?: number;
  stoppedAt?: Date;
  apiKeyHash?: string;
  imageRef?: string | null;
  imageDigest?: string | null;
  runtimeRef?: string | null;
}

export interface LaunchableStartingSession {
  id: string;
  agentId: string;
  // tradingInstanceId REMOVED
}

// --- Agent Message ---

export interface InsertAgentMessage {
  messageId: string;
  correlationId: string;
  actorType: string;
  actorId: string;
  agentId: string;    // was tradingInstanceId — primary grouping key
  botId?: string;     // nullable — set when message is bot-scoped
  type: string;
  direction: 'inbound' | 'outbound';
  schemaVersion?: string;
  sequence?: number;
  traceId?: string;
  payload?: Record<string, unknown>;
}

// --- Agent Artifact ---

export interface InsertAgentArtifact {
  agentId: string;
  sessionId: string;
  artifactType: string;
  contentType: string;
  summary: string;
  location?: { bucket?: string; key?: string; url?: string; body?: string } | null;
  metadata?: Record<string, unknown>;
  retentionClass?: string;
  expiresAt?: Date;
}

export interface ChatAddressScope {
  userId: string;
  /** null = user-level default; set = that agent's override */
  agentId: string | null;
}

const PHONE_BASED_PROVIDERS: ReadonlySet<ChatProvider> = new Set<ChatProvider>(['whatsapp', 'sms']);

/**
 * Canonical stored form of an address: trimmed. Phone-based providers also drop formatting
 * characters (spaces, dots, dashes, parentheses) so equal numbers compare equal. Lookups and
 * writes both go through this, so queries compare normalised values only.
 */
export function normalizeChatAddress(provider: ChatProvider, address: string): string {
  const trimmed = address.trim();
  return PHONE_BASED_PROVIDERS.has(provider) ? trimmed.replace(/[\s().-]/g, '') : trimmed;
}

function chatAddressScopeFilter(scope: ChatAddressScope, provider: ChatProvider) {
  return and(
    eq(chatAddresses.userId, scope.userId),
    scope.agentId === null ? isNull(chatAddresses.agentId) : eq(chatAddresses.agentId, scope.agentId),
    eq(chatAddresses.provider, provider),
  );
}

export interface ChatAddressOutput {
  provider: ChatProvider;
  address: string;
  scope: 'user' | 'agent';
  status: string;
}

/**
 * API output for chat addresses, in one query: the user-level rows and the rows of every listed
 * agent. `byAgent` holds each listed agent's own override rows (scope 'agent'); `user` holds the
 * user-level rows (scope 'user'). Rows are limited to userId, so another user's agent id returns
 * nothing.
 */
export async function listChatAddressesForOutput(
  executor: Pick<Database, 'select'>,
  userId: string,
  agentIds: readonly string[],
): Promise<{ user: ChatAddressOutput[]; byAgent: Map<string, ChatAddressOutput[]> }> {
  const rows = await executor.select({
    agentId: chatAddresses.agentId,
    provider: chatAddresses.provider,
    address: chatAddresses.address,
    status: chatAddresses.status,
  })
    .from(chatAddresses)
    .where(and(
      eq(chatAddresses.userId, userId),
      agentIds.length > 0
        ? or(isNull(chatAddresses.agentId), inArray(chatAddresses.agentId, [...agentIds]))
        : isNull(chatAddresses.agentId),
    ))
    .orderBy(asc(chatAddresses.provider));

  const user: ChatAddressOutput[] = [];
  const byAgent = new Map<string, ChatAddressOutput[]>();
  for (const row of rows) {
    const provider = row.provider as ChatProvider;
    if (row.agentId === null) {
      user.push({ provider, address: row.address, scope: 'user', status: row.status });
      continue;
    }
    const list = byAgent.get(row.agentId) ?? [];
    list.push({ provider, address: row.address, scope: 'agent', status: row.status });
    byAgent.set(row.agentId, list);
  }
  return { user, byAgent };
}

/**
 * Writes the chat_addresses row for one scope and provider.
 * - Null or blank address: deletes the active row, so the scope inherits (no row means no address).
 * - Otherwise: upserts the active row. A suppression row is never read or changed here, so saving
 *   a new address never lifts the block on another one.
 */
export async function setChatAddress(
  executor: Pick<Database, 'insert' | 'delete'>,
  scope: ChatAddressScope,
  provider: ChatProvider,
  address: string | null,
): Promise<void> {
  const normalized = address === null ? '' : normalizeChatAddress(provider, address);

  if (!normalized) {
    await executor.delete(chatAddresses)
      .where(and(chatAddressScopeFilter(scope, provider), eq(chatAddresses.status, 'active')));
    return;
  }

  const now = new Date();
  await executor.insert(chatAddresses)
    .values({
      id: crypto.randomUUID(),
      userId: scope.userId,
      agentId: scope.agentId,
      provider,
      address: normalized,
      status: 'active',
      verifiedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [chatAddresses.userId, chatAddresses.agentId, chatAddresses.provider],
      set: { address: normalized, status: 'active', verifiedAt: now, updatedAt: now },
      where: sql`${chatAddresses.address} <> ${normalized} or ${chatAddresses.status} <> 'active'`,
    });
}

/**
 * True when an active chat_addresses row of any scope binds this address to a user other than `userId`.
 * Agent-level rows count, unlike the user-level inbound lookup, so a chat is never shared across accounts.
 */
export async function isChatAddressBoundToOtherUser(
  executor: Pick<Database, 'select'>,
  provider: ChatProvider,
  address: string,
  userId: string,
): Promise<boolean> {
  const rows = await executor.select({ userId: chatAddresses.userId })
    .from(chatAddresses)
    .where(and(
      eq(chatAddresses.provider, provider),
      eq(chatAddresses.address, normalizeChatAddress(provider, address)),
      eq(chatAddresses.status, 'active'),
      ne(chatAddresses.userId, userId),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * Takes the transaction-scoped advisory lock for one chat address, so writers on the same address queue behind each
 * other until the transaction commits or rolls back.
 */
export async function lockChatAddress(
  executor: Pick<Database, 'execute'>,
  provider: ChatProvider,
  address: string,
): Promise<void> {
  const key = `${provider}:${normalizeChatAddress(provider, address)}`;
  await executor.execute(sql`SELECT pg_advisory_xact_lock(75, hashtext(${key}))`);
}

/**
 * Locks the address, then reports whether another user owns it. Run it inside the write transaction: the lock holds
 * until commit, so two users cannot both pass the check for the same address.
 */
export async function isChatAddressClaimedByOtherUser(
  executor: Pick<Database, 'execute' | 'select'>,
  provider: ChatProvider,
  address: string,
  userId: string,
): Promise<boolean> {
  await lockChatAddress(executor, provider, address);
  return isChatAddressBoundToOtherUser(executor, provider, address, userId);
}

/**
 * Lifts the platform-wide suppression for one address. Call it only on an explicit user action that
 * re-consents to the address, such as a valid link token.
 */
export async function clearChatSuppression(
  executor: Pick<Database, 'delete'>,
  provider: ChatProvider,
  address: string,
): Promise<void> {
  await executor.delete(chatSuppressions)
    .where(and(
      eq(chatSuppressions.provider, provider),
      eq(chatSuppressions.address, normalizeChatAddress(provider, address)),
    ));
}

/**
 * Revokes the scope's active address: deletes the row and writes the platform-wide suppression
 * row for that address. Run it in one transaction. Returns the revoked address, or null when the
 * scope had no active row (nothing is written then).
 */
export async function revokeChatAddress(
  executor: Pick<Database, 'insert' | 'delete'>,
  scope: ChatAddressScope,
  provider: ChatProvider,
): Promise<string | null> {
  const removed = await executor.delete(chatAddresses)
    .where(and(chatAddressScopeFilter(scope, provider), eq(chatAddresses.status, 'active')))
    .returning({ address: chatAddresses.address });
  const address = removed[0]?.address;
  if (address === undefined) return null;

  await executor.insert(chatSuppressions)
    .values({ provider, address: normalizeChatAddress(provider, address), status: 'revoked' })
    .onConflictDoUpdate({
      target: [chatSuppressions.provider, chatSuppressions.address],
      set: { status: 'revoked' },
    });
  return address;
}

export { AGENT_UPDATE_STATES, type AgentUpdateState } from './schema/agent-updates.js';
export const AGENT_UPDATE_TERMINAL_STATES: AgentUpdateState[] = ['done', 'failed', 'cancelled', 'update_failed'];
/** Cancel is allowed only in these states, which are all before the promotion commits (Q6). */
export const AGENT_UPDATE_PRE_PROMOTION_STATES: AgentUpdateState[] = ['requested', 'starting_candidate', 'transferring', 'verifying'];

export type AgentUpdateRow = typeof agentUpdates.$inferSelect;

export interface InsertAgentUpdate {
  id: string;
  agentId: string;
  sourceSessionId?: string | null;
  targetImageRef?: string | null;
  meta?: Record<string, unknown> | null;
}

/**
 * The baseline an apply-edits update captures under the agent lock when it is requested (stored in
 * `meta.appliedBaseline`). `completeApplyEditsUpdate` publishes it on `done`, so the blueprint revision and start
 * snapshot match what the promoted container loads and the next resume is a plain resume.
 */
export interface AgentAppliedBaseline {
  userId: string;
  /** Null when the agent had no blueprint at request time; the publish creates one. */
  blueprintId: string | null;
  payload: AgentBlueprintRevisionPayload;
  facets: {
    name: string;
    description: string;
    tags: string[];
    strategyType: string | null;
    style: string | null;
    venueType: string | null;
  };
  /** Ordered skill refs at request time. A revision the system repin moved is replaced with the live one on publish (see publishAppliedBaseline). */
  skillRefs: Array<{ skillId: string; skillRevisionId: string; focus: boolean }>;
  startedConfigSnapshot: AgentStartedConfigSnapshot;
}

function readAppliedBaseline(meta: Record<string, unknown> | null | undefined): AgentAppliedBaseline | null {
  const raw = meta?.['appliedBaseline'];
  if (!raw || typeof raw !== 'object') return null;
  const baseline = raw as Partial<AgentAppliedBaseline>;
  return typeof baseline.userId === 'string' && Array.isArray(baseline.skillRefs) && baseline.payload && baseline.facets && baseline.startedConfigSnapshot
    ? baseline as AgentAppliedBaseline
    : null;
}

/** Pins the system repin moved (`meta.skillPinMoves`). Malformed entries are dropped, so they can never justify a substitution. */
function readSkillPinMoves(meta: Record<string, unknown> | null | undefined): SkillPinMove[] {
  const raw = meta?.['skillPinMoves'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((move: unknown): move is SkillPinMove => {
    const pin = move as Partial<SkillPinMove> | null;
    return typeof pin?.skillId === 'string' && typeof pin.fromRevisionId === 'string' && typeof pin.toRevisionId === 'string';
  });
}

/** `failureReason` of an applied baseline that could not be published. The row ends `update_failed` and the pause stays. */
const BASELINE_UNPUBLISHED_REASON = 'baseline_unpublished';

/** Outcome of completing an apply-edits update. `held` means the row ended `update_failed` and the user pause was kept. */
export type ApplyEditsCompletion =
  | { outcome: 'lost' }
  | { outcome: 'held'; failureReason: typeof BASELINE_UNPUBLISHED_REASON }
  | { outcome: 'done'; lift: 'lifted' | 'not_paused' | 'pause_changed' };

export interface AgentUpdatePatch {
  sourceSessionId?: string | null;
  candidateSessionId?: string | null;
  promotedSessionId?: string | null;
  rollbackSessionId?: string | null;
  targetImageDigest?: string | null;
  failureReason?: string | null;
  transferredBytes?: number | null;
  promotedAt?: Date | null;
  /** Merged into the existing meta jsonb. */
  meta?: Record<string, unknown>;
}

/**
 * Repository for agent-related persistence.
 */
export type AgentPauseState = { reason: string; requestedBy: string; pausedAt: string };

/** True only for a pause the user requested. Guardrail, agent and system pauses are never lifted by an apply-edits resume. */
export function isUserPauseState(pauseState: AgentPauseState | null | undefined): pauseState is AgentPauseState {
  return pauseState != null && pauseState.requestedBy === 'user';
}

export class AgentRepository {
  constructor(
    private readonly db: Database | DatabaseTransaction,
    private readonly providersYaml?: ProvidersYaml,
  ) {}

  async getRuntimeCapabilityDescriptor(agentId: string) {
    return resolveRuntimeCapabilityDescriptor(this.db, agentId);
  }

  // --- Agents ---

  async createAgent(input: InsertAgent): Promise<string> {
    const id = crypto.randomUUID();
    await this.db.insert(agents).values({
      id,
      userId: input.userId,
      name: input.name,
      prompt: input.prompt,
      status: 'stopped',
      toolPolicy: input.toolPolicy ?? null,
      modelPolicy: input.modelPolicy ?? null,
      notificationPolicy: input.notificationPolicy ?? null,
      maxBots: input.maxBots ?? null,
      openPositionEscalationToJudgePolicy: input.openPositionEscalationToJudgePolicy ?? undefined,
    });
    return id;
  }

  async getAgent(id: string) {
    const rows = await this.db.select().from(agents).where(eq(agents.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async getUserAiModelConfig(userId: string): Promise<PersistedAiModelConfig | null> {
    const rows = await this.db.select({ aiModelConfig: users.aiModelConfig })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const raw = rows[0]?.aiModelConfig;
    const provider = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)['provider']
      : undefined;
    const providerConfig = typeof provider === 'string' && this.providersYaml
      ? this.providersYaml.providers[provider]
      : undefined;
    return normalizePersistedAiModelConfig(raw, providerConfig);
  }

  /** One user's agents as id, name and status, in one query (no JSONB columns). Used to resolve a peer message's recipient. */
  async listAgentSummaries(userId: string): Promise<Array<{ id: string; name: string; status: string }>> {
    return this.db.select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(eq(agents.userId, userId))
      .orderBy(agents.name, agents.id);
  }

  /** The owner's peer-messaging stop switch (DEC-43). A user that does not exist reads as paused (fail closed). */
  async isPeerMessagingPaused(userId: string): Promise<boolean> {
    const rows = await this.db.select({ paused: users.peerMessagingPaused })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return rows[0]?.paused ?? true;
  }

  async getAgentsByUser(userId: string) {
    return this.db.select().from(agents).where(eq(agents.userId, userId)).orderBy(desc(agents.createdAt));
  }

  async updateAgent(id: string, update: UpdateAgent): Promise<void> {
    await this.db.update(agents).set({
      ...update,
      updatedAt: new Date(),
    }).where(eq(agents.id, id));
  }

  /** Narrow status read (no JSONB config). Returns null when the agent row is missing. */
  async getAgentStatus(id: string): Promise<string | null> {
    const rows = await this.db.select({ status: agents.status }).from(agents).where(eq(agents.id, id)).limit(1);
    return rows[0]?.status ?? null;
  }

  /**
   * Atomically mark an agent `active` unless it is `paused`. A pause that lands
   * concurrently is never overwritten because the guard is part of the UPDATE.
   * Returns the resulting status (`'active'`, `'paused'`), or null when the row is missing.
   */
  async activateAgentUnlessPaused(id: string): Promise<string | null> {
    const updated = await this.db.update(agents).set({
      status: 'active',
      updatedAt: new Date(),
    }).where(and(eq(agents.id, id), ne(agents.status, 'paused')))
      .returning({ status: agents.status });
    if (updated.length > 0) return 'active';
    return this.getAgentStatus(id);
  }

  /**
   * Compare-and-set pause for a software update: moves an `active` agent to `paused` with the
   * `software_update` pause record. Returns false (nothing changed) when the agent is not `active`,
   * so a stopped, already-paused or missing agent never gets an update pause.
   */
  async pauseAgentForUpdate(id: string): Promise<boolean> {
    const updated = await this.db.update(agents).set({
      status: 'paused',
      pauseState: { reason: 'software_update', requestedBy: 'system', pausedAt: new Date().toISOString() },
      updatedAt: new Date(),
    }).where(and(eq(agents.id, id), eq(agents.status, 'active')))
      .returning({ id: agents.id });
    return updated.length > 0;
  }

  /**
   * Compare-and-set resume for a pause placed by `pauseAgentForUpdate`: reason `software_update` AND
   * requested by `system`. A user pause (even one that copies the reason text) is never resumed.
   * Returns false when nothing changed.
   */
  async resumeAgentAfterUpdate(id: string): Promise<boolean> {
    const updated = await this.db.update(agents).set({
      status: 'active',
      pauseState: null,
      updatedAt: new Date(),
    }).where(and(
      eq(agents.id, id),
      eq(agents.status, 'paused'),
      sql`${agents.pauseState}->>'reason' = 'software_update'`,
      sql`${agents.pauseState}->>'requestedBy' = 'system'`,
    )).returning({ id: agents.id });
    return updated.length > 0;
  }

  /**
   * The user's own pause, read for an apply-edits update that starts from `paused`. Null when the agent is not
   * paused, or when its pause is the update system's (`software_update` by `system`), which no edit update keeps.
   */
  async getUserPauseState(id: string): Promise<AgentPauseState | null> {
    const [row] = await this.db.select({ status: agents.status, pauseState: agents.pauseState })
      .from(agents).where(eq(agents.id, id)).limit(1);
    if (!row || row.status !== 'paused' || !isUserPauseState(row.pauseState)) return null;
    return row.pauseState;
  }

  /**
   * Lifts the user's pause after an apply-edits update succeeded. Compare-and-set on the pause snapshot taken when
   * the update started: a pause that differs from it is left in place. Returns false when nothing changed.
   */
  async resumeAgentAfterEditUpdate(
    id: string,
    pausedUserState: { reason: string; requestedBy: string; pausedAt: string },
  ): Promise<boolean> {
    const updated = await this.db.update(agents).set({
      status: 'active',
      pauseState: null,
      updatedAt: new Date(),
    }).where(and(
      eq(agents.id, id),
      eq(agents.status, 'paused'),
      sql`${agents.pauseState} = ${JSON.stringify(pausedUserState)}::jsonb`,
    )).returning({ id: agents.id });
    return updated.length > 0;
  }

  /**
   * Publishes the baseline of an apply-edits update: a blueprint revision and the start snapshot. Runs under the agent
   * lock inside the `done` transaction. The update repins system skills before it promotes, so a captured skill
   * revision may be replaced with the live one only when `pinMoves` records that exact move. Any other difference in
   * the skill set, order, focus or revision makes this return false, and nothing is written.
   */
  async publishAppliedBaseline(agentId: string, baseline: AgentAppliedBaseline, pinMoves: readonly SkillPinMove[]): Promise<boolean> {
    const liveSkills = await this.db.select({
      skillId: agentSkills.skillId,
      skillRevisionId: agentSkills.skillRevisionId,
      focusSource: agentSkills.focusSource,
    }).from(agentSkills)
      .where(eq(agentSkills.agentId, agentId))
      .orderBy(asc(agentSkills.orderIndex));
    if (liveSkills.length !== baseline.skillRefs.length) return false;
    const skillRefs: Array<{ skillId: string; skillRevisionId: string; focus: boolean }> = [];
    for (const [i, live] of liveSkills.entries()) {
      const captured = baseline.skillRefs[i]!;
      if (live.skillId !== captured.skillId || (live.focusSource === 'creator') !== captured.focus) return false;
      const movedByRepin = pinMoves.some((move) => move.skillId === captured.skillId
        && move.fromRevisionId === captured.skillRevisionId
        && move.toRevisionId === live.skillRevisionId);
      if (live.skillRevisionId !== captured.skillRevisionId && !movedByRepin) return false;
      skillRefs.push({ skillId: live.skillId, skillRevisionId: live.skillRevisionId, focus: captured.focus });
    }

    const now = new Date();
    const revisionId = crypto.randomUUID();
    const facets = baseline.facets;
    let blueprintId = baseline.blueprintId;
    let version = 1;
    if (blueprintId === null) {
      blueprintId = crypto.randomUUID();
      await this.db.insert(blueprints).values({
        id: blueprintId,
        authorId: baseline.userId,
        publicationStatus: 'draft',
        kind: 'agent',
        name: facets.name,
        description: facets.description,
        strategyType: facets.strategyType,
        style: facets.style,
        tags: facets.tags,
        venueType: facets.venueType,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      // Row-locked so the version read and the pointer advance are not interleaved with another writer.
      const [bp] = await this.db.select({ currentRevisionId: blueprints.currentRevisionId, kind: blueprints.kind })
        .from(blueprints).where(eq(blueprints.id, blueprintId)).for('update').limit(1);
      if (!bp?.currentRevisionId || bp.kind !== 'agent') return false;
      const [current] = await this.db.select({ version: blueprintRevisions.version })
        .from(blueprintRevisions).where(eq(blueprintRevisions.id, bp.currentRevisionId)).limit(1);
      if (!current) return false;
      version = current.version + 1;
    }

    // Revision before the pointer: fk_blueprints_current_revision needs the row to exist first.
    await this.db.insert(blueprintRevisions).values({
      id: revisionId,
      blueprintId,
      version,
      kind: 'agent',
      name: facets.name,
      description: facets.description,
      strategyType: facets.strategyType,
      style: facets.style,
      tags: facets.tags,
      venueType: facets.venueType,
      payload: baseline.payload as Record<string, unknown>,
      changeSummary: 'Applied agent edits on resume',
      createdByUserId: baseline.userId,
      createdAt: now,
    });
    if (skillRefs.length > 0) {
      await this.db.insert(blueprintRevisionSkills).values(skillRefs.map((s, i) => ({
        blueprintRevisionId: revisionId,
        skillId: s.skillId,
        skillRevisionId: s.skillRevisionId,
        orderIndex: i,
        isFocus: s.focus,
      })));
    }
    await this.db.update(blueprints).set({
      currentRevisionId: revisionId,
      publicationStatus: 'published',
      publishedAt: now,
      publishedRevisionId: revisionId,
      delistedAt: null,
      name: facets.name,
      description: facets.description,
      tags: facets.tags,
      strategyType: facets.strategyType,
      style: facets.style,
      venueType: facets.venueType,
      updatedAt: now,
    }).where(eq(blueprints.id, blueprintId));
    await this.db.update(agents).set({
      blueprintId,
      blueprintRevisionId: revisionId,
      startedConfigSnapshot: baseline.startedConfigSnapshot,
      updatedAt: now,
    }).where(eq(agents.id, agentId));
    return true;
  }

  /**
   * Closes an apply-edits update and lifts the user's pause in one transaction, so no terminal row is left with the
   * agent still paused and no new update can start in between. The agent row is locked first, as in
   * {@link withAgentLock}. When the baseline cannot be published, the row ends `update_failed` with reason
   * `baseline_unpublished` and the pause is kept (`held`). A pause that is already gone or was replaced is reported
   * in `lift` and does not undo `done`. `lost` means the row was not in `from` and nothing was written. A thrown
   * error, including a lost compare-and-set after the baseline write, rolls back both writes.
   */
  async completeApplyEditsUpdate(
    id: string,
    agentId: string,
    from: AgentUpdateState,
    patch: AgentUpdatePatch,
    pausedUserState: AgentPauseState,
  ): Promise<ApplyEditsCompletion> {
    return this.withAgentLock(agentId, async (locked) => {
      const current = await locked.getAgentUpdate(id);
      if (!current || current.state !== from) return { outcome: 'lost' as const };
      // Same transaction as the row's terminal write: a crash cannot leave a done update without its baseline, or the baseline without done.
      const baseline = readAppliedBaseline(current.meta);
      const published = baseline === null
        || await locked.publishAppliedBaseline(agentId, baseline, readSkillPinMoves(current.meta));
      const closed = published
        ? await locked.transitionAgentUpdate(id, from, 'done', patch)
        : await locked.transitionAgentUpdate(id, from, 'update_failed', { ...patch, failureReason: BASELINE_UNPUBLISHED_REASON });
      // Throwing rolls back the baseline write above, so a lost compare-and-set never leaves a baseline without its row.
      if (!closed) throw new Error(`apply-edits update ${id} left state ${from} before its baseline was written`);
      if (!published) return { outcome: 'held' as const, failureReason: BASELINE_UNPUBLISHED_REASON };
      if (await locked.resumeAgentAfterEditUpdate(agentId, pausedUserState)) return { outcome: 'done' as const, lift: 'lifted' as const };
      const agent = await locked.getAgent(agentId);
      return { outcome: 'done' as const, lift: agent?.status === 'paused' ? 'pause_changed' as const : 'not_paused' as const };
    });
  }

  /**
   * Moves the agent's assignments of the given (system) skills to each skill's current revision. Only the pinned
   * revision changes; provenance, order and focus stay. Each moved row gets an `agent_repinned` usage event (not `agent_assigned`: this is a platform move, not a user choice).
   * Skills not in `systemSkillIds` are never touched. Returns the moved rows (empty when everything is current).
   */
  async repinSystemSkillAssignments(
    agentId: string,
    systemSkillIds: readonly string[],
  ): Promise<SkillPinMove[]> {
    if (systemSkillIds.length === 0) return [];
    return this.db.transaction(async (tx) => {
      const [agent] = await tx.select({ userId: agents.userId }).from(agents).where(eq(agents.id, agentId)).limit(1);
      if (!agent) return [];
      const stale = await tx.select({
        skillId: agentSkills.skillId,
        fromRevisionId: agentSkills.skillRevisionId,
        toRevisionId: skills.currentRevisionId,
      }).from(agentSkills)
        .innerJoin(skills, eq(skills.id, agentSkills.skillId))
        .where(and(
          eq(agentSkills.agentId, agentId),
          inArray(agentSkills.skillId, [...systemSkillIds]),
          isNotNull(skills.currentRevisionId),
          sql`${agentSkills.skillRevisionId} IS DISTINCT FROM ${skills.currentRevisionId}`,
        ))
        .for('update', { of: agentSkills });

      const moved: SkillPinMove[] = [];
      const now = new Date();
      for (const row of stale) {
        // A skill without a current revision has nothing to move to (the WHERE already excludes it).
        if (row.toRevisionId === null) continue;
        await tx.update(agentSkills)
          .set({ skillRevisionId: row.toRevisionId })
          .where(and(eq(agentSkills.agentId, agentId), eq(agentSkills.skillId, row.skillId)));
        await tx.insert(skillUsageEvents).values({
          id: crypto.randomUUID(),
          skillId: row.skillId,
          skillRevisionId: row.toRevisionId,
          userId: agent.userId,
          agentId,
          sessionId: null,
          eventType: 'agent_repinned',
          occurredAt: now,
          metadata: { source: 'agent_image_update' },
          createdAt: now,
        });
        moved.push({ skillId: row.skillId, fromRevisionId: row.fromRevisionId, toRevisionId: row.toRevisionId });
      }
      return moved;
    });
  }

  /**
   * Undoes {@link repinSystemSkillAssignments}. Each pin goes back to `fromRevisionId` only while the row still holds
   * `toRevisionId` (compare-and-set), so a row pinned elsewhere in between is left alone. The check cannot tell the
   * re-pin from a skill-list save that pinned the same current revision. PATCH /agents/:id is refused unless the
   * agent is stopped or crashed, so that save cannot happen during an update (except an agent that crashes mid-update;
   * the next save then fixes the older pin). Every restored row gets an
   * `agent_repin_restored` usage event. Returns the restored moves.
   */
  async restoreSkillAssignments(agentId: string, moves: readonly SkillPinMove[]): Promise<SkillPinMove[]> {
    if (moves.length === 0) return [];
    return this.db.transaction(async (tx) => {
      const [agent] = await tx.select({ userId: agents.userId }).from(agents).where(eq(agents.id, agentId)).limit(1);
      if (!agent) return [];
      const restored: SkillPinMove[] = [];
      const now = new Date();
      for (const move of moves) {
        const updated = await tx.update(agentSkills)
          .set({ skillRevisionId: move.fromRevisionId })
          .where(and(
            eq(agentSkills.agentId, agentId),
            eq(agentSkills.skillId, move.skillId),
            eq(agentSkills.skillRevisionId, move.toRevisionId),
          ))
          .returning({ skillId: agentSkills.skillId });
        if (updated.length === 0) continue;
        await tx.insert(skillUsageEvents).values({
          id: crypto.randomUUID(),
          skillId: move.skillId,
          skillRevisionId: move.fromRevisionId,
          userId: agent.userId,
          agentId,
          sessionId: null,
          eventType: 'agent_repin_restored',
          occurredAt: now,
          metadata: { source: 'agent_image_update_restore' },
          createdAt: now,
        });
        restored.push(move);
      }
      return restored;
    });
  }

  /**
   * Runs `fn` in one transaction that holds the agent's row lock (SELECT ... FOR UPDATE). Start, Stop, Resume and
   * update creation all take this lock, so a guard check and the write it protects cannot interleave.
   */
  async withAgentLock<T>(agentId: string, fn: (locked: AgentRepository) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for('update');
      return fn(new AgentRepository(tx, this.providersYaml));
    });
  }

  /**
   * Creates an in-place update record. Idempotent per agent: when a non-terminal update
   * already exists, returns it with `created: false` instead of inserting a second one
   * (the partial unique index on agent_id is the single-flight lock).
   */
  async createAgentUpdate(input: InsertAgentUpdate): Promise<{ update: AgentUpdateRow; created: boolean }> {
    const inserted = await this.db.insert(agentUpdates).values({
      id: input.id,
      agentId: input.agentId,
      state: 'requested',
      sourceSessionId: input.sourceSessionId ?? null,
      targetImageRef: input.targetImageRef ?? null,
      meta: input.meta ?? null,
    }).onConflictDoNothing().returning();
    if (inserted[0]) return { update: inserted[0], created: true };
    const active = await this.getActiveAgentUpdate(input.agentId);
    if (!active) throw new Error('agent update conflict without an active row');
    return { update: active, created: false };
  }

  async getAgentUpdate(id: string): Promise<AgentUpdateRow | null> {
    const rows = await this.db.select().from(agentUpdates).where(eq(agentUpdates.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async getActiveAgentUpdate(agentId: string): Promise<AgentUpdateRow | null> {
    const rows = await this.db.select().from(agentUpdates).where(and(
      eq(agentUpdates.agentId, agentId),
      notInArray(agentUpdates.state, AGENT_UPDATE_TERMINAL_STATES),
    )).limit(1);
    return rows[0] ?? null;
  }

  /**
   * The agent's in-flight update, else its most recent one, else null. The status read uses it so a reload
   * during an update, or after one that finished while the page was closed, can still show the outcome.
   */
  async getActiveOrLatestAgentUpdate(agentId: string): Promise<AgentUpdateRow | null> {
    const rows = await this.db.select().from(agentUpdates)
      .where(eq(agentUpdates.agentId, agentId))
      // false sorts before true, so a non-terminal row comes first, then the newest.
      .orderBy(asc(inArray(agentUpdates.state, AGENT_UPDATE_TERMINAL_STATES)), desc(agentUpdates.createdAt), desc(agentUpdates.id))
      .limit(1);
    return rows[0] ?? null;
  }

  async listNonTerminalAgentUpdates(): Promise<AgentUpdateRow[]> {
    return this.db.select().from(agentUpdates)
      .where(notInArray(agentUpdates.state, AGENT_UPDATE_TERMINAL_STATES));
  }

  /** Held updates whose promotion outcome could not be read. The startup sweep resolves them. */
  async listPromoteUnknownAgentUpdates(): Promise<AgentUpdateRow[]> {
    return this.db.select().from(agentUpdates).where(and(
      eq(agentUpdates.state, 'update_failed'),
      eq(agentUpdates.failureReason, 'promote_unknown'),
    ));
  }

  /** Requested updates that no poller has claimed yet, oldest first. */
  async listRequestedAgentUpdates(): Promise<AgentUpdateRow[]> {
    return this.db.select().from(agentUpdates).where(and(
      eq(agentUpdates.state, 'requested'),
      sql`${agentUpdates.meta}->>'claimedAt' IS NULL`,
    )).orderBy(asc(agentUpdates.createdAt));
  }

  /** Compare-and-set claim of a requested update. Returns false when another poller already claimed it. */
  async claimRequestedAgentUpdate(id: string, claimedAt: Date): Promise<boolean> {
    const updated = await this.db.update(agentUpdates).set({
      meta: sql`coalesce(${agentUpdates.meta}, '{}'::jsonb) || ${JSON.stringify({ claimedAt: claimedAt.toISOString() })}::jsonb`,
      updatedAt: new Date(),
    }).where(and(
      eq(agentUpdates.id, id),
      eq(agentUpdates.state, 'requested'),
      sql`${agentUpdates.meta}->>'claimedAt' IS NULL`,
    )).returning({ id: agentUpdates.id });
    return updated.length > 0;
  }

  /**
   * True when a session is still needed for an update: as the source or rollback session of a
   * non-terminal update, or held after an unresolved `update_failed`. Nothing else is retained.
   * The sweep uses this to avoid removing a container an in-flight or failed update still needs.
   */
  async isSessionRetainedByUpdate(sessionId: string): Promise<boolean> {
    const rows = await this.db.select({ id: agentUpdates.id }).from(agentUpdates).where(and(
      or(eq(agentUpdates.sourceSessionId, sessionId), eq(agentUpdates.rollbackSessionId, sessionId)),
      or(
        notInArray(agentUpdates.state, AGENT_UPDATE_TERMINAL_STATES),
        eq(agentUpdates.state, 'update_failed'),
      ),
    )).limit(1);
    return rows.length > 0;
  }
  /**
   * Compare-and-set state transition. Moves the row only when it is still in `from`.
   * `patch.meta` is merged into the existing jsonb rather than replacing it.
   * When `refuseIfCancelRequested` is set, the move also requires that no cancel was recorded,
   * so a cancel cannot slip in between a gate check and the transition.
   */
  async transitionAgentUpdate(
    id: string,
    from: AgentUpdateState,
    to: AgentUpdateState,
    patch: AgentUpdatePatch = {},
    options: { refuseIfCancelRequested?: boolean } = {},
  ): Promise<boolean> {
    const { meta, ...fields } = patch;
    const conditions = [eq(agentUpdates.id, id), eq(agentUpdates.state, from)];
    if (options.refuseIfCancelRequested) {
      conditions.push(sql`${agentUpdates.meta}->>'cancelRequestedAt' IS NULL`);
    }
    const updated = await this.db.update(agentUpdates).set({
      ...fields,
      state: to,
      meta: meta
        ? sql`coalesce(${agentUpdates.meta}, '{}'::jsonb) || ${JSON.stringify(meta)}::jsonb`
        : undefined,
      updatedAt: new Date(),
      ...(AGENT_UPDATE_TERMINAL_STATES.includes(to) ? { completedAt: new Date() } : {}),
    }).where(and(...conditions)).returning({ id: agentUpdates.id });
    return updated.length > 0;
  }

  /** Merges `meta` into the update's meta jsonb (`||`), keeping the keys it does not mention. */
  async mergeAgentUpdateMeta(id: string, meta: Record<string, unknown>): Promise<boolean> {
    const updated = await this.db.update(agentUpdates).set({
      meta: sql`coalesce(${agentUpdates.meta}, '{}'::jsonb) || ${JSON.stringify(meta)}::jsonb`,
      updatedAt: new Date(),
    }).where(eq(agentUpdates.id, id)).returning({ id: agentUpdates.id });
    return updated.length > 0;
  }

  /** Persists the pins an update moved, so a restore after a worker crash does not depend on process memory. */
  async recordSkillPinMoves(id: string, moves: readonly SkillPinMove[]): Promise<boolean> {
    return this.mergeAgentUpdateMeta(id, { skillPinMoves: moves });
  }

  /**
   * Records a cancel request. Allowed only before promotion (Q6). Sets a flag that the
   * orchestrator checks at each stage gate; the promotion gate refuses once it is set.
   */
  async requestAgentUpdateCancel(id: string, requestedBy: string): Promise<boolean> {
    const updated = await this.db.update(agentUpdates).set({
      meta: sql`coalesce(${agentUpdates.meta}, '{}'::jsonb) || ${JSON.stringify({
        cancelRequestedAt: new Date().toISOString(),
        cancelRequestedBy: requestedBy,
      })}::jsonb`,
      updatedAt: new Date(),
    }).where(and(
      eq(agentUpdates.id, id),
      inArray(agentUpdates.state, AGENT_UPDATE_PRE_PROMOTION_STATES),
    )).returning({ id: agentUpdates.id });
    return updated.length > 0;
  }

  async deleteAgent(id: string): Promise<void> {
    await this.db.delete(agents).where(eq(agents.id, id));
  }

  // --- Unified Agent Config ---

  async getUnifiedConfig(agentId: string): Promise<UnifiedAgentConfig | null> {
    const rows = await this.db.select({ unifiedConfig: agents.unifiedConfig })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    const raw = rows[0]?.unifiedConfig ?? null;
    if (!raw) return null;
    // 004: Defensive migration default — stamp capabilityMode (and hybridMode
    // for hybrid agents) if absent from the stored JSONB. The SQL migration
    // (0040) handles this at rest, but this guards in-flight reads before the
    // migration runs or if the migration was skipped.
    const withCapabilityDefaults = applyCapabilityModeMigrationDefaults(raw as Record<string, unknown>);
    const withAllDefaults = applyConfigDefaults(withCapabilityDefaults);
    return withAllDefaults as UnifiedAgentConfig;
  }

  async updateUnifiedConfig(agentId: string, config: UnifiedAgentConfig | null): Promise<void> {
    // 004: Default hybridMode to 'mixed' for hybrid agents (Zod can't do this
    // because .default() runs before .superRefine(), breaking intelligence agents).
    const toPersist = config && config.capabilityMode === 'hybrid' && !config.hybridMode
      ? { ...config, hybridMode: 'mixed' as const }
      : config;
    await this.db.update(agents).set({
      unifiedConfig: toPersist,
      updatedAt: new Date(),
    }).where(eq(agents.id, agentId));
  }

  // --- Agent Runtime Sessions ---

  async createSession(input: InsertAgentRuntimeSession): Promise<string> {
    const id = input.id ?? crypto.randomUUID();
    await this.db.insert(agentRuntimeSessions).values({
      id,
      agentId: input.agentId,
      // tradingInstanceId REMOVED
      status: input.status ?? 'starting',
    });
    return id;
  }

  async getSession(id: string) {
    const rows = await this.db.select().from(agentRuntimeSessions).where(eq(agentRuntimeSessions.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async getActiveSession(agentId: string) {
    const rows = await this.db.select().from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.agentId, agentId),
        eq(agentRuntimeSessions.status, 'running'),
      ))
      .limit(1);
    return rows[0] ?? null;
  }

  async getCurrentSession(agentId: string) {
    const rows = await this.db.select().from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.agentId, agentId),
        inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
      ))
      .limit(1);
    return rows[0] ?? null;
  }

  async getSessionForAgentAndInstance(agentId: string, _botId: string) {
    // tradingInstanceId no longer stored on sessions — use getActiveSession(agentId) instead.
    return this.getActiveSession(agentId);
  }

  /**
   * Verify that a given sessionId is the current active (running) session for the agent.
   * Returns true only if the session exists, belongs to the agent, and is in 'running' status.
   * Used to reject messages from superseded containers.
   */
  async isActiveSession(agentId: string, sessionId: string): Promise<boolean> {
    const rows = await this.db.select({ id: agentRuntimeSessions.id })
      .from(agentRuntimeSessions)
      .where(and(
        eq(agentRuntimeSessions.id, sessionId),
        eq(agentRuntimeSessions.agentId, agentId),
        eq(agentRuntimeSessions.status, 'running'),
      ))
      .limit(1);
    return rows.length > 0;
  }

  async getActiveSessionByInstance(_botId: string) {
    // tradingInstanceId no longer stored on sessions. Returns null; callers should migrate.
    return null;
  }

  async getSessionsByStatuses(statuses: string[]) {
    if (statuses.length === 0) return [];

    return this.db.select().from(agentRuntimeSessions)
      .where(inArray(agentRuntimeSessions.status, statuses));
  }

  /** Sessions that record this scheduler ref (a Nomad job ID or container name), whatever their status. */
  async getSessionsByRuntimeRef(runtimeRef: string) {
    return this.db.select().from(agentRuntimeSessions)
      .where(eq(agentRuntimeSessions.runtimeRef, runtimeRef));
  }

  /** Atomically claim a 'starting' session for launch by transitioning it to 'launching'.
   * Returns true if the claim succeeded (this worker owns the launch); false if another worker
   * already claimed it. Prevents duplicate runtime launches in multi-worker deployments. */
  async claimStartingSession(sessionId: string): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status: 'launching',
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      eq(agentRuntimeSessions.status, 'starting'),
    )).returning({ id: agentRuntimeSessions.id });
    return updated.length > 0;
  }

  async getLaunchableStartingSessions(): Promise<LaunchableStartingSession[]> {
    return this.db.select({
      id: agentRuntimeSessions.id,
      agentId: agentRuntimeSessions.agentId,
    }).from(agentRuntimeSessions)
      .innerJoin(agents, eq(agentRuntimeSessions.agentId, agents.id))
      .where(and(
        eq(agentRuntimeSessions.status, 'starting'),
        eq(agents.status, 'starting'),
      ))
      .orderBy(desc(agentRuntimeSessions.startedAt));
  }

  async getActiveSessionsByInstance(_botId: string) {
    // tradingInstanceId no longer stored on sessions. Callers should migrate to getActiveSession(agentId).
    // This stub preserves the call site signature during the transition period.
    return [];
  }

  /** Mark an active session terminal without collapsing the terminal status.
   * `stopped` is the graceful path; `crashed` preserves abnormal termination. */
  async markSessionEnded(sessionId: string, status: 'stopped' | 'crashed', stoppedAt: Date): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status,
      stoppedAt,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  /**
   * Ends a candidate session that never promoted as `crashed`, the same terminal status a handover abort writes.
   * Compare-and-set on `standby`, so a session that was promoted (any other status) is never touched.
   */
  async markStandbySessionCrashed(sessionId: string, stoppedAt: Date): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status: 'crashed',
      stoppedAt,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      eq(agentRuntimeSessions.status, 'standby'),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  /** Retire all non-terminal sessions for an agent as stopped (graceful terminal state). */
  async retireActiveSessions(agentId: string): Promise<void> {
    await this.retireActiveSessionsWithStatus(agentId, 'stopped');
  }

  /** Retire all non-terminal sessions for an agent using the requested terminal status.
   * Used by graceful stops (`stopped`) and abnormal terminal exits (`crashed`). */
  async retireActiveSessionsWithStatus(
    agentId: string,
    status: 'stopped' | 'crashed',
    stoppedAt: Date = new Date(),
  ): Promise<void> {
    await this.db.update(agentRuntimeSessions)
      .set({ status, stoppedAt })
      .where(and(
        eq(agentRuntimeSessions.agentId, agentId),
        inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
      ));
  }

  async updateSession(id: string, update: UpdateAgentRuntimeSession): Promise<void> {
    await this.db.update(agentRuntimeSessions).set(update).where(eq(agentRuntimeSessions.id, id));
  }

  async markSessionRunning(sessionId: string, heartbeatAt: Date): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status: 'running',
      lastHeartbeatAt: heartbeatAt,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  async markSessionStopped(sessionId: string, stoppedAt: Date): Promise<boolean> {
    return this.markSessionEnded(sessionId, 'stopped', stoppedAt);
  }

  /**
   * Swap the current session for a standby candidate in one transaction. Compare-and-set on the
   * from-session: if it is no longer the active session, nothing changes. The unique active-agent
   * index excludes `stopped` and `standby`, so the from-session is stopped before the candidate
   * becomes `starting`.
   */
  async promoteStandbySession(input: PromoteStandbySessionInput): Promise<PromoteStandbySessionResult> {
    try {
      await this.db.transaction(async (tx) => {
        const now = new Date();
        const retired = await tx.update(agentRuntimeSessions).set({
          status: 'stopped',
          stoppedAt: now,
        }).where(and(
          eq(agentRuntimeSessions.id, input.fromSessionId),
          eq(agentRuntimeSessions.agentId, input.agentId),
          inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
        )).returning({ id: agentRuntimeSessions.id });
        if (retired.length === 0) throw new StandbyPromotionRejectedError('stale_from_session');

        const promoted = await tx.update(agentRuntimeSessions).set({
          status: 'starting',
          imageRef: input.imageRef,
          imageDigest: input.imageDigest,
          runtimeRef: input.runtimeRef,
          // The start-timeout check measures from startedAt to the first heartbeat. The standby row's
          // startedAt is the candidate's creation time, which can be minutes before promotion, and
          // standby heartbeats are ignored, so judge the promoted session from the promotion time.
          startedAt: now,
          lastHeartbeatAt: null,
        }).where(and(
          eq(agentRuntimeSessions.id, input.toSessionId),
          eq(agentRuntimeSessions.agentId, input.agentId),
          eq(agentRuntimeSessions.status, 'standby'),
        )).returning({ id: agentRuntimeSessions.id });
        if (promoted.length === 0) throw new StandbyPromotionRejectedError('candidate_not_standby');
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof StandbyPromotionRejectedError) {
        return { ok: false, reason: error.reason };
      }
      throw error;
    }
  }

  async markSessionStartTimedOut(
    sessionId: string,
    stoppedAt: Date,
    startupFailureReason: StartupDeadlineReason,
  ): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status: 'stopped',
      stoppedAt,
      startupFailureReason,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      inArray(agentRuntimeSessions.status, ['starting', 'launching']),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  /** Atomically expire a startup deadline. The claim succeeds only while the session still has the
   * status and startup facts the deadline was computed from, so a placement or heartbeat that lands
   * after the evaluation makes the claim fail and the caller must re-evaluate. The bounded reason is
   * written in the same statement as the stop, so the stop and its reason cannot diverge. */
  async expireStartingSession(
    sessionId: string,
    stoppedAt: Date,
    expected: {
      status: 'starting' | 'launching';
      runtimeRegisteredAt: Date | null;
      firstPlacedAt: Date | null;
    },
    startupFailureReason: StartupDeadlineReason,
  ): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      status: 'stopped',
      stoppedAt,
      startupFailureReason,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      eq(agentRuntimeSessions.status, expected.status),
      expected.runtimeRegisteredAt === null
        ? isNull(agentRuntimeSessions.runtimeRegisteredAt)
        : eq(agentRuntimeSessions.runtimeRegisteredAt, expected.runtimeRegisteredAt),
      expected.firstPlacedAt === null
        ? isNull(agentRuntimeSessions.firstPlacedAt)
        : eq(agentRuntimeSessions.firstPlacedAt, expected.firstPlacedAt),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  /** Record scheduler registration once, while the session is not terminal.
   * Returns false when already recorded or the session has ended. */
  async markRuntimeRegistered(sessionId: string, registeredAt: Date): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      runtimeRegisteredAt: registeredAt,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      isNull(agentRuntimeSessions.runtimeRegisteredAt),
      // Standby is intentionally allowed: the candidate lifecycle writes it. Current-session reads use positive filters that exclude standby.
      notInArray(agentRuntimeSessions.status, ['stopped', 'crashed']),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  /** Record the earliest observed placement. Replaces an existing placement only when
   * `placedAt` is strictly earlier, so re-observation or allocation replacement cannot move it later.
   * Returns false when the observation did not change the stored placement or the session has ended. */
  async recordFirstPlacement(sessionId: string, placedAt: Date, allocationId: string): Promise<boolean> {
    const updated = await this.db.update(agentRuntimeSessions).set({
      firstPlacedAt: placedAt,
      placementAllocationId: allocationId,
    }).where(and(
      eq(agentRuntimeSessions.id, sessionId),
      // Standby is intentionally allowed: the candidate lifecycle writes it. Current-session reads use positive filters that exclude standby.
      notInArray(agentRuntimeSessions.status, ['stopped', 'crashed']),
      or(
        isNull(agentRuntimeSessions.firstPlacedAt),
        gt(agentRuntimeSessions.firstPlacedAt, placedAt),
      ),
    )).returning({ id: agentRuntimeSessions.id });

    return updated.length > 0;
  }

  async recordSessionStartedSkillUsage(agentId: string, sessionId: string): Promise<void> {
    const [agent] = await this.db.select({ userId: agents.userId })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (!agent) {
      return;
    }

    const assignments = await this.db.select({
      skillId: agentSkills.skillId,
      skillRevisionId: agentSkills.skillRevisionId,
    }).from(agentSkills)
      .where(eq(agentSkills.agentId, agentId))
      .orderBy(asc(agentSkills.orderIndex), asc(agentSkills.skillId));

    const now = new Date();
    for (const assignment of assignments) {
      await this.db.insert(skillUsageEvents).values({
        id: crypto.randomUUID(),
        skillId: assignment.skillId,
        skillRevisionId: assignment.skillRevisionId,
        userId: agent.userId,
        agentId,
        sessionId,
        eventType: 'session_started',
        occurredAt: now,
        metadata: { source: 'runtime_heartbeat_transition' },
        createdAt: now,
      });
    }
  }

  // --- Agent Messages ---

  async insertMessage(input: InsertAgentMessage): Promise<string> {
    const id = crypto.randomUUID();
    await this.db.insert(agentMessages).values({
      id,
      messageId: input.messageId,
      correlationId: input.correlationId,
      actorType: input.actorType,
      actorId: input.actorId,
      agentId: input.agentId,
      botId: input.botId ?? null,
      type: input.type,
      direction: input.direction,
      schemaVersion: input.schemaVersion ?? 'v1',
      sequence: input.sequence ?? null,
      traceId: input.traceId ?? null,
      processingStatus: 'received',
      payload: input.payload ?? null,
    });
    return id;
  }

  async isMessageDuplicate(messageId: string): Promise<boolean> {
    const rows = await this.db.select({ id: agentMessages.id })
      .from(agentMessages)
      .where(eq(agentMessages.messageId, messageId))
      .limit(1);
    return rows.length > 0;
  }

  async markMessageProcessed(messageId: string, status: 'processed' | 'rejected' | 'failed', errorDetail?: { code: string; message: string }): Promise<void> {
    await this.db.update(agentMessages).set({
      processingStatus: status,
      errorDetail: errorDetail ?? null,
    }).where(eq(agentMessages.messageId, messageId));
  }

  async getMessagesByCorrelation(correlationId: string) {
    return this.db.select().from(agentMessages)
      .where(eq(agentMessages.correlationId, correlationId))
      .orderBy(agentMessages.createdAt);
  }

  async getRecentMessages(agentId: string, limit = 50) {
    return this.db.select().from(agentMessages)
      .where(eq(agentMessages.agentId, agentId))
      .orderBy(desc(agentMessages.createdAt))
      .limit(limit);
  }

  // --- Agent Artifacts ---

  async insertArtifact(input: InsertAgentArtifact): Promise<string> {
    const id = crypto.randomUUID();
    await this.db.insert(agentArtifacts).values({
      id,
      agentId: input.agentId,
      sessionId: input.sessionId,
      artifactType: input.artifactType,
      contentType: input.contentType,
      summary: input.summary,
      location: input.location ?? null,
      metadata: input.metadata ?? null,
      retentionClass: input.retentionClass ?? 'standard',
      expiresAt: input.expiresAt ?? null,
    });
    return id;
  }

  async getArtifactsBySession(sessionId: string) {
    return this.db.select().from(agentArtifacts)
      .where(eq(agentArtifacts.sessionId, sessionId))
      .orderBy(desc(agentArtifacts.createdAt));
  }

  async getArtifactsByAgent(agentId: string, limit = 50) {
    return this.db.select().from(agentArtifacts)
      .where(eq(agentArtifacts.agentId, agentId))
      .orderBy(desc(agentArtifacts.createdAt))
      .limit(limit);
  }

  /** List all agents currently in 'active' status. Used by DockerAgentManager reconciliation. */
  async listActiveAgents() {
    return this.db.select().from(agents).where(eq(agents.status, 'active'));
  }

  // --- Agent chat addresses ---

  /**
   * chat_addresses row governing one agent's scope on one provider: the agent-level row if one
   * exists, otherwise the owner's user-level row. No row means no address. The join on
   * chat_addresses.userId = agents.userId keeps other users' rows out.
   */
  private async getChatAddressScope(
    agentId: string,
    provider: ChatProvider,
  ): Promise<{ address: string; isActive: boolean; isAgentLevel: boolean } | null> {
    const rows = await this.db
      .select({
        rowAgentId: chatAddresses.agentId,
        address: chatAddresses.address,
        isActive: sql<boolean>`${chatAddresses.status} = ${'active'}`,
      })
      .from(agents)
      .innerJoin(chatAddresses, and(
        eq(chatAddresses.userId, agents.userId),
        eq(chatAddresses.provider, provider),
        or(isNull(chatAddresses.agentId), eq(chatAddresses.agentId, agents.id)),
      ))
      .where(eq(agents.id, agentId));

    const scopeRow = rows.find((row) => row.rowAgentId === agentId)
      ?? rows.find((row) => row.rowAgentId === null);
    return scopeRow
      ? { address: scopeRow.address, isActive: scopeRow.isActive, isAgentLevel: scopeRow.rowAgentId === agentId }
      : null;
  }

  /**
   * Resolve the effective chat address for an agent's outbound messages on one provider:
   * agent-level row > user-level row. Fails closed: a chosen row that is not active yields null
   * and never falls back to another row.
   */
  async getEffectiveChatAddress(agentId: string, provider: ChatProvider): Promise<ChatAddress | null> {
    const row = await this.getChatAddressScope(agentId, provider);
    return row?.isActive ? { provider, address: row.address as ChatAddressValue } : null;
  }

  /**
   * True when a chat_suppressions row exists for this provider and address. An opt-out is
   * platform-wide for the address, so outbound sends and inbound routing for it must be refused.
   */
  async isChatAddressSuppressed(provider: ChatProvider, address: string): Promise<boolean> {
    const rows = await this.db.select({ address: chatSuppressions.address })
      .from(chatSuppressions)
      .where(and(
        eq(chatSuppressions.provider, provider),
        eq(chatSuppressions.address, normalizeChatAddress(provider, address)),
      ))
      .limit(1);
    return rows.length > 0;
  }

  /** Look up the verified account email for the user that owns the given agent. */
  async getUserEmailByAgentId(agentId: string): Promise<string | null> {
    const rows = await this.db
      .select({ email: users.email })
      .from(agents)
      .innerJoin(users, eq(agents.userId, users.id))
      .where(eq(agents.id, agentId))
      .limit(1);
    return rows[0]?.email ?? null;
  }

  /** Stored notification preferences for a user (users.notificationPreferences). Null when unset. */
  async getUserNotificationPreferences(userId: string): Promise<(typeof users.$inferSelect)['notificationPreferences']> {
    const rows = await this.db
      .select({ preferences: users.notificationPreferences })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return rows[0]?.preferences ?? null;
  }

  /**
   * Resolve whether email fanout is effectively enabled for an agent's send_message calls.
   * Precedence: agent-level explicit override → user-level explicit default → system default (true).
   * @deprecated Email fanout from send_message has been removed (2026-07-17).
   * Agent-initiated email is handled via the dedicated send_email tool.
   * This method is retained for reference but is no longer called in the runtime path.
   */
  async getEffectiveEmailEnabled(agentId: string): Promise<boolean> {
    const rows = await this.db
      .select({
        agentNotificationPolicy: agents.notificationPolicy,
        userNotificationPreferences: users.notificationPreferences,
      })
      .from(agents)
      .innerJoin(users, eq(agents.userId, users.id))
      .where(eq(agents.id, agentId))
      .limit(1);

    const row = rows[0];
    if (!row) return true; // system default: unknown agent → allow (infra gate handles missing agent)

    // 1. Agent-level explicit override
    const agentEnabled = row.agentNotificationPolicy?.sendMessage?.email?.enabled;
    if (agentEnabled !== undefined) {
      return agentEnabled;
    }

    // 2. User-level explicit default
    const userEnabled = row.userNotificationPreferences?.sendMessage?.email?.enabled;
    if (userEnabled !== undefined) {
      return userEnabled;
    }

    // 3. System default: enabled
    return true;
  }

  /**
   * Resolve the agent that owns an inbound chat reply, for any provider.
   *
   * The address is normalised like stored addresses; a blank address resolves nothing. A
   * suppressed address resolves nothing. With a providerMessageId, the conversation message it
   * identifies (`channel`, `provider_message_id`) is checked first, and only for an agent whose
   * active address for the provider is the replying one and was set no later than the message.
   * Then the chat_addresses rows for the
   * address, user-level rows included: any non-active row yields null; a single active row naming
   * an agent resolves it. A user-level address names no agent, and an address shared by several
   * agents is not guessed.
   *
   * Returns `{ agentId, agentName, status, userId }` or `null`.
   */
  async resolveAgentForChatReply(
    provider: ChatProvider,
    address: string,
    providerMessageId?: string,
  ): Promise<{ agentId: string; agentName: string; status: string; userId: string } | null> {
    const normalizedAddress = normalizeChatAddress(provider, address);
    if (!normalizedAddress) return null;
    if (await this.isChatAddressSuppressed(provider, normalizedAddress)) return null;

    const agentOwner = {
      agentId: agents.id,
      agentName: agents.name,
      status: agents.status,
      userId: agents.userId,
    };

    // Only providers that are a thread channel can have stored messages to correlate with.
    if (providerMessageId && isUserAgentChannel(provider)) {
      // The message the reply points at (DEC-51 index). A provider message id is unique only within one chat, so the
      // message counts only when the replying address is the agent's effective address for the provider (an agent-level
      // row shadows the user-level one), that row is active, and it was set no later than the message: a rebind
      // after the message was sent disqualifies it, so a reply from a chat that merely shares the id cannot match.
      const agentOverride = alias(chatAddresses, 'agent_override');
      const [candidate] = await this.db.select(agentOwner)
        .from(conversationMessages)
        .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
        .innerJoin(conversationParticipants, and(
          eq(conversationParticipants.conversationId, conversationMessages.conversationId),
          eq(conversationParticipants.participantType, 'agent'),
        ))
        .innerJoin(agents, and(
          eq(agents.id, conversationParticipants.participantId),
          eq(agents.userId, conversations.ownerUserId),
        ))
        .innerJoin(chatAddresses, and(
          eq(chatAddresses.userId, agents.userId),
          eq(chatAddresses.provider, provider),
          eq(chatAddresses.address, normalizedAddress),
          eq(chatAddresses.status, 'active'),
          or(isNull(chatAddresses.agentId), eq(chatAddresses.agentId, agents.id)),
          lte(chatAddresses.updatedAt, conversationMessages.createdAt),
        ))
        .leftJoin(agentOverride, and(
          eq(agentOverride.userId, agents.userId),
          eq(agentOverride.agentId, agents.id),
          eq(agentOverride.provider, provider),
        ))
        .where(and(
          eq(conversationMessages.channel, provider),
          eq(conversationMessages.providerMessageId, providerMessageId),
          eq(conversations.kind, 'user_agent'),
          // Matched the agent's own row, or the user-level row with no agent-level row shadowing it.
          or(eq(chatAddresses.agentId, agents.id), isNull(agentOverride.id)),
        ))
        .orderBy(desc(conversationMessages.createdAt))
        .limit(REPLY_CANDIDATE_LIMIT);
      if (candidate) return candidate;
    }

    // Left join: user-level rows (no agent) must still be seen by the blocking check.
    const addressRows = await this.db.select({
      ...agentOwner,
      isAddressActive: sql<boolean>`${chatAddresses.status} = ${'active'}`,
    })
      .from(chatAddresses)
      .leftJoin(agents, and(
        eq(chatAddresses.agentId, agents.id),
        eq(chatAddresses.userId, agents.userId),
      ))
      .where(and(
        eq(chatAddresses.provider, provider),
        eq(chatAddresses.address, normalizedAddress),
      ));
    if (addressRows.some((row) => !row.isAddressActive)) return null;
    // Only rows that name a matched agent can resolve one; user-level rows never do.
    const agentRows = addressRows.flatMap((row) => {
      if (row.agentId === null || row.agentName === null || row.status === null || row.userId === null) return [];
      return [{ agentId: row.agentId, agentName: row.agentName, status: row.status, userId: row.userId }];
    });
    const [onlyAgentRow] = agentRows;
    return agentRows.length === 1 && onlyAgentRow ? onlyAgentRow : null;
  }
}
