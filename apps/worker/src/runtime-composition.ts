import type { CapabilityReadiness, RuntimeDescriptor, RuntimeDescriptorUpdatePayload, ReminderWakeContext, WatchThresholdWakeContext, DiscoveryDeltaWakeContext, RegimeChangeWakeContext, ScannerWakeContext, MarketDiscoveryDetectedPayload, MarketRegimeChangedPayload, SkillIndexConfig } from '@herobids/domain';
import type { RegimeResult } from '@poshjosh/contracts';
import { CHILD_AGENT_MANAGEMENT_SKILL_ID, formatAgentGoalLiteralBlock, EMPTY_JOB_DEFAULT_TEXT, JOB_CHANGE_GUIDANCE, isBlankAgentGoal, AgentWakePayloadSchema, INSTANCE_MESSAGE_TYPES, shortMessageId } from '@herobids/domain';
import crypto from 'node:crypto';
import type { PromptTimingContext } from './prompt-timing-context.js';
import { formatPromptTimingContextLines, formatInterval } from './prompt-timing-context.js';
import type { HybridPricingIdentity, PositionIndicatorUpdate, SwapExecutionIdentity, SymbolFetchOutcome, WatchInstrumentIdentity, WatchPurpose, WatchCoverageLink } from '@poshjosh/contracts';
import type { CoverageEvaluationResult } from './position-coverage.js';
import { isAwaitingEntry, truncateHeadTail, UNKNOWN_AGENT_NAME, type ConversationWindowEntry, type MessageClass } from './conversation-window.js';
import { parseDocumentNoticeText } from '@herobids/documents/agent-document-notice';
import { isUserMessageType } from './tick-gate-state.js';
import { fmtUsd } from './fmt.js';
import { renderSkillPromptParts } from './skill-prompt.js';
import { buildAccountLines } from './portfolio-lines.js';
import type { ReminderRecord } from './reminders/reminder-record.js';

type FreshnessState = 'fresh' | 'stale' | 'unavailable';

/**
 * Strategy-side scan/score contract consumed by the runtime composition (the
 * `TechnicalScanState.signals` field). Relocated here from the now-deleted
 * `market-intelligence/preset-scan-contracts.ts` (whose remaining exports were
 * assessment-only and deleted with H5). Declarations only.
 */
export interface ScoredSignal {
  symbol: string;
  instrumentId: string;
  venue?: string;
  venueType?: 'orderbook' | 'swap';
  pricingIdentity?: HybridPricingIdentity;
  swapExecutionIdentity?: SwapExecutionIdentity;
  confidence: number;
  reasons: string[];
  intent: 'go_long' | 'go_short';
  indicators: {
    rsi?: number;
    macdHistogram?: number;
    volumeRatio?: number;
    breakingResistance?: boolean;
    breakingSupport?: boolean;
    choch?: 'bullish' | 'bearish' | null;
    priceAboveVwap?: boolean;
  };
}

export interface RuntimeFreshness {
  state: FreshnessState;
  ageMs?: number;
  provider?: string;
  note?: string;
}

export interface RuntimePortfolioSummary {
  exposureUsd: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  drawdownPct: number | null;
  /** Traderton `availableCapital`: max(0, equity - marginUsed). Not the configured allocation. */
  availableCapitalUsd: number | null;
  netDelta: number | null;
  freshness: RuntimeFreshness;
  /** Traderton `initialCapital`: the configured allocation for the current period. */
  initialCapitalUsd: number | null;
  /** Traderton `equity` (agent-direct scope). Never derived locally. */
  equityUsd: number | null;
  marginUsedUsd: number | null;
  returnPct: number | null;
  /** Peak equity behind `drawdownPct`, as reported by the boundary. */
  peakEquityUsd: number | null;
  /** Fee-adjusted all-time realized P&L; unchanged by capital edits. */
  lifetimeRealizedPnlUsd: number | null;
  /** Realized P&L since `capitalChangedAt` (equals lifetime when never edited). */
  pnlSinceCapitalChangeUsd: number | null;
  capitalChangedAt: string | null;
  /** False when some open position has no mark, so unrealized P&L and equity are partial. */
  unrealizedComplete: boolean | null;
  /** False means P&L and equity exclude funding payments. Null until a summary is read. */
  fundingIncluded: boolean | null;
  /** Boundary read time (ISO) of the account summary these figures come from. */
  asOf: string | null;
}

export interface RuntimePositionSnapshot {
  instrumentId: string;
  side: string;
  size: string;
  entryPrice: string | null;
  unrealizedPnlUsd: number | null;
  openedAt: string | null;
  holdDurationMinutes: number | null;
  venueType: 'perps' | 'dex' | 'unknown';
  freshness: RuntimeFreshness;
}

export interface RuntimeEventSummary {
  type: string;
  summary: string;
  createdAt: string;
}

export interface RuntimeReminderContext {
  wakeId: string;
  reminderId: string | null;
  message: string;
  requestedAt: string | null;
  scheduledBy: 'scout' | 'judge';
  key?: string;
  repeatEveryMs?: number;
  scheduledFor?: string;
  missedOccurrences?: number;
  nextTriggerAt?: string;
}

/**
 * Build a {@link RuntimeReminderContext} from a reminder wake. Shared by the two
 * population sites (`drainNewestWakeIntoMarketWake` buffered-wake path and
 * `applyRuntimeMessage` runtime-group path) so the carried fields stay in sync.
 */
export function toRuntimeReminderContext(
  wakeId: string,
  requestedAt: string | null,
  ctx: ReminderWakeContext,
): RuntimeReminderContext {
  return {
    wakeId,
    reminderId: ctx.reminderId,
    message: ctx.message,
    requestedAt,
    scheduledBy: ctx.scheduledBy,
    key: ctx.key,
    repeatEveryMs: ctx.repeatEveryMs,
    scheduledFor: ctx.scheduledFor,
    missedOccurrences: ctx.missedOccurrences,
    nextTriggerAt: ctx.nextTriggerAt,
  };
}

export interface RuntimeMarketWakeContext {
  wakeId: string;
  source: 'watch_threshold' | 'discovery_delta' | 'regime_change' | 'scanner';
  reason: string;
  requestedAt: string | null;
  context: WatchThresholdWakeContext | DiscoveryDeltaWakeContext | RegimeChangeWakeContext | ScannerWakeContext;
}

/**
 * A buffered `agent.wake` envelope captured by the wake consumer group
 * (`agent-market-wake`). Carries the full wake payload so the tick can
 * reconstruct `currentMarketWake` even when the runtime consumer group
 * (`agent-runtime`) never sees the message.
 */
export interface PendingWakeSignalBufferEntry {
  wakeId: string;
  source: string;
  reason: string;
  requestedAt: string | null;
  context: unknown;
  receivedAt: number;
}

/**
 * Extract a full wake-envelope buffer entry from a parsed `agent.wake` message
 * payload. Returns null when the envelope is not an `agent.wake`.
 *
 * Redis Streams delivers each message to only ONE consumer group. The wake
 * group may consume an `agent.wake` before the runtime group ever sees it, so
 * the wake context must be buffered here (not re-read) to be visible to the
 * tick. Safe defaults are used for missing fields.
 *
 * NOTE: `InstanceEventPublisher.publish` nests the wake fields (`wakeId`,
 * `source`, `reason`, `requestedAt`, `context`) under `envelope.payload` — the
 * same place the runtime-group path reads them. So this parses
 * `AgentWakePayloadSchema` against `envelope.payload`, giving a validated
 * `source` and typed `context`. A legacy FLAT envelope (fields at the top
 * level) falls back to the top-level reads, so both shapes keep working. A
 * payload that fails validation also falls back, degrading gracefully (an
 * unknown source makes isScannerWake false and the scanner-gated gate handles
 * non-scanner sources).
 */
export function bufferWakeEnvelope(
  envelope: Record<string, unknown>,
  receivedAt: number,
): PendingWakeSignalBufferEntry | null {
  if (envelope['type'] !== 'agent.wake') {
    return null;
  }
  const parsed = AgentWakePayloadSchema.safeParse(envelope['payload']);
  if (parsed.success) {
    const wake = parsed.data;
    return {
      wakeId: wake.wakeId,
      source: wake.source,
      reason: wake.reason,
      requestedAt: wake.requestedAt ?? null,
      context: wake.context ?? null,
      receivedAt,
    };
  }
  // Legacy flat envelope (fields at the top level) or an unvalidatable payload.
  return {
    wakeId: String(envelope['wakeId'] ?? ''),
    source: String(envelope['source'] ?? 'unknown'),
    reason: String(envelope['reason'] ?? 'wake signal received'),
    requestedAt: envelope['requestedAt'] ? String(envelope['requestedAt']) : null,
    context: envelope['context'] ?? null,
    receivedAt,
  };
}

/**
 * A scanner wake whose `scannerKind` is a user-initiated strategy review
 * (`assessment_review` / `preset_review`). These must be drained ahead of the
 * routine `signal_scoring` wakes so a continuous stream of scanner signals
 * cannot permanently defer a creator's review request (see bug report
 * `docs/bug-reports/2026/10/12/001-review-wake-superseded-by-signal-wakes.md`).
 */
function isReviewScannerWake(entry: PendingWakeSignalBufferEntry): boolean {
  if (entry.source !== 'scanner') return false;
  const ctx = entry.context as { scannerKind?: unknown } | null | undefined;
  return ctx?.scannerKind === 'assessment_review' || ctx?.scannerKind === 'preset_review';
}

/**
 * Drain the buffered wake envelope when `currentMarketWake` is not already set
 * (e.g. the runtime consumer group did not consume the wake).
 *
 * Selection order (priority-aware, then newest-first within a tier):
 *  1. The newest review scanner wake (`assessment_review` / `preset_review`) —
 *     a user-initiated request that must not be deferred by routine signals.
 *  2. Otherwise the newest buffered wake (the previous behaviour).
 *
 * The drained wake is reconstructed as either a `RuntimeMarketWakeContext`
 * (market-source wakes) or a `RuntimeReminderContext` (`source === 'reminder'`).
 * A reminder-source wake is deliberately NOT cast into the market-wake `source`
 * union — reminders are returned on the `reminder` field so the caller can set
 * `currentReminder` and the D5 session gate sees the buffered reminder.
 *
 * Returns the updated buffer (with the drained entry removed) and at most one of
 * `wake` / `reminder` (both null when there is nothing to drain or the current
 * wake is already set).
 */
export function drainNewestWakeIntoMarketWake(
  buffer: PendingWakeSignalBufferEntry[],
  currentMarketWake: RuntimeMarketWakeContext | null,
): {
  buffer: PendingWakeSignalBufferEntry[];
  wake: RuntimeMarketWakeContext | null;
  reminder: RuntimeReminderContext | null;
} {
  if (currentMarketWake !== null || buffer.length === 0) {
    return { buffer, wake: null, reminder: null };
  }

  // Prefer the newest review wake (user-initiated) over routine signal wakes.
  // Falls back to the newest entry when no review wake is buffered.
  let drainIndex = buffer.length - 1;
  for (let i = buffer.length - 1; i >= 0; i--) {
    if (isReviewScannerWake(buffer[i]!)) {
      drainIndex = i;
      break;
    }
  }

  const selected = buffer[drainIndex]!;
  const remaining = buffer.filter((_, i) => i !== drainIndex);
  if (selected.source === 'reminder') {
    const ctx = selected.context as ReminderWakeContext;
    const reminder = toRuntimeReminderContext(selected.wakeId, selected.requestedAt, ctx);
    return { buffer: remaining, wake: null, reminder };
  }
  const wake: RuntimeMarketWakeContext = {
    wakeId: selected.wakeId,
    source: selected.source as RuntimeMarketWakeContext['source'],
    reason: selected.reason,
    requestedAt: selected.requestedAt,
    context: selected.context as RuntimeMarketWakeContext['context'],
  };
  return { buffer: remaining, wake, reminder: null };
}

/**
 * Split out buffered connection wakes so they are recorded as events and never
 * drained into `currentMarketWake`, where a scanner-gated agent would suppress them.
 */
export function takeConnectionWakes(buffer: PendingWakeSignalBufferEntry[]): {
  buffer: PendingWakeSignalBufferEntry[];
  connection: PendingWakeSignalBufferEntry[];
} {
  return {
    buffer: buffer.filter((entry) => entry.source !== 'connection'),
    connection: buffer.filter((entry) => entry.source === 'connection'),
  };
}

export interface RuntimeVenueSignal {
  kind: 'perps' | 'dex';
  instrument: string;
  venue: string;
  fields: Array<{ label: string; value: string }>;
  freshness: RuntimeFreshness;
}

export interface RuntimeActiveWatch {
  watchId: string;
  symbol: string;
  chain: string;
  address?: string;
  resolvedSymbol?: string;
  resolvedChain?: string;
  resolvedAddress?: string;
  condition: 'above' | 'below';
  thresholdPrice: number;
  note?: string;
  lastConditionMet: boolean | null;
  lastCheckedAt?: string;
  /** Semantic purpose — tells the runtime what this watch is for. */
  purpose?: WatchPurpose;
  /** Schema version discriminator from the canonical WatchEntry. */
  schemaVersion?: number;
  /** Links this watch to a specific actor, position, or intent group. */
  coverage?: WatchCoverageLink;
  /** Canonical venue + instrument identity resolved from the trading system's instrument repository. */
  instrument?: WatchInstrumentIdentity;
}

export interface RuntimeActiveWatchSummary {
  totalCount: number;
  uniqueCount: number;
  lines: string[];
  overflowCount: number;
}

export interface RuntimeMarketSnapshot {
  symbol: string | null;
  price: number | null;
  freshness: RuntimeFreshness;
}

export type { HybridPricingIdentity } from '@poshjosh/contracts';

// ─── Scanner health classification ─────────────────────────────────────────

/** Operator-facing scanner health status derived from scan outcomes. */
export type ScannerHealth = 'healthy_no_signal' | 'healthy_signals' | 'data_path_failure' | 'overlap_skipped' | 'no_candidates';

export interface ScannerHealthResult {
  status: ScannerHealth;
  reason: string;
}

