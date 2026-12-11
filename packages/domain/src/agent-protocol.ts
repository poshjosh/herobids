import { z } from 'zod';
import { PEER_DROP_DETAILS } from './conversations/conversation.js';
import { FINISH_RUN_STATUSES, FINISH_RUN_REASON_MAX_LENGTH } from './tools.js';
import { SKILL_REF_MAX_LENGTH } from './skills.js';
// Trading-owned protocol/enums relocated to a trading-owned module for trading-layer
// independence (source-fix request 002). Imported here for internal use (schema
// composition + message-type map) and re-exported below so the public API surface of
// agent-protocol.js is unchanged.
import {
  WatchPurposeEnum,
  ContextSnapshotPayloadSchema,
  AgentWakePayloadSchema,
} from './trading/trading-protocol.js';

// Re-export the locally-used symbols so `./agent-protocol.js` importers keep working.
export { WatchPurposeEnum, ContextSnapshotPayloadSchema, AgentWakePayloadSchema };

// Re-export the remaining relocated symbols (not referenced internally here).
export {
  WATCH_PURPOSE_VALUES,
  type WatchPurpose,
  type ContextSnapshotPayload,
  WakePrioritySchema,
  type WakePriority,
  ReminderWakeContextSchema,
  type ReminderWakeContext,
  WatchThresholdWakeContextSchema,
  type WatchThresholdWakeContext,
  DiscoveryDeltaWakeContextSchema,
  type DiscoveryDeltaWakeContext,
  RegimeChangeWakeContextSchema,
  type RegimeChangeWakeContext,
  ScannerWakeContextSchema,
  type ScannerWakeContext,
  ConnectionWakeContextSchema,
  type ConnectionWakeContext,
  type AgentWakePayload,
} from './trading/trading-protocol.js';

/**
 * Agent protocol message schemas — canonical v1 Zod definitions.
 * Derived from docs/tech/agents/message-catalog.md.
 */

// --- Envelope ---

/**
 * Approximate cap applied via `MAXLEN ~` on every `XADD` to an `agent:inbound:*`
 * or `agent:outbound:*` Redis stream. Without this, streams grow unbounded and
 * exhaust host memory (see docs/bug-reports/2026/07/15/001-redis-agent-outbound-streams-unbounded-memory-exhaustion.md).
 */
export const AGENT_STREAM_MAXLEN = 1000;

export const ActorTypeSchema = z.enum(['agent', 'bot', 'user', 'system']);

export const MessageEnvelopeSchema = z.object({
  schemaVersion: z.string().default('v1'),
  messageId: z.string().min(1),
  correlationId: z.string().min(1),
  initiatorType: ActorTypeSchema,
  initiatorId: z.string().min(1),
  originType: ActorTypeSchema.optional(),
  originId: z.string().optional(),
  /** Agent that owns this message stream (primary grouping key). Optional for backwards compat. */
  agentId: z.string().optional(),
  /** @deprecated Use botId instead. Kept for backwards-compat with older envelope senders. */
  tradingInstanceId: z.string().optional(),
  /** Bot this message is scoped to (nullable — null for agent-level messages) */
  botId: z.string().optional(),
  type: z.string().min(1),
  createdAt: z.string().datetime(),
  /** For a user message: when the stored row entered the queue (its clock is the platform's). The Conversation window orders by it. */
  queuedAt: z.string().datetime().optional(),
  payload: z.record(z.unknown()),
  traceId: z.string().optional(),
  sequence: z.number().int().optional(),
});

export type MessageEnvelope = z.infer<typeof MessageEnvelopeSchema>;

// --- Agent → Trading Instance Messages ---

export const DecisionSubmitPayloadSchema = z.object({
  decisionId: z.string().min(1),
  instrumentId: z.string().min(1),
  intent: z.enum(['go_long', 'go_short', 'go_flat', 'increase', 'decrease']),
  targetSize: z.string().regex(/^\d+(\.\d+)?$/, 'Must be a decimal string'),
  limitPrice: z.string().regex(/^\d+(\.\d+)?$/).optional(),
  stopLoss: z.string().regex(/^\d+(\.\d+)?$/).optional()
    .describe('Stop-loss price level. Fires only if you become unable to trade (crash, manual stop, LLM budget exhausted). Omit at your own risk.'),
  takeProfit: z.string().regex(/^\d+(\.\d+)?$/).optional()
    .describe('Take-profit price level. Fires only if you become unable to trade (crash, manual stop, LLM budget exhausted). Omit at your own risk.'),
  contextHash: z.string().optional(),
  rationaleSummary: z.string().min(1).max(400),
  confidence: z.number().min(0).max(1).optional(),
  artifacts: z.array(z.record(z.unknown())).optional(),
  metadata: z.record(z.unknown()).optional(),
  safetyOverrideId: z.string().min(1).optional(),
  /** If true, the decision should be validated but not submitted. Not supported in approval_required mode. */
  dryRun: z.boolean().optional(),
  /** Internal protocol flag — set by the submit_decision tool, not by clients. Signals the handler to publish a synchronous reply via Redis list. */
  _expectsReply: z.boolean().optional(),
});