export interface TechnicalScanState {
  timestamp: string;
  scanIntervalMs: number;
  regimeResult: RegimeResult | null;
  signals: ScoredSignal[];
  positionIndicators: PositionIndicatorUpdate[];
  summary: { scanned: number; rejected: number; passed: number };
  /** Structured per-symbol fetch outcomes for scanner health observability. */
  symbolOutcomes: SymbolFetchOutcome[];
  /** Count of discovered candidates (before bounding/selection). */
  discovered: number;
  /** Count of symbols selected for candle fetch (after bounding, includes open-position exits). */
  symbolsSelected: number;
  /** Count of symbols with eligible candle data (fetched + empty). */
  eligible: number;
  /** Count of symbols that returned non-empty candles. */
  fetched: number;
  /** Count of symbols classified as unsupported by the provider. */
  unsupported: number;
  /** Count of symbols that encountered transient fetch failures. */
  fetchFailures: number;
  /** Count of symbols skipped because the circuit breaker is open. */
  breakerSkips?: number;
  /** Count of signals generated. */
  signalsGenerated: number;
  /** Whether this scan was skipped due to an overlapping scan already in progress. */
  overlapSkipped?: boolean;
  /**
   * Pricing identity sidecar keyed by instrumentId.
   * Carries enough information for the hybrid USD-to-base conversion path to
   * safely reprice each signal — perps use chain='hyperliquid', DEX uses
   * chain + address identity.
   */
  pricingIdentities?: Record<string, HybridPricingIdentity>;
  /** Operator-facing scanner health classification derived from scan outcomes. */
  /** Scanner health classification — populated by {@link completeTechnicalScan}. */
  scannerHealth?: ScannerHealthResult;
}

export interface RuntimeSessionCosts {
  llmTokensUsed: number;
  hiddenReasoningTokensUsed: number;
  llmCostUsd: number;
  estimatedServerCostUsdPerHour: number;
}

export interface RuntimePerformanceInputs {
  startingCapitalUsd: number | null;
  winRate: number | null;
  riskAdjustedReturn: number | null;
  drawdownPct: number | null;
  netPnlUsd: number | null;
  peakEquityUsd: number | null;
}

export interface RuntimeQueuedWakeSignal {
  source: string;
  reason: string;
  receivedAt: number;
}

/** Pending market-monitor context-only events (no agent.wake). Accumulated between ticks. */
export interface PendingMarketEvent {
  eventId: string;
  type: 'market.discovery.detected' | 'market.regime.changed';
  receivedAt: number;
  payload: MarketDiscoveryDetectedPayload | MarketRegimeChangedPayload;
}

/**
 * Local view of an upcoming economic event, read tolerantly from the
 * `get_economic_calendar` boundary payload. The renderer reads exactly these 7
 * fields; the boundary payload is not re-validated beyond object-ness (see
 * `parseEconomicCalendarBoundaryPayload` in `venue-intelligence.ts`).
 */
export interface EconomicEventView {
  /** ISO-8601 datetime string (UTC) */
  time: string;
  /** Currency code (USD, EUR, GBP, etc.) */
  currency: string;
  /** Event name */
  event: string;
  /** Impact level */
  impact: 'high' | 'medium' | 'low';
  /** Forecast value (null if none) */
  forecast: string | null;
  /** Previous value (null if none) */
  previous: string | null;
  /** Source ids that contributed to this normalized event */
  sources: string[];
}

/** Longest reminder message shown in a list or an event line; the full text is in the "now due" block and `list_reminders`. */
const REMINDER_LIST_MESSAGE_MAX_CHARS = 120;

/** A reminder message on one line, cut on a word boundary with an ellipsis when it is longer than `maxChars`. */
export function summarizeReminderMessage(message: string, maxChars = REMINDER_LIST_MESSAGE_MAX_CHARS): { text: string; cut: boolean } {
  const oneLine = message.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return { text: oneLine, cut: false };
  let end = maxChars;
  const lastSpace = oneLine.lastIndexOf(' ', maxChars);
  if (lastSpace >= maxChars * 0.6) end = lastSpace;
  const lastUnit = oneLine.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
  return { text: `${oneLine.slice(0, end).trimEnd()}…`, cut: true };
}

export type ActivityTimelineEvent =
  | { kind: 'USER'; text: string; timestamp: number }
  /** A message written by another agent of the same user (A2A MVP). Never counted as the user's. */
  | { kind: 'PEER'; fromAgentId: string; fromAgentName: string; text: string; timestamp: number }
  /** A child agent's report to its running parent (send_message). Attributed to the child, never shown as the user's. */
  | { kind: 'CHILD_REPORT'; fromAgentId: string; fromAgentName: string; messageClass: MessageClass; text: string; timestamp: number }
  /** A memory write. Only the key is shown in the prompt; the agent reads the value from its memory. */
  | { kind: 'MEMORY'; action: 'set' | 'delete'; key: string; timestamp: number }
  | { kind: 'DECISION'; text: string; timestamp: number };

/**
 * Adds a memory write to the timeline. An earlier write to the same key is dropped, so repeated writes to one key take
 * one slot and the timeline keeps room for other events.
 */
export function pushMemoryTimelineEvent(
  timeline: ActivityTimelineEvent[],
  event: Extract<ActivityTimelineEvent, { kind: 'MEMORY' }>,
): ActivityTimelineEvent[] {
  return [...timeline.filter((existing) => !(existing.kind === 'MEMORY' && existing.key === event.key)), event];
}

export interface RuntimeSessionMetrics {
  decisionsSubmitted: number;
  decisionsAccepted: number;
  decisionsRejected: number;
  decisionsPendingApproval: number;
  lastPnlSummary: string | null;
  lastPositionSide: string | null;
  currentReminder: RuntimeReminderContext | null;
  /**
   * The agent's scheduled reminders, refreshed each tick from Redis (sorted by
   * triggerAt, capped at the operator `promptMaxEntries`). Unlike
   * `currentReminder` these persist across ticks and are NOT reset at tick end.
   */
  scheduledReminders: ReminderRecord[];
  /** Total scheduled reminders before the prompt cap, for the "…and N more" line. */
  scheduledRemindersTotal: number;
  currentMarketWake: RuntimeMarketWakeContext | null;
  degradedCapabilities: Array<{ dependency: string; summary: string; guidance: string }>;
  managedBots: Array<{ id: string; status: string; strategyPreset?: string; symbol?: string }> | null;
  market: RuntimeMarketSnapshot;
  portfolio: RuntimePortfolioSummary;
  openPositions: RuntimePositionSnapshot[];
  activeWatches: RuntimeActiveWatch[];
  activeWatchSummary: RuntimeActiveWatchSummary | null;
  recentEvents: RuntimeEventSummary[];
  venueSignals: RuntimeVenueSignal[];
  regime: {
    result: RegimeResult | null;
    freshness: RuntimeFreshness;
  };
  sessionCosts: RuntimeSessionCosts;
  performance: RuntimePerformanceInputs;
  lastTechnicalScan?: TechnicalScanState;
  /** Agent memory snapshot loaded at tick start. Null until first load. */
  agentMemory: Record<string, { value: unknown; updatedAt?: string }> | null;
  /** Queued wake signals received between ticks. Drained at tick start. */
  queuedWakeSignals: RuntimeQueuedWakeSignal[];
  /** Chronological activity timeline interleaving peer messages, memory writes, and decisions. */
  activityTimeline: ActivityTimelineEvent[];
  /** The Conversation window: user and agent messages, oldest first. Own buffer, separate from `activityTimeline`. */
  conversationWindow: ConversationWindowEntry[];
  /** True once an entry has been dropped from `conversationWindow` (or hydration found older rows than it holds). */
  hasEarlierMessages: boolean;
  /** Position coverage evaluation from structured watch metadata (purpose, instrument, coverage links). */
  positionCoverage: CoverageEvaluationResult | null;
  /** Pending market-monitor context-only events (no agent.wake). Accumulated between ticks. */
  pendingMarketContext: PendingMarketEvent[];
  /** Upcoming economic events for context injection. Null when calendar is disabled or unavailable. */
  macroEvents: EconomicEventView[] | null;
  /** Timestamp (epoch ms) up to which user messages have been replied to. Null until first reply / hydration. Single coarse conversation marker. */
  answeredUpToTs: number | null;
}

export interface RuntimeCompositionState {
  runtimeDescriptor: RuntimeDescriptor;
  sessionStartMs: number;
  /** True once a successful get_account_summary has been folded into portfolio state. */
  accountSummaryApplied: boolean;
  tickCount: number;
  context: RuntimeCompositionContext;
  metrics: RuntimeSessionMetrics;
  /**
   * Per-session state for external skills.sh skills (Phase 4 T5/T7). Populated
   * by the install-at-start loop and mutated by `read_skill`. Not persisted —
   * a restart reinstalls and forgets loaded bodies (the agent reloads on demand).
   */
  externalSkills: ExternalSkillSessionState;
}

/**
 * Per-session external-skill state (Phase 4). Keyed by canonical `owner/repo/skill`.
 * `availability` is set once at agent start. What `read_skill` returns is never kept here: it lives in the run's
 * history only (ADR 020 §4).
 */
export interface ExternalSkillSessionState {
  availability: Map<string, { available: boolean; name: string; description: string; unavailableReason?: string }>;
  /**
   * The installed instructions of the focus skill when it is an external skill, read at the start of each run. The
   * system prompt inlines them every run, so they survive a restart (the focus is stored).
   */
  focusBody: { ref: string; body: string } | null;
  /** Latest backend tool visibility per approved ref, replaced on each discovery pass. */
  toolReport: Map<string, { outcome: string; toolNames: string[]; droppedTools: Array<{ name: string; reason: string }> }>;
  /**
   * One line per `metadata.requires` word of an external skill and its state (skill requirements plan 001), set when
   * the requirements are resolved at start or by add_skills. Only validated words, platform skill slugs and fixed text.
   */
  requirementLines: Map<string, string[]>;
}

export interface RuntimeCompositionContext {
  workspaceRoot: string | null;
  /** How many direct children the agent has, read every tick. Absent: unknown (a failed read), which shows nothing about children. */
  childCount?: number;
  /** True for a child agent, whose creator is the one who instructs it. Its prompt names the creator as well as the user. */
  isChild?: boolean;
}

export interface RuntimeContextBlock {
  id: string;
  title: string;
  content: string;
  provider: string;
}

export interface PromptEnrichmentPolicy {
  memory: { enabled: boolean; maxInlineKeys: number };
  judgeHistory: { hybridMaxResponses: number; tickMaxDisplayed: number };
  configReference: { enabled: boolean };
  queuedSignals: { enabled: boolean; max: number };
  wakeEmphasis: { enabled: boolean };
  activityTimeline: { enabled: boolean; maxEvents: number };
  conversation: { enabled: boolean; maxMessages: number; olderMessageMaxChars: number };
}

export interface RuntimeContextProvider {
  id: string;
  costTier: 'free' | 'cheap' | 'expensive';
  section: 'static' | 'dynamic';
  requiredFamilies: string[];
  trimOrder: number;
  preserveWhenTrimmed?: boolean;
  build: (state: RuntimeCompositionState, policy?: PromptEnrichmentPolicy) => RuntimeContextBlock | null;
}

const DEFAULT_SERVER_COST_PER_HOUR_USD = 0.02;
const MAX_RECENT_EVENTS = 6;
const MAX_ACTIVE_WATCHES_IN_CONTEXT = 10;
const MAX_ACTIVE_WATCH_NOTE_CHARS = 40;
const DEFAULT_MAX_SIGNALS_IN_CONTEXT = 10;

export function buildTechnicalContextBlock(
  scan: TechnicalScanState,
  config?: { maxSignalsInContext?: number },
): string | null {
  const ageMs = Date.now() - Date.parse(scan.timestamp);
  if (ageMs > 2 * scan.scanIntervalMs) {
    return null;
  }

  const maxSignals = config?.maxSignalsInContext ?? DEFAULT_MAX_SIGNALS_IN_CONTEXT;
  const topSignals = scan.signals.slice(0, maxSignals);

  if (topSignals.length === 0 && scan.regimeResult === null && scan.positionIndicators.length === 0) {
    return null;
  }

  const lines: string[] = [];
  lines.push('## Technical Scan Results');

  const regimePart = scan.regimeResult !== null
    ? `Regime: ${scan.regimeResult.pass ? 'PASS' : 'BLOCK'} (ADX ${scan.regimeResult.details.adxValue.toFixed(0)}, ${scan.regimeResult.details.emaAlignment} alignment)`
    : 'Regime: not evaluated';
  lines.push(`Last scan: ${scan.timestamp} | ${regimePart}`);

  if (topSignals.length > 0) {
    lines.push('');
    lines.push('### Top Signals (ranked by confidence)');
    lines.push('| Symbol | Confidence | RSI | MACD | Volume | CHOCH | Reasons |');
    lines.push('|--------|-----------|-----|------|--------|-------|---------|');
    for (const signal of topSignals) {
      const rsiStr = signal.indicators.rsi !== undefined ? String(signal.indicators.rsi.toFixed(0)) : '—';
      const macdStr = signal.indicators.macdHistogram === undefined
        ? '—'
        : signal.indicators.macdHistogram > 0
          ? '+bullish crossover'
          : signal.indicators.macdHistogram < 0
            ? '—bearish'
            : '—';
      const volStr = signal.indicators.volumeRatio !== undefined
        ? `${signal.indicators.volumeRatio.toFixed(1)}x`
        : '—';
      const chochStr = signal.indicators.choch ? signal.indicators.choch : '—';
      const reasons = signal.reasons.join(', ');
      lines.push(`| ${signal.symbol} | ${signal.confidence.toFixed(2)} | ${rsiStr} | ${macdStr} | ${volStr} | ${chochStr} | ${reasons} |`);
    }
  }

  const { scanned, rejected, passed } = scan.summary;
  lines.push('');
  lines.push(`### Rejected\n${scanned} instruments scanned, ${rejected} rejected (${passed} passed filters)`);

  if (scan.positionIndicators.length > 0) {
    const openIndicators = scan.positionIndicators.filter((p) => p.side === 'long');
    if (openIndicators.length > 0) {
      lines.push('');
      lines.push('### Open Positions (indicator update)');
      lines.push('| Symbol | Side | Entry | RSI | Signal |');
      lines.push('|--------|------|-------|-----|--------|');
      for (const ind of openIndicators) {
        const entryStr = ind.entryPrice !== undefined ? `$${ind.entryPrice.toFixed(4)}` : '—';
        const rsiStr = ind.rsi !== undefined ? String(ind.rsi.toFixed(0)) : '—';
        const noteStr = ind.signalNote ?? '—';
        lines.push(`| ${ind.symbol} | ${ind.side} | ${entryStr} | ${rsiStr} | ${noteStr} |`);
      }
    }
  }

  return lines.join('\n');
}

function unavailableFreshness(note: string): RuntimeFreshness {
  return { state: 'unavailable', note };
}

function freshFreshness(provider?: string): RuntimeFreshness {
  return { state: 'fresh', provider };
}

function watchPriority(watch: RuntimeActiveWatch): number {
  if (watch.lastConditionMet === true) {
    return 0;
  }
  if (watch.lastConditionMet === null) {
    return 1;
  }
  return 2;
}

function compareWatchEntries(left: RuntimeActiveWatch, right: RuntimeActiveWatch): number {
  return watchPriority(left) - watchPriority(right)
    || left.chain.localeCompare(right.chain)
    || left.symbol.localeCompare(right.symbol)
    || left.condition.localeCompare(right.condition)
    || left.thresholdPrice - right.thresholdPrice;
}

function watchSummaryKey(watch: RuntimeActiveWatch): string {
  return JSON.stringify([
    watch.chain,
    watch.symbol,
    watch.condition,
    watch.thresholdPrice,
  ]);
}

function mergeWatchEntry(existing: { watch: RuntimeActiveWatch; count: number }, incoming: RuntimeActiveWatch): void {
  existing.count += 1;

  const existingPriority = watchPriority(existing.watch);
  const incomingPriority = watchPriority(incoming);

  if (incomingPriority < existingPriority) {
    existing.watch = {
      ...incoming,
      note: incoming.note ?? existing.watch.note,
      lastCheckedAt: incoming.lastCheckedAt ?? existing.watch.lastCheckedAt,
    };
    return;
  }

  if (!existing.watch.note && incoming.note) {
    existing.watch = {
      ...existing.watch,
      note: incoming.note,
    };
  }

  if (!existing.watch.lastCheckedAt && incoming.lastCheckedAt) {
    existing.watch = {
      ...existing.watch,
      lastCheckedAt: incoming.lastCheckedAt,
    };
  }
}

function formatWatchNote(note: string | undefined): string {
  if (!note) {
    return '';
  }

  const compactNote = note.replace(/\s+/g, ' ').trim();
  if (compactNote.length <= MAX_ACTIVE_WATCH_NOTE_CHARS) {
    return compactNote;
  }

  return `${compactNote.slice(0, MAX_ACTIVE_WATCH_NOTE_CHARS - 1)}…`;
}

function formatWatchStatus(lastConditionMet: boolean | null): string {
  if (lastConditionMet === true) {
    return 'met';
  }
  if (lastConditionMet === false) {
    return 'not_met';
  }
  return 'unknown';
}

export function summarizeActiveWatches(watches: RuntimeActiveWatch[]): RuntimeActiveWatchSummary {
  const grouped = new Map<string, { watch: RuntimeActiveWatch; count: number }>();

  for (const watch of watches) {
    const key = watchSummaryKey(watch);
    const existing = grouped.get(key);
    if (existing) {
      mergeWatchEntry(existing, watch);
      continue;
    }
    grouped.set(key, { watch, count: 1 });
  }

  const orderedGroups = [...grouped.values()].sort((left, right) => compareWatchEntries(left.watch, right.watch));
  const visibleGroups = orderedGroups.slice(0, MAX_ACTIVE_WATCHES_IN_CONTEXT);
  const overflowCount = Math.max(0, orderedGroups.length - visibleGroups.length);

  return {
    totalCount: watches.length,
    uniqueCount: grouped.size,
    overflowCount,
    lines: visibleGroups.map(({ watch, count }) => {
      const status = formatWatchStatus(watch.lastConditionMet);
      const countSuffix = count > 1 ? ` x${count}` : '';
      const noteSuffix = formatWatchNote(watch.note);
      const noteSegment = noteSuffix ? ` — ${noteSuffix}` : '';
      const purposePrefix = watch.purpose?.trim() ? `[${watch.purpose}] ` : '';
      return `${purposePrefix}${watch.symbol} (${watch.chain}) ${watch.condition} $${watch.thresholdPrice} status=${status}${countSuffix}${noteSegment}`;
    }),
  };
}

function formatCurrency(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'unavailable';
  }
  // Use compact format for values >= 10,000 to save tokens
  if (Math.abs(value) >= 10_000) return fmtUsd(value);
  return `$${value.toFixed(2)}`;
}

function formatUsdAmount(raw: string | null | undefined): string {
  if (!raw) return '$0.00';
  const n = Number(raw);
  if (!Number.isFinite(n)) return `$${raw}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatFreshness(freshness: RuntimeFreshness): string {
  if (freshness.state === 'unavailable') {
    return freshness.note ? `unavailable (${freshness.note})` : 'unavailable';
  }

  if (freshness.state === 'stale') {
    const ageLabel = freshness.ageMs !== undefined
      ? `stale ${Math.max(1, Math.round(freshness.ageMs / 60_000))}m`
      : 'stale';
    return freshness.note ? `${ageLabel} (${freshness.note})` : ageLabel;
  }

  return freshness.provider ? `fresh via ${freshness.provider}` : 'fresh';
}

function trimText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}...`;
}