export type DecisionSubmitPayload = z.infer<typeof DecisionSubmitPayloadSchema>;

export const PauseRequestPayloadSchema = z.object({
  reason: z.string().min(1),
  requestedBy: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});

export type PauseRequestPayload = z.infer<typeof PauseRequestPayloadSchema>;

export const StopRequestPayloadSchema = z.object({
  reason: z.string().min(1),
  mode: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});

export type StopRequestPayload = z.infer<typeof StopRequestPayloadSchema>;

export const HeartbeatPayloadSchema = z.object({
  sessionId: z.string().min(1),
  status: z.enum(['starting', 'ready', 'busy', 'degraded']),
  reasonCode: z.string().min(1).optional(),
  cpuPct: z.number().optional(),
  memoryBytes: z.number().optional(),
  toolActivity: z.string().optional(),
});

export type HeartbeatPayload = z.infer<typeof HeartbeatPayloadSchema>;

export const SessionEndedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  reasonCode: z.string().min(1),
});

export type SessionEndedPayload = z.infer<typeof SessionEndedPayloadSchema>;

export const ArtifactPublishPayloadSchema = z.object({
  artifactId: z.string().min(1),
  artifactType: z.string().min(1),
  contentType: z.string().min(1),
  summary: z.string().min(1),
  body: z.string().optional(),
  location: z.object({
    bucket: z.string().optional(),
    key: z.string().optional(),
    url: z.string().optional(),
  }).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export type ArtifactPublishPayload = z.infer<typeof ArtifactPublishPayloadSchema>;

/**
 * Brokered outbound user message — agent requests the platform send a message to the user.
 * The platform owns recipient resolution. Body is bounded. Always available in the MVP.
 */
/**
 * Optional ids of up to 3 agent documents to attach to an outbound send. Shared by the model-facing tool schemas and the
 * payloads. `.describe()` must come before `.optional()`: after it, zod drops the description from the JSON schema.
 */
export const DocumentIdsParam = z
  .array(z.string().min(1))
  .max(3)
  .describe('Up to 3 document IDs from list_agent_documents or from a document notice you received')
  .optional();

export const SendMessagePayloadSchema = z.object({
  /** Optional short subject or category (max 200 chars) */
  subject: z.string().max(200).optional(),
  /** Message body — bounded at 2000 chars */
  body: z.string().min(1).max(2000),
  /** Optional reference to a decision ID or context hash (max 200 chars) */
  contextRef: z.string().max(200).optional(),
  /**
   * Message urgency class.
   * - routine: general updates, commentary, progress notes (default)
   * - alert: urgent or important attention-needed message
   * - reminder: time-based or scheduled reminder intended to prompt action
   */
  messageClass: z.enum(['routine', 'alert', 'reminder']).optional(),
  /** Optional ids of up to 3 agent documents the sender holds, to attach. */
  documentIds: DocumentIdsParam,
  /** Platform-internal: the id the worker gave this message. Not in the model-facing params, so the model cannot set it. */
  messageId: z.string().uuid().optional(),
});

export type SendMessagePayload = z.infer<typeof SendMessagePayloadSchema>;

/** Brokered tool: agent requests creation (and optionally auto-start) of a bot. */
export const ManageBotPayloadSchema = z.object({
  action: z.enum(['create_and_start', 'stop', 'start', 'adjust_config']),
  /** For create_and_start — the connection ID (primary selector — the agent sees this in its readiness summary).
   * The platform resolves the venue account from the connection internally. */
  connectionId: z.string().min(1).optional(),
  /** For create_and_start — full bot config (strategy, risk params, execution mode) */
  config: z.record(z.unknown()).optional(),
  /** For stop — the bot ID to stop */
  botId: z.string().min(1).optional(),
  /** Human-readable summary of why this action is being taken */
  rationale: z.string().max(500).optional(),
  /** Set by the tool for create_and_start and start: the broker replies on agent:bot:reply:<id>. */
  requestMessageId: z.string().min(1).optional(),
});

export type ManageBotPayload = z.infer<typeof ManageBotPayloadSchema>;

/** Brokered bot query payload used to fetch read-only data from the platform. */
export const BotQueryPayloadSchema = z.object({
  action: z.enum(['list_bots', 'get_bot_status', 'get_analytics', 'list_positions']),
  botId: z.string().min(1).optional(),
  days: z.number().int().min(1).max(90).optional(),
});

export type BotQueryPayload = z.infer<typeof BotQueryPayloadSchema>;

/** Most skill ids one brokered skill request may carry. */
export const BROKER_MAX_SKILL_IDS = 10;

/** Brokered skill management — agent requests adding or removing skills. */
export const ManageAgentSkillsPayloadSchema = z.object({
  action: z.enum(['add', 'remove']),
  skillIds: z.array(z.string().min(1)).max(BROKER_MAX_SKILL_IDS),
  /**
   * Set by the runtime when it adds skills for an external skill's `metadata.requires` (plan 001): the new
   * assignments are recorded with `assignment_source = 'dependency'`.
   */
  source: z.literal('dependency').optional(),
  /** Which skill asked for the addition and which requirement word it used. For the log and audit. */
  requiredBy: z.array(z.object({
    skillId: z.string().min(1),
    requirement: z.string().min(1).max(64),
  })).max(20).optional(),
  /**
   * The hash of the requirements set that was resolved cleanly for the one skill named in `requiredBy`.
   * The broker stores it on that skill's row in the same transaction as the assignments. With an empty
   * `skillIds` the call only records the marker.
   */
  resolvedFor: z.string().min(1).max(128).optional(),
}).superRefine((payload, ctx) => {
  const markerOnly = payload.action === 'add' && payload.resolvedFor !== undefined && payload.skillIds.length === 0;
  if (payload.skillIds.length === 0 && !markerOnly) {
    ctx.addIssue({ code: z.ZodIssueCode.too_small, minimum: 1, type: 'array', inclusive: true, path: ['skillIds'], message: 'skillIds must not be empty' });
  }
  const runtimeOnly = payload.source !== undefined || payload.requiredBy !== undefined || payload.resolvedFor !== undefined;
  if (runtimeOnly && payload.action !== 'add') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['action'], message: 'source, requiredBy and resolvedFor apply to add only' });
  }
  if (payload.source !== undefined && !payload.requiredBy?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['requiredBy'], message: 'a dependency addition must say what required it' });
  }
  if (payload.resolvedFor !== undefined && new Set(payload.requiredBy?.map((r) => r.skillId)).size !== 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['requiredBy'], message: 'resolvedFor needs requiredBy to name exactly one skill' });
  }
});
export type ManageAgentSkillsPayload = z.infer<typeof ManageAgentSkillsPayloadSchema>;

/** Brokered connection request — agent asks the platform to mint a short-lived, single-use link. */
export const ConnectionRequestPayloadSchema = z.object({
  provider: z.string().min(1),
  requestMessageId: z.string().min(1),
});
export type ConnectionRequestPayload = z.infer<typeof ConnectionRequestPayloadSchema>;

/** The focus skill after a brokered change (ADR 020 §2): what the next run's prompt will inline. */
export const FocusStateSchema = z.object({
  skillId: z.string().min(1),
  source: z.enum(['creator', 'agent', 'default']),
});

/** Brokered prompt update: the agent rewrites its own standing goal, and optionally its focus skill (a creator-approved change). */
export const UpdatePromptPayloadSchema = z.object({
  prompt: z.string().min(1).max(8000),
  /** The skill to store as the creator's focus with the new goal. Must be assigned to the agent and not a harness skill. */
  focusSkillId: z.string().min(1).max(SKILL_REF_MAX_LENGTH).optional(),
  requestMessageId: z.string().min(1),
});
export type UpdatePromptPayload = z.infer<typeof UpdatePromptPayloadSchema>;
export const UpdatePromptResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    promptLength: z.number().int().nonnegative(),
    /** Set when the call changed the focus: the focus the next run will use. */
    focus: FocusStateSchema.optional(),
  }),
  z.object({ status: z.literal('error'), error: z.string().min(1), errorCode: z.string().min(1) }),
]);
export type UpdatePromptResult = z.infer<typeof UpdatePromptResultSchema>;

/** Error code of a focus write that lost a race with another focus write on the same agent. Retrying is safe. */
export const FOCUS_CONFLICT_ERROR_CODE = 'focus.conflict';

/** Error code of an agent's `remove_skills` that names the skill its creator set as the focus (ADR 020 §2). */
export const CREATOR_FOCUS_PROTECTED_ERROR_CODE = 'focus.creator_protected';
/** Brokered focus switch (`set_focus_skill`): the agent asks to make one of its skills the focus. */
export const SetFocusSkillPayloadSchema = z.object({
  skillId: z.string().min(1).max(SKILL_REF_MAX_LENGTH),
  requestMessageId: z.string().min(1),
});
export type SetFocusSkillPayload = z.infer<typeof SetFocusSkillPayloadSchema>;
/**
 * `scope` says how long the switch lasts: `run` when the creator chose the focus (the next run starts with the
 * creator's choice again, so nothing is stored), `persistent` otherwise (stored with the assignment). `focus` is what
 * the next run will use, which is the creator's focus for `run`.
 */
export const SetFocusSkillResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    scope: z.enum(['run', 'persistent']),
    skillId: z.string().min(1),
    focus: FocusStateSchema,
  }),
  z.object({ status: z.literal('error'), error: z.string().min(1), errorCode: z.string().min(1) }),
]);
export type SetFocusSkillResult = z.infer<typeof SetFocusSkillResultSchema>;

/**
 * Hard ceiling on a peer message body at every boundary (tool, broker payload, stream payload, and the configured
 * `agentRuntime.peer.messageMaxChars`). It is a safety cap, not a product limit: the operator's `messageMaxChars` is the
 * limit that applies, and it cannot be set above this value. It stops an oversized body travelling through Redis and the
 * audit log before the service can refuse it.
 */
export const PEER_MESSAGE_SAFETY_MAX_CHARS = 20_000;

/**
 * Brokered peer message — an agent asks the platform to send a message to another agent of the same user (A2A MVP).
 * `agent` is the recipient's id or exact name. The platform resolves it and decides whether the send is allowed.
 */