function pushRecentEvent(state: RuntimeCompositionState, type: string, summary: string): void {
  state.metrics.recentEvents.push({
    type,
    summary,
    createdAt: new Date().toISOString(),
  });
  while (state.metrics.recentEvents.length > MAX_RECENT_EVENTS) {
    state.metrics.recentEvents.shift();
  }
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const match = value.match(/-?\d+(?:\.\d+)?/);
    if (match) {
      const parsed = Number(match[0]);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function normalizeWinRatePercent(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }

  if (value >= 0 && value <= 1) {
    return value * 100;
  }

  return value;
}

function refreshDerivedPerformanceInputs(state: RuntimeCompositionState): void {
  const { portfolio, performance } = state.metrics;
  // Equity, capital, peak and drawdown come from the Traderton boundary; nothing
  // is derived from available capital or inferred once per session.
  const netPnlUsd = portfolio.equityUsd !== null && portfolio.initialCapitalUsd !== null
    ? portfolio.equityUsd - portfolio.initialCapitalUsd
    : (portfolio.realizedPnlUsd ?? 0) + (portfolio.unrealizedPnlUsd ?? 0);
  performance.netPnlUsd = netPnlUsd;
  performance.startingCapitalUsd = portfolio.initialCapitalUsd;
  performance.peakEquityUsd = portfolio.peakEquityUsd;
  performance.drawdownPct = portfolio.drawdownPct;

  const startingCapitalUsd = performance.startingCapitalUsd;
  const elapsedHours = Math.max((Date.now() - state.sessionStartMs) / 3_600_000, 1 / 60);
  if (startingCapitalUsd !== null && startingCapitalUsd > 0) {
    const pnlReturnPct = (netPnlUsd / startingCapitalUsd) * 100;
    state.metrics.performance.riskAdjustedReturn = pnlReturnPct / Math.sqrt(elapsedHours);
  } else {
    performance.riskAdjustedReturn = null;
  }
}

function inferVenueType(state: RuntimeCompositionState, instrumentId: string): RuntimePositionSnapshot['venueType'] {
  const tradingConnections = state.runtimeDescriptor.grantedConnectionsByFamily['trading'] ?? [];
  const providers = new Set(tradingConnections.map((connection) => connection.provider.toLowerCase()));
  const hasPerpsBindings = providers.has('hyperliquid') || providers.has('bybit');
  const hasDexBindings = providers.has('jupiter') || providers.has('1inch');

  if (hasDexBindings && !hasPerpsBindings) {
    return 'dex';
  }

  if (hasPerpsBindings && !hasDexBindings) {
    return 'perps';
  }

  if (/[/:]/.test(instrumentId)) {
    return 'dex';
  }

  if (/perp/i.test(instrumentId)) {
    return 'perps';
  }

  return 'unknown';
}

function formatVisibleTools(runtimeDescriptor: RuntimeDescriptor): string {
  const tools = new Set<string>();
  for (const skill of runtimeDescriptor.resolvedSkills) {
    for (const tool of skill.requiredTools) {
      tools.add(tool);
      if (tools.size >= runtimeDescriptor.budgets.maxVisibleToolSchemas) {
        break;
      }
    }
    if (tools.size >= runtimeDescriptor.budgets.maxVisibleToolSchemas) {
      break;
    }
  }
  return [...tools].join(', ') || 'none';
}

function hasTradingCapability(runtimeDescriptor: RuntimeDescriptor): boolean {
  if ((runtimeDescriptor.grantedConnectionsByFamily['trading']?.length ?? 0) > 0) {
    return true;
  }

  if (runtimeDescriptor.readinessByFamily['trading']) {
    return true;
  }

  return runtimeDescriptor.resolvedSkills.some((skill) => skill.capabilityFamilies.includes('trading'));
}

const WORKSPACE_CONTEXT_TOOL_NAMES = new Set([
  'execute_code',
  'read_file',
  'read_file_lines',
  'search_files',
  'list_files',
  'write_file',
  'append_file',
  'edit_file',
  'delete_file',
  'stat_file',
]);

function hasVisibleWorkspacePathTooling(state: RuntimeCompositionState): boolean {
  return getVisibleToolNames(state).some((tool) => WORKSPACE_CONTEXT_TOOL_NAMES.has(tool));
}

function renderReadinessLine(family: string, readiness: CapabilityReadiness): string {
  const connectionSuffix = readiness.connectionId ? ` connection=${readiness.connectionId}` : '';
  const reasonSuffix = readiness.reasons.length > 0 ? ` reasons=${readiness.reasons.join('; ')}` : '';
  return `${family}: ${readiness.state} (${readiness.agentEligibility}${connectionSuffix}${reasonSuffix})`;
}

const PROVIDER_VENUE_DETAILS: Record<string, { type: string; tradeInstrumentHint: string }> = {
  hyperliquid: {
    type: 'perpetuals',
    tradeInstrumentHint: 'trade instruments use base tickers (e.g. "BTC", "SOL")',
  },
  bybit: {
    type: 'perpetuals',
    tradeInstrumentHint: 'trade instruments use base tickers (e.g. "BTC", "ETH")',
  },
  jupiter: {
    type: 'swap / DEX',
    tradeInstrumentHint: 'trade instruments use pair symbols (e.g. "SOL/USDC", "ETH/USDC")',
  },
  '1inch': {
    type: 'swap / DEX',
    tradeInstrumentHint: 'trade instruments use pair symbols (e.g. "ETH/USDC", "WBTC/USDC")',
  },
};

function formatTradingVenueLine(provider: string): string {
  const details = PROVIDER_VENUE_DETAILS[provider.toLowerCase()];
  if (!details) {
    return `- ${provider} (unknown)`;
  }
  return `- ${provider} (${details.type}) — ${details.tradeInstrumentHint}`;
}

function getEffectiveTradingConnections(state: RuntimeCompositionState): typeof state.runtimeDescriptor.grantedConnectionsByFamily[string] {
  const connections = state.runtimeDescriptor.grantedConnectionsByFamily['trading'] ?? [];
  const executableConnections = connections.filter((connection) => connection.readiness.effectiveReady);
  if (executableConnections.length <= 1) return executableConnections;

  const defaultConnectionId = state.runtimeDescriptor.defaultConnectionByFamily['trading'];
  if (defaultConnectionId) {
    const defaultConnection = executableConnections.find((connection) => connection.connectionId === defaultConnectionId);
    if (defaultConnection) return [defaultConnection];
  }

  const defaultConnection = executableConnections.find((connection) => connection.isDefault);
  if (defaultConnection) return [defaultConnection];

  // No explicit default metadata — surface all executable connections rather than guessing.
  return executableConnections;
}

function getEffectiveEmailConnections(state: RuntimeCompositionState): typeof state.runtimeDescriptor.grantedConnectionsByFamily[string] {
  const connections = state.runtimeDescriptor.grantedConnectionsByFamily['email'] ?? [];
  return connections.filter((c) => c.readiness.effectiveReady);
}

function computePerformanceSummary(state: RuntimeCompositionState): string {
  const elapsedHours = Math.max(0, (Date.now() - state.sessionStartMs) / 3_600_000);
  const llmCost = state.metrics.sessionCosts.llmCostUsd;
  const serverCost = elapsedHours * state.metrics.sessionCosts.estimatedServerCostUsdPerHour;
  const durationMinutes = Math.round((Date.now() - state.sessionStartMs) / 60_000);
  const durationLabel = durationMinutes >= 60
    ? `${Math.floor(durationMinutes / 60)}h ${durationMinutes % 60}m`
    : `${durationMinutes}m`;
  const lines = [
    '## Performance Summary',
    `LLM cost this session: ${formatCurrency(llmCost)}`,
    `Estimated server cost: ${formatCurrency(serverCost)}`,
    `Session duration: ${durationLabel}`,
  ];

  // Same gate as the other trading context providers: the trading family is ready or granted.
  // Trading metrics only make sense for an agent that trades; other agents would see meaningless zeros.
  const tradingFamilyAvailable = Boolean(
    state.runtimeDescriptor.readinessByFamily['trading'] || state.runtimeDescriptor.grantedConnectionsByFamily['trading'],
  );
  if (tradingFamilyAvailable) {
    const netPnlUsd = state.metrics.performance.netPnlUsd
      ?? ((state.metrics.portfolio.realizedPnlUsd ?? 0) + (state.metrics.portfolio.unrealizedPnlUsd ?? 0));
    const netAfterCosts = netPnlUsd - llmCost - serverCost;
    const winRate = state.metrics.performance.winRate;
    const drawdownPct = state.metrics.performance.drawdownPct ?? state.metrics.portfolio.drawdownPct;
    lines.push(
      `Net P&L (after estimated costs): ${formatCurrency(netAfterCosts)}`,
      `Win rate: ${winRate === null ? 'unavailable' : `${winRate.toFixed(0)}%`}`,
      `Drawdown: ${drawdownPct === null ? 'unavailable' : `${Math.abs(drawdownPct).toFixed(1)}%`}`,
    );
  }

  return lines.join('\n');
}

/**
 * Produces a stable digest from pending market context events.
 * Only hashes type + eventId pairs for stability — NOT timestamps.
 * Returns "__none__" when the buffer is empty.
 */
export function computeMarketEventDigest(events: PendingMarketEvent[]): string {
  if (events.length === 0) return '__none__';
  const normalized = events.map(e => ({ type: e.type, eventId: e.eventId }));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export const RUNTIME_CONTEXT_PROVIDERS: RuntimeContextProvider[] = [
  {
    id: 'core-platform',
    costTier: 'free',
    section: 'static',
    requiredFamilies: [],
    trimOrder: 0,
    preserveWhenTrimmed: true,
    build: (state) => ({
      id: 'corePlatformContext',
      title: 'Core Platform',
      provider: 'core-platform',
      content: [
        `Agent ID: ${state.runtimeDescriptor.agentId}`,
        ...(hasTradingCapability(state.runtimeDescriptor)
          ? [
              `Authorization mode: ${state.runtimeDescriptor.authorizationMode}`,
            ]
          : []),
        ...(state.runtimeDescriptor.authorizationMode === 'approval_required'
          ? ['Trade approval required — your submit_decision calls will be recorded for user review. No trade executes until the user approves with /yes <code> or rejects with /no <code>. Include the short code shown in the approval response when telling the user how to respond.']
          : []),
        ...(state.context.workspaceRoot && hasVisibleWorkspacePathTooling(state)
          ? [
              `Workspace root: ${state.context.workspaceRoot}`,
              'Use paths relative to workspace root, such as log.txt or folder/output.txt.',
            ]
          : []),
      ].join('\n'),
    }),
  },
  {
    // The "check your children every run" duty of `child-agent-management` (ADR 020 Consequences, plan 003 C1). The skill
    // is a capability skill, so its text is in the prompt only when it is the focus; this block carries the duty to an
    // agent that has children whichever skill is the focus.
    id: 'children',
    costTier: 'free',
    section: 'static',
    requiredFamilies: [],
    trimOrder: 0,
    preserveWhenTrimmed: true,
    build: (state) => {
      const childCount = state.context.childCount ?? 0;
      if (childCount <= 0) return null;
      const skill = state.runtimeDescriptor.resolvedSkills.find((candidate) => candidate.id === CHILD_AGENT_MANAGEMENT_SKILL_ID);
      // Without the skill the child tools are not visible, and when the skill is the focus its text already says this.
      if (!skill || state.runtimeDescriptor.focus?.skillId === skill.id) return null;
      return {
        id: 'children',
        title: 'Child Agents',
        provider: 'children',
        content: `You have ${childCount} child agent${childCount === 1 ? '' : 's'}. Check on them at the start of each run with \`list_child_agents\`. Read \`${skill.slug ?? skill.id}\` with \`read_skill\` for how to manage them.`,
      };
    },
  },
  {
    id: 'trading-venue',
    costTier: 'free',
    section: 'static',
    requiredFamilies: ['trading'],
    trimOrder: 0,
    preserveWhenTrimmed: true,
    build: (state) => {
      const connections = getEffectiveTradingConnections(state);
      if (connections.length === 0) return null;

      const lines = connections.map((c) => formatTradingVenueLine(c.provider));

      return {
        id: 'tradingVenue',
        title: 'Trading Venue',
        provider: 'trading-venue',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'email-connection',
    costTier: 'free',
    section: 'static',
    requiredFamilies: ['email'],
    trimOrder: 0,
    preserveWhenTrimmed: true,
    build: (state) => {
      const connections = getEffectiveEmailConnections(state);
      if (connections.length === 0) return null;

      const defaultId = state.runtimeDescriptor.defaultConnectionByFamily['email'];
      const lines = connections.map((c) => {
        const email = (c.profile as Record<string, unknown> | null)?.email ?? c.label;
        const isDefault = c.connectionId === defaultId || c.isDefault;
        return `- ${email} (connectionId: ${c.connectionId})${isDefault ? ' [DEFAULT]' : ''}`;
      });

      lines.push('To send from a specific account, pass fromConnectionId to send_email.');

      return {
        id: 'emailConnection',
        title: 'Email Connections',
        provider: 'email-connection',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'agent-memory',
    costTier: 'cheap',
    section: 'static',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state, policy) => {
      if (!policy?.memory.enabled) return null;
      const mem = state.metrics.agentMemory;
      if (!mem || Object.keys(mem).length === 0) return null;

      const entries = Object.entries(mem);
      // Sort by updatedAt desc (most recent first), unset/parseable go last
      entries.sort(([, a], [, b]) => {
        const aTs = a.updatedAt ? Date.parse(a.updatedAt) : 0;
        const bTs = b.updatedAt ? Date.parse(b.updatedAt) : 0;
        if (Number.isFinite(aTs) && Number.isFinite(bTs)) return bTs - aTs;
        if (Number.isFinite(aTs)) return -1;
        if (Number.isFinite(bTs)) return 1;
        return 0;
      });

      const maxInline = policy.memory.maxInlineKeys;
      const inline = entries.slice(0, maxInline);
      const overflow = entries.slice(maxInline);

      const lines = inline.map(([key, entry]) => {
        const ts = entry.updatedAt ? ` (${new Date(entry.updatedAt).toISOString().substring(0, 19)})` : '';
        const val = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
        return `**${key}**${ts}: ${val}`;
      });

      if (overflow.length > 0) {
        const overflowKeys = overflow.map(([k]) => k).join(', ');
        lines.push(`Older keys: ${overflowKeys} (+${overflow.length} more — use list_memory_keys tool)`);
      }

      return {
        id: 'agentMemory',
        title: 'Agent Memory',
        provider: 'agent-memory',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'trading-config-reference',
    costTier: 'cheap',
    section: 'static',
    requiredFamilies: ['trading'],
    trimOrder: 99,
    preserveWhenTrimmed: false,
    build: (state, policy) => {
      if (!policy?.configReference.enabled) return null;

      const desc = state.runtimeDescriptor;
      const lines: string[] = [];
      if (desc.guardrails.dailyMaxLossPct != null) {
        lines.push(`Daily loss limit (rolling 24h realized loss): ${desc.guardrails.dailyMaxLossPct}% of equity — when reached, new positions are blocked until losses roll out of the 24h window, but go_flat and decrease remain available to manage existing positions`);
      } else if (desc.guardrails.dailyLossLimit) {
        lines.push(`Daily loss limit (rolling 24h realized loss): ${formatUsdAmount(desc.guardrails.dailyLossLimit)} — when reached, new positions are blocked until losses roll out of the 24h window, but go_flat and decrease remain available to manage existing positions`);
      }
      if (desc.guardrails.maxDrawdownPct != null) lines.push(`Max drawdown: ${desc.guardrails.maxDrawdownPct}% of peak equity`);
      if (desc.guardrails.maxBots != null) lines.push(`Max concurrent bots: ${desc.guardrails.maxBots}`);
      if (desc.guardrails.maxOpenPositions != null) lines.push(`Max open positions: ${desc.guardrails.maxOpenPositions}`);
      if (desc.guardrails.maxPositionSizePct != null) lines.push(`Max position size: ${desc.guardrails.maxPositionSizePct}%`);
      if (desc.guardrails.capital) lines.push(`Capital: ${formatUsdAmount(desc.guardrails.capital)}`);
      lines.push('Per-trade stop-loss and take-profit should be set via submit_decision. An operator backstop applies if levels are missing.');

      return {
        id: 'tradingGuardrails',
        title: 'Trading Guardrails',
        provider: 'trading-config-reference',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'readiness-summary',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 0,
    preserveWhenTrimmed: true,
    build: (state) => {
      const readinessLines = Object.entries(state.runtimeDescriptor.readinessByFamily);
      if (readinessLines.length === 0) return null;
      return {
        id: 'readinessSummary',
        title: 'Capability Readiness',
        provider: 'readiness-summary',
        content: readinessLines.map(([family, readiness]) => renderReadinessLine(family, readiness)).join('\n'),
      };
    },
  },
  {
    id: 'reminder-context',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state) => {
      const reminder = state.metrics.currentReminder;
      if (!reminder) {
        return null;
      }

      const lines = [
        `Message: ${reminder.message}`,
        `Requested at: ${reminder.requestedAt ?? 'unavailable'}`,
        `Reminder ID: ${reminder.reminderId ?? 'unavailable'}`,
        `Wake ID: ${reminder.wakeId}`,
      ];

      lines.push(
        reminder.repeatEveryMs !== undefined
          ? `Repeats every: ${formatInterval(reminder.repeatEveryMs)}`
          : 'One-shot',
      );
      if (reminder.scheduledFor !== undefined) {
        lines.push(`Scheduled for: ${reminder.scheduledFor}`);
      }
      if (reminder.missedOccurrences !== undefined && reminder.missedOccurrences > 0) {
        lines.push(`Missed occurrences: ${reminder.missedOccurrences}`);
      }
      if (reminder.nextTriggerAt !== undefined) {
        lines.push(`Next occurrence: ${reminder.nextTriggerAt}`);
      }

      return {
        id: 'reminderContext',
        title: 'A reminder you set for yourself is now due',
        provider: 'reminder-context',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'scheduled-reminders',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state) => {
      const reminders = state.metrics.scheduledReminders;
      if (reminders.length === 0) {
        return null;
      }

      let anyShortened = false;
      const lines = reminders.map((r) => {
        const parts: string[] = [];
        if (r.key !== undefined) {
          parts.push(`[${r.key}]`);
        }
        const message = summarizeReminderMessage(r.message);
        anyShortened ||= message.cut;
        parts.push(message.text);
        const suffix: string[] = [];
        if (r.repeatEveryMs !== undefined) {
          suffix.push(`repeats every ${formatInterval(r.repeatEveryMs)}`);
        }
        if (r.lastFiredAt !== undefined) {
          suffix.push(`last fired ${r.lastFiredAt}`);
        }
        suffix.push(`next ${r.triggerAt}`);
        return `- ${parts.join(' ')} — ${suffix.join('; ')}`;
      });

      const hidden = state.metrics.scheduledRemindersTotal - reminders.length;
      if (hidden > 0) {
        lines.push(`…and ${hidden} more (use list_reminders)`);
      }
      if (anyShortened) {
        lines.push('Long messages are shortened here; use list_reminders for the full text.');
      }

      return {
        id: 'scheduledReminders',
        title: 'Your scheduled reminders',
        provider: 'scheduled-reminders',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'queued-signals',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state, policy) => {
      if (!policy?.queuedSignals.enabled) return null;
      const signals = state.metrics.queuedWakeSignals;
      if (signals.length === 0) return null;

      const now = Date.now();
      const lines = signals.map((s) => {
        const ageSec = Math.round((now - s.receivedAt) / 1000);
        const ageLabel = ageSec < 60 ? `${ageSec}s ago` : `${Math.round(ageSec / 60)}m ago`;
        return `${s.source}: ${s.reason} (${ageLabel})`;
      });

      return {
        id: 'queuedSignals',
        title: 'Queued Wake Signals',
        provider: 'queued-signals',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'activity-timeline',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 2,
    preserveWhenTrimmed: false,
    build: (state, policy) => {
      if (!policy?.activityTimeline.enabled) return null;
      const events = state.metrics.activityTimeline;
      if (!events || events.length === 0) return null;

      const lines = events.map((e) => {
        const ts = new Date(e.timestamp).toISOString().substring(11, 16); // HH:MM
        if (e.kind === 'USER') return `${ts} [USER] ${e.text}`;
        if (e.kind === 'PEER') return formatPeerLine(e);
        if (e.kind === 'CHILD_REPORT') return `${ts} ${childReportTag(e.fromAgentName, e.fromAgentId, e.messageClass)} ${jsonQuoteSingleLine(e.text)}`;
        if (e.kind === 'MEMORY') return `${ts} [MEMORY] ${e.action} ${e.key}`;
        /* DECISION */ return `${ts} [DECISION] ${e.text}`;
      });

      return {
        id: 'activityTimeline',
        title: 'Activity Timeline',
        provider: 'activity-timeline',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'watch-trigger-context',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state, policy) => {
      const wake = state.metrics.currentMarketWake;
      if (!wake || wake.source !== 'watch_threshold') {
        return null;
      }
      const ctx = wake.context as WatchThresholdWakeContext;
      const emphasis = policy?.wakeEmphasis.enabled ? '\n→ Prioritize evaluating and acting on this signal.' : '';
      return {
        id: 'watchTriggerContext',
        title: 'Watch Trigger Context',
        provider: 'watch-trigger-context',
        content: [
          `Summary: ${wake.reason}`,
          `Watch ID: ${ctx.watchId}`,
          `Symbol: ${ctx.symbol} (${ctx.chain})`,
          `Condition: ${ctx.condition} ${ctx.thresholdPrice}`,
          `Current price: ${ctx.currentPrice}`,
          `Stale: ${String(ctx.stale)}`,
          `Triggered at: ${ctx.triggeredAt}`,
        ].join('\n') + emphasis,
      };
    },
  },
  {
    id: 'discovery-trigger-context',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state, policy) => {
      const wake = state.metrics.currentMarketWake;
      if (!wake || wake.source !== 'discovery_delta') {
        return null;
      }
      const ctx = wake.context as DiscoveryDeltaWakeContext;
      const rank = ctx.rank !== undefined ? String(ctx.rank) : 'unavailable';
      const liquidity = fmtUsd(ctx.liquidityUsd);
      const volume = fmtUsd(ctx.volume24hUsd);
      const emphasis = policy?.wakeEmphasis.enabled ? '\n→ Prioritize evaluating and acting on this signal.' : '';
      return {
        id: 'discoveryTriggerContext',
        title: 'Discovery Trigger Context',
        provider: 'discovery-trigger-context',
        content: [
          `Summary: ${wake.reason}`,
          `Symbol: ${ctx.symbol} (${ctx.network})`,
          `Reason: ${ctx.reason}`,
          `Rank: ${rank}`,
          `Liquidity: ${liquidity}`,
          `Volume 24h: ${volume}`,
          `Detected at: ${ctx.detectedAt}`,
        ].join('\n') + emphasis,
      };
    },
  },
  {
    id: 'regime-change-context',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state, policy) => {
      const wake = state.metrics.currentMarketWake;
      if (!wake || wake.source !== 'regime_change') {
        return null;
      }
      const ctx = wake.context as RegimeChangeWakeContext;
      const emphasis = policy?.wakeEmphasis.enabled ? '\n→ Prioritize evaluating and acting on this signal.' : '';
      return {
        id: 'regimeChangeContext',
        title: 'Regime Change Context',
        provider: 'regime-change-context',
        content: [
          `Summary: ${wake.reason}`,
          `Benchmark: ${ctx.benchmarkSymbol}`,
          `Previous state: ${ctx.previousState}`,
          `Current state: ${ctx.currentState}`,
          `Changed at: ${ctx.changedAt}`,
        ].join('\n') + emphasis,
      };
    },
  },
  {
    id: 'pending-market-context',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 80,
    preserveWhenTrimmed: true,
    build: (state) => {
      const events = state.metrics.pendingMarketContext;
      if (events.length === 0) return null;

      const lines = events.map(e => {
        if (e.type === 'market.discovery.detected') {
          const p = e.payload as MarketDiscoveryDetectedPayload;
          return `• [Discovery] ${p.symbol} (${p.network}) — ${p.reason}`;
        } else {
          const p = e.payload as MarketRegimeChangedPayload;
          return `• [Regime] ${p.benchmarkSymbol}: ${p.previousState} → ${p.currentState}`;
        }
      });

      return {
        id: 'pendingMarketContext',
        title: '📊 Market Context',
        provider: 'pending-market-context',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'degraded-capabilities',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 2,
    preserveWhenTrimmed: true,
    build: (state) => {
      if (state.metrics.degradedCapabilities.length === 0) {
        return null;
      }

      return {
        id: 'degradedCapabilities',
        title: 'Degraded Capabilities',
        provider: 'degraded-capabilities',
        content: state.metrics.degradedCapabilities
          .map((entry) => `${entry.summary}\nGuidance: ${entry.guidance}`)
          .join('\n'),
      };
    },
  },
  {
    id: 'portfolio-summary',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 1,
    preserveWhenTrimmed: true,
    build: (state) => ({
      id: 'portfolioSummary',
      title: 'Portfolio Summary',
      provider: 'portfolio-summary',
      content: [
        `Exposure: ${formatCurrency(state.metrics.portfolio.exposureUsd)}`,
        ...buildAccountLines(state.metrics.portfolio, Date.now()),
        `Net delta: ${state.metrics.portfolio.netDelta === null ? 'unavailable' : state.metrics.portfolio.netDelta.toFixed(2)}`,
        `Freshness: ${formatFreshness(state.metrics.portfolio.freshness)}`,
      ].join('\n'),
    }),
  },
  {
    id: 'macro-economic',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 2,
    preserveWhenTrimmed: true,
    build: (state) => {
      const events = state.metrics.macroEvents;
      if (!events || events.length === 0) return null;

      // Defensive renderer-side cap — mirrors marketData.economicCalendar.maxEventsInContext default.
      // The actual cap is applied by the provider before writing to macroEvents (Step 7).
      const maxEvents = 20;
      const displayEvents = events.slice(0, maxEvents);

      const uniqueCurrencies = [...new Set(displayEvents.map(e => e.currency))].sort();
      const uniqueSources = [...new Set(displayEvents.flatMap(e => e.sources))].sort();

      const lines: string[] = [];
      lines.push('## Upcoming Economic Events');
      lines.push(`Currencies: ${uniqueCurrencies.join(', ')}. Sources: ${uniqueSources.join(', ')}.`);
      lines.push('');
      lines.push('| Time (UTC) | Currency | Event | Impact | Forecast | Previous |');
      lines.push('|------------|----------|-------|--------|----------|----------|');

      for (const event of displayEvents) {
        const timeShort = event.time.replace('T', ' ').substring(0, 16);
        const forecast = event.forecast ?? '—';
        const previous = event.previous ?? '—';
        lines.push(`| ${timeShort} | ${event.currency} | ${event.event} | ${event.impact} | ${forecast} | ${previous} |`);
      }

      return {
        id: 'macroEconomicEvents',
        title: 'Upcoming Economic Events',
        provider: 'macro-economic',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'open-positions',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 2,
    preserveWhenTrimmed: true,
    build: (state) => ({
      id: 'openPositions',
      title: 'Open Positions',
      provider: 'open-positions',
      content: state.metrics.openPositions.length === 0
        ? 'No open positions.'
        : state.metrics.openPositions.map((position) => [
            `${position.instrumentId}: ${position.side} size=${position.size}`,
            `entry=${position.entryPrice ?? 'unavailable'} unrealized=${formatCurrency(position.unrealizedPnlUsd)} hold=${position.holdDurationMinutes === null ? 'unavailable' : `${position.holdDurationMinutes}m`}`,
            `freshness=${formatFreshness(position.freshness)}`,
          ].join(' | ')).join('\n'),
    }),
  },
  {
    id: 'position-coverage',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 2,
    preserveWhenTrimmed: true,
    build: (state) => {
      const coverage = state.metrics.positionCoverage;
      if (!coverage || coverage.totalOpenPositions === 0) {
        return null;
      }

      const lines: string[] = [];

      // Triggered protective watches — most actionable, show first
      const triggered = coverage.positions.filter((p) => p.triggeredProtectiveWatch);
      if (triggered.length > 0) {
        for (const p of triggered) {
          const staleFlag = p.staleProtectiveWatch ? ' [STALE]' : '';
          lines.push(`[TRIGGERED]${staleFlag} ${p.positionKey} — protective watch triggered`);
        }
      }

      // Uncovered positions — those without watch-based protective coverage.
      // Distinguish between truly unprotected (no watch + no native) vs
      // native-protected (has in-process stopLoss/takeProfit but no watch).
      const uncovered = coverage.positions.filter((p) => !p.hasProtectiveCoverage);
      if (uncovered.length > 0) {
        for (const p of uncovered) {
          if (p.hasNativeProtection) {
            lines.push(`[NATIVE_PROTECTED] ${p.positionKey} — in-process exit levels armed (no protective watch)`);
          } else {
            lines.push(`[UNCOVERED] ${p.positionKey} — no protective watch or native exit levels`);
          }
        }
      }

      // Positions protected by both a watch AND native exit levels —
      // the strongest protection state.
      const dualProtected = coverage.positions.filter(
        (p) => p.hasProtectiveCoverage && p.hasNativeProtection,
      );
      if (dualProtected.length > 0) {
        for (const p of dualProtected) {
          lines.push(`[PROTECTED] ${p.positionKey} — watch + in-process exit levels`);
        }
      }

      // All-covered summary when no lines were generated above
      if (lines.length === 0) {
        const staleFlag = coverage.hasStaleProtectiveWatch ? ' (some stale)' : '';
        lines.push(`All positions covered${staleFlag} (no protective watches triggered)`);
      }

      return {
        id: 'positionCoverage',
        title: 'Position Coverage',
        provider: 'position-coverage',
        content: lines.join('\n'),
      };
    },
  },
  {
    id: 'active-watches',
    costTier: 'free',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 3,
    preserveWhenTrimmed: true,
    build: (state) => {
      const summary = state.metrics.activeWatchSummary ?? summarizeActiveWatches(state.metrics.activeWatches);
      if (summary.totalCount === 0) {
        return null;
      }
      return {
        id: 'activeWatches',
        title: `Active Watches (${summary.totalCount} total, ${summary.uniqueCount} unique)`,
        provider: 'active-watches',
        content: [
          ...summary.lines,
          ...(summary.overflowCount > 0 ? [`+ ${summary.overflowCount} more unique watches not shown`] : []),
        ].join('\n'),
      };
    },
  },
  {
    id: 'regime-summary',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 3,
    preserveWhenTrimmed: true,
    build: (state) => {
      const regime = state.metrics.regime.result;
      if (!regime) {
        return {
          id: 'regimeSummary',
          title: 'Market Regime',
          provider: 'regime-summary',
          content: `Regime: unavailable (${formatFreshness(state.metrics.regime.freshness)})`,
        };
      }

      return {
        id: 'regimeSummary',
        title: 'Market Regime',
        provider: 'regime-summary',
        content: [
          `Pass: ${regime.pass ? 'yes' : 'no'}`,
          `Benchmark: ${regime.details.benchmarkSymbol} @ ${regime.details.currentPrice.toFixed(2)}`,
          `ADX: ${regime.details.adxValue.toFixed(1)} | EMA alignment: ${regime.details.emaAlignment} | Structure: ${regime.details.marketStructure}`,
          `VWAP: ${regime.details.priceAboveVwap ? 'above' : 'below'} | Choppy: ${regime.details.choppy ? 'yes' : 'no'}`,
          `Reasons: ${regime.reasons.join('; ')}`,
          `Freshness: ${formatFreshness(state.metrics.regime.freshness)}`,
        ].join('\n'),
      };
    },
  },
  {
    id: 'technical-scan',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 4,
    preserveWhenTrimmed: true,
    build: (state) => {
      const scan = state.metrics.lastTechnicalScan;
      if (!scan) return null;
      const content = buildTechnicalContextBlock(scan);
      if (!content) return null;
      return {
        id: 'technicalScan',
        title: 'Technical Scan Results',
        provider: 'technical-scan',
        content,
      };
    },
  },
  {
    id: 'venue-intelligence',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 5,
    preserveWhenTrimmed: false,
    build: (state) => {
      if (state.metrics.venueSignals.length === 0) {
        return null;
      }

      return {
        id: 'venueIntelligence',
        title: 'Venue Intelligence',
        provider: 'venue-intelligence',
        content: state.metrics.venueSignals.map((signal) => [
          `${signal.instrument} (${signal.venue}, ${signal.kind})`,
          ...signal.fields.map((field) => `  - ${field.label}: ${field.value}`),
          `  - Freshness: ${formatFreshness(signal.freshness)}`,
        ].join('\n')).join('\n'),
      };
    },
  },
  {
    id: 'recent-events',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: [],
    trimOrder: 5,
    preserveWhenTrimmed: false,
    build: (state) => {
      if (state.metrics.recentEvents.length === 0) return null;
      return {
        id: 'recentEvents',
        title: 'Recent Events',
        provider: 'recent-events',
        content: state.metrics.recentEvents.map((event) => `${event.createdAt}: ${event.summary}`).join('\n'),
      };
    },
  },
  {
    id: 'managed-bots',
    costTier: 'cheap',
    section: 'dynamic',
    requiredFamilies: ['trading'],
    trimOrder: 6,
    preserveWhenTrimmed: false,
    build: (state) => ({
      id: 'managedBots',
      title: 'Managed Bots',
      provider: 'managed-bots',
      content: !state.metrics.managedBots || state.metrics.managedBots.length === 0
        ? 'No managed bots.'
        : state.metrics.managedBots.map((bot) => `${bot.id} [${bot.status}]${bot.strategyPreset ? ` strategy=${bot.strategyPreset}` : ''}${bot.symbol ? ` symbol=${bot.symbol}` : ''}`).join('\n'),
    }),
  },
];

function buildBlockList(state: RuntimeCompositionState, section: 'static' | 'dynamic', policy?: PromptEnrichmentPolicy): Array<{ provider: RuntimeContextProvider; block: RuntimeContextBlock }> {
  return RUNTIME_CONTEXT_PROVIDERS
    .filter((provider) => provider.section === section)
    .filter((provider) => provider.requiredFamilies.every((family) => Boolean(state.runtimeDescriptor.readinessByFamily[family] || state.runtimeDescriptor.grantedConnectionsByFamily[family])))
    .map((provider) => ({ provider, block: provider.build(state, policy) }))
    .filter((entry): entry is { provider: RuntimeContextProvider; block: RuntimeContextBlock } => entry.block !== null);
}

export function trimDynamicBlocks(
  state: RuntimeCompositionState,
  blocks: Array<{ provider: RuntimeContextProvider; block: RuntimeContextBlock }>,
): RuntimeContextBlock[] {
  const limit = state.runtimeDescriptor.budgets.maxContextBlockChars * 2;
  const blockSize = (block: RuntimeContextBlock): number =>
    block.title.length + block.content.length + 8;

  // Trim individual block content to maxContextBlockChars
  const trimmedBlocks = blocks.map(({ provider, block }) => ({
    provider,
    block: { ...block, content: trimText(block.content, state.runtimeDescriptor.budgets.maxContextBlockChars) },
  }));

  // Sort by trimOrder ascending (lower = higher priority, kept first)
  const sorted = [...trimmedBlocks].sort((a, b) => a.provider.trimOrder - b.provider.trimOrder);

  const result: RuntimeContextBlock[] = [];
  let totalSize = 0;

  for (const { provider, block } of sorted) {
    const size = blockSize(block);
    if (totalSize + size <= limit || provider.preserveWhenTrimmed) {
      result.push(block);
      totalSize += size;
    }
  }

  return result;
}

function buildContextSection(state: RuntimeCompositionState, section: 'static' | 'dynamic', policy?: PromptEnrichmentPolicy): string {
  const blocks = section === 'static'
    ? buildBlockList(state, 'static', policy).map(({ block }) => ({ ...block, content: trimText(block.content, state.runtimeDescriptor.budgets.maxContextBlockChars) }))
    : trimDynamicBlocks(state, buildBlockList(state, 'dynamic', policy));
  return blocks.map((block) => `## ${block.title}\n${block.content}`).join('\n\n');
}

export function createRuntimeCompositionState(
  runtimeDescriptor: RuntimeDescriptor,
  context: Partial<RuntimeCompositionContext> = {},
): RuntimeCompositionState {
  return {
    runtimeDescriptor,
    sessionStartMs: Date.now(),
    accountSummaryApplied: false,
    tickCount: 0,
    context: {
      workspaceRoot: context.workspaceRoot ?? null,
      isChild: context.isChild ?? false,
      ...(context.childCount !== undefined ? { childCount: context.childCount } : {}),
    },
    externalSkills: {
      availability: new Map(),
      focusBody: null,
      toolReport: new Map(),
      requirementLines: new Map(),
    },
    metrics: {
      decisionsSubmitted: 0,
      decisionsAccepted: 0,
      decisionsRejected: 0,
      decisionsPendingApproval: 0,
      lastPnlSummary: null,
      lastPositionSide: null,
      currentReminder: null,
      scheduledReminders: [],
      scheduledRemindersTotal: 0,
      currentMarketWake: null,
      degradedCapabilities: [],
      managedBots: null,
      market: {
        symbol: null,
        price: null,
        freshness: unavailableFreshness('market snapshot pending'),
      },
      portfolio: {
        exposureUsd: null,
        realizedPnlUsd: null,
        unrealizedPnlUsd: null,
        drawdownPct: null,
        availableCapitalUsd: null,
        netDelta: null,
        freshness: unavailableFreshness('portfolio summary pending'),
        initialCapitalUsd: null,
        equityUsd: null,
        marginUsedUsd: null,
        returnPct: null,
        peakEquityUsd: null,
        lifetimeRealizedPnlUsd: null,
        pnlSinceCapitalChangeUsd: null,
        capitalChangedAt: null,
        unrealizedComplete: null,
        fundingIncluded: null,
        asOf: null,
      },
      openPositions: [],
      activeWatches: [],
      activeWatchSummary: null,
      recentEvents: [],
      venueSignals: [],
      regime: {
        result: null,
        freshness: unavailableFreshness('regime not evaluated yet'),
      },
      sessionCosts: {
        llmTokensUsed: 0,
        hiddenReasoningTokensUsed: 0,
        llmCostUsd: 0,
        estimatedServerCostUsdPerHour: DEFAULT_SERVER_COST_PER_HOUR_USD,
      },
      performance: {
        startingCapitalUsd: null,
        winRate: null,
        riskAdjustedReturn: null,
        drawdownPct: null,
        netPnlUsd: null,
        peakEquityUsd: null,
      },
      agentMemory: null,
      queuedWakeSignals: [],
      activityTimeline: [],
      conversationWindow: [],
      hasEarlierMessages: false,
      positionCoverage: null,
      pendingMarketContext: [],
      macroEvents: null,
      answeredUpToTs: null,
    },
  };
}

export function updateRuntimeDescriptor(
  state: RuntimeCompositionState,
  runtimeDescriptor: RuntimeDescriptor,
): void {
  state.runtimeDescriptor = {
    ...runtimeDescriptor,
    name: runtimeDescriptor.name ?? state.runtimeDescriptor.name ?? runtimeDescriptor.agentId,
  };
}

export function recordAgentMemory(
  state: RuntimeCompositionState,
  raw: Record<string, string>,
): void {
  const mem: Record<string, { value: unknown; updatedAt?: string }> = {};
  for (const [key, rawVal] of Object.entries(raw)) {
    try {
      const parsed = JSON.parse(rawVal) as unknown;
      // The stored value is always a plain JSON value (string, number, object, array).
      // Wrap it so renderers always have entry.value.
      mem[key] = { value: parsed };
    } catch {
      // Raw value is not valid JSON — store as-is.
      mem[key] = { value: rawVal };
    }
  }
  state.metrics.agentMemory = mem;
}

export function recordRuntimeEvent(state: RuntimeCompositionState, type: string, summary: string): void {
  pushRecentEvent(state, type, summary);
}

export function setCapabilityDegradation(
  state: RuntimeCompositionState,
  dependency: 'database' | 'market-data',
  degraded: boolean,
): void {
  const summary = dependency === 'database'
    ? 'Database-backed tools are temporarily unavailable.'
    : 'Market-data tools are temporarily unavailable.';
  const guidance = dependency === 'database'
    ? 'Skip DB-backed tools for now and retry after the next healthy heartbeat.'
    : 'Skip market-data lookups for now or retry next tick after recovery.';

  state.metrics.degradedCapabilities = state.metrics.degradedCapabilities.filter((entry) => entry.dependency !== dependency);
  if (degraded) {
    state.metrics.degradedCapabilities.push({ dependency, summary, guidance });
  }
}

export function setToolCapabilityDegradation(
  state: RuntimeCompositionState,
  tool: 'execute_code',
  degraded: boolean,
): void {
  const summary = 'Code-execution tools are temporarily unavailable.';
  const guidance = 'Do not retry execute_code this session. Continue without code execution or use other available tools.';

  state.metrics.degradedCapabilities = state.metrics.degradedCapabilities.filter((entry) => entry.dependency !== tool);
  if (degraded) {
    state.metrics.degradedCapabilities.push({ dependency: tool, summary, guidance });
  }
}

export function updatePortfolioSummary(
  state: RuntimeCompositionState,
  update: Partial<Omit<RuntimePortfolioSummary, 'freshness'>> & { freshness?: RuntimeFreshness },
): void {
  state.metrics.portfolio = {
    ...state.metrics.portfolio,
    ...update,
    freshness: update.freshness ?? state.metrics.portfolio.freshness,
  };
  refreshDerivedPerformanceInputs(state);
  state.metrics.lastPnlSummary = formatCurrency(state.metrics.performance.netPnlUsd);
}

export function setOpenPositions(state: RuntimeCompositionState, positions: RuntimePositionSnapshot[]): void {
  state.metrics.openPositions = orderReplacementPositions(state.metrics.openPositions, positions);
  state.metrics.lastPositionSide = state.metrics.openPositions[0]?.side ?? 'flat';
  recalculatePortfolioFromPositions(state);
}

function orderReplacementPositions(
  current: RuntimePositionSnapshot[],
  replacement: RuntimePositionSnapshot[],
): RuntimePositionSnapshot[] {
  const currentIndex = new Map(current.map((position, index) => [position.instrumentId, index]));

  return replacement
    .map((position, originalIndex) => ({ position, originalIndex }))
    .sort((left, right) => {
      const leftCurrentIndex = currentIndex.get(left.position.instrumentId);
      const rightCurrentIndex = currentIndex.get(right.position.instrumentId);
      if (leftCurrentIndex !== undefined && rightCurrentIndex !== undefined) {
        return leftCurrentIndex - rightCurrentIndex;
      }
      if (leftCurrentIndex !== undefined) return -1;
      if (rightCurrentIndex !== undefined) return 1;

      const leftOpenedAt = left.position.openedAt ? Date.parse(left.position.openedAt) : Number.NaN;
      const rightOpenedAt = right.position.openedAt ? Date.parse(right.position.openedAt) : Number.NaN;
      const leftHasOpenedAt = Number.isFinite(leftOpenedAt);
      const rightHasOpenedAt = Number.isFinite(rightOpenedAt);
      if (leftHasOpenedAt && rightHasOpenedAt && leftOpenedAt !== rightOpenedAt) {
        return rightOpenedAt - leftOpenedAt;
      }
      if (leftHasOpenedAt) return -1;
      if (rightHasOpenedAt) return 1;

      return left.originalIndex - right.originalIndex;
    })
    .map(({ position }) => position);
}

/**
 * Upsert a single position by instrumentId. If the position is flat/null, remove it.
 * Used by context-snapshot processing to merge multi-instrument state without
 * overwriting siblings. The list is kept newest-first so cached position-side
 * fallbacks follow the most recently updated non-flat instrument.
 */
export function upsertOpenPosition(state: RuntimeCompositionState, position: RuntimePositionSnapshot): void {
  const idx = state.metrics.openPositions.findIndex((p) => p.instrumentId === position.instrumentId);
  if (idx >= 0) {
    state.metrics.openPositions.splice(idx, 1);
    state.metrics.openPositions.unshift(position);
  } else {
    state.metrics.openPositions.unshift(position);
  }
  state.metrics.lastPositionSide = state.metrics.openPositions[0]?.side ?? 'flat';
  recalculatePortfolioFromPositions(state);
}

/** Remove a position by instrumentId (instrument went flat). */
export function removeOpenPosition(state: RuntimeCompositionState, instrumentId: string): void {
  state.metrics.openPositions = state.metrics.openPositions.filter((p) => p.instrumentId !== instrumentId);
  state.metrics.lastPositionSide = state.metrics.openPositions[0]?.side ?? 'flat';
  recalculatePortfolioFromPositions(state);
}

function recalculatePortfolioFromPositions(state: RuntimeCompositionState): void {
  const positions = state.metrics.openPositions;
  const exposureUsd = positions.reduce((total, position) => {
    const size = parseNumber(position.size);
    const entryPrice = parseNumber(position.entryPrice);
    if (size === null || entryPrice === null) {
      return total;
    }
    return total + Math.abs(size * entryPrice);
  }, 0);
  const anyPositionHasUnrealizedPnl = positions.some((position) => position.unrealizedPnlUsd !== null);
  const unrealizedPnlUsd = anyPositionHasUnrealizedPnl
    ? positions.reduce((total, position) => total + (position.unrealizedPnlUsd ?? 0), 0)
    : null;
  state.metrics.portfolio.exposureUsd = positions.length === 0 ? 0 : exposureUsd;
  // Once an account summary has been applied it is the single source for
  // unrealized P&L / equity; position-derived sums must not overwrite it.
  if (!state.accountSummaryApplied) {
    state.metrics.portfolio.unrealizedPnlUsd = positions.length === 0 ? 0 : unrealizedPnlUsd;
  }
  refreshDerivedPerformanceInputs(state);
}

export function recordVenueSignals(state: RuntimeCompositionState, signals: RuntimeVenueSignal[]): void {
  state.metrics.venueSignals = signals;
}

export function recordActiveWatches(
  state: RuntimeCompositionState,
  watches: RuntimeSessionMetrics['activeWatches'],
): void {
  state.metrics.activeWatches = watches;
  state.metrics.activeWatchSummary = null;
}

export function recordActiveWatchSummary(
  state: RuntimeCompositionState,
  summary: RuntimeActiveWatchSummary | null,
): void {
  state.metrics.activeWatchSummary = summary;
}

export function recordPositionCoverage(
  state: RuntimeCompositionState,
  coverage: CoverageEvaluationResult | null,
): void {
  state.metrics.positionCoverage = coverage;
}

export function recordRegimeEvaluation(
  state: RuntimeCompositionState,
  result: RegimeResult | null,
  freshness: RuntimeFreshness,
): void {
  state.metrics.regime = { result, freshness };
}

export function recordTechnicalScan(
  state: RuntimeCompositionState,
  scan: TechnicalScanState,
): void {
  state.metrics.lastTechnicalScan = scan;
}

export function recordSessionCost(
  state: RuntimeCompositionState,
  usage: { tokensUsed?: number | null; thinkingTokens?: number | null; costUsd?: number | null },
): void {
  state.metrics.sessionCosts.llmTokensUsed += usage.tokensUsed ?? 0;
  state.metrics.sessionCosts.hiddenReasoningTokensUsed += usage.thinkingTokens ?? 0;
  state.metrics.sessionCosts.llmCostUsd += usage.costUsd ?? 0;
}

export function recordPerformanceInputs(
  state: RuntimeCompositionState,
  update: Partial<RuntimePerformanceInputs>,
): void {
  state.metrics.performance = {
    ...state.metrics.performance,
    ...update,
    ...(update.winRate !== undefined ? { winRate: normalizeWinRatePercent(update.winRate) } : {}),
  };
  refreshDerivedPerformanceInputs(state);
}

export {
  recordPerformanceInputs as updatePerformanceInputs,
  recordRegimeEvaluation as setRegimeResult,
  recordSessionCost as recordLlmUsage,
  recordVenueSignals as setVenueSignals,
};

/** Traderton returns decimals as strings; unavailable values are null. */
function parseDecimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Map a Traderton `get_account_summary` payload straight onto portfolio state.
 * Every figure is replaced (null included) so a stale value never survives a
 * newer read. Traderton reports drawdown as a positive magnitude; herobids
 * stores it as a non-positive percent.
 */
export function accountSummaryToPortfolioUpdate(
  data: Record<string, unknown>,
): Partial<Omit<RuntimePortfolioSummary, 'freshness'>> & { freshness?: RuntimeFreshness } {
  const drawdown = typeof data['drawdown'] === 'object' && data['drawdown'] !== null
    ? data['drawdown'] as Record<string, unknown>
    : null;
  const drawdownMagnitude = drawdown ? parseDecimal(drawdown['currentPct']) : null;
  const asOfRaw = typeof data['asOf'] === 'string' ? data['asOf'] : null;
  const asOfMs = asOfRaw === null ? Number.NaN : Date.parse(asOfRaw);
  const asOf = Number.isFinite(asOfMs) ? asOfRaw : null;
  const lifetime = parseDecimal(data['lifetimeRealizedPnl']);

  return {
    initialCapitalUsd: parseDecimal(data['initialCapital']),
    equityUsd: parseDecimal(data['equity']),
    availableCapitalUsd: parseDecimal(data['availableCapital']),
    marginUsedUsd: parseDecimal(data['marginUsed']),
    returnPct: parseDecimal(data['returnPct']),
    unrealizedPnlUsd: parseDecimal(data['unrealizedPnlUsd']),
    unrealizedComplete: typeof data['unrealizedComplete'] === 'boolean' ? data['unrealizedComplete'] : null,
    // Deliberately period-scoped (since the last capital change), not lifetime:
    // it must pair with `initialCapital` of the same period. Lifetime lives in lifetimeRealizedPnlUsd.
    realizedPnlUsd: parseDecimal(data['pnlSinceCapitalChange']),
    pnlSinceCapitalChangeUsd: parseDecimal(data['pnlSinceCapitalChange']),
    lifetimeRealizedPnlUsd: lifetime,
    capitalChangedAt: typeof data['capitalChangedAt'] === 'string' ? data['capitalChangedAt'] : null,
    peakEquityUsd: drawdown ? parseDecimal(drawdown['peakEquity']) : null,
    drawdownPct: drawdownMagnitude === null || drawdownMagnitude === 0 ? drawdownMagnitude : -Math.abs(drawdownMagnitude),
    fundingIncluded: typeof data['fundingIncluded'] === 'boolean' ? data['fundingIncluded'] : null,
    asOf,
    // Freshness is the boundary read time, not the time this result was folded in.
    freshness: asOf !== null
      ? { state: 'fresh', provider: 'account-summary-tool', ageMs: Math.max(0, Date.now() - asOfMs) }
      : unavailableFreshness('account summary missing asOf'),
  };
}

/** The agent's own read tools whose results feed the portfolio summary block. */
const PORTFOLIO_FEED_TOOLS = new Set(['get_account_summary', 'list_positions', 'get_analytics']);

/**
 * Fold the agent's OWN successful portfolio read into composition state, so
 * the per-tick portfolio block reflects what the agent just read instead of
 * staying "unavailable". Reuses the `instance.tool.result` handlers; other
 * tools and non-object data are ignored.
 */
export function applyOwnToolResult(state: RuntimeCompositionState, tool: string, data: unknown): void {
  if (!PORTFOLIO_FEED_TOOLS.has(tool) || typeof data !== 'object' || data === null) return;
  applyRuntimeMessage(state, { type: 'instance.tool.result', payload: { tool, data } });
}

export function applyRuntimeMessage(
  state: RuntimeCompositionState,
  message: Record<string, unknown>,
): string {
  const type = typeof message['type'] === 'string' ? message['type'] : 'unknown';
  const payload = (message['payload'] as Record<string, unknown> | undefined) ?? {};

  if (type === 'agent.runtime.config_update') {
    const update = payload['runtimeDescriptor'] as RuntimeDescriptorUpdatePayload['runtimeDescriptor'] | undefined;
    if (update) {
      updateRuntimeDescriptor(state, update);
      const summary = `Runtime config updated: ${payload['reason'] ?? 'update'}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }
    const summary = 'Runtime config update received';
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.context.snapshot') {
    const position = payload['position'] as Record<string, unknown> | undefined | null;
    const unrealizedPnl = parseNumber(payload['pnl']);
    // After an account summary, it alone owns unrealized P&L and portfolio freshness.
    if (unrealizedPnl !== null && !state.accountSummaryApplied) {
      updatePortfolioSummary(state, {
        unrealizedPnlUsd: unrealizedPnl,
        freshness: freshFreshness('runtime-snapshot'),
      });
    }
    const instrumentId = String(payload['symbol'] ?? 'unknown');
    if (position?.['side']) {
      upsertOpenPosition(state, {
        instrumentId,
        side: String(position['side']),
        size: String(position['size'] ?? 'unknown'),
        entryPrice: position['entryPrice'] ? String(position['entryPrice']) : null,
        unrealizedPnlUsd: unrealizedPnl,
        openedAt: null,
        holdDurationMinutes: null,
        venueType: inferVenueType(state, instrumentId),
        freshness: freshFreshness('runtime-snapshot'),
      });
    } else if (position === null) {
      // null position means this instrument went flat — remove only this instrument
      removeOpenPosition(state, instrumentId);
    }
    const symbol = payload['symbol'];
    const price = parseNumber(payload['price']);
    state.metrics.market = {
      symbol: typeof symbol === 'string' ? symbol : state.metrics.market.symbol,
      price: price ?? state.metrics.market.price,
      freshness: freshFreshness('runtime-snapshot'),
    };
    const summary = `Market: ${payload['symbol'] ?? 'unknown'} @ ${payload['price'] ?? 'unknown'}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.decision.accepted') {
    state.metrics.decisionsAccepted++;
    const summary = `Decision accepted: ${payload['decisionId'] ?? 'unknown'}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.decision.pending_approval') {
    state.metrics.decisionsPendingApproval++;
    const code = typeof payload['shortCode'] === 'string' ? payload['shortCode'] : '????';
    const summary = `Trade approval pending: code ${code}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.decision.rejected') {
    state.metrics.decisionsRejected++;
    const summary = `Decision rejected: ${payload['message'] ?? 'unknown'}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.execution.result') {
    const summary = 'Execution result received';
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.status') {
    const bots = payload['managedBots'] as RuntimeCompositionState['metrics']['managedBots'];
    if (bots) {
      state.metrics.managedBots = bots;
    }
    const reason = payload['reason'] ?? payload['status'] ?? 'updated';
    const errorCode = typeof payload['errorCode'] === 'string' ? payload['errorCode'] : null;
    const errorMessage = typeof payload['errorMessage'] === 'string' ? payload['errorMessage'] : null;
    const cause = errorCode || errorMessage
      ? ` (${[errorCode, errorMessage].filter(Boolean).join(': ')})`
      : '';
    const summary = `Platform status: ${reason}${cause}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'agent.wake') {
    const parsed = AgentWakePayloadSchema.safeParse(payload);
    if (!parsed.success) {
      // Backward compatibility: older wake envelopes may omit typed context.
      // Preserve actionable reason text when source/reason are present.
      const source = payload['source'];
      const reason = payload['reason'];
      if (
        (source === 'watch_threshold' || source === 'discovery_delta' || source === 'regime_change' || source === 'scanner')
        && typeof reason === 'string'
        && reason.trim().length > 0
      ) {
        state.metrics.currentReminder = null;
        state.metrics.currentMarketWake = null;
        const summary = reason.trim();
        pushRecentEvent(state, type, summary);
        return summary;
      }

      // Unrecognised or malformed wake — drop silently rather than rendering garbage.
      return '';
    }
    const wake = parsed.data;
    const { wakeId, reason, requestedAt } = wake;

    if (wake.source === 'reminder') {
      const ctx = wake.context as ReminderWakeContext;
      state.metrics.currentReminder = toRuntimeReminderContext(wakeId, requestedAt, ctx);
      state.metrics.currentMarketWake = null;
      const summary = `Reminder: ${ctx.message}`;
      // The full text is in the reminder block; the event line only names the reminder.
      pushRecentEvent(state, type, `Reminder fired: ${ctx.key ?? summarizeReminderMessage(ctx.message).text}`);
      return summary;
    }

    state.metrics.currentReminder = null;

    // A connection wake is not a market wake: record the completion as an event the next tick shows.
    if (wake.source === 'connection') {
      state.metrics.currentMarketWake = null;
      pushRecentEvent(state, type, reason);
      return reason;
    }

    if (wake.source === 'watch_threshold' || wake.source === 'discovery_delta' || wake.source === 'regime_change' || wake.source === 'scanner') {
      state.metrics.currentMarketWake = { wakeId, source: wake.source, reason, requestedAt, context: wake.context as WatchThresholdWakeContext | DiscoveryDeltaWakeContext | RegimeChangeWakeContext | ScannerWakeContext };

      // Remove pending context-only market events that this wake will render.
      // Prevents duplicate rendering when context-only events arrive before agent.wake.
      if (wake.source === 'discovery_delta') {
        state.metrics.pendingMarketContext = state.metrics.pendingMarketContext.filter(
          e => e.type !== 'market.discovery.detected'
        );
      } else if (wake.source === 'regime_change') {
        state.metrics.pendingMarketContext = state.metrics.pendingMarketContext.filter(
          e => e.type !== 'market.regime.changed'
        );
      }

      const summary = reason || `Wake: ${wake.source}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }

    state.metrics.currentMarketWake = null;
    return '';
  }

  if (type === 'instance.tool.result') {
    const tool = typeof payload['tool'] === 'string' ? payload['tool'] : 'tool';
    const data = payload['data'] as Record<string, unknown> | Array<Record<string, unknown>> | undefined;

    if (tool === 'list_bots' && data && !Array.isArray(data) && Array.isArray(data['bots'])) {
      const bots = data['bots'] as Array<Record<string, unknown>>;
      state.metrics.managedBots = bots.map((bot) => ({
        id: String(bot['id'] ?? 'unknown'),
        status: String(bot['status'] ?? 'unknown'),
        strategyPreset: typeof bot['strategyPreset'] === 'string' ? bot['strategyPreset'] : undefined,
        symbol: typeof bot['symbol'] === 'string' ? bot['symbol'] : undefined,
      }));
      const summary = `Bot list updated: ${bots.length} bot(s)`;
      pushRecentEvent(state, type, summary);
      return summary;
    }

    if (tool === 'get_bot_status' && data && !Array.isArray(data)) {
      const status = typeof data['status'] === 'string' ? data['status'] : 'unknown';
      const botId = typeof data['id'] === 'string' ? data['id'] : 'unknown';
      const summary = `Bot status: ${botId} [${status}]`;
      pushRecentEvent(state, type, summary);
      return summary;
    }

    if (tool === 'get_analytics' && data && !Array.isArray(data)) {
      const lifetimeRealizedPnlUsd = parseDecimal(data['lifetimeRealizedPnlUsd']);
      // Once the account summary supplied the period P&L, the analytics window
      // figure (a lookback sum) must not replace it or relabel its freshness.
      const summaryApplied = state.accountSummaryApplied;
      updatePortfolioSummary(state, {
        ...(summaryApplied ? {} : { realizedPnlUsd: parseNumber(data['realizedPnlUsd']), freshness: freshFreshness('analytics-tool') }),
        ...(lifetimeRealizedPnlUsd !== null ? { lifetimeRealizedPnlUsd } : {}),
      });
      recordPerformanceInputs(state, {
        winRate: parseNumber(data['winRate']),
      });
      const summary = `Portfolio analytics: P&L ${state.metrics.lastPnlSummary ?? 'unavailable'}, open positions ${parseNumber(data['openPositions']) ?? 0}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }

    if (tool === 'get_account_summary' && data && !Array.isArray(data)) {
      // Traderton's success payload carries `ok: true`; failures are `{ success:false, error, errorCode }`
      // (no `ok`), so anything else must leave the previous state untouched.
      if (data['ok'] !== true) {
        const failed = 'Account summary: read failed';
        pushRecentEvent(state, type, failed);
        return failed;
      }
      const update = accountSummaryToPortfolioUpdate(data);
      updatePortfolioSummary(state, update);
      state.accountSummaryApplied = true;
      const equityUsd = update.equityUsd ?? null;
      const summary = equityUsd !== null
        ? `Account summary: equity ${formatCurrency(equityUsd)}, available capital ${formatCurrency(update.availableCapitalUsd ?? null)}`
        : 'Account summary: equity unavailable';
      pushRecentEvent(state, type, summary);
      return summary;
    }

    const positionRows = tool === 'list_positions'
      ? (Array.isArray(data)
        ? data
        : (data && !Array.isArray(data) && Array.isArray(data['positions']) ? data['positions'] : null))
      : null;

    if (positionRows) {
      setOpenPositions(state, positionRows.map((position) => ({
        instrumentId: String(position['instrumentId'] ?? position['symbol'] ?? 'unknown'),
        side: String(position['side'] ?? 'unknown'),
        size: String(position['size'] ?? 'unknown'),
        entryPrice: position['entryPrice'] ? String(position['entryPrice']) : null,
        unrealizedPnlUsd: parseNumber(position['unrealizedPnlUsd'] ?? position['unrealizedPnl']),
        openedAt: typeof position['openedAt'] === 'string' ? position['openedAt'] : null,
        holdDurationMinutes: null,
        venueType: inferVenueType(state, String(position['instrumentId'] ?? position['symbol'] ?? 'unknown')),
        freshness: freshFreshness('positions-tool'),
      })));
      const summary = `Open positions: ${positionRows.length}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }

    const summary = typeof payload['message'] === 'string' ? String(payload['message']) : 'Tool result received';
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'instance.guardrail.triggered') {
    const code = typeof payload['code'] === 'string' ? payload['code'] : 'unknown';
    const message = typeof payload['message'] === 'string' ? payload['message'] : 'Guardrail triggered';
    const summary = `Guardrail: ${code} — ${message}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === 'agent.technical.scan_completed') {
    const scan = payload as unknown as TechnicalScanState;
    if (
      scan &&
      typeof scan.timestamp === 'string' &&
      Array.isArray(scan.signals) &&
      typeof scan.summary === 'object' &&
      scan.summary !== null
    ) {
      recordTechnicalScan(state, scan);
      const summary = `Technical scan: ${scan.summary.passed}/${scan.summary.scanned} passed, regime=${scan.regimeResult?.pass ? 'pass' : scan.regimeResult ? 'blocked' : 'n/a'}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }
    const summary = 'Technical scan completed';
    pushRecentEvent(state, type, summary);
    return summary;
  }

  if (type === INSTANCE_MESSAGE_TYPES.BOT_CONFIG_CHANGED) {
    const botId = typeof payload['botId'] === 'string' ? payload['botId'] : 'unknown';
    const changedBy = typeof payload['changedBy'] === 'string' ? payload['changedBy'] : 'system';
    const prevMode = typeof payload['previousExecutionMode'] === 'string' ? payload['previousExecutionMode'] : 'unknown';
    const newMode = typeof payload['newExecutionMode'] === 'string' ? payload['newExecutionMode'] : 'unknown';
    const summary = `Bot ${botId} config changed by ${changedBy}: execution mode ${prevMode} → ${newMode}`;
    pushRecentEvent(state, type, summary);
    return summary;
  }

  // Market monitor context-only events (no agent.wake).
  // Stored as pending context for the next tick digest and prompt rendering.
  // If a preceding agent.wake already set currentMarketWake for the same event
  // source, skip the push to avoid duplicate rendering in the same tick.
  if (type === 'market.discovery.detected') {
    if (state.metrics.currentMarketWake?.source === 'discovery_delta') {
      return ''; // Already rendered via discovery-trigger-context provider
    }
    const parsed = payload as unknown as MarketDiscoveryDetectedPayload;
    if (parsed.eventId && parsed.symbol && parsed.network) {
      // Deduplicate by eventId — same event may arrive via wake + batched modes
      if (state.metrics.pendingMarketContext.some(e => e.eventId === parsed.eventId)) {
        return '';
      }
      // Cap at 50 events to prevent unbounded memory growth
      if (state.metrics.pendingMarketContext.length >= 50) {
        console.warn('pendingMarketContext exceeded 50-event cap — oldest events dropped');
        state.metrics.pendingMarketContext.shift();
      }
      state.metrics.pendingMarketContext.push({
        eventId: parsed.eventId,
        type: 'market.discovery.detected',
        receivedAt: Date.now(),
        payload: parsed,
      });
      const summary = `Market discovery: ${parsed.symbol} (${parsed.network}) — ${parsed.reason}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }
    return '';
  }

  if (type === 'market.regime.changed') {
    if (state.metrics.currentMarketWake?.source === 'regime_change') {
      return ''; // Already rendered via regime-change-context provider
    }
    const parsed = payload as unknown as MarketRegimeChangedPayload;
    if (parsed.eventId && parsed.benchmarkSymbol) {
      // Deduplicate by eventId
      if (state.metrics.pendingMarketContext.some(e => e.eventId === parsed.eventId)) {
        return '';
      }
      // Cap at 50 events
      if (state.metrics.pendingMarketContext.length >= 50) {
        console.warn('pendingMarketContext exceeded 50-event cap — oldest events dropped');
        state.metrics.pendingMarketContext.shift();
      }
      state.metrics.pendingMarketContext.push({
        eventId: parsed.eventId,
        type: 'market.regime.changed',
        receivedAt: Date.now(),
        payload: parsed,
      });
      const summary = `Regime change: ${parsed.benchmarkSymbol} ${parsed.previousState} → ${parsed.currentState}`;
      pushRecentEvent(state, type, summary);
      return summary;
    }
    return '';
  }

  const summary = `Platform message: ${type}`;
  // A user message has no content here and the Conversation section shows it; it would only crowd out real events.
  if (!isUserMessageType(type)) pushRecentEvent(state, type, summary);
  return summary;
}

/**
 * Map the agent's product preset to an employee-model role phrase.
 *
 * The role phrase ("personal assistant" / "trading assistant" /
 * "autonomous assistant") is kept intact so tests and downstream readers can
 * match on it. Unknown/missing/custom presets fall back to a neutral default.
 */
function presetToRole(skillPresetId: string | undefined): string {
  switch (skillPresetId) {
    case 'personal-assistant':
      return 'personal assistant';
    case 'trading':
    case 'direct-trading':
    case 'trading-assistant':
      return 'trading assistant';
    default:
      return 'autonomous assistant';
  }
}

/** Pick the indefinite article for a role phrase based on its leading sound (vowel → "an"). */
function articleFor(role: string): 'a' | 'an' {
  return /^[aeiou]/i.test(role) ? 'an' : 'a';
}

/**
 * Compose the employee-model identity line from the agent's preset and name.
 *
 * Pure and exported so the preset→role mapping can be unit-tested directly.
 */
export function resolveAgentIdentityLine(skillPresetId: string | undefined, name: string): string {
  const role = presetToRole(skillPresetId);
  return `You are ${articleFor(role)} ${role} named "${name}".`;
}

/**
 * JSON-quotes a value for one prompt line. JSON.stringify leaves U+0085, U+2028 and U+2029 raw, and the prompt splitter
 * treats them as line breaks, so they are escaped here.
 */
function jsonQuoteSingleLine(value: string): string {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * One line for a message from another agent. The name and text are JSON-quoted, so a newline or a bracket in them
 * cannot start a fake `[USER]` line: the text stays one quoted value.
 */
function formatPeerLine(event: Extract<ActivityTimelineEvent, { kind: 'PEER' }>): string {
  const ts = new Date(event.timestamp).toISOString().substring(11, 16); // HH:MM
  return `${ts} [PEER ${jsonQuoteSingleLine(event.fromAgentName)} id=${event.fromAgentId}] ${jsonQuoteSingleLine(event.text)}`;
}

export function buildSystemPrompt(
  state: RuntimeCompositionState,
  timing: PromptTimingContext,
  _toolGuidanceByName?: Record<string, string>,
  policy?: PromptEnrichmentPolicy,
  skillIndex?: SkillIndexConfig,
): string {
  // Order (ADR 020 §5): harness skills, the skill index, the focus skill, then the job.
  const skillParts = renderSkillPromptParts({
    skills: state.runtimeDescriptor.resolvedSkills,
    focus: state.runtimeDescriptor.focus,
    externalSkills: state.externalSkills,
    readinessByFamily: state.runtimeDescriptor.readinessByFamily,
    descriptionMaxChars: skillIndex?.descriptionMaxChars,
  });
  const allowedTools = formatVisibleTools(state.runtimeDescriptor);
  const staticContext = buildContextSection(state, 'static', policy);
  const tokenBudget = state.runtimeDescriptor.guardrails.dailyTokenBudget;
  const guardRailLines: string[] = [];
  if (tokenBudget && tokenBudget !== 'unlimited tokens') {
    guardRailLines.push(`- Daily token budget: ${tokenBudget}`);
  }

  const toolsBlock = `You can call the following tools: ${allowedTools}.`;

  const identityName = state.runtimeDescriptor.name ?? state.runtimeDescriptor.agentId;
  const jobBlock = isBlankAgentGoal(state.runtimeDescriptor.goal)
    ? EMPTY_JOB_DEFAULT_TEXT
    : `${formatAgentGoalLiteralBlock(state.runtimeDescriptor.goal)}\n\n${JOB_CHANGE_GUIDANCE}`;

  // A child's creator instructs it, so its prompt names the creator as well. Top-level agents keep "the user".
  const reader = state.context.isChild ? 'your creator or user' : 'the user';

  return [
    resolveAgentIdentityLine(state.runtimeDescriptor.skillPresetId, identityName),
    ...skillParts.harness,
    skillParts.index ?? '',
    skillParts.focus ?? '',
    '## Your Job',
    jobBlock,
    '## Operating Context',
    ...formatPromptTimingContextLines(timing),
    '## Available Tools',
    toolsBlock,
    ...(guardRailLines.length > 0 ? ['## Guardrails', ...guardRailLines] : []),
    staticContext ? `## Runtime Context\n\n${staticContext}` : '',
    '## Instructions',
    `Check if ${reader} has sent a message, to which you have not yet responded.`,
    'Reply to such message(s) using `send_message`. Respond even if it is unrelated to your job.',
    `Text you write outside a tool call isn't shown to ${reader}. Use \`send_message\` for any text ${reader} should read. If you reply in plain text instead, wrap only the text ${reader} should read in <reply>…</reply> tags.`,
    `An acknowledgement is not an outcome. When ${reader} asks for work that takes more than a moment, say so in one \`send_message\` (what you will do, and when you will next update them), and send another when you finish or when you cannot finish this run. Do not end a run while you owe ${reader} an outcome for a request. If you cannot finish, say what is done, what remains and when you will continue.`,
    'After responding, continue your job, if any. If there is nothing to answer and nothing to do, respond with a short status update.',
    CHECK_IN_AND_QUESTION_GUIDANCE,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Prompt rules for the daily check-in and for asking the user questions. Questions are asked as work progresses,
 * one at a time, so the agent never holds back progress until it has every fact.
 */
const CHECK_IN_AND_QUESTION_GUIDANCE = [
  '## Daily Check-in',
  '- Once per day, preferably by 09:00 in the user\'s local timezone, send the user a check-in with `send_message`. If the user\'s timezone is not in your context, use UTC and ask the user once for their timezone.',
  '- If you have outstanding tasks, list each one with its status and what it is waiting on.',
  '- If you have no outstanding tasks, say so and ask what you can help with.',
  '- Send only one check-in per day. Do not repeat a check-in you already sent today.',
  '- Respect the user\'s request if they ask you not to check-in for one day, or ever.',
  '',
  '## Maintaining a conversation',
  '- Send a question to the user as soon as one arises which you do not have an answer to.',
  '- Ask one question at a time. If you have multiple questions, send them one at a time, each one after the previous has been addressed by the user.',
  '- If a task involves multiple steps (e.g 4 tool calls), and a question arises after any step, send that question to the user immediately while you continue working.',
  '- If a question has multiple choices. Present them as numbered lists so the user can respond with a number.',
  '- For each question that needs a decision, recommend a default where possible.',
  '- Keep working on anything that does not depend on the answer, after you send a question.',
  '- Do not ask for information you can find with your tools.',
].join('\n');

/** Stamp for a window header: `HH:MM`, or `MM-DD HH:MM` when the window spans more than one UTC day. */
function formatConversationStamp(timestamp: number, withDate: boolean): string {
  const iso = new Date(timestamp).toISOString();
  return withDate ? `${iso.substring(5, 10)} ${iso.substring(11, 16)}` : iso.substring(11, 16);
}

/**
 * One window entry as lines: a header, then the body with every continuation line indented, so no body line can
 * start a header. Older entries are cut to `maxChars` with a pointer to `get_message`.
 */
function formatConversationEntry(
  entry: ConversationWindowEntry,
  options: { full: boolean; maxChars: number; answeredUpToTs: number | null; withDate: boolean },
): string[] {
  const ref = shortMessageId(entry.id);
  // A document notice is platform text appended to the user's words: show the words, then the attachment on its own line.
  const notice = entry.kind === 'USER' ? parseDocumentNoticeText(entry.text) : null;
  const userText = notice ? notice.userText : entry.text;
  const shown = options.full ? { text: userText, cut: false } : truncateHeadTail(userText, options.maxChars);
  const text = shown.cut ? `${shown.text} [truncated; get_message #${ref} for full text]` : shown.text;
  const label = isAwaitingEntry(entry, options.answeredUpToTs) ? ' [awaiting reply]' : '';
  // Every line break a model or a parser could treat as a line end, so a body cannot start a header.
  const [firstLine = '', ...restLines] = text.split(/\r\n|[\r\n\u0085\u2028\u2029]/);
  const stamp = formatConversationStamp(entry.timestamp, options.withDate);
  const kindLabel = entry.kind;
  const header = `#${ref} ${stamp} [${kindLabel}]${label} ${firstLine}`.trimEnd();
  const attachment = notice
    ? [`  attachment: ${notice.filename} (document id ${notice.documentId}; read it with read_agent_document)`]
    : [];
  return [header, ...indentBodyLines(restLines), ...attachment];
}

/** Indents continuation lines two spaces; a blank line stays empty and a run of blank lines becomes one. */
function indentBodyLines(lines: string[]): string[] {
  const indented: string[] = [];
  let previousBlank = false;
  for (const line of lines) {
    const blank = line.trim() === '';
    if (!blank || !previousBlank) indented.push(blank ? '' : `  ${line}`);
    previousBlank = blank;
  }
  while (indented[indented.length - 1] === '') indented.pop();
  return indented;
}

/**
 * The `[CHILD REPORT ...]` tag of a report line. An alert or reminder names its class after the id, so the parent sees
 * it asked for attention; a routine report keeps the plain tag.
 */
function childReportTag(fromAgentName: string, fromAgentId: string, messageClass: MessageClass): string {
  const classSuffix = messageClass === 'routine' ? '' : ` ${messageClass}`;
  return `[CHILD REPORT ${jsonQuoteSingleLine(fromAgentName)} id=${fromAgentId}${classSuffix}]`;
}

/**
 * One line for a report from a child agent. The name and text are JSON-quoted, as formatPeerLine does, so the text
 * cannot start a fake `[USER]` line.
 */
function formatChildReportLine(entry: ConversationWindowEntry): string {
  const ts = new Date(entry.timestamp).toISOString().substring(11, 16); // HH:MM
  return `${ts} ${childReportTag(entry.fromAgentName ?? UNKNOWN_AGENT_NAME, entry.fromAgentId ?? 'unknown', entry.messageClass ?? 'routine')} ${jsonQuoteSingleLine(entry.text)}`;
}

/**
 * Build the `## Conversation` section from `state.metrics.conversationWindow`, plus the PEER and child-report blocks.
 * Returns null when there is nothing to show. Gated on the `conversation` policy, which is only passed when the prompt
 * style is enriched.
 */
export function buildConversationSection(state: RuntimeCompositionState, policy?: PromptEnrichmentPolicy): string | null {
  if (!policy?.conversation.enabled) return null;

  const marker = state.metrics.answeredUpToTs;
  // A child report has its own block, so it is kept out of the user's conversation.
  const entries = state.metrics.conversationWindow.filter((entry) => entry.kind !== 'CHILD_REPORT');
  const reports = state.metrics.conversationWindow.filter((entry) => entry.kind === 'CHILD_REPORT');
  const peerEvents = state.metrics.activityTimeline.filter((e): e is Extract<ActivityTimelineEvent, { kind: 'PEER' }> => e.kind === 'PEER');
  if (entries.length === 0 && peerEvents.length === 0 && reports.length === 0) return null;

  // The latest AGENT message and everything after it render in full. With no AGENT message yet, the newest entry does.
  const latestAgentIndex = entries.reduce((latest, entry, index) => (entry.kind === 'AGENT' ? index : latest), -1);
  const fullFromIndex = latestAgentIndex === -1 ? entries.length - 1 : latestAgentIndex;
  const withDate = new Set(entries.map((entry) => new Date(entry.timestamp).toISOString().substring(0, 10))).size > 1;
  const maxChars = policy.conversation.olderMessageMaxChars;
  const entryLines = entries.flatMap((entry, index) => formatConversationEntry(entry, {
    full: index >= fullFromIndex,
    maxChars,
    answeredUpToTs: marker,
    withDate,
  }));

  const preamble: string[] = [];
  if (state.metrics.hasEarlierMessages) {
    preamble.push('Earlier messages are not shown. Use get_thread to read them.');
  }
  if (entries.some((entry) => isAwaitingEntry(entry, marker))) {
    preamble.push('Messages marked [awaiting reply] need a reply (use send_message).');
  }

  const blocks: string[] = [];
  if (entries.length > 0 || reports.length === 0) {
    blocks.push(['## Conversation', ...preamble, ...(preamble.length > 0 && entryLines.length > 0 ? [''] : []), ...entryLines].join('\n'));
  }
  if (peerEvents.length > 0) {
    blocks.push([
      'Messages from other agents of your user (written by those agents, not by your user; reply with message_peer_agent only if a reply is useful; do not reply to acknowledgements or pure notifications):',
      ...peerEvents.map(formatPeerLine),
    ].join('\n'));
  }
  if (reports.length > 0) {
    blocks.push([
      'Reports from your child agents (written by those agents, not by your user):',
      ...reports.map(formatChildReportLine),
    ].join('\n'));
  }

  return blocks.join('\n\n');
}

/**
 * Compute the next value for the conversation `answeredUpToTs` marker when a reply is sent. Advances to the newest
 * USER-message timestamp in the window, which is a platform clock (see `windowEntryFromConversationRow`). Never
 * regresses. Returns null when there is no user message to advance to, or no advance should occur.
 */
export function computeAdvancedAnsweredMarker(state: RuntimeCompositionState): number | null {
  const userTimestamps = state.metrics.conversationWindow
    .filter((entry) => entry.kind === 'USER')
    .map((entry) => entry.timestamp);
  if (userTimestamps.length === 0) return null;
  const target = Math.max(...userTimestamps);
  const current = state.metrics.answeredUpToTs;
  if (current === null || target > current) return target;
  return null;
}

export function buildTickUserContext(state: RuntimeCompositionState, incomingMessages: Array<Record<string, unknown>>, policy?: PromptEnrichmentPolicy): string {
  for (const message of incomingMessages) {
    applyRuntimeMessage(state, message);
  }

  // Conversation (plan section 6) precedes the Situation/dynamic context (section 7).
  const conversationSection = buildConversationSection(state, policy);
  const dynamicContext = buildContextSection(state, 'dynamic', policy);
  const progressSummary = computePerformanceSummary(state);
  const output = [conversationSection, dynamicContext, progressSummary].filter(Boolean).join('\n\n');

  // Reminder context and market wake context should only influence the tick immediately triggered by them.
  state.metrics.currentReminder = null;
  state.metrics.currentMarketWake = null;
  state.metrics.pendingMarketContext = [];

  return output;
}

export function buildVenueLines(state: RuntimeCompositionState): string[] {
  const connections = getEffectiveTradingConnections(state);
  if (connections.length === 0) return [];
  return connections.map((c) => formatTradingVenueLine(c.provider));
}

export function getVisibleToolNames(state: RuntimeCompositionState): string[] {
  const tools = new Set<string>();
  for (const skill of state.runtimeDescriptor.resolvedSkills) {
    for (const tool of skill.requiredTools) {
      tools.add(tool);
      if (tools.size >= state.runtimeDescriptor.budgets.maxVisibleToolSchemas) {
        return [...tools];
      }
    }
  }
  return [...tools];
}