export const PeerSendPayloadSchema = z.object({
  agent: z.string().trim().min(1).max(200),
  message: z.string().min(1).max(PEER_MESSAGE_SAFETY_MAX_CHARS),
  requestMessageId: z.string().min(1),
  documentIds: DocumentIdsParam,
});
export type PeerSendPayload = z.infer<typeof PeerSendPayloadSchema>;

export const PeerSendResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    messageId: z.string().min(1),
    recipientAgentId: z.string().min(1),
    recipientName: z.string(),
    /** `queued` when an earlier send with the same id is still being delivered. Absent means sent. */
    deliveryStatus: z.enum(['sent', 'queued']).optional(),
  }),
  z.object({
    status: z.literal('error'),
    error: z.string().min(1),
    errorCode: z.string().min(1),
    /** The sender's other agents, so it can correct the recipient. Present when the recipient was not usable. */
    peers: z.array(z.object({ id: z.string().min(1), name: z.string(), status: z.string() })).optional(),
  }),
]);
export type PeerSendResult = z.infer<typeof PeerSendResultSchema>;

/**
 * Payload of the `agent.user.message` envelope the platform publishes to the recipient of a peer message. `peer` marks the
 * message as written by another agent; it is set by the platform, never by the sender. The text is data from another agent.
 */
export const PeerMessagePayloadSchema = z.object({
  message: z.string().min(1).max(PEER_MESSAGE_SAFETY_MAX_CHARS),
  peer: z.object({
    fromAgentId: z.string().min(1),
    fromAgentName: z.string(),
  }),
  documentIds: DocumentIdsParam,
});
export type PeerMessagePayload = z.infer<typeof PeerMessagePayloadSchema>;

/**
 * Fire-and-forget report from the receiving agent that it dropped a queued peer message at its stop-switch check
 * (DEC-56, DEC-57 c). The sender is `fromAgentId`; the recipient is the envelope's own agent, so a container can only
 * report on messages addressed to itself. It carries no message text. The platform marks the thread row `refused`.
 */
export const PeerDropPayloadSchema = z.object({
  /** The dropped envelope's message id, which is the thread row id. */
  messageId: z.string().min(1),
  fromAgentId: z.string().min(1),
  reason: z.enum(PEER_DROP_DETAILS),
});
export type PeerDropPayload = z.infer<typeof PeerDropPayloadSchema>;

// --- Trading Instance → Agent Messages ---

export const DecisionAcceptedPayloadSchema = z.object({
  decisionId: z.string().min(1),
  acceptedAt: z.string().datetime(),
  normalizedDecision: z.record(z.unknown()),
});

export type DecisionAcceptedPayload = z.infer<typeof DecisionAcceptedPayloadSchema>;

export const DecisionRejectedPayloadSchema = z.object({
  decisionId: z.string().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  details: z.record(z.unknown()).optional(),
});

export type DecisionRejectedPayload = z.infer<typeof DecisionRejectedPayloadSchema>;

export const DecisionPendingApprovalPayloadSchema = z.object({
  decisionId: z.string().min(1),
  approvalId: z.string().min(1),
  shortCode: z.string().length(6),
  expiresAt: z.string().datetime(),
  instrumentId: z.string().min(1),
  intent: z.string().min(1),
  targetSize: z.string().min(1),
  rationaleSummary: z.string().min(1),
});
export type DecisionPendingApprovalPayload = z.infer<typeof DecisionPendingApprovalPayloadSchema>;

export const PlanStatusPayloadSchema = z.object({
  decisionId: z.string().min(1),
  planId: z.string().min(1),
  status: z.enum(['created', 'executing', 'completed', 'failed']),
  action: z.string().min(1),
  venue: z.string().min(1),
  symbol: z.string().min(1),
  orderCount: z.number().int().min(0),
  reason: z.string().optional(),
});

export type PlanStatusPayload = z.infer<typeof PlanStatusPayloadSchema>;

export const ExecutionResultPayloadSchema = z.object({
  decisionId: z.string().min(1),
  planId: z.string().min(1),
  orders: z.array(z.record(z.unknown())),
  fills: z.array(z.record(z.unknown())),
  positionAfter: z.record(z.unknown()),
  executionFailed: z.boolean(),
  completedAt: z.string().datetime(),
});

export type ExecutionResultPayload = z.infer<typeof ExecutionResultPayloadSchema>;

export const GuardrailTriggeredPayloadSchema = z.object({
  scope: z.enum(['agent_guardrail', 'risk_gate']),
  code: z.string().min(1),
  message: z.string().min(1),
  decisionId: z.string().optional(),
  details: z.record(z.unknown()).optional(),
});

export type GuardrailTriggeredPayload = z.infer<typeof GuardrailTriggeredPayloadSchema>;

export const ReconciliationNoticePayloadSchema = z.object({
  severity: z.enum(['info', 'warn', 'critical']),
  eventType: z.enum(['match', 'observed_variance', 'drift_detected', 'drift_within_threshold', 'correction']),
  summary: z.string().min(1),
  details: z.record(z.unknown()).optional(),
  occurredAt: z.string().datetime(),
});

export type ReconciliationNoticePayload = z.infer<typeof ReconciliationNoticePayloadSchema>;

export const InstanceStatusPayloadSchema = z.object({
  status: z.enum(['starting', 'running', 'paused', 'stopped', 'crashed', 'degraded', 'recovering']),
  reason: z.string().optional(),
  /** Halt/crash cause code (e.g. 'strategy.config_invalid') when the platform knows it. */
  errorCode: z.string().optional(),
  /** Human-readable cause, including failing field paths, so the agent can remediate. */
  errorMessage: z.string().optional(),
  liveState: z.string().optional(),
  updatedAt: z.string().datetime(),
  /** Bots managed by this agent — injected after lifecycle changes so the agent has current status. */
  managedBots: z.array(z.object({
    id: z.string(),
    status: z.string(),
    /** Derived from strategy.type at read time — never stored in JSONB config */
    strategyPreset: z.string().optional(),
    symbol: z.string().optional(),
  })).optional(),
});

export type InstanceStatusPayload = z.infer<typeof InstanceStatusPayloadSchema>;

/** Tool-result message emitted by the platform back to an agent. */
export const ToolResultPayloadSchema = z.object({
  tool: z.string().min(1),
  status: z.enum(['ok', 'error']),
  message: z.string().min(1),
  botId: z.string().optional(),
  data: z.unknown().optional(),
});

export type ToolResultPayload = z.infer<typeof ToolResultPayloadSchema>;

// --- Market Monitor Payload Schemas ---

export const MarketWatchTriggeredPayloadSchema = z.object({
  eventId: z.string().min(1),
  monitorType: z.literal('watch_threshold'),
  watchId: z.string().min(1),
  symbol: z.string().min(1),
  chain: z.string().min(1),
  condition: z.enum(['above', 'below']),
  thresholdPrice: z.number(),
  currentPrice: z.number(),
  priceSource: z.string().min(1),
  stale: z.boolean(),
  note: z.string().optional(),
  triggeredAt: z.string().datetime(),
  purpose: WatchPurposeEnum.optional(),
  instrumentVenue: z.string().optional(),
  instrumentId: z.string().optional(),
  positionKey: z.string().optional(),
  /** Schema version from the triggering watch entry. Undefined for legacy watches. */
  schemaVersion: z.number().int().positive().optional(),
});

export type MarketWatchTriggeredPayload = z.infer<typeof MarketWatchTriggeredPayloadSchema>;

export const MarketDiscoveryDetectedPayloadSchema = z.object({
  eventId: z.string().min(1),
  monitorType: z.literal('discovery_delta'),
  symbol: z.string().min(1),
  network: z.string().min(1),
  address: z.string().min(1),
  reason: z.enum(['entered_top_set', 'reappeared_after_cooldown', 'multi_vector_confirmation']),
  rank: z.number().int().optional(),
  liquidityUsd: z.number().optional(),
  volume24hUsd: z.number().optional(),
  discoveryVectors: z.array(z.string()).optional(),
  detectedAt: z.string().datetime(),
});

export type MarketDiscoveryDetectedPayload = z.infer<typeof MarketDiscoveryDetectedPayloadSchema>;

export const MarketRegimeChangedPayloadSchema = z.object({
  eventId: z.string().min(1),
  monitorType: z.literal('regime_change'),
  benchmarkSymbol: z.string().min(1),
  previousState: z.string().min(1),
  currentState: z.string().min(1),
  details: z.record(z.unknown()).optional(),
  changedAt: z.string().datetime(),
});

export type MarketRegimeChangedPayload = z.infer<typeof MarketRegimeChangedPayloadSchema>;

export const AgentWakeSourceSchema = z.enum(['reminder', 'watch_threshold', 'discovery_delta', 'regime_change', 'scanner']);
export type AgentWakeSource = z.infer<typeof AgentWakeSourceSchema>;

// --- Hybrid Agent Decision Schema (single-shot LLM response) ---

export const HybridAgentDecisionSchema = z.object({
  instrumentId: z.string().min(1).optional(),
  symbol: z.string().min(1).optional(),
  intent: z.enum(['go_long', 'go_flat', 'skip', 'hold']),
  sizeUsd: z.number().optional(),
  reason: z.string().optional(),
}).refine((value) => value.instrumentId !== undefined || value.symbol !== undefined, {
  message: 'instrumentId or symbol is required',
});
export type HybridAgentDecision = z.infer<typeof HybridAgentDecisionSchema>;

// --- Message Type Constants ---

export const AGENT_MESSAGE_TYPES = {
  DECISION_SUBMIT: 'agent.decision.submit',
  LIFECYCLE_PAUSE: 'agent.lifecycle.pause_request',
  LIFECYCLE_STOP: 'agent.lifecycle.stop_request',
  RUNTIME_HEARTBEAT: 'agent.runtime.heartbeat',
  RUNTIME_SESSION_ENDED: 'agent.runtime.session_ended',
  PUBLISH_ARTIFACT: 'agent.artifact.publish',
  SEND_MESSAGE: 'agent.message.send',
  MANAGE_BOT: 'agent.manage_bot',
  BOT_QUERY: 'agent.bot.query',
  CONFIG_UPDATE: 'agent.config.update',
  MANAGE_AGENT_SKILLS: 'agent.manage_skills',
  REQUEST_CONNECTION: 'agent.request_connection',
  UPDATE_PROMPT: 'agent.update_prompt',
  SET_FOCUS_SKILL: 'agent.set_focus_skill',
  PEER_SEND: 'agent.peer.send',
  PEER_DROP: 'agent.peer.drop',
} as const;

export const INSTANCE_MESSAGE_TYPES = {
  CONTEXT_SNAPSHOT: 'instance.context.snapshot',
  DECISION_ACCEPTED: 'instance.decision.accepted',
  DECISION_REJECTED: 'instance.decision.rejected',
  DECISION_PENDING_APPROVAL: 'instance.decision.pending_approval',
  PLAN_STATUS: 'instance.plan.status',
  EXECUTION_RESULT: 'instance.execution.result',
  GUARDRAIL_TRIGGERED: 'instance.guardrail.triggered',
  RECONCILIATION_NOTICE: 'instance.reconciliation.notice',
  STATUS: 'instance.status',
  TOOL_RESULT: 'instance.tool.result',
  BOT_CONFIG_CHANGED: 'instance.bot.config_changed',
  JOURNAL_EVENT: 'instance.journal.event',
} as const;

export const MARKET_MONITOR_MESSAGE_TYPES = {
  WATCH_TRIGGERED: 'market.watch.triggered',
  DISCOVERY_DETECTED: 'market.discovery.detected',
  REGIME_CHANGED: 'market.regime.changed',
  AGENT_WAKE: 'agent.wake',
} as const;

// --- Runtime Activity Audit Event Types ---

/**
 * Curated operator-meaningful runtime audit events published by the agent
 * container into the inbound stream. These are persist-only with no business
 * side effects — they exist solely to populate the activity feed.
 */
export const AGENT_RUNTIME_ACTIVITY_TYPES = {
  TICK_STARTED: 'agent.tick.started',
  TICK_SKIPPED: 'agent.tick.skipped',
  TICK_COMPLETED: 'agent.tick.completed',
  SCOUT_HELD: 'agent.scout.held',
  SCOUT_ESCALATED: 'agent.scout.escalated',
  LLM_DISPATCH: 'agent.llm.dispatch',
  LLM_COMPLETED: 'agent.llm.completed',
  TOOL_CALL: 'agent.tool.call',
  TOOL_RESULT: 'agent.tool.result',
} as const;

// --- Runtime Activity Payload Schemas ---

export const TickStartedPayloadSchema = z.object({
  tickId: z.string().min(1),
  trigger: z.string().min(1),
  positionSide: z.string().optional(),
  hasWakeSignal: z.boolean(),
  /** Envelope ids of the user messages this tick handles. */
  userMessageIds: z.array(z.string().min(1)).optional(),
  /** Request ids of the connection wakes this tick handles. */
  connectionRequestIds: z.array(z.string().min(1)).optional(),
});
export type TickStartedPayload = z.infer<typeof TickStartedPayloadSchema>;

export const TickCompletedPayloadSchema = z.object({
  tickId: z.string().min(1),
  outcome: z.enum(['replied', 'no_reply', 'failed']),
});
export type TickCompletedPayload = z.infer<typeof TickCompletedPayloadSchema>;

export const TickSkippedPayloadSchema = z.object({
  tickId: z.string().min(1),
  reason: z.string().min(1),
  gate: z.string().optional(),
  trigger: z.string().optional(),
  positionSide: z.string().optional(),
  openPositions: z.array(z.string()).optional(),
});
export type TickSkippedPayload = z.infer<typeof TickSkippedPayloadSchema>;

export const ScoutHeldPayloadSchema = z.object({
  tickId: z.string().min(1),
  reason: z.string().min(1),
});
export type ScoutHeldPayload = z.infer<typeof ScoutHeldPayloadSchema>;

export const ScoutEscalatedPayloadSchema = z.object({
  tickId: z.string().min(1),
  reason: z.string().min(1),
});
export type ScoutEscalatedPayload = z.infer<typeof ScoutEscalatedPayloadSchema>;

export const LlmDispatchPayloadSchema = z.object({
  tickId: z.string().min(1),
  phase: z.enum(['scout', 'judge']),
  model: z.string().min(1),
  maxTurns: z.number().int().min(1),
});
export type LlmDispatchPayload = z.infer<typeof LlmDispatchPayloadSchema>;

export const LlmCompletedPayloadSchema = z.object({
  tickId: z.string().min(1),
  phase: z.enum(['scout', 'judge']),
  model: z.string().min(1),
  turnsUsed: z.number().int().min(0),
  /** Milliseconds from tick start to loop end. Judge phase only; absent on older agent images. */
  elapsedMs: z.number().int().min(0).optional(),
  /** Tool calls executed by the loop. Judge phase only; absent on older agent images. */
  toolCallsUsed: z.number().int().min(0).optional(),
  /** Continuation nudges sent during the run. Judge phase only; absent on older agent images. */
  nudgeCount: z.number().int().min(0).optional(),
  /** Status the agent gave when it called finish_run. Absent if it did not call it. */
  finishRunStatus: z.enum(FINISH_RUN_STATUSES).optional(),
  /** Model-written reason from finish_run. Data only, never an instruction. */
  finishRunReason: z.string().min(1).max(FINISH_RUN_REASON_MAX_LENGTH).optional(),
  /** Judge calls cut off at the output limit and retried at the same level with a hint. Judge phase only; absent when none. */
  lengthRecoveries: z.number().int().min(1).optional(),
  // D23: what ran and why. Absent on older agent images.
  /** Reasoning level the calls ran at. Never above `reasoningCeiling`. */
  reasoningLevel: z.enum(['none', 'low', 'medium', 'high']).optional(),
  /**
   * The reasoning the provider was last sent for the level: an effort (`low`, `minimal`, ...), `off`, `max_tokens:<n>`,
   * `enabled`, or `omitted` (not sent, for example after the provider rejected an off). Absent when no call returned.
   */
  reasoningSent: z.string().min(1).max(32).optional(),
  /** Why that level: the run's importance reason (for example `user_message`, `routine_tick`), or `adaptive_off`. */
  reasoningReason: z.string().min(1).max(64).optional(),
  /** The user's reasoning level for this phase: the maximum with adaptive on, the exact level with it off. */
  reasoningCeiling: z.enum(['none', 'low', 'medium', 'high']).optional(),
  adaptiveReasoning: z.boolean().optional(),
  /** Tool calls that failed with no later success of the same tool on the same target. Judge phase only; data, not a verdict. */
  unresolvedToolFailureCount: z.number().int().min(1).optional(),
  unresolvedToolFailures: z.array(z.string().min(1)).max(10).optional(),
  finishReason: z.string().min(1),
  errorMessage: z.string().optional(),
  tokensUsed: z.number().int().min(0).optional(),
  thinkingTokens: z.number().int().min(0).optional(),
});
export type LlmCompletedPayload = z.infer<typeof LlmCompletedPayloadSchema>;

export const RuntimeToolCallPayloadSchema = z.object({
  tickId: z.string().min(1),
  phase: z.enum(['scout', 'judge']),
  toolName: z.string().min(1),
  correlationId: z.string().min(1),
  /** Sanitised JSON-serialised tool-call arguments, truncated at 2048 chars. */
  args: z.string().max(2048).optional(),
});
export type RuntimeToolCallPayload = z.infer<typeof RuntimeToolCallPayloadSchema>;

export const RuntimeToolResultPayloadSchema = z.object({
  tickId: z.string().min(1),
  phase: z.enum(['scout', 'judge']),
  toolName: z.string().min(1),
  status: z.enum(['ok', 'error']),
  correlationId: z.string().min(1),
  summary: z.string().max(500).optional(),
  errorCode: z.string().max(120).optional(),
  errorOwner: z.enum(['platform', 'user', 'agent']).optional(),
});
export type RuntimeToolResultPayload = z.infer<typeof RuntimeToolResultPayloadSchema>;

export const ConfigUpdatePayloadSchema = z.object({
  /** The new unified agent config, or null to clear. */
  config: z.record(z.unknown()).nullable(),
});
export type ConfigUpdatePayload = z.infer<typeof ConfigUpdatePayloadSchema>;

/** Emitted when a user patches an agent-created bot's config via the HTTP API. */
export const BotConfigChangedPayloadSchema = z.object({
  botId: z.string().min(1),
  changedBy: z.literal('user'),
  previousExecutionMode: z.string().nullable(),
  newExecutionMode: z.string(),
  changedAt: z.string().datetime(),
});
export type BotConfigChangedPayload = z.infer<typeof BotConfigChangedPayloadSchema>;

export const JournalEventPayloadSchema = z.object({
  journalType: z.string().min(1),  // e.g., 'strategy.error', 'strategy.fatal', 'stream.disconnect'
  timestamp: z.string().optional(),
  detail: z.string().optional(),
});
export type JournalEventPayload = z.infer<typeof JournalEventPayloadSchema>;

/** Result schema for brokered skill management (add/remove). */
export const ManageAgentSkillsResultSchema = z.object({
  status: z.enum(['ok', 'error']),
  action: z.enum(['add', 'remove']),
  skillIds: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  error: z.string().optional(),
  errorCode: z.string().optional(),
});
export type ManageAgentSkillsResult = z.infer<typeof ManageAgentSkillsResultSchema>;

/** Result schema for a brokered connection request. */
export const ConnectionRequestResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    requestId: z.string().min(1),
    link: z.string().min(1),
    expiresAt: z.string().min(1),
  }),
  z.object({
    status: z.literal('error'),
    error: z.string().min(1),
    errorCode: z.string().min(1),
  }),
]);
export type ConnectionRequestResult = z.infer<typeof ConnectionRequestResultSchema>;

/**
 * Shared contract for a pending connection request stored in Redis. The API
 * redeem endpoint (A4) reads this record to issue a session and complete the
 * request; the worker broker writes it (A3).
 */
export const ConnectionRequestRecordSchema = z.object({
  requestId: z.string().min(1),
  token: z.string().min(1),
  agentId: z.string().min(1),
  userId: z.string().min(1),
  provider: z.string().min(1),
  status: z.enum(['pending', 'completed', 'declined', 'expired']),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});
export type ConnectionRequestRecord = z.infer<typeof ConnectionRequestRecordSchema>;

/** Map message type to its payload schema for validation */
export const MESSAGE_PAYLOAD_SCHEMAS: Record<string, z.ZodType> = {
  [AGENT_MESSAGE_TYPES.DECISION_SUBMIT]: DecisionSubmitPayloadSchema,
  [AGENT_MESSAGE_TYPES.LIFECYCLE_PAUSE]: PauseRequestPayloadSchema,
  [AGENT_MESSAGE_TYPES.LIFECYCLE_STOP]: StopRequestPayloadSchema,
  [AGENT_MESSAGE_TYPES.RUNTIME_HEARTBEAT]: HeartbeatPayloadSchema,
  [AGENT_MESSAGE_TYPES.RUNTIME_SESSION_ENDED]: SessionEndedPayloadSchema,
  [AGENT_MESSAGE_TYPES.PUBLISH_ARTIFACT]: ArtifactPublishPayloadSchema,
  [AGENT_MESSAGE_TYPES.SEND_MESSAGE]: SendMessagePayloadSchema,
  [AGENT_MESSAGE_TYPES.MANAGE_BOT]: ManageBotPayloadSchema,
  [AGENT_MESSAGE_TYPES.BOT_QUERY]: BotQueryPayloadSchema,
  [AGENT_MESSAGE_TYPES.CONFIG_UPDATE]: ConfigUpdatePayloadSchema,
  [AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS]: ManageAgentSkillsPayloadSchema,
  [AGENT_MESSAGE_TYPES.REQUEST_CONNECTION]: ConnectionRequestPayloadSchema,
  [AGENT_MESSAGE_TYPES.UPDATE_PROMPT]: UpdatePromptPayloadSchema,
  [AGENT_MESSAGE_TYPES.SET_FOCUS_SKILL]: SetFocusSkillPayloadSchema,
  [AGENT_MESSAGE_TYPES.PEER_SEND]: PeerSendPayloadSchema,
  [AGENT_MESSAGE_TYPES.PEER_DROP]: PeerDropPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.CONTEXT_SNAPSHOT]: ContextSnapshotPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.DECISION_ACCEPTED]: DecisionAcceptedPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.DECISION_REJECTED]: DecisionRejectedPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.DECISION_PENDING_APPROVAL]: DecisionPendingApprovalPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.PLAN_STATUS]: PlanStatusPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.EXECUTION_RESULT]: ExecutionResultPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.GUARDRAIL_TRIGGERED]: GuardrailTriggeredPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.RECONCILIATION_NOTICE]: ReconciliationNoticePayloadSchema,
  [INSTANCE_MESSAGE_TYPES.STATUS]: InstanceStatusPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.TOOL_RESULT]: ToolResultPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.BOT_CONFIG_CHANGED]: BotConfigChangedPayloadSchema,
  [INSTANCE_MESSAGE_TYPES.JOURNAL_EVENT]: JournalEventPayloadSchema,
  [MARKET_MONITOR_MESSAGE_TYPES.WATCH_TRIGGERED]: MarketWatchTriggeredPayloadSchema,
  [MARKET_MONITOR_MESSAGE_TYPES.DISCOVERY_DETECTED]: MarketDiscoveryDetectedPayloadSchema,
  [MARKET_MONITOR_MESSAGE_TYPES.REGIME_CHANGED]: MarketRegimeChangedPayloadSchema,
  [MARKET_MONITOR_MESSAGE_TYPES.AGENT_WAKE]: AgentWakePayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.TICK_STARTED]: TickStartedPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED]: TickSkippedPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.TICK_COMPLETED]: TickCompletedPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.SCOUT_HELD]: ScoutHeldPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.SCOUT_ESCALATED]: ScoutEscalatedPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.LLM_DISPATCH]: LlmDispatchPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.LLM_COMPLETED]: LlmCompletedPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_CALL]: RuntimeToolCallPayloadSchema,
  [AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_RESULT]: RuntimeToolResultPayloadSchema,
};

/**
 * Validate a full message envelope including its type-specific payload.
 */
export function validateMessage(raw: unknown): z.SafeParseReturnType<unknown, MessageEnvelope> {
  const envelopeResult = MessageEnvelopeSchema.safeParse(raw);
  if (!envelopeResult.success) return envelopeResult;

  const payloadSchema = MESSAGE_PAYLOAD_SCHEMAS[envelopeResult.data.type];
  if (!payloadSchema) {
    return {
      success: false,
      error: new z.ZodError([{
        code: 'custom',
        message: `Unknown message type: ${envelopeResult.data.type}`,
        path: ['type'],
      }]),
    };
  }

  const payloadResult = payloadSchema.safeParse(envelopeResult.data.payload);
  if (!payloadResult.success) {
    return {
      success: false,
      error: payloadResult.error,
    };
  }

  return envelopeResult;
}
