/**
 * Agent container entry point.
 *
 * This module runs inside the per-agent Docker container.
 * It reads config from environment variables, connects to Redis Streams,
 * and runs the agent reasoning loop.
 *
 * Does NOT import trading-actor, BullMQ worker, or bot execution code.
 */

import fs from 'node:fs';
import Redis from 'ioredis';
import crypto from 'node:crypto';
import { createLogger } from './logger.js';
import { scannerGatedKey } from './redis-keys.js';
import { AGENT_MESSAGE_TYPES, AGENT_STYLE_RUNTIME_DEFAULTS, AgentRuntimePolicySchema, BASE_SKILL, FILE_MANAGEMENT_SKILL, PROGRAMMING_SKILL, WEB_ACCESS_SKILL, type ToolContext, AGENT_RUNTIME_ACTIVITY_TYPES, type ReasoningLevel, AGENT_STREAM_MAXLEN, type ScannerWakeContext, type RiskPosture, OpenRouterProviderControlsSchema, inferDependsOn, tokenize, expandToken, SYSTEM_SKILL_SLUGS, ExternalSkillProviderHttp, DEFAULT_PERMISSION_LEVEL, DEFAULT_EXTERNAL_BACKEND_REQUEST_TIMEOUT_MS } from '@herobids/domain';
import { createDatabase, AgentRepository, ConversationRepository, skills, skillRevisions, agentSkills, agentConnections, connections, AgentDocumentsRepository, OutboundAttachmentAuditRepository } from '@herobids/db';
import { LocalDocumentStore, OutboundAttachmentResolver, OutboundAttachmentService } from '@herobids/documents';
import { ConversationService, MessagingConversationsSchema, isFullMessageId } from '@herobids/domain';
import { and, eq, ne, ilike, or, sql } from 'drizzle-orm';
import { createUsageBillingService } from './usage-billing-service.js';
import type { AgentRuntimePolicy, RuntimeDescriptor, SkillDefinition, ProvidersYaml, PermissionLevel, RegimeParams } from '@herobids/domain';
import { type LlmCallOutputBudget, type LlmToolDefinition, type OpenRouterProviderControls, resolveLlmCallOutputBudget, resolveReasoningParams } from '@herobids/llm';
import { buildCapabilityGrants, buildCapabilityPolicyEngine } from './agents/capability-policy.js';
import { SandboxEnforcer } from './agents/sandbox-enforcer.js';
import { compareStreamIds, OUTBOUND_READ_BLOCK_MS, OUTBOUND_READ_TIMEOUT_MS, OutboundInbox, readGroupLastDeliveredId, settleTick, tickOutcome, type OutboundEntry, type TickOutcome } from './agents/outbound-inbox.js';
import { createAgentPlatformClientFromEnv } from './agents/agent-platform-client.js';
import { PeerReceiveGate, isPeerEnvelope } from './agents/peer-receive-gate.js';
import { CREATE_CHILD_AGENT_TOOL_NAME, CREATOR_TOOL_NAMES, LIST_OWNER_CONNECTIONS_TOOL_NAME, isCreateChildAgentExposed, isCreatorToolExposed, isListOwnerConnectionsExposed } from './tools/agent-creation.js';
import type { AgentAllowance, SelectedVenueAccountResolution } from '@herobids/domain';
import { buildIncrementalContext, estimateTokens } from './context-diff.js';
import { resolveAgentCostProfile, type CostPreset } from './cost-profile.js';
import { createPromptTimingContext } from './prompt-timing-context.js';
import { formatRunStatusHint } from './run-status-hint.js';
import { parseReminderRecord, type ReminderRecord } from './reminders/reminder-record.js';
import { buildToolResultMetadata } from './tool-result-metadata.js';
import {
  applyOwnToolResult,
  applyRuntimeMessage,
  buildSystemPrompt as composeSystemPrompt,
  buildTickUserContext,
  buildVenueLines,
  computeAdvancedAnsweredMarker,
  createRuntimeCompositionState,
  getVisibleToolNames,
  recordAgentMemory,
  recordPerformanceInputs,
  recordRegimeEvaluation,
  recordSessionCost,
  setCapabilityDegradation,
  setToolCapabilityDegradation,
  recordVenueSignals,
  recordActiveWatchSummary,
  recordPositionCoverage,
  computeMarketEventDigest,
  bufferWakeEnvelope,
  drainNewestWakeIntoMarketWake,
  pushMemoryTimelineEvent,
  recordRuntimeEvent,
  takeConnectionWakes,
  type ActivityTimelineEvent,
  type RuntimeActiveWatch,
  type RuntimeActiveWatchSummary,
  type RuntimeCompositionState,
  type RuntimeFreshness,
} from './runtime-composition.js';
import {
  parseBoundaryWatchList,
  deriveActiveWatchSummaryFrom,
} from './agent-watch-view.js';
import { deriveHasTradingCapability, deriveTradingTickWorkPlan } from './agent-capabilities.js';
import { createPortfolioRefresher, isFillOrCloseMessage } from './portfolio-refresh.js';
import { mapReadResultToToolResult } from './tools/external-backend-result.js';
import type { TradingSessionName } from '@herobids/domain';
import { computeWakeSignalDigest, computeWatchSummaryDigest, computeRiskPlaybookDigest, computeDecisionContextHash, shouldSkipTick, msUntilNextAllowedHour, type TickSkipDecision, type TradingHoursConfig } from './tick-gates.js';
import { buildScoutSystemPrompt, parseScoutDecision, type ScoutDecision } from './scout-dispatch.js';
import { resolveForcedPreScoutBillingOutcome, resolvePreScoutDecision } from './scout-gating.js';
import { evaluatePositionCoverage, PROTECTIVE_WATCH_PURPOSES, type PositionInput } from './position-coverage.js';
import { classifyRuntimeError } from './runtime-errors.js';
import { FailureBackoffController, ToolCircuitBreaker, toolResultIndicatesFailure, SessionCircuitBreaker, BackendDiscoveryRetryTracker } from './runtime-resilience.js';
import { processRuntimeFailure } from './runtime-degradation.js';
import { createRuntimeToolVisibilityController, DATABASE_DEPENDENT_TOOLS, MARKET_DATA_TOOLS } from './runtime-tool-visibility.js';
import { buildTickGateState, isUserMessageType, timelineEventForUserMessage } from './tick-gate-state.js';
import { mergeKnownEntry, sentMessageRefFromToolResult, trimConversationWindow, userMessageQueuedAt, windowEntryFromConversationRow, type ConversationWindowEntry } from './conversation-window.js';
import { createThreadReader } from './conversation-thread-reader.js';
import { resolveReplyDelivery } from './fallback-reply.js';
import { createPauseStateTracker, HeldMessageQueue, PAUSED_TICK_GATE, PAUSED_TICK_REASON, resolvePausedTickDelay, resolvePausedWakeAction, runPauseGatedTick, waitWhileAgentPaused } from './runtime-pause.js';
import { buildTickRunInput, classifyTickRun, extractDrawdownPct, hasMarketWake, resolveJudgeRunClassification, resolveRunReasoning, toReasoningEventFields, type RunReasoning, type TickRunClassification } from './tick-thinking.js';
import { buildDiscoveryAddressMap, collectDexTrackedTargets, collectPerpsTrackedSymbols, findDexPositionForTarget, parseRegimeBoundaryPayload, parseMarketOverviewPayload, parseDexTokensPayload, parseEconomicCalendarBoundaryPayload, type RegimeBoundaryFreshness } from './venue-intelligence.js';
import { BrowserlessAdapter } from './tools/browserless-adapter.js';
import { createToolRegistry } from './tools/index.js';
import { buildAgentExternalBackendPorts } from './external-backend/agent-ports.js';
import {
  buildBackendToolVisibility,
  summarizeBackendToolVisibility,
  type BackendSkillOutcome,
} from './external-backend/backend-tool-visibility.js';
import { createBoundaryPriceService } from './traderton/hybrid-price-adapter.js';
import { initEmailTools } from './tools/email.js';
import { cleanupBrowserSessions } from './tools/browser.js';
import { getWorkspacePaths } from './tools/workspace.js';
import { applySkillRequirementsAtStart, installExternalSkillsAtStart, readInstalledSkillBody, type InstallableExternalSkill } from './external-skill-startup.js';
import { toAssignedSkillViews } from './skill-prompt.js';
import { npxSkillsCliInstaller } from './tools/skills.js';
import { runStructuredToolLoop, type LengthRecoveryOptions } from './structured-tool-loop.js';
import { createSkillReadTracker } from './skill-read-tracker.js';
import { UnresolvedToolFailureTracker, buildContinuationCompletionFields, decideContinuationNudge, decideFinalTextPersistence, recordFinishRun, type FinishRunRecord } from './continuation-guard.js';
import { resolveJudgeMaxTokens } from './judge-max-tokens.js';
import { describeCutResult } from './stale-result-hints.js';
import { resolveEffectiveLlmSelection, type UserModelDefaults, type OperatorModelDefaults } from './llm-selection.js';
import { getWakeRescheduleDelay, resolveNextTickDelay } from './agent-wake-scheduler.js';
import { canRouteToHybridEvaluator, runHybridEvaluator } from './hybrid-agent-evaluator.js';
import { resolveHybridTargetSize } from './hybrid-decision-sizing.js';
import { buildHybridPrompt, type HybridPromptInput } from './hybrid-agent-prompt.js';

const logger = createLogger('agent-runtime');

// ---------------------------------------------------------------------------
// Config from environment
// ---------------------------------------------------------------------------

const AGENT_ID = process.env['AGENT_ID'];
const SESSION_ID = process.env['SESSION_ID'];
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const AGENT_CONFIG_RAW = process.env['AGENT_CONFIG'] ?? '{}';
// TOOL_POLICY is forwarded into the container and enforced here for direct-tier tools.
// Brokered tools are also enforced by the broker, but the container adds a second gate.
const TOOL_POLICY_RAW = process.env['TOOL_POLICY'] ?? '{}';
const AGENT_RUNTIME_CONFIG_RAW = process.env['AGENT_RUNTIME_CONFIG_JSON'];
const LLM_PROVIDER = process.env['LLM_PROVIDER'];
const LLM_BASE_URL = process.env['LLM_BASE_URL'];
const LLM_MAX_TOKENS = parseInt(process.env['LLM_MAX_TOKENS'] ?? '4096', 10);
// Output-token limit of each judge call. The agent's own `judgeMaxTokens` replaces the operator default once the policy is resolved (below).
let judgeMaxTokens = LLM_MAX_TOKENS;
const LLM_TIMEOUT_MS = parseInt(process.env['LLM_TIMEOUT_MS'] ?? '60000', 10);
// Unscaled operator timeout. A newer worker raises LLM_TIMEOUT_MS to fit the agent's largest output limit
// (for older images) and sends the configured value here, so per-call scaling starts from the real base.
const LLM_BASE_TIMEOUT_MS = parseInt(process.env['LLM_BASE_TIMEOUT_MS'] ?? String(LLM_TIMEOUT_MS), 10);
const OPENROUTER_PROVIDER_CONTROLS: OpenRouterProviderControls | undefined = (() => {
  const raw = process.env['OPENROUTER_PROVIDER_CONTROLS'];
  if (!raw) return undefined;
  try {
    const parsed = OpenRouterProviderControlsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
})();
const TICK_INTERVAL_MS = parseInt(process.env['TICK_INTERVAL_MS'] ?? '900000', 10);
const HEARTBEAT_INTERVAL_MS = parseInt(process.env['HEARTBEAT_INTERVAL_MS'] ?? '5000', 10);
const SERVER_COST_USD_PER_HOUR = Number(process.env['LLM_SERVER_COST_USD_PER_HOUR'] ?? '0.02');
const TRADING_HOURS_RAW = process.env['TRADING_HOURS_JSON'];
const EXTERNAL_SKILLS_CONFIG_JSON = process.env['EXTERNAL_SKILLS_CONFIG_JSON'];
const BROWSER_POOL_URL = process.env['BROWSER_POOL_URL'];
// Resolved trading backend (ResolvedExternalBackend JSON). Carries the HMAC
// secret — never passed to a tool; only the client built from it sees it.
const EXTERNAL_BACKEND_CONFIG_RAW = process.env['EXTERNAL_BACKEND_CONFIG_JSON'];

/**
 * Phase 4 T9b: the forwarded backend's approved external skill refs, parsed once
 * for the `search_skills` ORDER BY so backend-approved skills sort above other
 * external skills. Config-driven (no backend name in code). Empty when no backend
 * is forwarded or the payload is unreadable.
 */
const APPROVED_SOURCE_REFS: ReadonlySet<string> = (() => {
  if (!EXTERNAL_BACKEND_CONFIG_RAW) return new Set();
  try {
    const parsed = JSON.parse(EXTERNAL_BACKEND_CONFIG_RAW) as { definition?: { approvedSourceSkillRefs?: unknown } };
    const refs = parsed.definition?.approvedSourceSkillRefs;
    return Array.isArray(refs) ? new Set(refs.filter((r): r is string => typeof r === 'string')) : new Set();
  } catch {
    return new Set();
  }
})();

// ── HTTP/1.1 fetch for sites that block HTTP/2 (e.g. Forex Factory) ─────

// ── Crash telemetry ──────────────────────────────────────────────────────

const CRASH_LOG_PATH = '/workspace/crash.log';
const CRASH_REDIS_PUBLISH_DEADLINE_MS = 2000;
const CRASH_REDIS_RETRY_INTERVAL_MS = 100;
const CRASH_REDIS_PUBLISH_TIMEOUT_MS = 1000;
const CRASH_HARD_EXIT_DEADLINE_MS = 3000;

let crashHandlerArmed = false;

function armCrashHandlers(agentId: string, sessionId: string): void {
  if (crashHandlerArmed) return;
  crashHandlerArmed = true;

  const writeCrashTelemetry = (kind: string, error: Error): void => {
    // Don't interfere with graceful shutdown — shutdown() already handles cleanup
    // and sends session_ended. The crash event is already logged via logger.fatal.
    if (shuttingDown) {
      return;
    }

    // Call process.memoryUsage() once to avoid duplicate syscalls
    const mem = process.memoryUsage();
    const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
    const heapTotalMB = Math.round(mem.heapTotal / 1024 / 1024);

    // 1. Write to local file FIRST — no network, always works even near-OOM
    const crashRecord = JSON.stringify({
      agentId,
      sessionId,
      kind,
      message: error.message,
      stack: error.stack?.slice(0, 2000),
      heapUsedMB,
      heapTotalMB,
      timestamp: new Date().toISOString(),
    });
    try {
      fs.appendFileSync(CRASH_LOG_PATH, crashRecord + '\n');
    } catch { /* disk full — nothing we can do */ }

    // 2. Best-effort Redis publish with deadline (process may be dying)
    const deadline = Date.now() + CRASH_REDIS_PUBLISH_DEADLINE_MS;
    let settled = false;
    const attempt = (): void => {
      if (settled) return;
      if (Date.now() > deadline) {
        settled = true;
        process.exit(1);
        return;
      }
      Promise.race([
        publishToInbound(AGENT_MESSAGE_TYPES.RUNTIME_SESSION_ENDED, {
          sessionId,
          reasonCode: `crash.${kind}`,
          detail: error.message.slice(0, 500),
          heapUsedMB,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('crash publish timeout')), CRASH_REDIS_PUBLISH_TIMEOUT_MS),
        ),
      ]).then(() => {
        settled = true;
        process.exit(1);
      }).catch(() => {
        if (!settled) {
          setTimeout(attempt, CRASH_REDIS_RETRY_INTERVAL_MS);
        }
      });
    };
    attempt();
    // Hard deadline: exit after CRASH_HARD_EXIT_DEADLINE_MS no matter what
    setTimeout(() => {
      if (!settled) {
        settled = true;
        process.exit(1);
      }
    }, CRASH_HARD_EXIT_DEADLINE_MS);
  };

  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception — writing crash telemetry');
    writeCrashTelemetry('uncaught_exception', error);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    logger.fatal({ err: error }, 'Unhandled rejection — writing crash telemetry');
    writeCrashTelemetry('unhandled_rejection', error);
  });
}

if (!AGENT_ID || !SESSION_ID) {
  logger.fatal({ AGENT_ID, SESSION_ID }, 'AGENT_ID and SESSION_ID env vars are required');
  process.exit(1);
}

if (!LLM_PROVIDER) {
  logger.fatal('LLM_PROVIDER env var is required');
  process.exit(1);
}

const LLM_API_KEY_RESOLVED =
  process.env[`LLM_API_KEY_${LLM_PROVIDER.toUpperCase()}`] ||
  process.env['LLM_API_KEY'];
// Local providers (e.g. Ollama) don't need an API key when LLM_BASE_URL is set.
if (!LLM_API_KEY_RESOLVED && !LLM_BASE_URL) {
  logger.fatal({ provider: LLM_PROVIDER }, 'No API key found for LLM provider — set LLM_API_KEY or LLM_API_KEY_<PROVIDER>');
  process.exit(1);
}

interface AgentConfig {
  name?: string;
  prompt?: string;
  goal?: string;
  /** @deprecated Use executionDefaults JSONB (executionDefaults.mode) instead. */
  executionMode?: string;
  provider?: string;
  lightModel?: string;
  heavyModel?: string;
  costPreset?: CostPreset;
  /** Spend HINT/target, not an enforced cap. See AGENT_STYLE_RUNTIME_DEFAULTS JSDoc in @herobids/domain config/schema.ts. */
  dailySpendBudgetUsd?: number;
  dexWatchlistSymbols?: string[];
  /** @deprecated Use risk.dailyMaxLossPct (percent of equity) instead. USD-denominated loss limit. */
  dailyLossLimit?: string;
  /** @deprecated Use risk.maxDrawdownPct instead. */
  maxDrawdownPct?: number | string;
  maxBots?: number;
  /** @deprecated Use executionDefaults.slippageBps instead. */
  maxSlippageBps?: number;
  maxOpenPositions?: number;
  maxPositionSizePct?: number | string;
  stopLossPct?: number | string;
  stopLossCooldownMs?: number;
  tickIntervalMs?: number;
  capital?: string;
  runtimeDescriptor?: RuntimeDescriptor;
  userModelDefaults?: UserModelDefaults | null;
  operatorModelDefaults?: OperatorModelDefaults | null;
  userId?: string;
  usageBillingPlanId?: string;
  usageBillingIncludedCreditMicrousd?: number;
  usageBillingSoftCapMicrousd?: number | null;
  usageBillingHardCapMicrousd?: number | null;
  usageBillingRateCardItems?: Array<{ meterKey: string; priceMicrousd: number; perUnit: number }>;
  usageBillingFallbackCacheReadPct?: number;
  usageBillingFailedRequestOutputPct?: number;
  /** Provider pricing registry forwarded by the worker (config/providers.yaml) */
  providersYaml?: ProvidersYaml;
  generatedWalletProviders?: string[];
  /** 004: Explicit capability mode from UnifiedAgentConfig ('intelligence' | 'hybrid') */
  capabilityMode?: 'intelligence' | 'hybrid';
  /** 004: Hybrid sub-mode from UnifiedAgentConfig ('mixed' | 'scanner_gated'). Only meaningful when capabilityMode === 'hybrid'. */
  hybridMode?: 'mixed' | 'scanner_gated';
  /** Authorization mode from UnifiedAgentConfig ('direct' | 'approval_required'). Controls whether agent-direct trade decisions execute immediately or require user approval. */
  authorizationMode?: 'direct' | 'approval_required';
  /** Agent permission level — controls tool visibility and sandbox config. */
  permissionLevel?: PermissionLevel;
  /** Risk posture JSONB — canonical source for creator-configured risk limits. Falls back to legacy columns when absent. */
  risk?: RiskPosture | null;
  /** Per-agent open position escalation to judge policy: never | uncovered_or_triggered | always */
  openPositionEscalationToJudgePolicy?: 'never' | 'uncovered_or_triggered' | 'always';
  /** Resolved per-agent runtime policy — derived from style + overrides at session start */
  resolvedRuntimePolicy?: {
    scoutMaxTurns: number;
    judgeMaxTurns: number;
    scoutMaxTokens: number;
    judgeMaxTokens: number;
    lightThinkingTokens: number;
    deepThinkingTokens: number;
    /** Absent when sent by an older worker. */
    scoutOutputReserveTokens?: number;
    judgeOutputReserveTokens?: number;
    allowedHoursUtc: number[];
    weekendPause: boolean;
    maxHistoryMessages: number;
    maxHistoryTokens: number;
    maxRecentToolMessages: number;
    maxToolResultChars: number;
    maxVisibleToolSchemas: number;
    maxContextBlockChars: number;
    toolResultFullRetentionTurns: number;
    toolResultMaxStaleChars: number;
    maxHoldDurationMs?: number;
    tradingSessions?: TradingSessionName[] | null;
    scoutReasoning: ReasoningLevel;
    judgeReasoning: ReasoningLevel;
    /** 003-adaptive-reasoning: per-agent toggle for adaptive ceiling vs fixed level */
    adaptScoutReasoning?: boolean;
    adaptJudgeReasoning?: boolean;
    /** D9: when false, scheduled ticks skip neither the context_hash gate nor the
     *  scout — they escalate straight to the judge. Defaults to true for trading agents. */
    skipUnchangedTicks?: boolean;
  };
}

let agentConfig: AgentConfig;

function parseTradingHours(rawTradingHours: string | undefined): TradingHoursConfig | undefined {
  if (!rawTradingHours) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(rawTradingHours) as TradingHoursConfig;
    return parsed;
  } catch {
    logger.warn({ rawTradingHours }, 'Failed to parse TRADING_HOURS_JSON — session gate disabled');
    return undefined;
  }
}

function parseToolPolicy(rawPolicy: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawPolicy) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    logger.warn('Failed to parse TOOL_POLICY — using defaults');
  }
  return {};
}

// Parse operator agentRuntime config forwarded from worker.
// Missing or malformed config is fatal.
function parseAgentRuntimePolicy(raw: string | undefined): AgentRuntimePolicy {
  if (!raw) {
    logger.fatal('Missing AGENT_RUNTIME_CONFIG_JSON');
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    logger.fatal({ raw }, 'Failed to parse AGENT_RUNTIME_CONFIG_JSON');
    process.exit(1);
  }

  try {
    return AgentRuntimePolicySchema.parse(parsed);
  } catch (error) {
    logger.fatal({ err: error }, 'Invalid AGENT_RUNTIME_CONFIG_JSON');
    process.exit(1);
  }
}

const agentRuntimePolicy = parseAgentRuntimePolicy(AGENT_RUNTIME_CONFIG_RAW);

// SandboxEnforcer enforces the session wall-clock limit and network limits in-process.
// Container-level limits (memory, cpu, storage) are enforced by Docker cgroups/ulimits.
const sandboxEnforcer = new SandboxEnforcer(agentRuntimePolicy.sandboxDefaults);

try {
  agentConfig = JSON.parse(AGENT_CONFIG_RAW) as AgentConfig;
} catch {
  logger.fatal({ AGENT_CONFIG_RAW }, 'Failed to parse AGENT_CONFIG');
  process.exit(1);
}

const policy = agentConfig.openPositionEscalationToJudgePolicy;
if (policy !== undefined && !['never', 'uncovered_or_triggered', 'always'].includes(policy)) {
  logger.warn({ policy }, 'Invalid openPositionEscalationToJudgePolicy — falling back to default');
  agentConfig.openPositionEscalationToJudgePolicy = undefined; // let ?? default take effect in resolvePreScoutDecision
}

// 004: Derive explicit mode booleans from UnifiedAgentConfig fields.
// Defensive defaults ensure backward compatibility with agents that haven't
// been migrated yet (e.g. during rolling deploy).
const IS_HYBRID = agentConfig.capabilityMode === 'hybrid';
const IS_SCANNER_GATED = IS_HYBRID && (agentConfig.hybridMode ?? 'mixed') === 'scanner_gated';

const agentGoal = agentConfig.prompt ?? agentConfig.goal ?? 'No goal provided';
const skillIds = agentConfig.runtimeDescriptor?.resolvedSkills
  .map((skill) => skill.id)
  .filter((skillId) => skillId !== 'base')
  ?? [];
const initialToolPolicy = agentConfig.runtimeDescriptor?.toolPolicy ?? parseToolPolicy(TOOL_POLICY_RAW);
const tradingHours = agentConfig.resolvedRuntimePolicy
  ? {
    allowedHoursUtc: agentConfig.resolvedRuntimePolicy.allowedHoursUtc,
    weekendPause: agentConfig.resolvedRuntimePolicy.weekendPause,
    tradingSessions: agentConfig.resolvedRuntimePolicy.tradingSessions ?? undefined,
  }
  : parseTradingHours(TRADING_HOURS_RAW);
const { provider: resolvedProvider, heavyModel: resolvedHeavyModel, lightModel: resolvedLightModel } = resolveEffectiveLlmSelection({
  agentConfig,
});
if (!resolvedProvider || !resolvedHeavyModel || !resolvedLightModel) {
  logger.fatal(
    { provider: resolvedProvider, heavyModel: resolvedHeavyModel, lightModel: resolvedLightModel },
    'Incomplete LLM model selection — set provider, lightModel, and heavyModel in agent config or user AI settings',
  );
  process.exit(1);
}
// TypeScript cannot narrow through process.exit — assert non-null after the guard above.
const provider: string = resolvedProvider;
const heavyModel: string = resolvedHeavyModel;
const lightModel: string = resolvedLightModel;
const costProfile = resolveAgentCostProfile({
  provider,
  heavyModel,
  lightModel,
  costPreset: agentConfig.costPreset,
  dailyBudgetUsd: agentConfig.dailySpendBudgetUsd,
  baseTickIntervalMs: TICK_INTERVAL_MS,
  tickIntervalMs: agentConfig.tickIntervalMs,
});
// When the agent's resolved provider differs from the operator's default provider,
// don't inherit the operator-configured baseUrl (e.g. Ollama's localhost URL) —
// let callLlmProvider resolve it from the provider name instead.
const resolvedBaseUrl = provider !== LLM_PROVIDER ? undefined : LLM_BASE_URL;

// ---------------------------------------------------------------------------
// Skill resolution
// ---------------------------------------------------------------------------

// Phase 4 (D21): the built-in trading skills are gone. This fallback map covers
// only the remaining `system/*` skills; a trading agent's skills come from its
// DB assignments (external refs), resolved by the capability descriptor.
const ALL_SKILLS_BY_ID: Record<string, SkillDefinition> = {
  base: BASE_SKILL,
  'file-management': FILE_MANAGEMENT_SKILL,
  programming: PROGRAMMING_SKILL,
  'web-access': WEB_ACCESS_SKILL,
};

function resolveSkills(ids: string[]): SkillDefinition[] {
  return ids
    .map((id) => ALL_SKILLS_BY_ID[id])
    .filter((s): s is SkillDefinition => s !== undefined);
}

const activeSkills = resolveSkills(skillIds);
// Base skill is always injected at runtime
const allActiveSkills = [BASE_SKILL, ...activeSkills];

function buildFallbackRuntimeDescriptor(): RuntimeDescriptor {
  // Step 12 T3.2: no skill-id inference. Each built-in `SkillDefinition` already
  // declares its own `capabilityFamilies`, `bindingRequirements`,
  // `requiredContextBlocks`, and `promptRendererHints` (skills.ts), so the
  // fallback uses them verbatim. The visible tool set is decided downstream by
  // the generic descriptor-driven resolver (`applyDescriptorToolVisibility`),
  // not by a hard-coded trading-skill branch here.
  const resolvedSkills = allActiveSkills;

  return {
    schemaVersion: 'v1',
    agentId: AGENT_ID!,
    name: agentConfig.name ?? AGENT_ID!,
    // skillPresetId is intentionally omitted here: the preset lives in
    // unifiedConfig.metadata (DB JSONB) and is threaded to the worker only via
    // agentConfig.runtimeDescriptor.skillPresetId (built by the session manager).
    // This fallback runs only when no runtimeDescriptor was supplied, so the
    // preset is genuinely unavailable — the optional field's neutral default applies.
    goal: agentGoal,
    executionMode: 'paper',
    authorizationMode: agentConfig.authorizationMode ?? 'direct',
    resolvedSkills,
    grantedConnectionsByFamily: {},
    defaultConnectionByFamily: {},
    readinessByFamily: {},
    toolPolicy: initialToolPolicy,
    guardrails: {
      dailyTokenBudget: 'unlimited tokens',
      maxBots: agentConfig.maxBots ?? null,
      maxOpenPositions: null,
      maxPositionSizePct: null,
      capital: null,
    },
    budgets: { ...agentRuntimePolicy.defaultBudgets },
  };
}

const runtimeDescriptor = agentConfig.runtimeDescriptor
  ? {
    ...agentConfig.runtimeDescriptor,
    name: agentConfig.runtimeDescriptor.name ?? agentConfig.name ?? agentConfig.runtimeDescriptor.agentId,
    authorizationMode: agentConfig.authorizationMode ?? agentConfig.runtimeDescriptor.authorizationMode ?? 'direct',
    budgets: { ...agentRuntimePolicy.defaultBudgets },
  }
  : buildFallbackRuntimeDescriptor();

// Overlay per-agent resolved runtime policy onto the budgets and loop configs.
// The resolved policy (from style + runtime_policy_overrides) tops the operator defaults.
if (agentConfig.resolvedRuntimePolicy) {
  const rp = agentConfig.resolvedRuntimePolicy;
  runtimeDescriptor.budgets = {
    ...runtimeDescriptor.budgets,
    maxHistoryMessages: rp.maxHistoryMessages,
    maxHistoryTokens: rp.maxHistoryTokens,
    maxRecentToolMessages: rp.maxRecentToolMessages,
    maxToolResultChars: rp.maxToolResultChars,
    maxVisibleToolSchemas: rp.maxVisibleToolSchemas,
    maxContextBlockChars: rp.maxContextBlockChars,
    toolResultFullRetentionTurns: rp.toolResultFullRetentionTurns,
    toolResultMaxStaleChars: rp.toolResultMaxStaleChars,
  };
  // Patch the loop-level controls that are read from agentRuntimePolicy.llm.*
  // These are destructured into scoutLoopConfig/judgeLoopConfig later in the file.
  agentRuntimePolicy.llm.scout.maxTurns = rp.scoutMaxTurns;
  agentRuntimePolicy.llm.scout.maxTokens = rp.scoutMaxTokens;
  agentRuntimePolicy.llm.judge.maxTurns = rp.judgeMaxTurns;
  judgeMaxTokens = resolveJudgeMaxTokens(LLM_MAX_TOKENS, rp);
  agentRuntimePolicy.llm.thinking.lightBudgetTokens = rp.lightThinkingTokens;
  agentRuntimePolicy.llm.thinking.deepBudgetTokens = rp.deepThinkingTokens;
  if (rp.maxHoldDurationMs !== undefined) {
    agentRuntimePolicy.llm.scout.maxHoldDurationMs = rp.maxHoldDurationMs;
  }
}

const workspacePaths = getWorkspacePaths(AGENT_ID!);
const runtimeState: RuntimeCompositionState = createRuntimeCompositionState(runtimeDescriptor, {
  workspaceRoot: workspacePaths.root,
});
runtimeState.metrics.sessionCosts.estimatedServerCostUsdPerHour = Number.isFinite(SERVER_COST_USD_PER_HOUR)
  ? SERVER_COST_USD_PER_HOUR
  : runtimeState.metrics.sessionCosts.estimatedServerCostUsdPerHour;
const sessionMetrics = runtimeState.metrics;
let capabilityEngine = buildCapabilityPolicyEngine(runtimeState.runtimeDescriptor.toolPolicy);
const permanentlyExcludedTools = new Set<string>();

// Gate execute_shell visibility by permission level.
// Restricted agents cannot see or invoke execute_shell; standard and full can.
const agentPermissionLevel: PermissionLevel = agentConfig.permissionLevel ?? DEFAULT_PERMISSION_LEVEL;
if (agentPermissionLevel === 'restricted') {
  permanentlyExcludedTools.add('execute_shell');
}

const toolCircuitBreaker = new ToolCircuitBreaker({
  failureThreshold: agentRuntimePolicy.toolCircuitBreaker?.failureThreshold,
  reopenAfterTicks: agentRuntimePolicy.toolCircuitBreaker?.reopenAfterTicks,
});
const failureBackoff = new FailureBackoffController({
  baseIntervalMs: costProfile.tickIntervalMs,
  backoffThreshold: agentRuntimePolicy.failureBackoff?.backoffThreshold,
  maxFailures: agentRuntimePolicy.failureBackoff?.maxFailures,
  maxIntervalMs: agentRuntimePolicy.failureBackoff?.maxIntervalMs,
});
// Phase 4 T8 follow-up (docs/features/2026/10/05/001-backend-tool-discovery-retry):
// retries backend-approved tool discovery at tick start when the last attempt
// left any approved skill backend_unreachable. Advisory only.
const backendDiscoveryRetry = new BackendDiscoveryRetryTracker({
  baseIntervalMs: agentRuntimePolicy.backendDiscoveryRetry?.baseIntervalMs ?? 30_000,
  maxIntervalMs: agentRuntimePolicy.backendDiscoveryRetry?.maxIntervalMs,
});
const breakerCfg = agentRuntimePolicy.sessionCircuitBreaker;
const sessionCircuitBreaker = new SessionCircuitBreaker({
  enabled: breakerCfg.enabled,
  strategyError: {
    maxInWindow: breakerCfg.strategyError.maxInWindow,
    windowMs: breakerCfg.strategyError.windowMs,
  },
  drift: {
    maxInWindow: breakerCfg.drift.maxInWindow,
    windowMs: breakerCfg.drift.windowMs,
  },
  streamDisconnect: {
    maxInWindow: breakerCfg.streamDisconnect.maxInWindow,
    windowMs: breakerCfg.streamDisconnect.windowMs,
  },
  cooldownMs: breakerCfg.cooldownMs,
  maxTrips: breakerCfg.maxTrips,
  probeIntervalMs: breakerCfg.probeIntervalMs,
});
const toolVisibility = createRuntimeToolVisibilityController(() => runtimeState.runtimeDescriptor, permanentlyExcludedTools);
// Declared here (before functions that reference it at module-init call sites)
// even though the main loop increments it later.
let tickCount = 0;
// Set once a tick reaches the scout or judge. Gates can skip the first ticks, so tick 1 is not always the first run (D20).
let modelRunReached = false;

class TickGateUnexpectedError extends Error {
  constructor(public readonly cause: unknown) {
    super('Unexpected tick-gate failure');
    this.name = 'TickGateUnexpectedError';
  }
}
let scoutTickCount = 0;
let scoutEscalationCount = 0;
let lastEscalationTimestamp = 0;
const marketDataRuntimeTelemetry = {
  providerAttempts: new Map<string, number>(),
  providerRejections: new Map<string, number>(),
  fallbackActivations: 0,
  executionPriorityStarvationEvents: 0,
  maxPriceStalenessMs: 0,
  maxDiscoveryStalenessMs: 0,
  recoveryTimeMs: new Map<string, number>(),
  failureStartedAtMs: new Map<string, number>(),
};

function recordMarketDataAttempt(provider: string): void {
  marketDataRuntimeTelemetry.providerAttempts.set(provider, (marketDataRuntimeTelemetry.providerAttempts.get(provider) ?? 0) + 1);
}

function recordMarketDataRejection(provider: string, options?: { priority?: 'execution' | 'discovery' }): void {
  marketDataRuntimeTelemetry.providerRejections.set(provider, (marketDataRuntimeTelemetry.providerRejections.get(provider) ?? 0) + 1);
  if (!marketDataRuntimeTelemetry.failureStartedAtMs.has(provider)) {
    marketDataRuntimeTelemetry.failureStartedAtMs.set(provider, Date.now());
  }
  if (options?.priority === 'execution') {
    marketDataRuntimeTelemetry.executionPriorityStarvationEvents += 1;
  }
}

function recordMarketDataRecovery(provider: string): void {
  const failureStartedAtMs = marketDataRuntimeTelemetry.failureStartedAtMs.get(provider);
  if (failureStartedAtMs !== undefined) {
    marketDataRuntimeTelemetry.recoveryTimeMs.set(provider, Date.now() - failureStartedAtMs);
    marketDataRuntimeTelemetry.failureStartedAtMs.delete(provider);
  }
}

function recordSignalStaleness(kind: 'price' | 'discovery', ageMs: number): void {
  if (kind === 'price') {
    marketDataRuntimeTelemetry.maxPriceStalenessMs = Math.max(marketDataRuntimeTelemetry.maxPriceStalenessMs, ageMs);
  } else {
    marketDataRuntimeTelemetry.maxDiscoveryStalenessMs = Math.max(marketDataRuntimeTelemetry.maxDiscoveryStalenessMs, ageMs);
  }
}

function logMarketDataTelemetry(): void {
  const rejectionRatePctByProvider = Object.fromEntries(
    [...marketDataRuntimeTelemetry.providerAttempts.entries()].map(([provider, attempts]) => {
      const rejections = marketDataRuntimeTelemetry.providerRejections.get(provider) ?? 0;
      const rejectionRatePct = attempts > 0 ? (rejections / attempts) * 100 : 0;
      return [provider, rejectionRatePct];
    }),
  );
  const maxProviderRejectionRatePct = Math.max(0, ...Object.values(rejectionRatePctByProvider));

  logger.info({
    metric: 'agent.market_data.telemetry',
    providerAttemptCount: Object.fromEntries(marketDataRuntimeTelemetry.providerAttempts),
    rejectionCountByProvider: Object.fromEntries(marketDataRuntimeTelemetry.providerRejections),
    rejectionRatePctByProvider,
    fallbackActivationCount: marketDataRuntimeTelemetry.fallbackActivations,
    executionPriorityStarvationEvents: marketDataRuntimeTelemetry.executionPriorityStarvationEvents,
    maxDataStalenessMs: {
      price: marketDataRuntimeTelemetry.maxPriceStalenessMs,
      discovery: marketDataRuntimeTelemetry.maxDiscoveryStalenessMs,
    },
    thresholdStatus: {
      executionPriorityStarvation: marketDataRuntimeTelemetry.executionPriorityStarvationEvents === 0 ? 'PASS' : 'FAIL',
      maxProviderRejectionRate: maxProviderRejectionRatePct < 10 ? 'PASS' : maxProviderRejectionRatePct <= 20 ? 'WARN' : 'FAIL',
      priceStaleness: marketDataRuntimeTelemetry.maxPriceStalenessMs <= 60_000 ? 'PASS' : 'FAIL',
      discoveryStaleness: marketDataRuntimeTelemetry.maxDiscoveryStalenessMs <= 300_000 ? 'PASS' : 'FAIL',
    },
    recoveryTimeMsByProvider: Object.fromEntries(marketDataRuntimeTelemetry.recoveryTimeMs),
  }, 'Market-data runtime telemetry');
}

function applyToolVisibility(): void {
  toolVisibility.applyToolVisibility(toolCircuitBreaker.getBlockedTools(tickCount));
}

function setDependencyAvailability(dependency: 'database' | 'market-data', available: boolean): void {
  toolVisibility.setDependencyAvailability(dependency, available, toolCircuitBreaker.getBlockedTools(tickCount));
  setCapabilityDegradation(runtimeState, dependency, !available);
}

function refreshToolCircuits(): void {
  const { reopened } = toolCircuitBreaker.refresh(tickCount);
  for (const tool of reopened) {
    logger.info({ tool, tickCount }, 'Tool circuit closed');
  }
  applyToolVisibility();
}

function recordToolFailure(tool: string): void {
  const result = toolCircuitBreaker.recordFailure(tool, tickCount);
  if (result.opened) {
    logger.warn({ tool, reopenAtTick: result.reopenAtTick }, 'Tool circuit opened');
    applyToolVisibility();
  }
}

function recordToolSuccess(tool: string): void {
  toolCircuitBreaker.recordSuccess(tool);
}

applyToolVisibility();

// create_child_agent and the creator tools stay hidden until the first allowance read succeeds.
setAgentPlatformToolAvailability(null);

/** Sets create_child_agent and the creator tools from the agent's allowance. A null allowance hides them all. */
function setAgentPlatformToolAvailability(allowance: AgentAllowance | null): void {
  const circuitBlockedTools = toolCircuitBreaker.getBlockedTools(tickCount);
  toolVisibility.setAllowanceAvailability(CREATE_CHILD_AGENT_TOOL_NAME, isCreateChildAgentExposed(allowance), circuitBlockedTools);
  toolVisibility.setAllowanceAvailability(LIST_OWNER_CONNECTIONS_TOOL_NAME, isListOwnerConnectionsExposed(allowance), circuitBlockedTools);
  const creatorToolsVisible = isCreatorToolExposed(allowance);
  for (const toolName of CREATOR_TOOL_NAMES) {
    toolVisibility.setAllowanceAvailability(toolName, creatorToolsVisible, circuitBlockedTools);
  }
}

/** Reads this agent's child allowance and applies tool exposure for the tick. A failed read hides the tools (fail closed). */
async function refreshAgentPlatformToolExposure(): Promise<void> {
  let allowance: AgentAllowance | null = null;
  if (agentPlatformClient) {
    const result = await agentPlatformClient.getOwnAllowance();
    if (result.ok) {
      allowance = result.data;
    } else {
      logger.warn({ code: result.error.code }, 'Child allowance unavailable — create_child_agent and creator tools hidden this tick');
    }
  }
  setAgentPlatformToolAvailability(allowance);
  // A failed read leaves the count unknown, so the prompt says nothing about children (fail closed, like the tools).
  runtimeState.context.childCount = allowance?.childCount;
}

// The runtime-authorised tool set is derived from the active runtime descriptor.
// It is re-evaluated on each tick so refresh messages can tighten or expand access.
function allowedTools(): Set<string> {
  return new Set(getVisibleToolNames(runtimeState));
}

function refreshCapabilityPolicy(): void {
  capabilityEngine.replaceGrants(buildCapabilityGrants(runtimeState.runtimeDescriptor.toolPolicy));
}

function getTradingTickWorkPlan() {
  return deriveTradingTickWorkPlan(
    runtimeState.runtimeDescriptor.resolvedSkills,
    externalBackendRead != null,
  );
}

/**
 * Narrow the `get_volatility` boundary success payload (`unknown` over the wire)
 * to the derived ATR% value the adaptive-interval gate consumes. The boundary
 * returns `{ ok, volatilityPct: number | null, freshness? }` — a null
 * `volatilityPct` is a valid result (insufficient candles) meaning "no
 * adjustment", so it is passed through as null rather than treated as an error.
 * A missing/malformed number also degrades to null.
 */
function parseVolatilityBoundaryPayload(data: unknown): number | null {
  if (data && typeof data === 'object') {
    const value = (data as Record<string, unknown>)['volatilityPct'];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

/**
 * Single per-tick load of the agent's active watch view.
 *
 * Performs at most ONE `list_watches` boundary fetch and derives BOTH the raw
 * watch list and the tick-gate summary from that single source, so the two
 * tick readers no longer double-fetch.
 *
 * - `raw` is always populated (empty on error/absent).
 * - `summary` is the empty-stable summary on success, or `null` when summary
 *   derivation throws — preserving the "watch state unknown → force evaluation"
 *   contract at the gate site.
 */
async function loadActiveWatches(
  agentId: string,
): Promise<{ raw: RuntimeActiveWatch[]; summary: RuntimeActiveWatchSummary | null }> {
  const raw = await loadRawActiveWatches(agentId);
  try {
    return { raw, summary: deriveActiveWatchSummaryFrom(raw) };
  } catch (err) {
    logger.warn({ err, agentId }, 'Failed to derive active watch summary for tick context');
    return { raw, summary: null };
  }
}

async function loadRawActiveWatches(agentId: string): Promise<RuntimeActiveWatch[]> {
  // A6: watch state lives Traderton-side and the local Redis fallback is gone
  // — the legacy `agent:watches:{agentId}` hash no longer receives writes, so
  // it could only ever serve stale pre-migration data (stale-data trap).
  // Boundary-only: a non-success result (or absent boundary) yields an EMPTY
  // watch list, which the tick gate treats as digest-absent/stable (degrades
  // the tick, never breaks it). Same contract as the no-watch steady state.
  if (!externalBackendRead) {
    return [];
  }
  try {
    const result = await externalBackendRead.invoke({ toolName: 'list_watches', payload: {} });
    if (result.kind === 'success') {
      return parseBoundaryWatchList(result.data);
    }
    logger.warn({ agentId, kind: result.kind }, 'list_watches over boundary did not succeed — watches unavailable');
  } catch (err) {
    logger.warn({ err, agentId }, 'list_watches over boundary threw — watches unavailable');
  }
  return [];
}

async function loadActiveWatchSummary(agentId: string): Promise<RuntimeActiveWatchSummary | null> {
  try {
    // A6: boundary-only (no local fallback) — derive the summary from the
    // boundary-sourced raw watches. The legacy summary-cache read
    // (`agent:watches:summary:{agentId}`) would go stale against the now
    // remote-owned watch set and is removed along with the local watch hash.
    const watches = await loadRawActiveWatches(agentId);
    return deriveActiveWatchSummaryFrom(watches);
  } catch (err) {
    logger.warn({ err, agentId }, 'Failed to load active watch summary for tick context');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Redis Streams transport
// ---------------------------------------------------------------------------

const parsedRedisUrl = new URL(REDIS_URL);
const redis = new Redis({
  host: parsedRedisUrl.hostname || 'localhost',
  port: parseInt(parsedRedisUrl.port || '6379', 10),
  ...(parsedRedisUrl.password && { password: decodeURIComponent(parsedRedisUrl.password) }),
  ...(parsedRedisUrl.protocol === 'rediss:' && { tls: {} }),
  lazyConnect: false,
  maxRetriesPerRequest: 3,
});
const wakeRedis = redis.duplicate();

const INBOUND_STREAM = `agent:inbound:${AGENT_ID}`;
const OUTBOUND_STREAM = `agent:outbound:${AGENT_ID}`;
const CONSUMER_GROUP = 'agent-runtime';
const CONSUMER_NAME = `agent-${AGENT_ID}-${process.pid}`;
const WAKE_CONSUMER_GROUP = 'agent-market-wake';
const WAKE_CONSUMER_NAME = `agent-market-wake-${AGENT_ID}-${process.pid}`;
const WAKE_SIGNAL_POLL_MS = agentRuntimePolicy.wake.pollMs;

// ---------------------------------------------------------------------------
// Database (optional — enables direct bot tool access)
// ---------------------------------------------------------------------------

const DATABASE_URL = process.env['DATABASE_URL'];
// One agent runs in its own container, and the platform runs up to ~10,000 at once.
// With the postgres default pool of 10 per process, that would be ~100,000 potential
// connections against a control-plane Postgres whose default max_connections is 100.
// An agent's DB use is light and bursty (bot tool reads, conversation hydration), so a
// small pool with a short idle timeout keeps the steady-state connection count far lower
// without hurting a single agent. Starting values; tune from the Phase 3.1 measurements.
// Kept as constants here (there is no agent-side operator-config path in this process).
const AGENT_DB_POOL_MAX = 2;
const AGENT_DB_IDLE_TIMEOUT_SECONDS = 30;
const db = DATABASE_URL
  ? createDatabase(DATABASE_URL, { max: AGENT_DB_POOL_MAX, idleTimeoutSeconds: AGENT_DB_IDLE_TIMEOUT_SECONDS })
  : null;
const agentRepo = db ? new AgentRepository(db) : null;
// The Conversation store: hydrates the window after a restart and backs get_thread / get_message. Reads use the schema
// defaults, which match config/default.yaml; the owner is bound here, so no tool can read another user's thread.
const conversationService = db && agentConfig.userId
  ? new ConversationService({
    store: new ConversationRepository(db),
    limits: MessagingConversationsSchema.parse({}),
    newId: () => crypto.randomUUID(),
    now: () => new Date(),
  })
  : null;
const conversationReader = conversationService && agentConfig.userId
  ? createThreadReader({ service: conversationService, ownerUserId: agentConfig.userId, agentId: AGENT_ID! })
  : undefined;
let conversationWindowHydrated = false;
let creatorFlagLoaded = false;
if (!DATABASE_URL) {
  logger.warn('DATABASE_URL not set — list_bots, get_bot_status, stop_bot, start_bot, adjust_bot_config, get_analytics, list_positions will be unavailable');
  for (const tool of DATABASE_DEPENDENT_TOOLS) {
    permanentlyExcludedTools.add(tool);
  }
}

// ── Pause handling (bug 2026-10-05/001) ──────────────────────────────────
// Pause/resume only write agents.status; the runtime polls it at tick start.
// Without DB access the agent is treated as never paused (previous behaviour).
const PAUSE_STATUS_POLL_MS = agentRuntimePolicy.pause.statusPollMs;
const pauseTracker = createPauseStateTracker({
  readStatus: agentRepo ? () => agentRepo.getAgentStatus(AGENT_ID!) : null,
  onReadError: (err) => logger.warn({ err }, 'Failed to read agent status for pause check — keeping last-known pause state'),
});
// Outbound messages read during paused ticks; fed into the first resumed tick.
const heldPausedMessages = new HeldMessageQueue(agentRuntimePolicy.pause.maxHeldMessages);
// Set on a paused → active transition so the first resumed tick bypasses the
// context-hash gate (R5) without replaying stale wake envelopes.
let resumedPendingFullEvaluation = false;

const scoutLoopConfig = agentRuntimePolicy.llm.scout;
const judgeLoopConfig = agentRuntimePolicy.llm.judge;
const marketIntelligencePolicy = agentRuntimePolicy.marketIntelligence;

// One warning per distinct adjustment per process; the same call repeats every tick.
const loggedOutputBudgetAdjustments = new Set<string>();

// Output limit, timeout and reasoning level for one scout or judge call (clamped to the model's maximum output).
function resolveCallOutputBudget(
  phase: 'scout' | 'judge',
  model: string,
  maxTokens: number,
  reasoningLevel: ReasoningLevel,
): LlmCallOutputBudget {
  const rp = agentConfig.resolvedRuntimePolicy;
  const outputReserveTokens = phase === 'scout'
    ? rp?.scoutOutputReserveTokens ?? AGENT_STYLE_RUNTIME_DEFAULTS.balanced.scoutOutputReserveTokens
    : rp?.judgeOutputReserveTokens ?? AGENT_STYLE_RUNTIME_DEFAULTS.balanced.judgeOutputReserveTokens;
  const budget = resolveLlmCallOutputBudget({
    model,
    maxTokens,
    reasoningLevel,
    outputReserveTokens,
    thinking: agentRuntimePolicy.llm.thinking,
    baseTimeoutMs: LLM_BASE_TIMEOUT_MS,
    config: agentRuntimePolicy.llm,
  });
  const adjusted = budget.clampedFrom !== undefined || budget.reserveUnmet;
  const logKey = `${phase}|${model}|${maxTokens}|${reasoningLevel}`;
  if (adjusted && !loggedOutputBudgetAdjustments.has(logKey)) {
    loggedOutputBudgetAdjustments.add(logKey);
    logger.warn({
      phase,
      model,
      requestedMaxTokens: maxTokens,
      maxTokens: budget.maxTokens,
      reasoningLevel,
      outputReserveTokens,
      ...(budget.reserveUnmet ? { reserveUnmet: true } : {}),
    }, budget.reserveUnmet
      ? 'Output-token limit leaves less than the output reserve after the thinking budget; reasoning level kept'
      : 'Clamped output-token limit to the model maximum output');
  }
  return budget;
}

// Retry of a call cut off at the output limit: same reasoning level (D21), with a hint to think briefly.
function buildLengthRecovery(
  phase: 'scout' | 'judge',
  reasoningLevel: ReasoningLevel,
  onRecovered?: () => void,
): LengthRecoveryOptions {
  return {
    maxRetries: agentRuntimePolicy.llm.lengthRecovery.maxRetries,
    onRecovery: ({ turnIndex, cause, recovery }) => {
      logger.warn(
        { phase, turnIndex, cause, reasoningLevel, recovery },
        'Retrying LLM call cut off at the output limit with a hint to think briefly',
      );
      onRecovered?.();
    },
  };
}

const DEFAULT_RATE_CARD_NAME = process.env['USAGE_BILLING_RATE_CARD'] ?? 'default';
const RUNTIME_CHARGE_WINDOW_MS = parseInt(process.env['USAGE_BILLING_RUNTIME_WINDOW_MS'] ?? '60000', 10);

// Provider registry — forwarded by the worker so the agent container can seed
// per-model LLM token rate card items via llm_pricing_snapshots without an
// additional filesystem read inside the container.
const providersYaml = agentConfig.providersYaml;

// Build a provider → baseUrl map from the operator-configured provider registry.
// This flows into LlmProviderConfig so resolveBaseUrl() prefers operator config
// over hardcoded defaults.
const providersBaseUrlMap: Record<string, string> | undefined = providersYaml
  ? Object.fromEntries(
      Object.entries(providersYaml.providers)
        .filter(([, cfg]) => cfg.baseUrl != null)
        .map(([name, cfg]) => [name, cfg.baseUrl!]),
    )
  : undefined;

const usageBillingService = createUsageBillingService(db, {
  userId: agentConfig.userId ?? '',
  agentId: AGENT_ID!,
  sessionId: SESSION_ID!,
  skillId: runtimeDescriptor.resolvedSkills.find((skill) => skill.id !== 'base')?.id ?? null,
  planId: agentConfig.usageBillingPlanId,
  includedCreditMicrousd: agentConfig.usageBillingIncludedCreditMicrousd,
  softCapMicrousd: agentConfig.usageBillingSoftCapMicrousd,
  hardCapMicrousd: agentConfig.usageBillingHardCapMicrousd,
  defaultRateCardName: DEFAULT_RATE_CARD_NAME,
  runtimeChargeWindowMs: RUNTIME_CHARGE_WINDOW_MS,
  rateCardItems: agentConfig.usageBillingRateCardItems,
  providersYaml,
  fallbackCacheReadPct: agentConfig.usageBillingFallbackCacheReadPct,
  failedRequestOutputPct: agentConfig.usageBillingFailedRequestOutputPct,
  enabled: !!agentConfig.userId,
});

// ---------------------------------------------------------------------------
// Traderton REST boundaries (L3b read + L3d write)
// ---------------------------------------------------------------------------
// Build the external-backend read port (L3b) + side-effecting write port (L3d)
// ONCE from the forwarded EXTERNAL_BACKEND_CONFIG_JSON, at module scope, so the
// SAME read boundary backs both the rewired read tools (in `executeTool`'s tool
// context) AND the B2 in-runtime read re-points (the regime tick gate + venue
// intelligence).
//
// GATE: both stay undefined when the payload is absent/invalid or the platform
// owner id (agentConfig.userId) is empty — read tools fall back to direct DB
// where available and market-data reads are unavailable (in-process market-data
// removed in B7); the `adjust_risk_limits` write hard-fails (fail-closed).
const { read: externalBackendRead, write: externalBackendWrite } = buildAgentExternalBackendPorts({
  rawConfigJson: EXTERNAL_BACKEND_CONFIG_RAW,
  ownerId: agentConfig.userId ?? '',
  agentId: AGENT_ID!,
  logger,
});
// Platform API client for create_child_agent and the creator tools. Undefined when the container has no
// API key or base URL, and those tools then stay hidden.
const agentPlatformClient = createAgentPlatformClientFromEnv(process.env, logger);
// Drops a peer message that reaches this agent after the owner paused agent-to-agent messaging (DEC-56), and reports the
// drop (no text) so the sender's thread row becomes `refused` (DEC-57 c). One read of the switch is shared for a short time.
const peerReceiveGate = new PeerReceiveGate(
  agentPlatformClient,
  logger,
  {
    cacheMs: agentRuntimePolicy.peer.switchCacheMs,
    readRetries: agentRuntimePolicy.peer.switchReadRetries,
    retryBackoffMs: agentRuntimePolicy.peer.switchRetryBackoffMs,
    // A check runs inside the tick's read budget, so a stalled read cannot hold the tick.
    maxWaitMs: OUTBOUND_READ_TIMEOUT_MS,
  },
  async (drop) => {
    await publishToInbound(AGENT_MESSAGE_TYPES.PEER_DROP, { ...drop });
  },
);

// Fail-fast startup guard (B7): in-process market-data has been removed, so the
// Traderton read boundary is the SOLE source of market data. A trading agent
// without a boundary cannot function — crash at startup rather than silently
// degrade every regime/volatility/venue/price read. Non-trading agents are
// unaffected (they never touch the market-data reads).
if (deriveHasTradingCapability(runtimeState.runtimeDescriptor.resolvedSkills) && !externalBackendRead) {
  throw new Error(
    'Trading agent requires a Traderton read boundary (EXTERNAL_BACKEND_CONFIG_JSON) — in-process market-data has been removed (B7). Configure the boundary or remove trading skills.',
  );
}

// Re-key the market-data tool visibility exclusion to the boundary (B7): the
// market-data tools (search_tokens, check_regime, …) are backed solely by the
// Traderton read boundary now. When the boundary is absent, hide them. Mirrors
// the DATABASE_DEPENDENT_TOOLS exclusion pattern. A trading agent without a
// boundary already threw above; this branch only fires for a non-trading agent
// with no boundary, correctly hiding the market-data tools.
if (!externalBackendRead) {
  for (const tool of MARKET_DATA_TOOLS) {
    permanentlyExcludedTools.add(tool);
  }
  applyToolVisibility();
}

// ── Economic calendar (read over the Traderton boundary) ───────────────────
// The economic-calendar fetch + provider are owned by Traderton (slice B6).
// The per-tick read routes through `externalBackendRead` (get_economic_calendar,
// cache-only) — no in-process provider or fetch runs in the herobids process.

// ---------------------------------------------------------------------------
// Tool Registry
// ---------------------------------------------------------------------------

// Browser pool: instantiate adapter when enabled, otherwise undefined (browse_interactive returns a clear error).
const browserPool = BROWSER_POOL_URL
  ? new BrowserlessAdapter({ url: BROWSER_POOL_URL })
  : undefined;
if (browserPool) {
  logger.info({ url: BROWSER_POOL_URL }, 'Browser pool adapter initialized');
}
const toolRegistry = createToolRegistry({ browserPool, reminders: agentRuntimePolicy.reminders });
// The names the local registry can actually invoke — the intersection target
// for backend-approved tool visibility (Phase 4 T8).
const registryToolNames = new Set(toolRegistry.list().map((t) => t.name));

// ── Backend-approved tool visibility (Phase 4 T8, ADR 017 §3-4) ────────────
// For a skill whose `sourceRef` is approved by the forwarded backend, the
// visible tool set = the backend's MCP `tools/list` tools tagged with that ref,
// intersected with the local registry, and the backend's `requiresConnectionFamily`
// is applied. This is DISCOVERY over MCP (D25/D27) — tool calls stay REST. The
// resolution is async (a network tools/list), so it runs in `main()` before the
// first tick, not at module top level. See `resolveBackendApprovedSkills` below.

// Initialize email tools if Gmail integration is configured.
// Gmail client credentials and encryption key are forwarded from the worker
// process via env vars. Without them, send_email returns a clear
// initialization error rather than crashing.
if (db && process.env['GMAIL_CLIENT_ID'] && process.env['CREDENTIAL_ENCRYPTION_KEY']) {
  const dailySendLimit = process.env['GMAIL_DAILY_SEND_LIMIT']
    ? parseInt(process.env['GMAIL_DAILY_SEND_LIMIT'], 10)
    : undefined;
  // The sender's own documents live on this agent's mount. Without the mount, documentIds fail closed.
  const agentDocumentsDir = process.env['AGENT_DOCUMENTS_DIR'];
  const outboundAttachments = agentDocumentsDir
    ? new OutboundAttachmentService(
      new OutboundAttachmentResolver(new LocalDocumentStore(agentDocumentsDir), new AgentDocumentsRepository(db)),
      new OutboundAttachmentAuditRepository(db),
    )
    : undefined;
  initEmailTools(db, {
    clientId: process.env['GMAIL_CLIENT_ID'] ?? '',
    clientSecret: process.env['GMAIL_CLIENT_SECRET'] ?? '',
    redirectUri: process.env['GMAIL_REDIRECT_URI'] ?? '',
    dailySendLimit: dailySendLimit && !isNaN(dailySendLimit) ? dailySendLimit : undefined,
  }, outboundAttachments);
}

function estimateLlmCostUsd(model: string, tokensUsed: number): number {
  const normalizedModel = model.toLowerCase();
  let blendedRatePerMillion = 6;

  if (/(haiku|mini|flash)/.test(normalizedModel)) {
    blendedRatePerMillion = 1.5;
  } else if (/(sonnet|gpt-4o|gpt-4\.1|o3)/.test(normalizedModel)) {
    blendedRatePerMillion = 6;
  } else if (/(opus|o1|gpt-5)/.test(normalizedModel)) {
    blendedRatePerMillion = 20;
  }

  return (tokensUsed / 1_000_000) * blendedRatePerMillion;
}

function providerFreshness(
  freshness: { isStale: boolean; ageMs: number },
  provider: string,
  note?: string,
) {
  return freshness.isStale
    ? { state: 'stale' as const, ageMs: freshness.ageMs, provider, note }
    : { state: 'fresh' as const, ageMs: freshness.ageMs, provider, note };
}

function extractTradingProviders(): Set<string> {
  return new Set(
    (runtimeState.runtimeDescriptor.grantedConnectionsByFamily['trading'] ?? [])
      .map((binding) => binding.provider.toLowerCase()),
  );
}

/** Open position row as consumed by the in-runtime tick-gate + hard-limit-stop
 * re-points. Mirrors the fields the removed `getOpenPositionsByCreator` read
 * exposed to those two call-sites. */
interface AgentOpenPosition {
  symbol: string;
  venue: string;
  instrumentId: string | null;
  side: string;
  hasStopLoss: boolean;
  hasTakeProfit: boolean;
}

/** The agent's CURRENT platform-selected venue account, read fresh from the grants (never cached). */
async function resolveSelectedVenueAccount(): Promise<SelectedVenueAccountResolution> {
  if (!db) return { status: 'missing' };
  const rows = await db.select({
    assignmentId: agentConnections.id,
    grantedAt: agentConnections.grantedAt,
    venueAccountId: connections.resolvedVenueAccountId,
    connectionStatus: connections.status,
  }).from(agentConnections)
    .innerJoin(connections, eq(agentConnections.connectionId, connections.id))
    .where(and(eq(agentConnections.agentId, AGENT_ID!), eq(agentConnections.status, 'active')));
  const selected = rows
    .filter((row) => row.connectionStatus === 'active' && row.venueAccountId !== null)
    .sort((left, right) => {
      const grantDelta = right.grantedAt.getTime() - left.grantedAt.getTime();
      return grantDelta !== 0 ? grantDelta : right.assignmentId.localeCompare(left.assignmentId);
    })[0];
  if (selected?.venueAccountId) return { status: 'ready', venueAccountId: selected.venueAccountId };
  // WP-A A1: distinguish "no connection granted" from "granted but the
  // venue account is still provisioning" so the agent gets an accurate,
  // actionable message instead of guessing "initializing".
  const hasGrantedConnection = rows.some((row) => row.connectionStatus === 'active');
  return hasGrantedConnection ? { status: 'provisioning' } : { status: 'missing' };
}

// Bug 2026-11-21/002 item 3: the platform reads the boundary account summary after
// fills/closes (debounced) and at decision wakes, so the portfolio block does not
// wait for the agent to call get_account_summary. Folds through the same path as
// the agent's own read (`applyOwnToolResult`), stamping freshness from boundary asOf.
const portfolioRefresher = createPortfolioRefresher({
  debounceMs: agentRuntimePolicy.portfolioRefresh.debounceMs,
  // Bounds the whole read (account lookup + boundary call incl. transport retries) at the default backend request timeout.
  readTimeoutMs: DEFAULT_EXTERNAL_BACKEND_REQUEST_TIMEOUT_MS,
  logger,
  read: async () => {
    if (!externalBackendRead || !deriveHasTradingCapability(runtimeState.runtimeDescriptor.resolvedSkills)) return null;
    const resolution = await resolveSelectedVenueAccount();
    // No ready account is an expected state (no grant yet), not a failed read.
    if (resolution.status !== 'ready') return null;
    return mapReadResultToToolResult(await externalBackendRead.invoke({
      toolName: 'get_account_summary',
      payload: { venueAccountId: resolution.venueAccountId },
    }));
  },
  apply: (data) => applyOwnToolResult(runtimeState, 'get_account_summary', data),
});

/**
 * c4.9i: fetch the agent's currently-open positions over the Traderton read
 * boundary (`get_agent_positions`, the agent-scoped read the in-runtime paths
 * already use). The boundary returns the full position rows; we keep only the
 * open ones (`closedAt == null`) to match the removed
 * `getOpenPositionsByCreator('agent', …)` semantics, and narrow to the fields
 * the two call-sites consume. Throws on any non-success outcome so callers can
 * preserve their existing catch/fallback behaviour.
 */
async function fetchAgentOpenPositions(): Promise<AgentOpenPosition[]> {
  if (!externalBackendRead) {
    throw new Error('trading boundary not configured — cannot read agent positions');
  }
  const result = await externalBackendRead.invoke({ toolName: 'get_agent_positions', payload: {} });
  if (result.kind !== 'success') {
    throw new Error(
      result.kind === 'failure'
        ? `get_agent_positions failed: ${result.code}`
        : result.kind === 'transport_error'
          ? 'get_agent_positions transport error'
          : 'get_agent_positions in progress',
    );
  }
  const data = result.data;
  if (typeof data !== 'object' || data === null) return [];
  const rows = (data as Record<string, unknown>)['positions'];
  if (!Array.isArray(rows)) return [];
  const open: AgentOpenPosition[] = [];
  for (const raw of rows) {
    if (typeof raw !== 'object' || raw === null) continue;
    const row = raw as Record<string, unknown>;
    // Open positions only — mirror isNull(positions.closedAt).
    if (row['closedAt'] != null) continue;
    if (typeof row['symbol'] !== 'string') continue;
    open.push({
      symbol: row['symbol'],
      venue: typeof row['venue'] === 'string' ? row['venue'] : '',
      instrumentId: typeof row['instrumentId'] === 'string' ? row['instrumentId'] : null,
      side: typeof row['side'] === 'string' ? row['side'] : '',
      hasStopLoss: row['stopLoss'] != null,
      hasTakeProfit: row['takeProfit'] != null,
    });
  }
  return open;
}

async function refreshVenueIntelligence(): Promise<void> {
  // Venue intelligence reads route over the Traderton read boundary
  // (`get_market_overview` for perps, `discover_tokens` + `search_tokens` for
  // DEX). In-process market-data has been removed (B7) — the boundary is the
  // sole source, so the early return stands whenever the boundary is absent.
  if (!externalBackendRead) {
    recordVenueSignals(runtimeState, []);
    return;
  }

  const tradingProviders = extractTradingProviders();
  const trackedPerpsSymbols = collectPerpsTrackedSymbols(sessionMetrics).slice(0, marketIntelligencePolicy.maxTrackedPerps);
  const trackedDexTargets = collectDexTrackedTargets(
    sessionMetrics,
    agentConfig.dexWatchlistSymbols,
  ).slice(0, marketIntelligencePolicy.maxTrackedDexTargets);
  const signals: Array<Parameters<typeof recordVenueSignals>[1][number]> = [];

  if (trackedPerpsSymbols.length > 0 && (tradingProviders.has('hyperliquid') || tradingProviders.has('bybit'))) {
    const bybitTracked = tradingProviders.has('bybit');
    const venueLabel = bybitTracked ? 'hyperliquid+bybit' : 'hyperliquid';
    if (externalBackendRead) {
      // Boundary path: a single `get_market_overview` returns the hyperliquid
      // asset fields for every requested symbol, plus longShortRatio when the
      // `bybit` venue is requested. Every per-symbol field + the missing-symbol
      // 'unavailable' handling mirror the in-process path exactly.
      try {
        recordMarketDataAttempt('hyperliquid');
        if (bybitTracked) {
          recordMarketDataAttempt('bybit');
        }
        const result = await externalBackendRead.invoke({
          toolName: 'get_market_overview',
          payload: { symbols: trackedPerpsSymbols, venue: bybitTracked ? 'bybit' : 'hyperliquid' },
        });
        if (result.kind !== 'success') {
          throw new Error(
            result.kind === 'failure'
              ? `get_market_overview failed: ${result.code}`
              : result.kind === 'transport_error'
                ? 'get_market_overview transport error'
                : 'get_market_overview in progress',
          );
        }
        recordMarketDataRecovery('hyperliquid');
        if (bybitTracked) {
          recordMarketDataRecovery('bybit');
        }
        const parsed = parseMarketOverviewPayload(result.data);
        const overviewMap = new Map(parsed.overview.map((entry) => [entry.symbol.toUpperCase(), entry] as const));
        for (const symbol of trackedPerpsSymbols) {
          const entry = overviewMap.get(symbol);
          if (!entry) {
            signals.push({
              kind: 'perps',
              instrument: symbol,
              venue: 'hyperliquid',
              fields: [{ label: 'Status', value: 'unavailable' }],
              freshness: { state: 'unavailable', provider: 'hyperliquid', note: 'asset context unavailable' },
            });
            continue;
          }
          const longShortRatio = bybitTracked ? entry.longShortRatio : null;
          // Parity with the in-process path: when bybit is tracked but its
          // long/short ratio is unavailable, annotate the freshness note.
          const bybitRatioUnavailable = bybitTracked && entry.longShortRatio === null;
          signals.push({
            kind: 'perps',
            instrument: symbol,
            venue: venueLabel,
            fields: [
              { label: 'Funding', value: entry.fundingRate === null ? 'unavailable' : `${(entry.fundingRate * 100).toFixed(4)}%` },
              { label: 'Open interest', value: entry.openInterest === null ? 'unavailable' : entry.openInterest.toFixed(2) },
              { label: 'Mark/oracle spread', value: entry.markOracleSpreadPct === null ? 'unavailable' : `${entry.markOracleSpreadPct.toFixed(3)}%` },
              { label: '24h volume', value: entry.volume24hUsd === null ? 'unavailable' : `$${entry.volume24hUsd.toFixed(0)}` },
              { label: '24h change', value: entry.change24hPct === null ? 'unavailable' : `${entry.change24hPct.toFixed(2)}%` },
              { label: 'Long/short ratio', value: longShortRatio === null ? 'unavailable' : longShortRatio.toFixed(2) },
            ],
            freshness: bybitRatioUnavailable
              ? providerFreshness(parsed.freshness, 'hyperliquid', 'Bybit ratio unavailable')
              : providerFreshness(parsed.freshness, 'hyperliquid'),
          });
          if (parsed.freshness.ageMs > 0) {
            recordSignalStaleness('price', parsed.freshness.ageMs);
          }
        }
      } catch (err) {
        logger.warn({ err }, 'Failed to refresh perps venue intelligence');
        recordMarketDataRejection('hyperliquid', { priority: 'execution' });
        // The single `get_market_overview` call also carries the bybit
        // long/short ratio when bybit is tracked, so a bybit attempt was
        // recorded up-front. Balance it with a matching rejection on failure to
        // keep the bybit attempt/rejection telemetry ratio in parity with the
        // in-process path (which only attempted bybit after a hyperliquid fetch
        // succeeded).
        if (bybitTracked) {
          recordMarketDataRejection('bybit', { priority: 'execution' });
        }
        for (const symbol of trackedPerpsSymbols) {
          signals.push({
            kind: 'perps',
            instrument: symbol,
            venue: 'hyperliquid',
            fields: [{ label: 'Status', value: 'unavailable' }],
            freshness: { state: 'unavailable', provider: 'hyperliquid', note: 'venue intelligence fetch failed' },
          });
        }
      }
    }
  }

  if (trackedDexTargets.length > 0 && (tradingProviders.has('jupiter') || tradingProviders.has('1inch'))) {
    // The DEX signal joins per-target search results against the aggregated
    // discovery list by `${network}:${address}` (address-based keying prevents
    // same-symbol fakes from inheriting metadata). The map value only needs the
    // pool-age + discovery-vector fields the signal renders, so both the
    // boundary (`discover_tokens`) and in-process discovery paths feed a common
    // minimal token shape.
    type DexDiscoveryMeta = { network: string; address: string; poolCreatedAt?: string | null; discoveryVectors: string[] };
    // Per-target search result reduced to the exact fields the signal renders.
    type DexSearchToken = { symbol: string; network: string; address: string; priceUsd: number; liquidityUsd: number; volume24hUsd: number; priceChange24hPct: number };

    let discoveryByNetworkAddress = new Map<string, DexDiscoveryMeta>();
    let discoveryFreshness: ReturnType<typeof providerFreshness> | null = null;

    if (externalBackendRead) {
      // Boundary discovery: `discover_tokens` returns the same aggregated token
      // list herobids consumed in-process (network/address/poolCreatedAt/
      // discoveryVectors verified present). Provider name is fixed to
      // 'aggregated-discovery' for freshness/telemetry parity.
      try {
        recordMarketDataAttempt('aggregated-discovery');
        const result = await externalBackendRead.invoke({
          toolName: 'discover_tokens',
          payload: { maxResults: 25 },
        });
        if (result.kind !== 'success') {
          throw new Error(
            result.kind === 'failure'
              ? `discover_tokens failed: ${result.code}`
              : result.kind === 'transport_error'
                ? 'discover_tokens transport error'
                : 'discover_tokens in progress',
          );
        }
        recordMarketDataRecovery('aggregated-discovery');
        const parsedDiscovery = parseDexTokensPayload(result.data);
        discoveryFreshness = providerFreshness(parsedDiscovery.freshness, 'aggregated-discovery');
        recordSignalStaleness('discovery', parsedDiscovery.freshness.ageMs);
        discoveryByNetworkAddress = buildDiscoveryAddressMap(parsedDiscovery.tokens);
      } catch (err) {
        logger.warn({ err }, 'Failed to fetch DEX discovery context for venue intelligence');
        recordMarketDataRejection('aggregated-discovery', { priority: 'discovery' });
      }
    }

    for (const target of trackedDexTargets.slice(0, marketIntelligencePolicy.maxRefreshedDexTargetsPerTick)) {
      try {
        recordMarketDataAttempt('dexscreener');
        // Boundary search (B7): `search_tokens` returns tokens carrying every
        // field the signal renders; herobids still applies its own network
        // filter + top-pick to preserve the selection behaviour. The boundary is
        // guaranteed present (early return + startup guard).
        const result = await externalBackendRead!.invoke({
          toolName: 'search_tokens',
          payload: { query: target.symbol, ...(target.network ? { network: target.network } : {}) },
        });
        if (result.kind !== 'success') {
          throw new Error(
            result.kind === 'failure'
              ? `search_tokens failed: ${result.code}`
              : result.kind === 'transport_error'
                ? 'search_tokens transport error'
                : 'search_tokens in progress',
          );
        }
        recordMarketDataRecovery('dexscreener');
        const parsedSearch = parseDexTokensPayload(result.data);
        const filtered = target.network
          ? parsedSearch.tokens.filter((token) => token.network.toLowerCase() === target.network)
          : parsedSearch.tokens;
        const topToken: DexSearchToken | undefined = filtered[0];
        const searchFreshness: { isStale: boolean; ageMs: number } = parsedSearch.freshness;
        const position = findDexPositionForTarget(sessionMetrics.openPositions, target);
        // Join discovery metadata by network:address to prevent same-symbol fakes from inheriting metadata.
        const discoveryToken = topToken
          ? (discoveryByNetworkAddress.get(`${topToken.network.toLowerCase()}:${topToken.address.toLowerCase()}`) ?? null)
          : null;
        if (!topToken) {
          signals.push({
            kind: 'dex',
            instrument: target.symbol,
            venue: 'dexscreener',
            fields: [{ label: 'Status', value: 'unavailable' }],
            freshness: { state: 'unavailable', provider: 'dexscreener', note: 'token not found' },
          });
          continue;
        }

        signals.push({
          kind: 'dex',
          instrument: `${topToken.symbol} (${topToken.network})`,
          venue: 'dexscreener',
          fields: [
            { label: 'Price', value: `$${topToken.priceUsd.toFixed(6)}` },
            { label: 'Held size', value: position?.size ?? 'unavailable' },
            {
              label: 'Held USD value',
              value: position ? `$${(Number(position.size) * topToken.priceUsd).toFixed(2)}` : 'unavailable',
            },
            { label: 'Liquidity', value: `$${topToken.liquidityUsd.toFixed(0)}` },
            { label: '24h volume', value: `$${topToken.volume24hUsd.toFixed(0)}` },
            { label: '24h change', value: `${topToken.priceChange24hPct.toFixed(2)}%` },
            {
              label: 'Pool age',
              value: discoveryToken?.poolCreatedAt
                ? `${Math.max(0, Math.round((Date.now() - new Date(discoveryToken.poolCreatedAt).getTime()) / 3_600_000))}h`
                : 'unavailable',
            },
            {
              label: 'Discovery freshness',
              value: discoveryFreshness ? discoveryFreshness.state : 'unavailable',
            },
            {
              label: 'Discovery vectors',
              value: discoveryToken?.discoveryVectors.join(', ') ?? 'unavailable',
            },
          ],
          freshness: providerFreshness(
            searchFreshness,
            'dexscreener',
            discoveryFreshness?.state === 'stale' ? 'discovery list stale' : undefined,
          ),
        });
      } catch (err) {
        logger.warn({ err, target }, 'Failed to refresh DEX venue intelligence');
        recordMarketDataRejection('dexscreener', { priority: 'discovery' });
        signals.push({
          kind: 'dex',
          instrument: target.symbol,
          venue: 'dexscreener',
          fields: [{ label: 'Status', value: 'unavailable' }],
          freshness: { state: 'unavailable', provider: 'dexscreener', note: 'dex intelligence fetch failed' },
        });
      }
    }
  }

  recordVenueSignals(runtimeState, signals);
  logMarketDataTelemetry();
}

// ── Conversation window ──────────────────────────────────────────────
function conversationWindowEnabled(): boolean {
  return agentRuntimePolicy.promptStyle === 'enriched' && agentRuntimePolicy.promptEnrichment.conversation.enabled;
}

/**
 * Adds an entry to the Conversation window and trims it to the policy. An id the window already holds is not added
 * again: the stored entry stays, and only its text is upgraded to a document notice (see `mergeKnownEntry`).
 */
function appendConversationEntry(entry: ConversationWindowEntry): void {
  const metrics = runtimeState.metrics;
  // A hydrated window can already hold the message this tick captured from the stream. A control-plane upload stores
  // only a short caption row; the stream envelope with the same id carries the document id the agent needs.
  // Bug: docs/bug-reports/2026/11/16/001-document-notice-dropped-by-hydrated-caption-row.md
  const merged = mergeKnownEntry(metrics.conversationWindow, entry);
  if (merged) {
    metrics.conversationWindow = merged;
    return;
  }
  metrics.conversationWindow.push(entry);
  const trimmed = trimConversationWindow(
    metrics.conversationWindow,
    metrics.answeredUpToTs,
    agentRuntimePolicy.promptEnrichment.conversation.maxMessages,
  );
  metrics.conversationWindow = trimmed.entries;
  if (trimmed.evicted) metrics.hasEarlierMessages = true;
}

function pushAgentConversationEntry(id: string, body: string): void {
  if (!conversationWindowEnabled()) return;
  appendConversationEntry({ id, kind: 'AGENT', text: body, timestamp: Date.now() });
}

/**
 * When a user message became deliverable, from the envelope's `queuedAt` (the platform clock). Falls back to the worker
 * clock only for a message published before the envelope carried it.
 */
function userMessageCaptureTime(message: Record<string, unknown>): number {
  const queuedAt = userMessageQueuedAt(message);
  if (queuedAt !== null) return queuedAt;
  logger.warn({ type: message['type'] }, 'User message has no queuedAt; the window uses the worker clock');
  return Date.now();
}

/** The window id of a user message: the stored row id the envelope carries, so the window and the store agree. */
function userMessageWindowId(message: Record<string, unknown>): string {
  const envelopeId = message['messageId'];
  if (typeof envelopeId === 'string' && isFullMessageId(envelopeId)) return envelopeId;
  logger.warn({ type: message['type'] }, 'User message has no stored id; the window uses a generated one');
  return crypto.randomUUID();
}

/**
 * Loads the window from the conversation store once per process, so a restart keeps the context. Reads one row more
 * than the window holds, to know whether older messages exist. Fail-soft: on error the window starts empty.
 */
async function hydrateConversationWindow(): Promise<void> {
  if (!conversationService || !agentConfig.userId) return;
  const maxMessages = agentRuntimePolicy.promptEnrichment.conversation.maxMessages;
  try {
    const page = await conversationService.listThread({
      ownerUserId: agentConfig.userId,
      agentId: AGENT_ID!,
      limit: maxMessages + 1,
    });
    if (!page.ok) {
      logger.warn({ code: page.error.code }, 'Failed to hydrate the conversation window; starting empty');
      return;
    }
    const hasEarlierMessages = page.data.length > maxMessages;
    const visibleRows = hasEarlierMessages ? page.data.slice(1) : page.data;
    // The names of the agents that sent into this thread, and the creator whose messages stay USER. Without the creator
    // id every agent row would look like a report, so a failed self lookup leaves creatorAgentId null.
    const senders = new Map<string, { name: string }>();
    let creatorAgentId: string | null = null;
    if (agentRepo) {
      creatorAgentId = (await agentRepo.getAgent(AGENT_ID!))?.parentAgentId ?? null;
      const senderIds = new Set(visibleRows.flatMap((row) => (row.senderType === 'agent' && row.senderId && row.senderId !== AGENT_ID ? [row.senderId] : [])));
      for (const senderId of senderIds) {
        const sender = await agentRepo.getAgent(senderId);
        if (sender) senders.set(senderId, { name: sender.name });
      }
    }
    runtimeState.metrics.conversationWindow = visibleRows.flatMap((row) => {
      const entry = windowEntryFromConversationRow(row, AGENT_ID!, senders, creatorAgentId);
      return entry ? [entry] : [];
    });
    runtimeState.metrics.hasEarlierMessages = hasEarlierMessages;
  } catch (err) {
    logger.warn({ err }, 'Failed to hydrate the conversation window; starting empty');
  }
}

async function publishToInbound(type: string, payload: Record<string, unknown>): Promise<void> {
  const envelope = {
    schemaVersion: 'v1',
    messageId: crypto.randomUUID(),
    correlationId: SESSION_ID!,
    initiatorType: 'agent',
    initiatorId: AGENT_ID!,
    agentId: AGENT_ID!,
    type,
    createdAt: new Date().toISOString(),
    payload,
  };
  await redis.xadd(INBOUND_STREAM, 'MAXLEN', '~', AGENT_STREAM_MAXLEN, '*', 'envelope', JSON.stringify(envelope));
}

/**
 * Sanitise tool-call arguments for persistent storage.
 * JSON-serialises and truncates at 2,048 characters.
 */
function sanitiseToolArgs(args: Record<string, unknown>): string {
  const serialized = JSON.stringify(args);
  return serialized.length <= 2048 ? serialized : serialized.slice(0, 2047) + '…';
}

/**
 * Publish a typed runtime activity audit event into the inbound stream.
 * Fire-and-forget — errors are swallowed so instrumentation never disrupts the tick.
 */
function emitActivityEvent(type: string, payload: Record<string, unknown>): void {
  publishToInbound(type, payload).catch((err: unknown) => {
    logger.warn({ err, type }, 'Failed to emit activity event');
  });
}

function emitToolResultEvent(params: {
  phase: 'scout' | 'judge';
  toolName: string;
  status: 'ok' | 'error';
  correlationId: string;
  summary?: string;
  errorCode?: string;
  errorOwner?: 'platform' | 'user' | 'agent';
  metadata?: Record<string, unknown>;
}): void {
  emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_RESULT, {
    tickId: currentTickId,
    phase: params.phase,
    toolName: params.toolName,
    status: params.status,
    correlationId: params.correlationId,
    summary: params.summary,
    ...(params.errorCode ? { errorCode: params.errorCode } : {}),
    ...(params.errorOwner ? { errorOwner: params.errorOwner } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
  });
}

// ── Container memory — cgroup-aware, includes all child processes ──────────
// Docker enforces memory limits via cgroups. Reading the cgroup memory file
// gives the container's total current usage, which is more accurate than
// process RSS alone (it covers sandbox_exec children, subprocesses, etc.).
//
// Fallback chain: cgroup v2 → cgroup v1 → process RSS (local dev / non-Docker).

const CGROUP_V2_MEMORY_CURRENT = '/sys/fs/cgroup/memory.current';
const CGROUP_V1_MEMORY_USAGE   = '/sys/fs/cgroup/memory/memory.usage_in_bytes';

function readContainerMemoryBytes(): number | undefined {
  // cgroup v2 (modern Docker / Kubernetes, unified hierarchy)
  try {
    const raw = fs.readFileSync(CGROUP_V2_MEMORY_CURRENT, 'utf8');
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return n;
  } catch { /* not v2 or not accessible */ }

  // cgroup v1 (older Docker / legacy systems)
  try {
    const raw = fs.readFileSync(CGROUP_V1_MEMORY_USAGE, 'utf8');
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return n;
  } catch { /* not v1 or not accessible */ }

  // Last resort: Node.js process RSS (excludes subprocesses)
  try {
    return process.memoryUsage().rss;
  } catch {
    return undefined;
  }
}

// ── Resource usage snapshot — CPU% + container memory ──────────────────────
let lastCpuUsage: ReturnType<typeof process.cpuUsage> | null = null;
let lastCpuTime: [number, number] | null = null; // [seconds, nanoseconds]

function getResourceUsage(): { cpuPct: number | undefined; memoryBytes: number | undefined } {
  try {
    const memoryBytes = readContainerMemoryBytes();

    // Compute CPU% from the delta since the last measurement.
    const now = process.hrtime();
    const currentCpu = process.cpuUsage();
    let cpuPct: number | undefined;
    if (lastCpuUsage && lastCpuTime) {
      const cpuDeltaUs = (currentCpu.user - lastCpuUsage.user) + (currentCpu.system - lastCpuUsage.system);
      const elapsedSec = (now[0] - lastCpuTime[0]) + (now[1] - lastCpuTime[1]) / 1e9;
      if (elapsedSec > 0) {
        // cpuDeltaUs is in microseconds, elapsed is in seconds.
        // CPU% = (cpuDeltaUs / 1_000_000) / elapsedSec * 100
        cpuPct = (cpuDeltaUs / 1_000_000 / elapsedSec) * 100;
      }
    }
    lastCpuUsage = currentCpu;
    lastCpuTime = now;
    return { cpuPct, memoryBytes };
  } catch {
    return { cpuPct: undefined, memoryBytes: undefined };
  }
}

async function sendHeartbeat(status: 'starting' | 'ready' | 'busy' | 'degraded', reasonCode?: string): Promise<void> {
  try {
    const resources = getResourceUsage();
    await publishToInbound(AGENT_MESSAGE_TYPES.RUNTIME_HEARTBEAT, {
      sessionId: SESSION_ID!,
      status,
      ...(reasonCode ? { reasonCode } : {}),
      ...(resources.cpuPct !== undefined ? { cpuPct: Math.round(resources.cpuPct) } : {}),
      ...(resources.memoryBytes !== undefined ? { memoryBytes: resources.memoryBytes } : {}),
    });
  } catch (err) {
    logger.warn({ err }, 'Failed to send heartbeat');
  }
}

// At startup, take over entries a previous process left pending (a restart gives a new consumer name). They are claimed,
// not acknowledged, so the first tick reads them. Entries that process had handed to a tick and not yet acknowledged are
// replayed. User messages it had completed are skipped by their handled marker.
async function claimStalePendingEntries(): Promise<void> {
  await outboundInbox.claimStalePending();
}

// Read pending messages from the outbound stream (platform → agent).
//
// IMPORTANT — two-consumer-group semantics: this drains the `agent-runtime`
// consumer group on the SAME `agent:outbound:<id>` stream that the
// `agent-market-wake` group polls continuously (see pollWakeSignals). Each group
// keeps its own cursor and receives every entry, so this group also reads an
// `agent.wake` that the wake group consumed. The wake group buffers its envelope
// for the next tick (see runTick).
// See docs/tech/agents/wake-signal-and-technical-scan.md.
const HANDLED_MARKER_TTL_SECONDS = 86400;
// Failed ticks an outbound entry may take before it is dead-lettered.
const OUTBOUND_MAX_ATTEMPTS = 5;

// The runtime's consumer of the outbound stream. Entries are acknowledged only after the tick that took them completes
// (see settleTick), so a read whose result is discarded is not lost.
const outboundInbox = new OutboundInbox(redis, {
  outboundStream: OUTBOUND_STREAM,
  consumerGroup: CONSUMER_GROUP,
  consumerName: CONSUMER_NAME,
  handledKeyPrefix: `agent:outbound-handled:${AGENT_ID}:`,
  handledTtlSeconds: HANDLED_MARKER_TTL_SECONDS,
  attemptsKey: `agent:outbound-attempts:${AGENT_ID}`,
  deadLetterStream: `agent:outbound-dead:${AGENT_ID}`,
  maxAttempts: OUTBOUND_MAX_ATTEMPTS,
  // Drain backlog in one read so user messages / current market context are never left buried behind older entries.
  maxDrain: 200,
});

async function readOutboundMessages(blockMs: number = OUTBOUND_READ_BLOCK_MS): Promise<OutboundEntry[]> {
  return outboundInbox.fetch(blockMs);
}

/** Resolves to `fallback` after `ms`. The underlying promise keeps running; its result is only used if it wins. */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

/**
 * Reads the outbound stream within the tick's time budget. A read that overruns the budget resolves to [] and the tick
 * goes on without it. Its entries were never handed to a tick, so they stay pending and the next read returns them.
 */
async function readOutboundWithinBudget(): Promise<OutboundEntry[]> {
  const read = readOutboundMessages();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetExceeded = false;
  const budget = new Promise<OutboundEntry[]>((resolve) => {
    budgetTimer = setTimeout(() => {
      budgetExceeded = true;
      resolve([]);
    }, OUTBOUND_READ_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([read, budget]);
    if (budgetExceeded) {
      logger.warn({ budgetMs: OUTBOUND_READ_TIMEOUT_MS }, 'Outbound read exceeded tick budget; tick proceeds without it');
      read.then((late) => {
        if (late.length > 0) {
          logger.warn({
            count: late.length,
            streamIds: late.map((entry) => entry.streamId).slice(0, 5),
          }, 'Late outbound read result left pending for the next read');
        }
      }, () => { /* failure is surfaced by the read's own caller */ });
      return result;
    }
    outboundInbox.handOff(result);
    return result;
  } finally {
    clearTimeout(budgetTimer);
  }
}

async function ensureWakeSignalConsumerGroup(): Promise<void> {
  await wakeRedis.xgroup('CREATE', OUTBOUND_STREAM, WAKE_CONSUMER_GROUP, '$', 'MKSTREAM').catch((err: unknown) => {
    if (err instanceof Error && !err.message.includes('BUSYGROUP')) throw err;
  });
}

function requestWakeDrivenTick(reason: string): void {
  wakePending = true;

  const nextDelayMs = getWakeRescheduleDelay({
    running,
    tickInFlight,
    nextTickDueAt,
    now: Date.now(),
    effectiveTickIntervalMs,
    wakeMinIntervalMs: WAKE_MIN_INTERVAL_MS,
    userMessagePending: pendingUserMessage,
  });

  if (nextDelayMs !== null) {
    logger.info({ scheduledDelay: nextDelayMs }, reason);
    scheduleNextTick(nextDelayMs);
  }
}

// Polls the `agent-market-wake` consumer group on the outbound stream.
//
// IMPORTANT — two-consumer-group semantics: this group polls continuously and
// runs alongside the `agent-runtime` group (read once per tick by readOutboundMessages).
// Each group receives every `agent.wake` on its own cursor. The wake context is
// buffered here (`pendingWakeSignalBuffer`) and drained into `currentMarketWake`
// at tick start (see runTick), so it does not depend on the runtime group's read.
// See docs/tech/agents/wake-signal-and-technical-scan.md.
async function pollWakeSignals(): Promise<void> {
  if (!running || wakePollInFlight) {
    return;
  }

  wakePollInFlight = true;
  try {
    for (;;) {
      const result = await wakeRedis.xreadgroup(
        'GROUP', WAKE_CONSUMER_GROUP, WAKE_CONSUMER_NAME,
        'COUNT', 10,
        'BLOCK', WAKE_SIGNAL_POLL_MS,
        'STREAMS', OUTBOUND_STREAM, '>',
      ) as Array<[string, Array<[string, string[]]>]> | null;

      if (!running) {
        return;
      }

      if (!result) {
        continue;
      }

      for (const [, entries] of result) {
        for (const [msgId, fields] of entries) {
          const envelopeIdx = fields.indexOf('envelope');
          if (envelopeIdx < 0 || !fields[envelopeIdx + 1]) {
            await wakeRedis.xack(OUTBOUND_STREAM, WAKE_CONSUMER_GROUP, msgId).catch(() => { /* ignore */ });
            continue;
          }

          try {
            const envelope = JSON.parse(fields[envelopeIdx + 1]!) as Record<string, unknown>;
            // While paused (last-known state): ACK and suppress market wakes; for a
            // user message only set the pending flag so the first resumed tick
            // bypasses the context-hash gate. Never request an early tick.
            const pausedWakeAction = pauseTracker.isPaused() ? resolvePausedWakeAction(envelope['type']) : 'pass_through';
            if (pausedWakeAction === 'suppress') {
              logger.debug('Suppressing wake signal — agent paused');
            } else if (pausedWakeAction === 'flag_user_message') {
              // A paused agent's key is refused, so the stop switch cannot be read for a peer message now. It is held and checked
              // when the resumed tick consumes it (DEC-56), and that tick is a full evaluation anyway, so it is not flagged here.
              if (!isPeerEnvelope(envelope)) {
                pendingUserMessage = true;
                rememberPendingUserMessageStreamId(msgId);
              }
            } else if (envelope['type'] === 'agent.wake') {
              // Suppress wake-driven ticks when circuit breaker is in cooldown
              if (sessionCircuitBreaker.isOpen() && sessionCircuitBreaker.state !== 'TERMINATED') {
                // ACK but don't wake — breaker is suppressing LLM dispatch
                logger.debug({ breakerState: sessionCircuitBreaker.state }, 'Suppressing wake signal — circuit breaker open');
                await wakeRedis.xack(OUTBOUND_STREAM, WAKE_CONSUMER_GROUP, msgId).catch(() => { /* ignore */ });
                continue;
              }

              // The wake group buffers the wake context for the tick that follows,
              // because the runtime group reads the stream on its own schedule. Always buffer the full
              // wake envelope regardless of promptStyle — the enrichment gating
              // below applies only to how it is rendered in the prompt, not to
              // whether currentMarketWake is set.
              const buffered = bufferWakeEnvelope(envelope, Date.now());
              if (buffered) {
                pendingWakeSignalBuffer.push(buffered);
              }
              requestWakeDrivenTick('Received market wake signal between ticks');
            } else if (!(await peerReceiveGate.admits(envelope))) {
              // A peer message dropped by the owner's stop switch (DEC-56): no wake, no pending flag. The tick read applies the same check.
            } else if (isUserMessageType(envelope['type'])) {
              // A user message must be handled promptly rather than waiting for
              // the next scheduled tick (which can be many minutes away on the
              // standard/minimal cost presets). The runtime consumer group reads
              // the stream oldest-first and can lag behind a backlog, so the
              // user.message may not be in the immediately-scheduled tick's read
              // batch. Set a pending flag (drained at tick start) so that tick
              // sets hasWakeSignal and bypasses the context_hash gate regardless
              // of the runtime group's cursor position, then schedule the tick.
              pendingUserMessage = true;
              rememberPendingUserMessageStreamId(msgId);
              requestWakeDrivenTick('Received user message between ticks');
            }
          } catch {
            // Ignore malformed envelopes.
          }

          await wakeRedis.xack(OUTBOUND_STREAM, WAKE_CONSUMER_GROUP, msgId).catch(() => { /* ignore */ });
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to poll market wake signals');
  } finally {
    wakePollInFlight = false;
  }
}

function startWakeSignalPolling(): void {
  // A second start must not create a second poll chain.
  if (wakePollStarted) {
    return;
  }
  wakePollStarted = true;
  void pollWakeSignals();
}

function stopWakeSignalPolling(): void {
  wakePollStarted = false;
  wakePollInFlight = false;
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Agent Config Operations — provides tools with access to unified config
// ---------------------------------------------------------------------------

function buildAgentConfigOps(): ToolContext['agentConfigOps'] {
  if (!agentRepo || !db) {
    return undefined;
  }

  return {
    async getCurrentConfig() {
      return agentRepo!.getUnifiedConfig(AGENT_ID!);
    },

    async persistConfig(newConfig) {
      await agentRepo!.updateUnifiedConfig(AGENT_ID!, newConfig);
    },

    // c4.9i Gap (traderton docs/001): journal_events is Traderton-owned. The
    // agent-activity journal write was dropped here — herobids no longer writes
    // to journal_events. Kept as a no-op to satisfy the agentConfigOps contract.
    async appendJournal(_type, _payload) {
      // intentionally no-op — see c4.9i Gap above
    },

    async notifyActorConfigUpdate(newConfig) {
      await publishToInbound(AGENT_MESSAGE_TYPES.CONFIG_UPDATE, { config: newConfig });
    },

    getLlmTickCount() {
      // Uses LLM cycle count as a proxy for paper trading experience — this is an approximation.
      // For precise paper trade counting, a separate paper-trades counter would be needed.
      return tickCount;
    },
  };
}

interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
}

async function executeTool(call: ToolCall, phase: 'scout' | 'judge' = 'judge'): Promise<string | null> {
  const toolCorrelationId = crypto.randomUUID();

  const rejectToolCall = (message: string, options?: { fault?: boolean }): string => {
    emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_CALL, {
      tickId: currentTickId,
      phase,
      toolName: call.tool,
      correlationId: toolCorrelationId,
      args: sanitiseToolArgs(call.args),
    });
    emitToolResultEvent({
      phase,
      toolName: call.tool,
      status: 'error',
      correlationId: toolCorrelationId,
      summary: message.slice(0, 500),
    });
    return JSON.stringify({ ok: false, error: message, retryable: false, fault: options?.fault !== false });
  };

  // Hard runtime gate: reject any tool not declared in the active skill set.
  // The model was only told about allowed tools, but we enforce it here too so
  // a jailbreak or prompt injection cannot invoke undeclared capabilities.
  if (!allowedTools().has(call.tool)) {
    // Distinguish circuit-open (temporary) from genuinely absent (permanent) so the model
    // knows not to retry this turn vs never call the tool.
    if (toolCircuitBreaker.getBlockedTools(tickCount).has(call.tool)) {
      logger.warn({ tool: call.tool, agentId: AGENT_ID }, 'Tool circuit open — ignoring');
      return rejectToolCall(
        `tool circuit open: ${call.tool} is temporarily suspended due to repeated errors. Do not retry this turn. Use other tools or conclude the tick.`,
        { fault: false },
      );
    }
    if (toolVisibility.getAllowanceExcludedTools().has(call.tool)) {
      logger.info({ tool: call.tool, agentId: AGENT_ID }, 'Tool hidden by child allowance — ignoring');
      return rejectToolCall(
        `tool not available right now: ${call.tool} depends on your child-agent allowance. It is re-checked at the start of each tick.`,
        { fault: false },
      );
    }
    if (toolVisibility.getDegradedExcludedTools().has(call.tool)) {
      logger.warn({ tool: call.tool, agentId: AGENT_ID }, 'Tool temporarily unavailable due to runtime degradation — ignoring');
      return rejectToolCall(
        `tool degraded: ${call.tool} is temporarily unavailable due to a runtime limitation. Do not retry it this session.`,
        { fault: false },
      );
    }
    // Diagnostic: is the tool in any skill's visible set right now, and how big is the allowed set?
    logger.warn(
      {
        tool: call.tool,
        agentId: AGENT_ID,
        allowedSetSize: allowedTools().size,
        inSkillRequiredTools: runtimeState.runtimeDescriptor.resolvedSkills
          .filter((skill) => skill.requiredTools.includes(call.tool))
          .map((skill) => skill.id),
        skillToolCounts: runtimeState.runtimeDescriptor.resolvedSkills.map((skill) => ({
          id: skill.id,
          requiredTools: skill.requiredTools.length,
        })),
      },
      'Tool not in active skill set — ignoring',
    );
    return rejectToolCall(`tool rejected: ${call.tool} is not available in the current skill set`, { fault: false });
  }

  logger.info({ tool: call.tool, args: call.args }, 'Executing tool');

  const tool = toolRegistry.get(call.tool);
  if (!tool) {
    logger.warn({ tool: call.tool }, 'Unknown tool — not in registry');
    return rejectToolCall(`unknown tool: ${call.tool}`);
  }

  // c4.9i: the toolBotRepo facade (local bot-state reads/writes) was removed —
  // all read tools now source over the Traderton boundary and the four write
  // methods (markBotStopped/markBotRunning/restoreBotRuntimeState/updateBotConfig)
  // had no other consumers (bot lifecycle state is boundary-owned).

  // Build external skill provider from forwarded config (if present)
  const externalSkillProvider = (() => {
    if (!EXTERNAL_SKILLS_CONFIG_JSON) return undefined;
    try {
      const cfg = JSON.parse(EXTERNAL_SKILLS_CONFIG_JSON) as {
        enabled?: boolean;
        apiBaseUrl?: string;
        searchApiBaseUrl?: string;
        searchTimeoutMs?: number;
        browseTimeoutMs?: number;
        statsTimeoutMs?: number;
      };
      if (!cfg.enabled) return undefined;
      return new ExternalSkillProviderHttp({
        baseUrl: cfg.apiBaseUrl ?? 'http://skills-api:3456',
        searchApiBaseUrl: cfg.searchApiBaseUrl ?? 'https://skills.sh',
        searchTimeoutMs: cfg.searchTimeoutMs ?? 5000,
        browseTimeoutMs: cfg.browseTimeoutMs ?? 5000,
        statsTimeoutMs: cfg.statsTimeoutMs ?? 3000,
      }, logger);
    } catch {
      logger.warn('Failed to parse EXTERNAL_SKILLS_CONFIG_JSON — external skill search disabled');
      return undefined;
    }
  })();

  // The Traderton REST read + write boundaries are built ONCE at module scope
  // (see `buildAgentExternalBackendPorts`) so the same read boundary backs both
  // the rewired read tools here and the B2 in-runtime re-points (regime tick
  // gate + venue intelligence). `externalBackendRead` / `externalBackendWrite`
  // are module-level constants.

  // Build tool context from agent runtime state
  const agentConfigOps = buildAgentConfigOps();
  const toolContext: ToolContext = {
    agentId: AGENT_ID!,
    hasTradingCapability: deriveHasTradingCapability(runtimeState.runtimeDescriptor.resolvedSkills),
    generatedWalletProviders: agentConfig.generatedWalletProviders ?? [],
    sessionId: SESSION_ID!,
    phase,
    executionMode: 'paper',
    authorizationMode: (agentConfig.authorizationMode ?? 'direct') as 'direct' | 'approval_required',
    permissionLevel: agentPermissionLevel,
    externalBackend: externalBackendRead,
    externalBackendWrite,
    agentPlatform: agentPlatformClient,
    threadReader: conversationReader,
    redis: {
      hset: redis.hset.bind(redis),
      hget: redis.hget.bind(redis),
      hgetall: redis.hgetall.bind(redis),
      hdel: redis.hdel.bind(redis),
      publish: redis.publish.bind(redis),
      blpop: (key: string, timeoutSeconds: number) =>
        redis.blpop(key, timeoutSeconds) as Promise<[string, string] | null>,
      smembers: redis.smembers.bind(redis),
      sadd: redis.sadd.bind(redis),
      srem: redis.srem.bind(redis),
      expire: redis.expire.bind(redis),
    },
    publishToInbound,
    recordMarketDataAttempt,
    recordMarketDataRejection,
    capabilityEngine,
    sessionMetrics,
    agentConfigOps,
    // A3: resolves the agent's CURRENT platform risk context off the `agents`
    // row for the PLATFORM to attach to the boundary read calls
    // (get_risk_limits / get_account_summary) — fresh-read (current values, not
    // a snapshot), post-LLM; the LLM never sees or supplies these.
    selectedVenueAccountResolver: db
      ? resolveSelectedVenueAccount
      : undefined,
    db: db ?? undefined,
    externalSkillProvider,
    skillOps: db && agentRepo ? {
      async listAssigned() {
        const rows = await db.select({
          id: skills.id,
          slug: skills.slug,
          name: skillRevisions.name,
          description: skillRevisions.description,
          requiredTools: skillRevisions.requiredTools,
        })
        .from(agentSkills)
        .innerJoin(skills, eq(agentSkills.skillId, skills.id))
        .innerJoin(skillRevisions, eq(agentSkills.skillRevisionId, skillRevisions.id))
        .where(and(eq(agentSkills.agentId, AGENT_ID!), ne(skills.id, 'base')));

        // Build id→slug map so dependsOn returns slugs, not raw IDs
        const idToSlug = new Map(rows.map(r => [r.id, r.slug]));
        for (const [slug, id] of SYSTEM_SKILL_SLUGS) {
          idToSlug.set(id, slug);
        }

        return rows.map(r => ({
          id: r.id,
          slug: r.slug,
          name: r.name ?? r.id,
          description: r.description ?? '',
          dependsOn: inferDependsOn(r.requiredTools ?? [], r.id).map(id => idToSlug.get(id) ?? id),
        }));
      },
      async listAvailable() {
        const assignedIds = await db.select({ skillId: agentSkills.skillId })
          .from(agentSkills)
          .where(eq(agentSkills.agentId, AGENT_ID!));
        const assignedSet = new Set(assignedIds.map(r => r.skillId));

        const allSkills = await db.select({
          id: skills.id,
          slug: skills.slug,
          name: skills.name,
          description: skills.description,
          requiredTools: skills.requiredTools,
        })
        .from(skills)
        .where(and(
          eq(skills.publicationStatus, 'published'),
          eq(skills.priceCents, 0),
        ));

        // Build id→slug map so dependsOn returns slugs, not raw IDs
        const idToSlug = new Map(allSkills.map(r => [r.id, r.slug]));
        for (const [slug, id] of SYSTEM_SKILL_SLUGS) {
          idToSlug.set(id, slug);
        }

        return allSkills
          .filter(s => s.id !== 'base' && !assignedSet.has(s.id))
          .map(s => ({
            id: s.id,
            slug: s.slug,
            name: s.name ?? s.id,
            description: s.description ?? '',
            dependsOn: inferDependsOn(s.requiredTools ?? [], s.id).map(id => idToSlug.get(id) ?? id),
          }));
      },
      async search(query: string, limit?: number) {
        const effectiveLimit = Math.min(limit ?? 10, 20);
        const tokens = tokenize(query);
        if (tokens.length === 0) return [];

        // Build per-token match clauses: each token matches name, description, or any tag.
        // expandToken adds the stem form so "strategies" also matches "strategy".
        const tokenClauses = tokens.flatMap(t => expandToken(t)).map(form => {
          const pattern = `%${form}%`;
          return or(
            ilike(skills.name, pattern),
            ilike(skills.description, pattern),
            sql`EXISTS (SELECT 1 FROM unnest(${skills.tags}) tag WHERE tag ILIKE ${pattern})`,
          );
        });

        const assignedIds = await db.select({ skillId: agentSkills.skillId })
          .from(agentSkills)
          .where(eq(agentSkills.agentId, AGENT_ID!));
        const assignedSet = new Set(assignedIds.map(r => r.skillId));

        const rows = await db.select({
          id: skills.id,
          slug: skills.slug,
          name: skills.name,
          description: skills.description,
          requiredTools: skills.requiredTools,
        })
        .from(skills)
        .where(and(
          eq(skills.publicationStatus, 'published'),
          eq(skills.priceCents, 0),
          ne(skills.id, 'base'),
          or(...tokenClauses),
        ))
        // T9b (EC-17): order matching rows system → backend-approved → user →
        // other external, then by name. Only re-orders rows that already match
        // the query (the WHERE above); external-provider results are a separate,
        // later section. Backend-approved = source_ref ∈ the config-approved set.
        .orderBy(
          sql`CASE
            WHEN ${skills.sourceRef} IS NULL AND ${skills.authorId} IS NULL THEN 0
            WHEN ${skills.sourceRef} IS NOT NULL AND ${skills.sourceRef} = ANY(${sql.raw(`ARRAY[${[...APPROVED_SOURCE_REFS].map((r) => `'${r.replace(/'/g, "''")}'`).join(',') || `NULL`}]::text[]`)}) THEN 1
            WHEN ${skills.authorId} IS NOT NULL THEN 2
            ELSE 3
          END`,
          sql`${skills.name} ASC`,
          sql`${skills.id} ASC`,
        )
        .limit(effectiveLimit);

        // Build id→slug map so dependsOn returns slugs, not raw IDs
        const idToSlug = new Map(rows.map(r => [r.id, r.slug]));
        for (const [slug, id] of SYSTEM_SKILL_SLUGS) {
          idToSlug.set(id, slug);
        }

        return rows.map(r => ({
          id: r.id,
          slug: r.slug,
          name: r.name ?? r.id,
          description: r.description ?? '',
          isAssigned: assignedSet.has(r.id),
          dependsOn: inferDependsOn(r.requiredTools ?? [], r.id).map(id => idToSlug.get(id) ?? id),
        }));
      },
    } : undefined,
    onSkillsChanged: db && agentRepo ? async () => {
      // Re-resolve the capability descriptor from DB (skill + connection portions)
      const capabilityDescriptor = await agentRepo.getRuntimeCapabilityDescriptor(AGENT_ID!);

      // Build a full replacement descriptor by merging fresh capability data
      // with the existing non-capability fields (budgets, guardrails, etc.).
      // Using spread to create a NEW object reference is critical — the tool
      // visibility controller uses reference identity to detect changes in
      // snapshotToolBaselines(). Mutating properties in place would silently
      // skip the baseline refresh.
      // Re-run backend-approved tool visibility over MCP tools/list for the
      // freshly-resolved skills so a newly-added approved skill exposes its
      // backend tools (or hides them if the backend is unreachable), exactly as
      // at startup (Phase 4 T8).
      const discovery = await resolveBackendApprovedSkills(capabilityDescriptor.resolvedSkills);
      recordBackendToolReport(discovery.outcomes);
      const refreshedSkills = discovery.skills;

      runtimeState.runtimeDescriptor = {
        ...runtimeState.runtimeDescriptor,
        resolvedSkills: refreshedSkills,
        focus: capabilityDescriptor.focus,
        grantedConnectionsByFamily: capabilityDescriptor.grantedConnectionsByFamily,
        readinessByFamily: capabilityDescriptor.readinessByFamily,
        defaultConnectionByFamily: capabilityDescriptor.defaultConnectionByFamily,
      };

      // Refresh tool visibility baselines so new tools are visible and removed tools are hidden
      toolVisibility.snapshotToolBaselines();
      applyToolVisibility();

      // Refresh capability policy grants (tool policy may reference new tools)
      refreshCapabilityPolicy();

      // Return the updated skill list for the tool's response
      return capabilityDescriptor.resolvedSkills
        .filter(s => s.id !== 'base')
        .map(s => s.id);
    } : undefined,
    usageBilling: usageBillingService
      ? { recordBrowserSession: usageBillingService.recordBrowserSession.bind(usageBillingService) }
      : undefined,
    // Plan 003: the agent's skills and focus, for read_skill, load_skill and set_focus_skill. Reads and writes the
    // live runtime state. `applyFocus` changes the descriptor in place on purpose: the focus never touches tools
    // (ADR 020 §2), and a new descriptor object would make tool visibility re-baseline.
    skillSession: {
      assignedSkills: () => toAssignedSkillViews(runtimeState.runtimeDescriptor.resolvedSkills, runtimeState.externalSkills),
      focus: () => runtimeState.runtimeDescriptor.focus ?? null,
      applyFocus: (focus) => { runtimeState.runtimeDescriptor.focus = focus; },
      hasRead: skillReads.hasRead,
      markRead: skillReads.markRead,
    },
    // Phase 4 T7: per-session state for external skills (install availability, backend tool report).
    externalSkillSession: {
      assignedRefs: () =>
        runtimeState.runtimeDescriptor.resolvedSkills
          .map((s) => s.sourceRef)
          .filter((ref): ref is string => typeof ref === 'string'),
      availabilityFor: (sourceRef: string) => runtimeState.externalSkills.availability.get(sourceRef),
      toolReportFor: (sourceRef: string) => runtimeState.externalSkills.toolReport.get(sourceRef),
      familyReadiness: () => runtimeState.runtimeDescriptor.readinessByFamily,
      setRequirementLines: (sourceRef: string, lines: string[]) => {
        runtimeState.externalSkills.requirementLines.set(sourceRef, lines);
      },
    },
  };

  try {
    // Validate parameters at the registry boundary before dispatching.
    // Tools receive pre-validated data and trust it without re-parsing.
    const validation = tool.parametersSchema.safeParse(call.args);
    emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_CALL, {
      tickId: currentTickId,
      phase,
      toolName: call.tool,
      correlationId: toolCorrelationId,
      args: sanitiseToolArgs(call.args),
    });

    if (!validation.success) {
      const issues = validation.error.issues;
      const errorMessage = `invalid parameters: ${issues.map(({ path, message }) => `${path.length > 0 ? path.join('.') : 'root'}: ${message}`).join('; ')}`;

      // Build structured error details for agent self-correction
      const missingFields = issues
        .filter((i) => i.code === 'invalid_type' && i.received === 'undefined')
        .map((i) => i.path.join('.'));
      const invalidFields = issues
        .filter((i) => i.code !== 'invalid_type' || i.received !== 'undefined')
        .map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code }));

      logger.warn({ tool: call.tool, errors: validation.error.flatten() }, 'Tool parameter validation failed');
      emitToolResultEvent({
        phase,
        toolName: call.tool,
        status: 'error',
        correlationId: toolCorrelationId,
        summary: errorMessage.slice(0, 500),
      });
      return JSON.stringify({
        ok: false,
        error: errorMessage,
        errorCode: 'validation.invalid_parameters',
        retryable: false,
        fault: false,
        missingFields: missingFields.length > 0 ? missingFields : undefined,
        invalidFields: invalidFields.length > 0 ? invalidFields : undefined,
        // Inline the full parameter schema so the agent can self-correct without
        // an extra tool call. tool.parameters is already the JSON Schema derived
        // from the Zod schema and used for LLM function calling.
        parameterSchema: tool.parameters,
      });
    }

    const result = await tool.execute(validation.data, toolContext);

    if (!result.success) {
      if (call.tool === 'execute_code' && result.errorCode === 'execute_code.sandbox_infrastructure_error') {
        toolVisibility.setToolAvailability('execute_code', false, toolCircuitBreaker.getBlockedTools(tickCount));
        setToolCapabilityDegradation(runtimeState, 'execute_code', true);
      }
      const errorOwner = result.errorOwner ?? 'agent';
      const errorResult = JSON.stringify({
        ok: false,
        error: result.error ?? 'tool execution failed',
        errorCode: result.errorCode,
        errorOwner,
        // Only true when the platform can actually forward the fault to an operator.
        ...(errorOwner === 'platform' ? { adminNotified: agentRuntimePolicy.platformFaultReporting } : {}),
        retryable: result.retryable,
        // Preserve fault classification: default to true (assume fault) unless explicitly false.
        fault: result.fault !== false,
      });
      logger.debug({ tool: call.tool, error: result.error, errorCode: result.errorCode }, 'Tool returned error');
      emitToolResultEvent({
        phase,
        toolName: call.tool,
        status: 'error',
        correlationId: toolCorrelationId,
        summary: (result.error ?? 'tool execution failed').slice(0, 500),
        errorCode: result.errorCode?.slice(0, 120),
        errorOwner,
      });
      return errorResult;
    }

    // Keep the per-tick portfolio block in sync with the agent's own reads
    // (no other producer feeds it; see bug 006).
    applyOwnToolResult(runtimeState, call.tool, result.data);

    // For tools that return ToolResult, serialize the data
    const serialized = typeof result.data === 'string' ? result.data : JSON.stringify(result.data);
    logger.debug({ tool: call.tool, result: serialized.slice(0, 500) }, 'Tool result');
    emitToolResultEvent({
      phase,
      toolName: call.tool,
      status: 'ok',
      correlationId: toolCorrelationId,
      summary: serialized.slice(0, 500),
      metadata: buildToolResultMetadata(call.tool, result.data),
    });
    return serialized;
  } catch (err) {
    logger.error({ err, tool: call.tool }, 'Tool execution threw unexpected error');
    const message = err instanceof Error ? err.message : 'unknown error';
    emitToolResultEvent({
      phase,
      toolName: call.tool,
      status: 'error',
      correlationId: toolCorrelationId,
      summary: message.slice(0, 500),
    });
    return JSON.stringify({ ok: false, error: message, retryable: false });
  }
}


// ---------------------------------------------------------------------------
// Conversation history
// ---------------------------------------------------------------------------

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const conversationHistory: ConversationMessage[] = [];

/** Final no-tool-call assistant responses from past judge ticks, newest last. */
const judgeResponseHistory: string[] = [];

/** Wake signals received between ticks. Drained into metrics at tick start. */
const pendingWakeSignalBuffer: Array<{
  wakeId: string;
  source: string;
  reason: string;
  requestedAt: string | null;
  context: unknown; // WatchThresholdWakeContext | DiscoveryDeltaWakeContext | RegimeChangeWakeContext | ScannerWakeContext
  receivedAt: number;
}> = [];

function addToHistory(role: 'user' | 'assistant', content: string, options?: { truncateToToolBudget?: boolean }): void {
  const normalizedContent = options?.truncateToToolBudget
    ? content.slice(0, runtimeState.runtimeDescriptor.budgets.maxToolResultChars)
    : content;

  // Skip empty messages — they pollute conversation history and can cause
  // provider rejections (e.g. Ollama/Qwen rejects `content: null`).
  if (normalizedContent.length === 0) return;

  conversationHistory.push({ role, content: normalizedContent });

  // Token-budget trim (primary): keep estimated total tokens within configured limit.
  const maxTokens = runtimeState.runtimeDescriptor.budgets.maxHistoryTokens;
  let totalTokens = conversationHistory.reduce((sum, e) => sum + estimateTokens(e.content), 0);
  while (conversationHistory.length > 1 && totalTokens > maxTokens) {
    const removed = conversationHistory.shift()!;
    totalTokens -= estimateTokens(removed.content);
  }

  // Message-count trim (secondary hard ceiling).
  while (conversationHistory.length > runtimeState.runtimeDescriptor.budgets.maxHistoryMessages) {
    conversationHistory.shift();
  }
}

// ---------------------------------------------------------------------------
// Main reasoning loop
// ---------------------------------------------------------------------------

let running = true;
// tickCount, scoutTickCount, scoutEscalationCount are declared earlier (before
// module-level applyToolVisibility() calls that reference them).
// Prevents concurrent tick execution when an LLM call takes longer than TICK_INTERVAL_MS.
let tickInFlight = false;
/** Correlation ID for activity events within the current tick — set at the start of each tick. */
let currentTickId = '';
/** The tick in flight, set once it starts; runTrackedActiveTick reads it to emit agent.tick.completed. */
let activeTick: { tickId: string; replied: boolean } | null = null;
/** Skills `read_skill` or `set_focus_skill` already returned in the conversation now running: cleared when the run starts and again when its judge starts (the scout and the judge are separate conversations). */
const skillReads = createSkillReadTracker();
let previousContextHash: string | null = null;
let previousFullUserContext: string | null = null;
let effectiveTickIntervalMs = costProfile.tickIntervalMs;
// D9/9e: when the last tick was skipped by the session (active-hours) gate, the
// next tick is clamped so a long-interval agent (e.g. a 24 h check-in) still
// wakes at the start of its next allowed hour instead of being skipped for a
// whole day. Set by runTick(), consumed once by scheduleNextTick().
let sessionGateNextTickOverrideMs: number | null = null;
let previousRegimePass: boolean | null = null;
// Hoisted so both runTick() and the heartbeat interval can trigger a clean shutdown.
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let tickTimer: ReturnType<typeof setTimeout> | undefined;
// Wake scheduling state — bounded early tick support
let wakePending = false;
const WAKE_MIN_INTERVAL_MS = agentRuntimePolicy.wake.minIntervalMs; // sourced from agentRuntimePolicy.wake.minIntervalMs
let lastWakeTickAt = 0;
let nextTickDueAt = 0;
let wakePollInFlight = false;
let wakePollStarted = false;
// Set by the wake-signal poll loop when it observes a user message on the
// outbound stream, and drained at the start of the next tick. The wake group
// stays caught up even when the runtime group's cursor lags behind a backlog,
// so this flag guarantees the user-message-driven tick bypasses the
// context_hash gate (hasWakeSignal) even if readOutboundMessages has not yet
// reached the user.message entry. See docs/tech/agents/wake-signal-and-technical-scan.md.
let pendingUserMessage = false;
// Set when the tick in progress hit a runtime failure (see handleRuntimeFailure). Reset at the start of each tick.
let tickFailedThisTick = false;
// Stream entry IDs of the user messages the wake poll saw (diagnostic only; cleared with the flag).
let pendingUserMessageStreamIds: string[] = [];
const PENDING_USER_MESSAGE_IDS_MAX = 50;

function rememberPendingUserMessageStreamId(streamId: string): void {
  pendingUserMessageStreamIds.push(streamId);
  if (pendingUserMessageStreamIds.length > PENDING_USER_MESSAGE_IDS_MAX) {
    pendingUserMessageStreamIds.splice(0, pendingUserMessageStreamIds.length - PENDING_USER_MESSAGE_IDS_MAX);
  }
}

async function handleRuntimeFailure(
  source: Parameters<typeof classifyRuntimeError>[0],
  error: unknown,
): Promise<void> {
  // Every failure branch of a tick comes through here, and none of them rethrow. This flag tells the tick settlement.
  tickFailedThisTick = true;
  const previewClassification = classifyRuntimeError(source, error);
  logger.error({ classification: previewClassification, err: error }, 'Agent runtime failure classified');

  const outcome = await processRuntimeFailure(source, error, {
    failureBackoff,
    effectiveTickIntervalMs,
    setDependencyAvailability,
    sendHeartbeat,
    shutdown,
    onBackoff: ({ consecutiveFailures, nextIntervalMs }) => {
      logger.warn({ consecutiveFailures, effectiveTickIntervalMs: nextIntervalMs }, 'Temporarily backing off tick interval after repeated failures');
    },
  });

  effectiveTickIntervalMs = outcome.nextTickIntervalMs;
}

function handleTickSuccess(): void {
  const recovery = failureBackoff.recordSuccess();
  if (recovery.recovered) {
    logger.info('Resetting consecutive failure counter after successful tick');
  }
  effectiveTickIntervalMs = recovery.nextIntervalMs;

  // If breaker is in HALF_OPEN probe state and tick succeeded, transition to CLOSED
  if (sessionCircuitBreaker.state === 'HALF_OPEN') {
    const newState = sessionCircuitBreaker.onProbeSuccess();
    logger.info({ newState }, 'Session circuit breaker probe succeeded — transitioning to CLOSED');
  }
}

function scheduleNextTick(delayMs = effectiveTickIntervalMs): void {
  clearTimeout(tickTimer);
  if (!running) {
    nextTickDueAt = 0;
    sessionGateNextTickOverrideMs = null;
    return;
  }

  // 9e: a session-gate skip asks for an earlier wake at the next allowed hour.
  // Clamp the requested delay down to it (never up), then clear the override so
  // it only affects the immediately following schedule.
  if (sessionGateNextTickOverrideMs !== null) {
    delayMs = Math.min(delayMs, sessionGateNextTickOverrideMs);
    sessionGateNextTickOverrideMs = null;
  }

  // Hybrid agents still schedule regular timer ticks for housekeeping:
  // message ingestion, heartbeats, and state reconciliation. The hybrid
  // no-wake guard in runTick() prevents LLM dispatch on these ticks —
  // only wake-triggered ticks reach the LLM (D3: event-driven).
  // maxHoldDurationMs is evaluated at gate time in runTick(), not by
  // accelerating the schedule. The tick cadence is owned solely by tickIntervalMs.
  // While paused, re-check agents.status at min(tick interval, pause poll) so
  // resume takes effect within a bounded delay even on long tick intervals.
  const holdLimitedDelayMs = pauseTracker.isPaused()
    ? resolvePausedTickDelay(delayMs, PAUSE_STATUS_POLL_MS)
    : delayMs;

  const delayDecision = resolveNextTickDelay({
    requestedDelayMs: holdLimitedDelayMs,
    wakePending,
    tickInFlight,
    now: Date.now(),
    lastWakeTickAt,
    wakeMinIntervalMs: WAKE_MIN_INTERVAL_MS,
    userMessagePending: pendingUserMessage,
  });
  const actualDelay = delayDecision.actualDelayMs;
  wakePending = delayDecision.wakePending;
  lastWakeTickAt = delayDecision.lastWakeTickAt;
  if (delayDecision.wakeTriggered) {
    logger.info({ scheduledDelay: actualDelay }, 'Scheduling early tick due to wake request');
  }

  nextTickDueAt = delayDecision.nextTickDueAt;
  tickTimer = setTimeout(() => {
    nextTickDueAt = 0;
    if (!running || tickInFlight) {
      scheduleNextTick(effectiveTickIntervalMs);
      return;
    }

    tickInFlight = true;
    // A firing tick processes current market state, satisfying any pending wake.
    // Wakes arriving during execution will re-set this via requestWakeDrivenTick.
    wakePending = false;
    void (async () => {
      try {
        await settleTick(outboundInbox, runTick);
      } catch (err) {
        logger.error({ err }, 'Uncaught error in tick — continuing');
      } finally {
        tickInFlight = false;
        scheduleNextTick(effectiveTickIntervalMs);
      }
    })();
  }, actualDelay);
}

/**
 * Unified shutdown path used by expiry, SIGTERM, and SIGINT.
 * Idempotent: clears timers (safe to call even if never set), drains Redis, exits.
 *
 * Drain contract: after stopping new work we wait up to SHUTDOWN_DRAIN_TIMEOUT_MS
 * for any in-flight tick to complete before proceeding. This budget must stay within
 * the Docker stop timeout (?t=10) so the process exits cleanly before Docker sends
 * SIGKILL. Remaining time after drain is used for cleanup (Redis quit, session_ended).
 */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 8_000;

// Set once main() publishes the flag, so a runtime that exits while still waiting for a resume leaves the live runtime's flag alone.
let scannerFlagPublished = false;
let shuttingDown = false;

async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'Agent runtime shutting down');
  running = false;
  clearInterval(heartbeatTimer);
  clearTimeout(tickTimer);
  portfolioRefresher.dispose();
  stopWakeSignalPolling();
  nextTickDueAt = 0;

  // Drain in-flight tick: wait up to SHUTDOWN_DRAIN_TIMEOUT_MS for any active tick
  // to finish before tearing down Redis connections and exiting.
  if (tickInFlight) {
    logger.info({ drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS }, 'Waiting for in-flight tick to drain before shutdown');
    const drainDeadline = Date.now() + SHUTDOWN_DRAIN_TIMEOUT_MS;
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (!tickInFlight || Date.now() >= drainDeadline) {
          clearInterval(poll);
          if (tickInFlight) {
            logger.warn({ reason }, 'Drain timeout reached — proceeding with shutdown while tick still in flight');
          } else {
            logger.info({ reason }, 'In-flight tick drained cleanly');
          }
          resolve();
        }
      }, 50);
    });
  }

  usageBillingService?.closeRuntimeWindow();

  // Clean up any active browser sessions to release pool resources.
  await cleanupBrowserSessions(AGENT_ID!, (input) => {
    usageBillingService?.recordBrowserSession(input);
  }).catch((err: unknown) => {
    logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'Failed to clean up browser sessions on shutdown');
  });

  await sendHeartbeat('degraded', reason).catch(() => { /* ignore */ });
  await publishToInbound(AGENT_MESSAGE_TYPES.RUNTIME_SESSION_ENDED, {
    sessionId: SESSION_ID!,
    reasonCode: reason,
  }).catch(() => { /* ignore */ });
  await wakeRedis.quit().catch(() => { /* ignore */ });
  // 004: Clean up scanner_gated flag to prevent stale state after shutdown.
  if (scannerFlagPublished) {
    await redis.del(scannerGatedKey(AGENT_ID!)).catch(() => { /* ignore */ });
  }
  await redis.quit().catch(() => { /* ignore */ });
  process.exit(0);
}

/**
 * Build a user-facing message that presents the preset-review assessment
 * to the agent's LLM. The agent can then use transition tools
 * (`assess_strategy_preset`, `change_strategy_preset`) to evaluate and act.
 *
 * ⚠️ DEFERRED — This function is NOT currently used in production.
 * The `preset_review` scanner wake variant (`scannerKind: 'preset_review'`)
 * is deferred per the 005 implementation checklist. No code emits this wake
 * variant today. When the platform assessor gains the ability to push
 * pre-computed assessments directly (future phase), this prompt will be used.
 *
 * For the active assessment-review path, see `buildAssessmentReviewMessage` in
 * `assessment-review-message.ts`, which handles `scannerKind: 'assessment_review'`
 * wakes emitted by `AssessmentReviewRunner`.
 */
function buildPresetReviewMessage(
  ctx: ScannerWakeContext & { scannerKind: 'preset_review' },
): string {
  const lines: string[] = [
    '🔔 **Preset Review Assessment Available**',
    '',
    'A market assessment has been completed for your trading segment.',
    'The assessment has ranked the available strategy presets for the current market conditions.',
    '',
    '**Assessment Summary:**',
    `- Recommended Preset: **${ctx.recommendedPreset}**`,
    `- Your Current Preset: **${ctx.currentPreset}**`,
    `- Relative Score Uplift: **${(ctx.relativeUplift * 100).toFixed(1)}%**`,
    `- Assessor Confidence: **${(ctx.confidence * 100).toFixed(0)}%**`,
    `- Assessment Reference: \`${ctx.assessmentRef}\``,
    '',
    '**What to do:**',
    '1. Call `assess_strategy_preset` for the relevant symbols to get the full assessment payload.',
    '   This includes the complete ranked preset list, `allowedPresets` (the subset eligible for switching),',
    '   and a `freshnessNote` telling you how long the artifact is valid.',
    '2. Review the rankings, pros/cons, and `allowedPresets` list.',
    '   Only presets in `allowedPresets` can be applied via `change_strategy_preset`.',
    '3. Use `change_strategy_preset` with the exact `assessmentArtifactId` to apply a switch.',
    '   Act before the artifact expires — check `expiresAt` and `freshnessNote` in the response.',
    '   If the artifact has expired, request a fresh assessment first.',
    '',
    '**Reminder:** The platform recommendation is advisory. You are the final decision-maker.',
    'Consider your open positions, recent performance, and risk limits before acting.',
  ];
  return lines.join('\n');
}

/**
 * Build a user-facing message for an assessment_review scanner wake.
 *
 * Presents the deterministic scanner pre-check results to the agent so it can
 * decide whether to request a full market assessment via
 * `assess_strategy_preset`. The advice is purely informational — no
 * billing, no assessor invocation, no artifact creation occurs from the wake
 * alone.
 */
import { buildAssessmentReviewMessage } from './assessment-review-message.js';

/**
 * Tick entry with the pause gate in front (see runtime-pause.ts).
 * Paused tick (bug 2026-10-05/001): no decision work. Enforces wall-clock
 * expiry, keeps consuming the outbound stream so MAXLEN trimming cannot drop
 * user messages, holds what it reads for the first resumed tick, and emits a
 * tick_skipped event. Does not touch tickCount, backoff, circuit breaker, the
 * tick interval, previousContextHash, or send a 'busy' heartbeat.
 */
async function runTick(): Promise<TickOutcome> {
  tickFailedThisTick = false;
  const pauseState = await runPauseGatedTick({
    tracker: pauseTracker,
    heldMessages: heldPausedMessages,
    runActiveTick: async ({ resumed }) => {
      if (resumed) {
        logger.info({ heldMessages: heldPausedMessages.size }, 'Agent resumed — running full evaluation with messages held during pause');
        resumedPendingFullEvaluation = true;
      }
      await runTrackedActiveTick();
    },
    isSessionExpired: () => sandboxEnforcer.isExpired(SESSION_ID!),
    shutdownExpired: () => shutdown('wall_clock_expired'),
    readOutboundMessages: async () => (await readOutboundWithinBudget()).map((entry) => entry.envelope),
    emitPausedSkip: () => emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
      tickId: crypto.randomUUID(),
      reason: PAUSED_TICK_REASON,
      gate: PAUSED_TICK_GATE,
      trigger: 'scheduled',
      positionSide: sessionMetrics.lastPositionSide ?? undefined,
    }),
    onPauseEntered: () => {
      logger.info('Agent paused — suspending ticks, wakes and LLM dispatch until resumed');
      // Discard wakes buffered before the pause was detected so none replay on resume.
      pendingWakeSignalBuffer.splice(0, pendingWakeSignalBuffer.length);
      runtimeState.metrics.currentMarketWake = null;
      wakePending = false;
    },
    onHeldOverflow: (droppedOverflow) => logger.warn({ droppedOverflow, heldSize: heldPausedMessages.size }, 'Held-message queue overflow while paused — dropped oldest non-priority messages'),
    onPausedReadError: (err) => logger.warn({ err }, 'Failed to read outbound messages while paused'),
  });
  return tickOutcome({ paused: pauseState === 'paused', failed: tickFailedThisTick });
}

/** Runs one active tick and emits agent.tick.completed for the tick it started, including on failure. */
async function runTrackedActiveTick(): Promise<void> {
  let failed = false;
  try {
    await runActiveTick();
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    const tick: { tickId: string; replied: boolean } | null = activeTick;
    if (tick) {
      const outcome = failed ? 'failed' : tick.replied ? 'replied' : 'no_reply';
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_COMPLETED, { tickId: tick.tickId, outcome });
    }
    activeTick = null;
  }
}

/**
 * Reads the focus skill's installed instructions when it is an external skill, so the system prompt can inline them
 * (ADR 020 §2). A skill whose install failed, or whose file cannot be read, leaves no body and the prompt says so.
 */
async function refreshFocusBody(): Promise<void> {
  const focusId = runtimeState.runtimeDescriptor.focus?.skillId;
  const ref = focusId
    ? runtimeState.runtimeDescriptor.resolvedSkills.find((skill) => skill.id === focusId)?.sourceRef
    : undefined;
  if (!ref || runtimeState.externalSkills.availability.get(ref)?.available === false) {
    runtimeState.externalSkills.focusBody = null;
    return;
  }
  try {
    const body = await readInstalledSkillBody(workspacePaths.root, ref);
    runtimeState.externalSkills.focusBody = body === null ? null : { ref, body };
  } catch (err) {
    logger.warn({ err, ref }, 'Could not read the focus skill instructions — the prompt will say so');
    runtimeState.externalSkills.focusBody = null;
  }
}

async function runActiveTick(): Promise<void> {
  tickCount++;
  skillReads.startConversation();
  refreshToolCircuits();
  logger.info({ tickCount }, 'Agent tick starting');

  // Exposure of create_child_agent and the creator tools follows this agent's current allowance.
  await refreshAgentPlatformToolExposure();

  // docs/features/2026/10/05/001-backend-tool-discovery-retry: a prior
  // discovery that left an approved skill backend_unreachable retries here,
  // once the backoff window elapses, instead of staying tool-less all session.
  // Runs before any skip/pause gating so tools come back regardless of
  // whether this particular tick dispatches to the LLM.
  if (backendDiscoveryRetry.isRetryDue(Date.now())) {
    const retry = await resolveBackendApprovedSkills(runtimeState.runtimeDescriptor.resolvedSkills);
    runtimeState.runtimeDescriptor.resolvedSkills = retry.skills;
    recordBackendToolReport(retry.outcomes);
    toolVisibility.snapshotToolBaselines();
    applyToolVisibility();
  }

  const tickId = crypto.randomUUID();
  const tickStartedAtMs = Date.now();
  currentTickId = tickId;

  // ── 002: Preset-review wake state — set by the detection block below,
  // injected into the user context after buildTickUserContext consumes the wake.
  let presetReviewMessage: string | null = null;

  // Check session wall-clock expiry before each tick.
  if (sandboxEnforcer.isExpired(SESSION_ID!)) {
    await shutdown('wall_clock_expired');
    return; // unreachable — process.exit() called in shutdown()
  }

  await sendHeartbeat('busy');

  try {
    // Read incoming platform messages (context snapshots, decisions, etc.)
    const freshEntries = await readOutboundWithinBudget();
    let freshMessages = freshEntries.map((entry) => entry.envelope);
    // The wake poll saw a user message, but this read did not return one. Read once more without blocking, bounded by the
    // budget. The diagnostic shows whether the group pointer had passed the message, or the message had not yet been read.
    if (pendingUserMessage && !freshMessages.some((message) => isUserMessageType(message['type']))) {
      const seenStreamIds = [...pendingUserMessageStreamIds];
      const pointerBefore = await withTimeout(readGroupLastDeliveredId(redis, OUTBOUND_STREAM, CONSUMER_GROUP), OUTBOUND_READ_TIMEOUT_MS, null);
      const rereadEntries = await withTimeout(
        readOutboundMessages(0).catch((err: unknown) => {
          logger.warn({ err }, 'Re-read after flagged user message failed');
          return [] as OutboundEntry[];
        }),
        OUTBOUND_READ_TIMEOUT_MS,
        [] as OutboundEntry[],
      );
      outboundInbox.handOff(rereadEntries);
      const pointerAfter = await withTimeout(readGroupLastDeliveredId(redis, OUTBOUND_STREAM, CONSUMER_GROUP), OUTBOUND_READ_TIMEOUT_MS, null);
      const reread = rereadEntries.map((entry) => entry.envelope);
      logger.warn({
        seenStreamIds,
        pointerBefore,
        pointerAfter,
        seenAtOrBeforePointerBefore: pointerBefore === null ? null : seenStreamIds.map((id) => compareStreamIds(id, pointerBefore) <= 0),
        rereadCount: reread.length,
        rereadUserMessages: reread.filter((message) => isUserMessageType(message['type'])).length,
      }, 'User message flagged by wake poll but missing from tick read; re-read');
      freshMessages = [...freshMessages, ...reread];
    }
    // Messages held during a pause go first, in original order, so this tick
    // processes them exactly as if it had read them itself (bug 2026-10-05/001).
    // Peer messages are checked against the owner's stop switch here, as they are consumed (DEC-56), including any held through a pause.
    const incomingMessages = await peerReceiveGate.filter(heldPausedMessages.size > 0
      ? [...heldPausedMessages.drain(), ...freshMessages]
      : freshMessages);

    for (const message of incomingMessages) {
      applyRuntimeMessage(runtimeState, message);
      if (isFillOrCloseMessage(message)) portfolioRefresher.noteFill();
    }

    // ── Feed session circuit breaker from observable message types ─────
    for (const message of incomingMessages) {
      const msgType = message['type'] as string | undefined;
      if (!msgType) continue;

      if (msgType === 'instance.reconciliation.notice') {
        const eventType = message['eventType'] as string | undefined;
        if (eventType === 'drift_detected') {
          sessionCircuitBreaker.record('drift_detected');
        } else if (eventType === 'match') {
          sessionCircuitBreaker.record('reconciliation.match');
        }
      } else if (msgType === 'instance.decision.accepted') {
        sessionCircuitBreaker.record('decision.accepted');
      } else if (msgType === 'instance.execution.result') {
        const resultType = message['resultType'] as string | undefined;
        if (resultType === 'fill') {
          sessionCircuitBreaker.record('fill.recorded');
        }
      } else if (msgType === 'instance.journal.event') {
        const journalType = message['journalType'] as string | undefined;
        if (journalType) {
          // Map dot-notation journal types to breaker underscore-notation
          const mappedType = journalType.replace(/\./g, '_');
          sessionCircuitBreaker.record(mappedType);
        }
      }
    }

    // ── Tick gate fingerprint: snapshot pending wake signals BEFORE drain ──
    // The digest captures source+reason pairs (no timestamps) so the context-hash
    // gate can detect when new wake signals arrived between ticks. Must happen
    // BEFORE the buffer is drained below, otherwise the snapshot is always empty.
    const wakeSignalDigest = computeWakeSignalDigest(
      pendingWakeSignalBuffer.length > 0 ? pendingWakeSignalBuffer.slice() : null,
    );

    // ── Drain buffered wake into currentMarketWake ────────────────────────
    // Each consumer group receives every entry, but the runtime group reads only
    // once per tick, so the wake buffered by the wake group is drained here.
    // Without it `currentMarketWake` would otherwise stay null and the tick would log
    // "timer tick without wake signal" and skip LLM dispatch. Drain the newest
    // buffered wake envelope here (if the runtime group did not already set
    // currentMarketWake) so wake-driven ticks always see their wake context.
    // Must run AFTER the wakeSignalDigest snapshot above (so the gate still
    // sees the pending signals) and BEFORE the prompt-enrichment splice below
    // (which empties the buffer).
    // Connection wakes are recorded as events and kept out of the market-wake drain below.
    const connectionTake = takeConnectionWakes(pendingWakeSignalBuffer);
    pendingWakeSignalBuffer.splice(0, pendingWakeSignalBuffer.length, ...connectionTake.buffer);
    for (const entry of connectionTake.connection) {
      recordRuntimeEvent(runtimeState, 'agent.wake', entry.reason);
    }

    let hasBufferedWake = false;
    if (runtimeState.metrics.currentMarketWake === null) {
      const drained = drainNewestWakeIntoMarketWake(pendingWakeSignalBuffer, null);
      pendingWakeSignalBuffer.splice(0, pendingWakeSignalBuffer.length, ...drained.buffer);
      if (drained.wake) {
        runtimeState.metrics.currentMarketWake = drained.wake;
        hasBufferedWake = true;
      } else if (drained.reminder) {
        // D5: the market-wake consumer group won the race for a reminder wake.
        // Route it into `currentReminder` so the session (active-hours) gate's
        // `hasBufferedReminderWake` derivation sees it and does not skip the
        // tick when the agent is flat and outside active hours.
        runtimeState.metrics.currentReminder = drained.reminder;
        hasBufferedWake = true;
      }
    }

    // ── Decision wake: refresh the portfolio block from the boundary ──────
    // Only wake-driven ticks read (debounced, never per timer tick); a failure
    // warns inside the refresher and keeps the previous state.
    if (runtimeState.metrics.currentMarketWake !== null || runtimeState.metrics.currentReminder !== null) {
      await portfolioRefresher.refreshForWake();
    }

    // ── Prompt context enrichment: drain queued wake signals ──────────────
    if (agentRuntimePolicy.promptStyle === 'enriched' && agentRuntimePolicy.promptEnrichment.queuedSignals.enabled) {
      const max = agentRuntimePolicy.promptEnrichment.queuedSignals.max;
      // Exclude the signal that triggered the current tick (already in currentMarketWake)
      const currentWake = runtimeState.metrics.currentMarketWake;
      const baseSignals = pendingWakeSignalBuffer.splice(0, pendingWakeSignalBuffer.length);
      const filtered = currentWake
        ? baseSignals.filter((s) => s.source !== currentWake.source || s.reason !== currentWake.reason)
        : baseSignals;
      // Newest first (plan specifies newest signals shown first)
      filtered.sort((a, b) => b.receivedAt - a.receivedAt);
      runtimeState.metrics.queuedWakeSignals = filtered.slice(0, max);
    }

    // ── Prompt context enrichment: load agent memory once per tick ───────
    if (agentRuntimePolicy.promptStyle === 'enriched' && agentRuntimePolicy.promptEnrichment.memory.enabled) {
      try {
        const raw = await redis.hgetall(`agent:memory:${AGENT_ID}`);
        recordAgentMemory(runtimeState, raw ?? {});
      } catch (err) {
        logger.warn({ err }, 'Failed to load agent memory for context enrichment');
      }
    }

    // ── Scheduled reminders: load once per tick for the always-visible list ──
    // These refresh every tick (unlike the per-fire `currentReminder`) and are
    // not part of the context hash. On a Redis error, warn and keep the previous
    // snapshot rather than crashing or silently clearing it.
    try {
      const rawReminders = await redis.hgetall(`agent:reminders:${AGENT_ID}`);
      const parsed: ReminderRecord[] = [];
      for (const [field, value] of Object.entries(rawReminders ?? {})) {
        const result = parseReminderRecord(value);
        if (!result.ok) {
          logger.warn({ field }, 'Skipping malformed scheduled reminder record');
          continue;
        }
        parsed.push(result.data);
      }
      parsed.sort((a, b) => a.triggerAt.localeCompare(b.triggerAt));
      runtimeState.metrics.scheduledRemindersTotal = parsed.length;
      runtimeState.metrics.scheduledReminders = parsed.slice(
        0,
        agentRuntimePolicy.reminders.promptMaxEntries,
      );
    } catch (err) {
      logger.warn({ err }, 'Failed to load scheduled reminders for context — keeping previous');
    }

    // ── Conversation state: hydrate the answered-up-to marker ─────────────
    // Gated on the conversation enrichment the Conversation section reads.
    // Warn-and-continue: a hydrate failure must not crash the tick — the marker
    // simply stays null (worst case is one duplicate reply, per the plan's risk note).
    if (conversationWindowEnabled()) {
      const conversationAnsweredKey = `agent:conversation:answered_at:${AGENT_ID}`;
      try {
        const raw = await redis.get(conversationAnsweredKey);
        if (raw !== null) {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) {
            runtimeState.metrics.answeredUpToTs = parsed;
          }
        }
      } catch (err) {
        logger.warn({ err }, 'Failed to load conversation answered marker');
      }
    }

    // ── Creator: a child's prompt names its creator too. Read once per process, independent of the conversation window,
    // and retried on the next tick if the read fails. ──
    if (!creatorFlagLoaded && agentRepo) {
      try {
        runtimeState.context.isChild = Boolean((await agentRepo.getAgent(AGENT_ID!))?.parentAgentId);
        creatorFlagLoaded = true;
      } catch (err) {
        logger.warn({ err }, 'Failed to read the agent creator for the prompt; keeping the top-level wording');
      }
    }

    // ── Conversation window: hydrate once per process, then capture user messages ──
    if (conversationWindowEnabled() && !conversationWindowHydrated) {
      conversationWindowHydrated = true;
      await hydrateConversationWindow();
    }

    // The user.message envelope carries its text at payload.message (not a top-level `content`); empty messages are skipped.
    // A user's message goes to the Conversation window, and so does a child's report, under the same stored id a hydrated
    // copy carries, so the two never appear twice. A message written by a peer agent is a PEER entry, which stays in the
    // activity timeline, so it is never shown, or counted as answered, as the user's.
    if (agentRuntimePolicy.promptStyle === 'enriched') {
      const maxEvents = agentRuntimePolicy.promptEnrichment.activityTimeline.maxEvents;
      for (const message of incomingMessages) {
        if (!isUserMessageType(message['type'])) continue;
        const event = timelineEventForUserMessage(message, Date.now());
        if (!event) continue;
        if (event.kind === 'USER' && conversationWindowEnabled()) {
          appendConversationEntry({ id: userMessageWindowId(message), kind: 'USER', text: event.text, timestamp: userMessageCaptureTime(message) });
        } else if (event.kind === 'CHILD_REPORT' && conversationWindowEnabled()) {
          appendConversationEntry({
            id: userMessageWindowId(message),
            kind: 'CHILD_REPORT',
            text: event.text,
            timestamp: userMessageCaptureTime(message),
            fromAgentId: event.fromAgentId,
            fromAgentName: event.fromAgentName,
            messageClass: event.messageClass,
          });
        } else if (agentRuntimePolicy.promptEnrichment.activityTimeline.enabled) {
          // PEER always lands here. A USER or CHILD_REPORT message lands here only when the window is off, so it still reaches the prompt.
          runtimeState.metrics.activityTimeline.push(event);
        }
      }
      while (runtimeState.metrics.activityTimeline.length > maxEvents) {
        runtimeState.metrics.activityTimeline.shift();
      }
    }

    if (incomingMessages.some((message) => message['type'] === 'agent.runtime.config_update')) {
      // The DB skill list that replaces the descriptor carries no discovered tools.
      const discovery = await resolveBackendApprovedSkills(runtimeState.runtimeDescriptor.resolvedSkills);
      runtimeState.runtimeDescriptor.resolvedSkills = discovery.skills;
      recordBackendToolReport(discovery.outcomes);
      toolVisibility.snapshotToolBaselines();
      applyToolVisibility();
    }

    const tradingTickWorkPlan = getTradingTickWorkPlan();

    let hasOpenPositions = Boolean(sessionMetrics.lastPositionSide && sessionMetrics.lastPositionSide !== 'flat');
    let openPositionSymbols: string[] = [];
    let openPositionInputs: PositionInput[] = [];
    if (externalBackendRead) {
      try {
        // c4.9i: tick-gate open-position fingerprint sourced over the Traderton
        // boundary (get_agent_positions, open-only) instead of a local read.
        const openPositions = await fetchAgentOpenPositions();
        hasOpenPositions = openPositions.length > 0;
        openPositionSymbols = openPositions.map((p) => p.symbol);
        openPositionInputs = openPositions.map((p) => ({
          venue: p.venue,
          instrumentId: p.instrumentId ?? undefined,
          symbol: p.symbol,
          side: p.side,
          nativeExitLevels: {
            stopLoss: p.hasStopLoss,
            takeProfit: p.hasTakeProfit,
          },
        }));
        setDependencyAvailability('database', true);
      } catch (err) {
        logger.warn({ err }, 'Failed to resolve open positions for tick gating — falling back to cached runtime state');
        setDependencyAvailability('database', false);
      }
    }

    // Load active watch summary before the tick gate decision so watch state
    // changes (new watch, triggered, completed) are part of the gate fingerprint.
    // Boundary-sourced (A6: no local fallback) — one `list_watches` fetch feeds
    // both the gate summary and the watch-notify dedup. Stored in a local to
    // avoid a second load later.
    let activeWatchSummaryForGate: RuntimeActiveWatchSummary | null = null;
    let watchSummaryDigest: string | undefined;
    // Single per-tick watch load: one `list_watches` boundary fetch feeds BOTH
    // the tick-gate summary (here) and the raw watch list used later for
    // watch-notification dedup — no second fetch.
    let rawActiveWatches: RuntimeActiveWatch[] | null = null;
    if (tradingTickWorkPlan.hasTradingCapability) {
      try {
        const activeWatches = await loadActiveWatches(AGENT_ID!);
        rawActiveWatches = activeWatches.raw;
        activeWatchSummaryForGate = activeWatches.summary;
        watchSummaryDigest = computeWatchSummaryDigest(activeWatchSummaryForGate);
      } catch (err) {
        logger.warn({ err }, 'Failed to load active watch summary for tick gate — forcing full evaluation (watch state unknown)');
        watchSummaryDigest = computeWatchSummaryDigest(null);
      }
    }

    // Compute risk/playbook digest from already-loaded sessionMetrics.
    // Uses drawdownPct (bucketed into bands) and open position count —
    // both are available in-memory with no extra I/O.
    const riskPlaybookDigest = computeRiskPlaybookDigest({
      openPositionCount: sessionMetrics.openPositions.length,
      drawdownPct: sessionMetrics.portfolio.drawdownPct,
    });

    // Compute market event digest from pending context-only events.
    // New context-only events change the digest → context hash changes → skip prevented.
    const marketEventDigest = computeMarketEventDigest(runtimeState.metrics.pendingMarketContext);

    // Drain the pending-user-message flag set by the wake-signal poll loop.
    // This ensures a user message bypasses the context_hash gate even when the
    // runtime group's cursor has not yet reached the user.message entry.
    const hasPendingUserMessage = pendingUserMessage;
    pendingUserMessage = false;
    pendingUserMessageStreamIds = [];
    // First tick after resume: force a full evaluation (treated like a buffered wake).
    const isResumedFullEvaluation = resumedPendingFullEvaluation;
    resumedPendingFullEvaluation = false;

    const tickGateState = buildTickGateState({
      tickNumber: tickCount,
      incomingMessages,
      hasOpenPositions,
      hasBufferedWake: hasBufferedWake || hasPendingUserMessage || isResumedFullEvaluation,
      // D5: user messages and reminder wakes bypass the session (active-hours)
      // gate. Passed separately so the gate can allow them through even when the
      // agent is flat and outside active hours.
      hasPendingUserMessage,
      hasBufferedReminderWake: runtimeState.metrics.currentReminder !== null,
      lastKnownPositionSide: sessionMetrics.lastPositionSide,
      tradingHours,
      now: new Date(),
      watchSummaryDigest,
      wakeSignalDigest,
      riskPlaybookDigest,
      marketEventDigest,
      previousContextHash,
      baseTickIntervalMs: costProfile.tickIntervalMs,
      currentTickIntervalMs: effectiveTickIntervalMs,
      // D9: when skip-unchanged is disabled, the context_hash gate must never
      // skip a scheduled tick for a non-trading agent whose context never
      // changes. The other gates (session, billing, circuit breaker) stay as-is.
      enabledGates: agentConfig.resolvedRuntimePolicy?.skipUnchangedTicks === false
        ? { ...costProfile.enabledGates, contextHash: false }
        : costProfile.enabledGates,
    });

    if (tickGateState.hasWakeSignal) {
      logger.info({ tickCount }, 'Processing market wake signal');
    }

    // Lets the platform match this tick to the user messages and connection wakes it handles.
    const userMessageIds = incomingMessages
      .filter((message) => isUserMessageType(message['type']))
      .map((message) => message['messageId'])
      .filter((messageId): messageId is string => typeof messageId === 'string');
    const connectionRequestIds = connectionTake.connection
      .map((entry) => (entry.context as { requestId?: unknown } | null)?.requestId)
      .filter((requestId): requestId is string => typeof requestId === 'string');
    emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_STARTED, {
      tickId,
      trigger: tickCount === 1 ? 'initial' : tickGateState.hasWakeSignal ? 'wake' : 'scheduled',
      positionSide: sessionMetrics.lastPositionSide ?? undefined,
      hasWakeSignal: tickGateState.hasWakeSignal,
      userMessageIds,
      connectionRequestIds,
    });
    activeTick = { tickId, replied: false };

    let skipDecision: TickSkipDecision;
    // B2 RE-POINT 1: when the Traderton read boundary is configured, the regime
    // tick-gate callback evaluates regime over `check_regime` (candles fetched
    // behind the boundary) instead of the in-process registry. The boundary
    // freshness is captured here so the post-gate `recordRegimeEvaluation` can
    // re-source its provider/freshness telemetry from `data.freshness` (parity
    // with the coordinator's regime re-point). A non-success boundary result is
    // surfaced as a throw so `shouldSkipTick` treats it as a failed regime read
    // (regime null → degraded, gating unchanged). In-process market-data has
    // been removed (B7) — the boundary is the sole source.
    // Holder object (not a bare `let`) so the freshness captured inside the
    // async regime callback is visible to the post-gate telemetry without
    // tripping control-flow narrowing on a closure-assigned local.
    const regimeBoundaryCapture: { freshness: RegimeBoundaryFreshness | null } = { freshness: null };
    try {
      skipDecision = await shouldSkipTick(
        tickGateState,
        {
          evaluateRegime: tradingTickWorkPlan.shouldEvaluateRegime
            ? async () => {
              // Boundary-only (B7): `shouldEvaluateRegime` is gated on the
              // boundary being present, and the startup guard hard-fails a
              // trading agent without one, so the boundary is guaranteed here.
              const params: RegimeParams = {};
              recordMarketDataAttempt('binance');
              const result = await externalBackendRead!.invoke({
                toolName: 'check_regime',
                payload: { ...(params.benchmarkSymbol ? { benchmarkSymbol: params.benchmarkSymbol } : {}) },
              });
              if (result.kind === 'success') {
                const parsed = parseRegimeBoundaryPayload(result.data);
                regimeBoundaryCapture.freshness = parsed.freshness;
                return parsed.regime;
              }
              // failure / transport_error / in_progress → regime unavailable,
              // handled identically to a thrown in-process evaluation.
              throw new Error(
                result.kind === 'failure'
                  ? `check_regime failed: ${result.code}`
                  : result.kind === 'transport_error'
                    ? 'check_regime transport error'
                    : 'check_regime in progress',
              );
            }
            : undefined,
          // B5 RE-POINT: the volatility (ATR%) driving adaptive tick cadence is
          // derived BEHIND the Traderton boundary by `get_volatility` (candles
          // fetched there, only the derived number crosses back) — raw candles
          // never enter this process (legal isolation). A non-success boundary
          // result is surfaced as a throw so `shouldSkipTick` treats it EXACTLY
          // like a failed read (adaptiveIntervalDegraded → fallback interval),
          // MIRRORING the regime re-point above. In-process market-data has been
          // removed (B7) — the boundary is the sole source.
          fetchVolatilityPct: tradingTickWorkPlan.shouldFetchVolatilityPct
            ? async () => {
              // Boundary-only (B7): gated on the boundary being present.
              recordMarketDataAttempt('binance');
              const result = await externalBackendRead!.invoke({
                toolName: 'get_volatility',
                payload: {},
              });
              if (result.kind === 'success') {
                return parseVolatilityBoundaryPayload(result.data);
              }
              // failure / transport_error / in_progress → volatility unavailable,
              // handled identically to a thrown in-process read (degrade + fallback).
              throw new Error(
                result.kind === 'failure'
                  ? `get_volatility failed: ${result.code}`
                  : result.kind === 'transport_error'
                    ? 'get_volatility transport error'
                    : 'get_volatility in progress',
              );
            }
            : undefined,
        },
      );
    } catch (err: unknown) {
      throw new TickGateUnexpectedError(err);
    }

    // Context hash is stored in a local variable; only persisted to previousContextHash
    // after the judge actually runs (Fix B: prevents context_unchanged gate from locking
    // the agent after a scout hold where no work was done).
    let tickContextHash = skipDecision.contextHash ?? previousContextHash;
    if (tradingTickWorkPlan.shouldRecordRegimeEvaluation) {
      // Re-source regime freshness telemetry from the boundary result when the
      // boundary evaluated it (parity with the coordinator); otherwise keep the
      // in-process `{ fresh, binance }` marker. The unavailable note preserves
      // today's registry-vs-not-evaluated distinction.
      const regimeBoundaryFreshness = regimeBoundaryCapture.freshness;
      const regimeFreshness: RuntimeFreshness = skipDecision.regime
        ? regimeBoundaryFreshness
          ? {
              state: regimeBoundaryFreshness.isStale ? 'stale' : 'fresh',
              provider: regimeBoundaryFreshness.provider,
              ageMs: regimeBoundaryFreshness.ageMs,
            }
          : { state: 'fresh', provider: 'binance' }
        : {
            state: 'unavailable',
            note: externalBackendRead ? 'regime not evaluated' : 'market-data unavailable',
          };
      recordRegimeEvaluation(runtimeState, skipDecision.regime ?? null, regimeFreshness);
    }
    if (skipDecision.degraded) {
      logger.warn({ degradationReason: skipDecision.degradationReason }, 'Tick gate degraded — helper dependency unavailable, using fallback interval');
    }
    if (skipDecision.nextTickIntervalMs !== effectiveTickIntervalMs) {
      logger.info({ fromMs: effectiveTickIntervalMs, toMs: skipDecision.nextTickIntervalMs, volatilityPct: skipDecision.volatilityPct }, 'Adjusted agent tick interval');
      effectiveTickIntervalMs = skipDecision.nextTickIntervalMs;
    }

    if (skipDecision.skip) {
      const maxHoldMs = agentRuntimePolicy.llm.scout.maxHoldDurationMs;
      const holdDurationExceeded = maxHoldMs !== undefined
        && skipDecision.reason === 'context_unchanged'
        && lastEscalationTimestamp > 0
        && Date.now() - lastEscalationTimestamp >= maxHoldMs;

      if (!holdDurationExceeded) {
        logger.info({ tickCount, reason: skipDecision.reason, gate: skipDecision.gate }, 'Skipping agent tick before LLM dispatch');
        emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
          tickId,
          reason: skipDecision.reason ?? 'unknown',
          gate: skipDecision.gate ?? undefined,
          trigger: tickCount === 1 ? 'initial' : tickGateState.hasWakeSignal ? 'wake' : 'scheduled',
          positionSide: sessionMetrics.lastPositionSide ?? undefined,
        });
        // 9e: a session (active-hours) skip on a long-interval agent would
        // otherwise re-check only after the full interval — e.g. a 24 h check-in
        // landing outside the window would be skipped every day. Clamp the next
        // tick down to the start of the next allowed hour.
        if (skipDecision.gate === 'session') {
          const msUntilAllowed = msUntilNextAllowedHour(new Date(), tradingHours);
          if (msUntilAllowed !== null) {
            sessionGateNextTickOverrideMs = msUntilAllowed;
          }
        }
        await sendHeartbeat('ready');
        return;
      }

      logger.info({
        tickCount,
        reason: skipDecision.reason,
        gate: skipDecision.gate,
        maxHoldMs,
        msSinceLastEscalation: Date.now() - lastEscalationTimestamp,
      }, 'Bypassing agent tick skip — max scout hold duration exceeded');
    }

    // ── Session circuit breaker gate ────────────────────────────────────
    // Placed after tick-gate evaluation and before LLM dispatch so the
    // breaker can suppress any tick — whether the context changed or not.
    if (sessionCircuitBreaker.isOpen()) {
      const breakerState = sessionCircuitBreaker.state;
      logger.warn({ tickCount, breakerState, tripCount: sessionCircuitBreaker.tripCount }, 'Session circuit breaker open — suppressing LLM dispatch');

      if (breakerState === 'TERMINATED') {
        await shutdown('session_circuit_breaker_exhausted');
        return; // unreachable — shutdown calls process.exit()
      }

      // Schedule a probe tick to test recovery after the cooldown expires
      scheduleNextTick(sessionCircuitBreaker.probeIntervalMs);

      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
        tickId,
        reason: `circuit_breaker_${breakerState.toLowerCase()}`,
        gate: 'circuit_breaker',
        trigger: tickCount === 1 ? 'initial' : tickGateState.hasWakeSignal ? 'wake' : 'scheduled',
        positionSide: sessionMetrics.lastPositionSide ?? undefined,
      });
      await sendHeartbeat('ready');
      return;
    }

    if (tradingTickWorkPlan.shouldRefreshVenueIntelligence) {
      await refreshVenueIntelligence().then(() => setDependencyAvailability('market-data', true)).catch(async (err) => {
        await handleRuntimeFailure('market-data', err);
        recordVenueSignals(runtimeState, []);
      });
    } else {
      recordVenueSignals(runtimeState, []);
    }

    // ── Hybrid agent routing ────────────────────────────────────────────────
    // If this tick was triggered by a scanner wake, use the single-shot hybrid
    // evaluator instead of the full scout/judge loop. This avoids unnecessary
    // token spend when the scanner already scored the signals.
    //
    // 004: scanner_gated agents suppress ALL non-scanner market wakes and
    // route every trading turn through the hybrid evaluator (single-shot).
    // 002: Extract scanner context discriminator to gate preset_review wakes
    // out of the hybrid evaluator (D2: scannerKind === 'preset_review').
    const isScannerWake = runtimeState.metrics.currentMarketWake?.source === 'scanner';
    const latestScannerContext = isScannerWake
      ? runtimeState.metrics.currentMarketWake?.context as ScannerWakeContext | undefined
      : undefined;
    const latestTechnicalScan = runtimeState.metrics.lastTechnicalScan;

    // ── Scanner-gated: suppress non-scanner market wakes ──────────────────
    // Only market wakes are suppressed. Reminders and user messages have
    // currentMarketWake === null and pass through the suppression gate;
    // they continue to the hybrid evaluator routing check below.
    if (IS_SCANNER_GATED && runtimeState.metrics.currentMarketWake !== null && !isScannerWake) {
      const suppressedSource = runtimeState.metrics.currentMarketWake?.source;
      logger.info({ tickCount, suppressedSource }, 'Scanner-gated agent: suppressing non-scanner wake — skipping LLM dispatch');
      runtimeState.metrics.currentMarketWake = null;
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
        tickId,
        reason: 'scanner_gated_suppress_wake',
        gate: 'hybrid',
        trigger: 'wake',
        positionSide: sessionMetrics.lastPositionSide ?? undefined,
      });
      handleTickSuccess();
      await sendHeartbeat('ready');
      return;
    }

    // Snapshot here: review routing and the hybrid path below consume the wake, and the context build clears it.
    const marketWakeReceived = hasMarketWake(runtimeState.metrics);

    // ── 002: Preset-review wake routing ─────────────────────────────────────
    // When a scanner wake carries scannerKind === 'preset_review', route to the
    // transition-review flow instead of the hybrid single-shot evaluator or the
    // standard scout/judge loop. The agent is presented with the assessment
    // artifact and can use transition tools to evaluate and apply preset changes.
    const isPresetReviewWake = isScannerWake && latestScannerContext?.scannerKind === 'preset_review';

    if (isPresetReviewWake && tradingTickWorkPlan.hasTradingCapability) {
      logger.info({ tickCount, assessmentRef: latestScannerContext.assessmentRef },
        'Preset-review wake detected — routing to transition-review flow');

      // Build a transition-review user message from the wake context.
      presetReviewMessage = buildPresetReviewMessage(latestScannerContext);

      // Consume the wake so subsequent timer ticks do not re-trigger.
      runtimeState.metrics.currentMarketWake = null;

      // Fall through to the scout/judge loop below — the review message will
      // be injected into the user context after buildTickUserContext runs.
      // The scout/judge loop handles tool routing normally.
      //
      // NOTE: The review tools (list_strategy_presets, assess_strategy_preset,
      // change_strategy_preset) are local proxies in tools/strategy-presets.ts
      // that forward to Traderton, which owns assessment, policy, cooldowns and
      // the change itself. They are visible only when Traderton tags them to the
      // agent's approved skill.
      //
      // No unit-test file exists for the agent runtime tick routing logic.
      // Integration testing of the preset_review wake path will be covered
      // by Item 17 (end-to-end validation).
    }

    // ── 002: Assessment-review wake routing ─────────────────────────────────
    // When a scanner wake carries scannerKind === 'assessment_review', route to
    // the transition-review flow (same as preset_review). The agent is presented
    // with the deterministic scanner pre-check results and can call
    // `assess_strategy_preset` (data-only, free), read the flags, and call
    // `change_strategy_preset` if the data clearly shows a better fit. The wake is
    // advice-only — no billing, no assessor run, no artifact creation occurs solely
    // because of the wake.
    //
    // DESIGN NOTE: We intentionally fall through to the scout/judge loop rather
    // than using the single-shot hybrid evaluator. The assessment workflow
    // (assess_strategy_preset → read flags → change_strategy_preset)
    // requires multi-turn tool calls that only the scout/judge loop supports.
    // The hybrid evaluator can only submit_decision — it cannot run assessments.
    // canRouteToHybridEvaluator() also excludes assessment_review wakes to
    // ensure this fall-through is structurally enforced.
    const isAssessmentReviewWake = isScannerWake && latestScannerContext?.scannerKind === 'assessment_review';

    if (isAssessmentReviewWake && tradingTickWorkPlan.hasTradingCapability) {
      logger.info({ tickCount, adviceCount: latestScannerContext.advice.length },
        'Assessment-review wake detected — routing to transition-review flow');

      // Build the review advice message from the wake context.
      presetReviewMessage = buildAssessmentReviewMessage(latestScannerContext);

      // Consume the wake so subsequent timer ticks do not re-trigger.
      runtimeState.metrics.currentMarketWake = null;

      // Fall through to the scout/judge loop below — the review message will
      // be injected into the user context after buildTickUserContext runs.
    }

    // Determine whether to use the single-shot hybrid evaluator.
    // - scanner_gated mode: only scanner wakes (reminders/user messages fall through to scout/judge).
    // - mixed mode: only scanner wakes with a fresh technical scan.
    const canUseHybridEvaluator = canRouteToHybridEvaluator({
      isHybrid: IS_HYBRID,
      isScannerGated: IS_SCANNER_GATED,
      hasTradingCapability: tradingTickWorkPlan.hasTradingCapability,
      hasWakeSignal: tickGateState.hasWakeSignal,
      isScannerWake,
      latestTechnicalScan,
      latestScannerContext,
    });

    if (!IS_SCANNER_GATED && isScannerWake && tradingTickWorkPlan.hasTradingCapability && !canUseHybridEvaluator) {
      logger.warn({
        hasTechnicalScan: latestTechnicalScan !== undefined,
        scanTimestamp: latestTechnicalScan?.timestamp,
      }, 'Hybrid agent (mixed): scanner wake received without a fresh technical scan — falling back to normal tick');
    }

    if (canUseHybridEvaluator) {
      logger.info({ tickCount }, 'Hybrid agent: routing to single-shot evaluator (scanner wake)');

      // Consume the wake immediately so subsequent timer ticks do not re-trigger
      // the same single-shot evaluation. The buildTickUserContext cleanup path
      // is only reached on the normal scout/judge loop, not the hybrid path.
      runtimeState.metrics.currentMarketWake = null;

      // Enforce the same commercial spend gates as the normal scout/judge path
      // so hard-limited accounts cannot leak LLM usage through the hybrid evaluator.
      if (usageBillingService) {
        const hybridCanSpend = await usageBillingService.canSpendNow();
        if (!hybridCanSpend.canSpend) {
          const hybridBlockReason = hybridCanSpend.reason === 'no_available_credit' ? 'billing.insufficient_funds'
            : hybridCanSpend.reason === 'suspended' ? 'billing.account_suspended'
            : 'billing.limit_exceeded';
          logger.warn({ agentId: AGENT_ID, sessionId: SESSION_ID, billingReason: hybridCanSpend.reason, availableMicrousd: hybridCanSpend.availableMicrousd }, 'Billing gate blocked — skipping hybrid tick');
          // Collect open-position context for the stop notification.
          let hybridHardLimitPositions: string[] = [];
          if (externalBackendRead) {
            try {
              // c4.9i: hard-limit-stop notification open-position list sourced
              // over the Traderton boundary (get_agent_positions, open-only).
              const openPositions = await fetchAgentOpenPositions();
              hybridHardLimitPositions = openPositions.map((p) => p.symbol);
            } catch (err) {
              logger.warn({ err }, 'Failed to resolve open positions for hard-limit notification in hybrid path');
            }
          }
          emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
            tickId,
            reason: hybridBlockReason,
            gate: 'billing',
            trigger: 'wake',
            positionSide: sessionMetrics.lastPositionSide ?? undefined,
            openPositions: hybridHardLimitPositions.length > 0 ? hybridHardLimitPositions : undefined,
          });
          handleTickSuccess();
          await sendHeartbeat('ready');
          return;
        }
      }

      if (usageBillingService && await usageBillingService.isSoftLimited()) {
        logger.info({ agentId: AGENT_ID, sessionId: SESSION_ID }, 'Account is soft-limited — tick will proceed normally (warning only)');
        emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
          tickId,
          reason: 'billing.soft_limit_reached',
          gate: 'billing_warning',
          trigger: 'wake',
          positionSide: sessionMetrics.lastPositionSide ?? undefined,
        });
      }

      const maxPositions = runtimeDescriptor.guardrails.maxOpenPositions ?? 5;

      // Persist the hybrid prompt to Redis so it's visible in the frontend
      // Prompt surfaces alongside judge/scout prompts.
      const hybridPromptInput: HybridPromptInput = {
        scan: latestTechnicalScan!,
        portfolio: runtimeState.metrics.portfolio,
        openPositions: runtimeState.metrics.openPositions,
        maxPositions,
        agentMemory: agentRuntimePolicy.promptStyle === 'enriched'
          ? runtimeState.metrics.agentMemory
          : null,
        maxInlineMemoryKeys: agentRuntimePolicy.promptStyle === 'enriched'
          ? agentRuntimePolicy.promptEnrichment.memory.maxInlineKeys
          : undefined,
        recentJudgeResponses: agentRuntimePolicy.promptStyle === 'enriched'
          ? judgeResponseHistory.slice(-agentRuntimePolicy.promptEnrichment.judgeHistory.hybridMaxResponses)
          : undefined,
      };
      const hybridSystemPromptKey = `agent:prompt:hybrid:${AGENT_ID}`;
      redis.set(hybridSystemPromptKey, buildHybridPrompt(hybridPromptInput), 'EX', 3600).catch((err: unknown) => {
        logger.warn({ err }, 'Failed to persist hybrid system prompt to Redis');
      });

      let hybridFailed = false;
      try {
        const evalResult = await runHybridEvaluator({
          state: runtimeState,
          llmConfig: {
            provider: provider,
            model: costProfile.heavyModel,
            maxTokens: LLM_MAX_TOKENS,
            timeoutMs: LLM_BASE_TIMEOUT_MS,
            baseUrl: resolvedBaseUrl,
            providersBaseUrlMap,
            openRouterProviderControls: OPENROUTER_PROVIDER_CONTROLS,
          },
          maxPositions,
          agentMemory: agentRuntimePolicy.promptStyle === 'enriched'
            ? runtimeState.metrics.agentMemory
            : null,
          maxInlineMemoryKeys: agentRuntimePolicy.promptStyle === 'enriched'
            ? agentRuntimePolicy.promptEnrichment.memory.maxInlineKeys
            : undefined,
          recentJudgeResponses: agentRuntimePolicy.promptStyle === 'enriched'
            ? judgeResponseHistory.slice(-agentRuntimePolicy.promptEnrichment.judgeHistory.hybridMaxResponses)
            : undefined,
          submitDecision: async (symbol, intent, sizeUsd, pricingIdentity) => {
            // go_flat always publishes targetSize '0' — no conversion needed.
            if (intent === 'go_flat') {
              const decisionId = crypto.randomUUID();
              await publishToInbound(AGENT_MESSAGE_TYPES.DECISION_SUBMIT, {
                decisionId,
                instrumentId: symbol,
                intent,
                targetSize: '0',
                rationaleSummary: `Hybrid evaluator: ${intent} ${symbol}`,
                metadata: { trigger: 'hybrid_evaluator', source: 'scanner' },
              });
              return decisionId;
            }

            // go_long with sizeUsd: convert USD to base units via PriceService.
            if (intent === 'go_long' && sizeUsd !== undefined && pricingIdentity) {
              // Boundary-only (B7): the Traderton read boundary is the sole
              // price source — in-process market-data has been removed. Fail
              // closed when the boundary is absent.
              if (!externalBackendRead) {
                throw new Error(
                  `Hybrid sizing: no price source (Traderton boundary absent) — cannot convert USD size for ${symbol}`,
                );
              }

              const hybridPriceService = createBoundaryPriceService(externalBackendRead);

              const sizingResult = await resolveHybridTargetSize({
                instrumentId: symbol,
                sizeUsd,
                priceService: hybridPriceService,
                pricingIdentity,
              });

              if (!sizingResult.ok) {
                throw new Error(
                  `Hybrid sizing failed for ${symbol}: [${sizingResult.code}] ${sizingResult.message}`,
                );
              }

              const decisionId = crypto.randomUUID();
              await publishToInbound(AGENT_MESSAGE_TYPES.DECISION_SUBMIT, {
                decisionId,
                instrumentId: symbol,
                intent,
                targetSize: sizingResult.targetSize,
                rationaleSummary: `Hybrid evaluator: ${intent} ${symbol}`,
                metadata: {
                  trigger: 'hybrid_evaluator',
                  source: 'scanner',
                  hybridSizeUsd: sizeUsd,
                  hybridReferencePriceUsd: sizingResult.priceUsd,
                  hybridPriceSource: sizingResult.source,
                  hybridResolvedChain: sizingResult.resolvedChain,
                  hybridResolvedAddress: sizingResult.resolvedAddress,
                },
              });
              return decisionId;
            }

            // go_long without pricingIdentity: the evaluator should always
            // resolve a pricing identity from the scan before submitting
            // go_long decisions. Missing identity is a runtime bug — fail
            // closed rather than silently forwarding raw USD as base units.
            throw new Error(
              `Hybrid sizing: no pricingIdentity for go_long ${symbol} — cannot convert USD size to base units`,
            );
          },
          logger,
        });

        // Record LLM cost for the hybrid evaluation so billing and cost
        // summaries stay accurate (unlike the scout/judge loop, this path
        // calls the LLM directly without going through runStructuredToolLoop).
        if (evalResult.llmUsage) {
          recordSessionCost(runtimeState, {
            tokensUsed: evalResult.llmUsage.tokensUsed,
            thinkingTokens: evalResult.llmUsage.thinkingTokens,
            costUsd: estimateLlmCostUsd(costProfile.heavyModel, evalResult.llmUsage.tokensUsed),
          });
          usageBillingService?.recordLlmUsage({
            provider: evalResult.llmUsage.provider,
            model: evalResult.llmUsage.model,
            responseId: evalResult.llmUsage.responseId,
            inputTokens: evalResult.llmUsage.inputTokens,
            outputTokens: evalResult.llmUsage.outputTokens,
            thinkingTokens: evalResult.llmUsage.thinkingTokens,
            cachedInputTokens: evalResult.llmUsage.cachedInputTokens,
            tokensUsed: evalResult.llmUsage.tokensUsed,
            phase: 'hybrid',
            turnIndex: 0,
          });
        }

        if (evalResult.llmError && (
          evalResult.llmError.code === 'provider.timeout' ||
          /^provider\.http_5\d\d$/.test(evalResult.llmError.code)
        )) {
          usageBillingService?.recordFailedLlmCall({
            provider,
            model: costProfile.heavyModel,
            maxTokens: LLM_MAX_TOKENS,
            phase: 'hybrid',
            turnIndex: 0,
            attemptIndex: 1,
          });
        }

        if (evalResult.errors.length > 0) {
          logger.warn({ errors: evalResult.errors, decisionsSubmitted: evalResult.decisionsSubmitted },
            'Hybrid evaluator completed with errors');
        }
      } catch (err) {
        logger.error({ err }, 'Hybrid evaluator threw unexpected error — falling through to normal tick');
        hybridFailed = true;
      }

      if (!hybridFailed) {
        handleTickSuccess();
        await sendHeartbeat('ready');
        return;
      }
      // Fall through to normal scout/judge loop on hybrid failure
    }

    // ── Hybrid no-wake guard ──────────────────────────────────────────────
    // Hybrid agents only invoke the LLM on wake-triggered ticks. Timer ticks
    // still fire for housekeeping (message ingestion, heartbeats) but must
    // not reach the scout/judge loop — that would leak tokens on every 10th
    // tick or whenever context changes, contradicting the event-driven design.
    if (IS_HYBRID && !tickGateState.hasWakeSignal) {
      logger.info({ tickCount }, 'Hybrid agent: timer tick without wake signal — skipping LLM dispatch');
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
        tickId,
        reason: 'hybrid_no_wake',
        gate: 'hybrid',
        trigger: 'scheduled',
        positionSide: sessionMetrics.lastPositionSide ?? undefined,
      });
      handleTickSuccess();
      await sendHeartbeat('ready');
      return;
    }

    if (tradingTickWorkPlan.shouldRecordPerformanceInputs) {
      recordPerformanceInputs(runtimeState, {
        drawdownPct: sessionMetrics.portfolio.drawdownPct,
        netPnlUsd: (sessionMetrics.portfolio.realizedPnlUsd ?? 0) + (sessionMetrics.portfolio.unrealizedPnlUsd ?? 0),
      });
    }

    // ── Economic calendar read (Traderton boundary, cache-only) ───────────
    // The fetch + provider live Traderton-side (slice B6). Read over the
    // boundary when present; any non-success / absent boundary omits the macro
    // block for this tick (null-tolerant degrade — same as a disabled calendar).
    if (externalBackendRead) {
      try {
        const result = await externalBackendRead.invoke({ toolName: 'get_economic_calendar', payload: {} });
        if (result.kind === 'success') {
          const events = parseEconomicCalendarBoundaryPayload(result.data);
          runtimeState.metrics.macroEvents = events;
          logger.info({ eventCount: events.length }, 'Economic calendar read over boundary');
        } else {
          runtimeState.metrics.macroEvents = null;
          logger.warn({ kind: result.kind }, 'Economic calendar boundary read unavailable — block omitted for this tick');
        }
      } catch (err) {
        runtimeState.metrics.macroEvents = null;
        logger.warn({ err }, 'Economic calendar boundary read threw — block omitted for this tick');
      }
    } else {
      runtimeState.metrics.macroEvents = null;
    }

    // Snapshot before buildTickUserContext clears currentReminder.
    const reminderScheduledBy = runtimeState.metrics.currentReminder?.scheduledBy ?? null;

    if (tradingTickWorkPlan.hasTradingCapability) {
      // Reuse the watch summary already loaded before the gate decision.
      // If it was loaded successfully, use it; otherwise fall back to a fresh load
      // in case the gate load failed but a retry might succeed.
      recordActiveWatchSummary(runtimeState, activeWatchSummaryForGate ?? await loadActiveWatchSummary(AGENT_ID!));
    } else {
      recordActiveWatchSummary(runtimeState, null);
    }

    // ── Prompt enrichment policy (only when promptStyle is 'enriched') ─────
    const enrichmentPolicy = agentRuntimePolicy.promptStyle === 'enriched'
      ? agentRuntimePolicy.promptEnrichment
      : undefined;

    // Build context for this tick.
    const fullUserContext = buildTickUserContext(runtimeState, [], enrichmentPolicy);

    // Fix: if context-only market events were consumed by buildTickUserContext,
    // recompute the context hash with the post-consumption __none__ digest
    // so the persisted previousContextHash matches the next tick's empty-buffer
    // state and the context_unchanged gate can correctly skip.
    if (marketEventDigest !== '__none__') {
      // Resolve effective digests with the same __unknown__ sentinel
      // transformation used by shouldSkipTick, so the recomputed hash
      // matches what the tick gate will compute on the next tick.
      const effectiveWatchDigest = tickGateState.watchSummaryDigest === '__unknown__'
        ? `__unknown__${tickGateState.tickNumber}`
        : tickGateState.watchSummaryDigest;
      const effectiveRiskPlaybookDigest = tickGateState.riskPlaybookDigest === '__unknown__'
        ? `__unknown__${tickGateState.tickNumber}`
        : tickGateState.riskPlaybookDigest;

      tickContextHash = computeDecisionContextHash({
        positionSide: tickGateState.positionSide,
        latestPrice: tickGateState.latestPrice,
        portfolioPnlUsd: tickGateState.portfolioPnlUsd,
        regimePass: skipDecision.regime?.pass ?? null,
        instrumentSnapshots: tickGateState.instrumentSnapshots,
        watchSummaryDigest: effectiveWatchDigest,
        wakeSignalDigest: tickGateState.wakeSignalDigest,
        riskPlaybookDigest: effectiveRiskPlaybookDigest,
        marketEventDigest: '__none__',
      });
    }

    const incrementalContext = buildIncrementalContext({
      previousContext: previousFullUserContext,
      currentContext: fullUserContext,
      tickNumber: tickCount,
      fullContextEveryTicks: agentRuntimePolicy.contextDiff!.fullContextEveryTicks,
      maxDiffTokens: agentRuntimePolicy.contextDiff!.maxDiffTokens,
      maxChangedLines: agentRuntimePolicy.contextDiff!.maxChangedLines,
    });
    previousFullUserContext = fullUserContext;
    logger.info({ mode: incrementalContext.mode, estimatedTokens: incrementalContext.estimatedTokens }, 'Prepared tick context payload');
    let userContext = incrementalContext.content;

    refreshCapabilityPolicy();
    if (tickCount === 1) {
      userContext += '\n\nThis is your first tick. Start working towards your goal.';
    }

    // ── 002: Inject preset-review or assessment-review message if a scanner wake was detected ──
    if (presetReviewMessage) {
      userContext = presetReviewMessage + '\n\n' + userContext;
      presetReviewMessage = null; // consumed
    }

    // Build the prompt
    const promptNowMs = Date.now();
    const promptTiming = createPromptTimingContext({
      currentTimeMs: promptNowMs,
      nominalTickIntervalMs: costProfile.tickIntervalMs,
      expectedNextTickAtMs: nextTickDueAt > 0 ? nextTickDueAt : promptNowMs + effectiveTickIntervalMs,
      nextReminderIso: runtimeState.metrics.scheduledReminders[0]?.triggerAt ?? null,
    });
    await refreshFocusBody();
    const systemPrompt = composeSystemPrompt(runtimeState, promptTiming, undefined, enrichmentPolicy, agentRuntimePolicy.skillIndex);
    // Redis keys for prompt surfaces (served by GET /agents/:id/prompt)
    const judgeSystemPromptKey = `agent:prompt:${AGENT_ID}`;
    const judgeUserContextPromptKey = `agent:prompt:judge-user-context:${AGENT_ID}`;
    const scoutSystemPromptKey = `agent:prompt:scout:${AGENT_ID}`;
    const scoutUserContextPromptKey = `agent:prompt:user-context:${AGENT_ID}`;
    // Persist the compiled prompt so the API can serve GET /agents/:id/prompt
    redis.set(judgeSystemPromptKey, systemPrompt, 'EX', 3600).catch((err: unknown) => {
      logger.warn({ err }, 'Failed to persist system prompt to Redis');
    });

    // Reuse the raw watch list already loaded before the gate decision so a tick
    // makes at most ONE list_watches boundary fetch. Fall back to a fresh load
    // only when the gate load did not run (no trading capability) or failed.
    const rawWatches = rawActiveWatches ?? await loadRawActiveWatches(AGENT_ID!);

    // ── Watch-notification dedup ──────────────────────────────────────────
    // A triggered watch only forces escalation ONCE per crossing. After the
    // agent has been notified, the watch goes into a Redis set so it won't
    // re-escalate on future ticks. The set is cleared when:
    //   - check_watches detects the condition has reset (true → false), or
    //   - the agent calls remove_watch.
    // This prevents the "nag loop" where a persistently-crossed threshold
    // forces judge dispatch on every tick.
    const notifiedWatchesKey = `agent:watches:notified:${AGENT_ID}`;
    let notifiedSet: Set<string>;
    try {
      const notifiedMembers = await redis.smembers(notifiedWatchesKey);
      notifiedSet = new Set(notifiedMembers);
    } catch (err) {
      logger.warn({ err }, 'Failed to load notified watch set — treating all triggered watches as new');
      notifiedSet = new Set();
    }

    const triggeredWatchIds = rawWatches
      .filter((w) => w.lastConditionMet === true)
      .map((w) => w.watchId);

    // Hoisted protective-purpose filter — used both for dedup and for marking
    // notified watches on escalation.
    const protectivePurposes = new Set<string>(PROTECTIVE_WATCH_PURPOSES);
    const triggeredProtectiveWatchIds = triggeredWatchIds.filter(id => {
      const watch = rawWatches.find(w => w.watchId === id);
      return watch?.purpose ? protectivePurposes.has(watch.purpose) : false;
    });

    // Evaluate position coverage using structured watch metadata (purpose,
    // instrument identity, coverage links) instead of coarse symbol matching.
    const coverageResult = evaluatePositionCoverage({
      positions: openPositionInputs,
      watches: rawWatches.map((w) => ({
        watchId: w.watchId,
        symbol: w.symbol,
        purpose: w.purpose,
        schemaVersion: w.schemaVersion,
        instrument: w.instrument,
        coverage: w.coverage,
        lastConditionMet: w.lastConditionMet,
        lastCheckedAt: w.lastCheckedAt,
      })),
    });

    // Record coverage result so the position-coverage context block can
    // render it in the next tick's prompt.
    recordPositionCoverage(runtimeState, coverageResult);

    // Re-apply notified-set dedup so a triggered protective watch only forces
    // escalation ONCE per crossing — prevents the "nag loop" where a
    // persistently-crossed threshold re-escalates on every tick.
    const hasTriggeredWatch = coverageResult.hasTriggeredProtectiveWatch &&
      triggeredProtectiveWatchIds.some(id => !notifiedSet.has(id));
    const hasUncoveredPosition = coverageResult.hasUncoveredPosition;

    const preScoutResolution = resolvePreScoutDecision({
      tickCount,
      reminderScheduledBy,
      // A user message (present in this tick's drained messages, or flagged by
      // the wake-signal poll loop even if the runtime group's cursor has not yet
      // reached it) must always escalate to the judge so the agent can reply.
      userMessageReceived: hasPendingUserMessage
        || incomingMessages.some((message) => isUserMessageType(message['type'])),
      hasOpenPositions,
      openPositionEscalationToJudgePolicy: agentConfig.openPositionEscalationToJudgePolicy,
      hasTriggeredWatch,
      hasUncoveredPosition,
      hasUnprotectedPosition: coverageResult.hasUnprotectedPosition,
      hasStaleCoverage: coverageResult.hasStaleProtectiveWatch,
      // D9: a non-trading agent whose context never changes still needs to reach
      // the judge on scheduled ticks. When skip-unchanged is off, the scout must
      // not hold the tick — escalate straight to the judge as a check-in.
      forceJudgeOnScheduledTick: agentConfig.resolvedRuntimePolicy?.skipUnchangedTicks === false,
    });

    let resolvedScoutDecision: ScoutDecision;
    const canSpendResult = usageBillingService ? await usageBillingService.canSpendNow() : { canSpend: true, availableMicrousd: 0, hardCapMicrousd: null, status: 'active' as const, reason: 'ok' as const };
    const forcedPreScoutBillingOutcome = preScoutResolution.decision
      ? resolveForcedPreScoutBillingOutcome({
        preScoutDecision: preScoutResolution.decision,
        isHardLimited: !canSpendResult.canSpend,
      })
      : null;

    if (forcedPreScoutBillingOutcome?.action === 'skip_tick' || (!canSpendResult.canSpend && !preScoutResolution.decision)) {
      const blockReason = canSpendResult.reason === 'no_available_credit' ? 'billing.insufficient_funds'
        : canSpendResult.reason === 'suspended' ? 'billing.account_suspended'
        : 'billing.limit_exceeded';
      logger.warn({ agentId: AGENT_ID, sessionId: SESSION_ID, billingReason: canSpendResult.reason, availableMicrousd: canSpendResult.availableMicrousd }, 'Billing gate blocked — skipping tick');
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
        tickId,
        reason: blockReason,
        gate: 'billing',
        trigger: tickCount === 1 ? 'initial' : tickGateState.hasWakeSignal ? 'wake' : 'scheduled',
        positionSide: sessionMetrics.lastPositionSide ?? undefined,
        openPositions: openPositionSymbols.length > 0 ? openPositionSymbols : undefined,
      });
      return;
    }

    if (usageBillingService && await usageBillingService.isSoftLimited()) {
      logger.info({ agentId: AGENT_ID, sessionId: SESSION_ID }, 'Account is soft-limited — tick will proceed normally (warning only)');
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TICK_SKIPPED, {
        tickId,
        reason: 'billing.soft_limit_reached',
        gate: 'billing_warning',
        trigger: tickCount === 1 ? 'initial' : tickGateState.hasWakeSignal ? 'wake' : 'scheduled',
        positionSide: sessionMetrics.lastPositionSide ?? undefined,
      });
    }

    // Shared thinking classification — computed once when either adaptive flag is on,
    // and consumed by both scout and judge. Skipped when both are off for deterministic
    // fixed-level dispatch with zero runtime variance.
    const needsAdaptiveThinking =
      agentConfig.resolvedRuntimePolicy?.adaptScoutReasoning !== false ||
      agentConfig.resolvedRuntimePolicy?.adaptJudgeReasoning !== false;
    const sharedRunClassification: TickRunClassification = needsAdaptiveThinking
      ? classifyTickRun(buildTickRunInput({
          hasOpenPositions,
          previousRegimePass,
          regimePass: skipDecision.regime?.pass ?? null,
          incomingMessages,
          hasPendingUserMessage,
          reminderScheduledBy,
          marketWakeReceived,
          firstModelRun: !modelRunReached,
          isResumedFullEvaluation,
          hasTriggeredWatch,
          hasUncoveredPosition,
          hasUnprotectedPosition: coverageResult.hasUnprotectedPosition,
          drawdownPct: sessionMetrics.performance.drawdownPct ?? extractDrawdownPct(sessionMetrics.lastPnlSummary),
          drawdownThresholdPct: agentRuntimePolicy.thinking.drawdownThresholdPct,
        }))
      : { importance: 'routine', reason: 'routine_tick' };
    // Past the last gate: this tick runs the scout or the judge.
    modelRunReached = true;

    // Set when the scout runs; its reasoning fields go on the scout's held/escalated log line.
    let scoutReasoning: RunReasoning | undefined;
    if (preScoutResolution.decision) {
      redis.del(scoutSystemPromptKey, scoutUserContextPromptKey).catch((err: unknown) => {
        logger.warn({ err }, 'Failed to clear skipped scout prompt surfaces from Redis');
      });
      const outcome = resolveForcedPreScoutBillingOutcome({
        preScoutDecision: preScoutResolution.decision,
        isHardLimited: false,
      });
      // isHardLimited=false guarantees action='continue', but TS can't narrow the union.
      if (outcome.action !== 'continue') {
        throw new Error('Unexpected: forced pre-scout billing outcome was skip_tick despite isHardLimited=false');
      }
      resolvedScoutDecision = outcome.decision;
    } else {
      scoutTickCount++;
      // Scout tools: auto-derived from registry — all tools with 'read-*' categories
      const readOnlyScoutTools = toolRegistry.getReadOnlyToolNames()
        .filter((tool) => allowedTools().has(tool)); // Only visible tools
      const readOnlyScoutDefinitions: LlmToolDefinition[] = toolRegistry.getDefinitions(readOnlyScoutTools).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));

      const scoutSystemPrompt = buildScoutSystemPrompt({
        agentId: AGENT_ID!,
        name: runtimeState.runtimeDescriptor.name,
        goal: runtimeState.runtimeDescriptor.goal,
        readOnlyTools: readOnlyScoutTools,
        timing: promptTiming,
        workspaceRoot: runtimeState.context.workspaceRoot ?? undefined,
        venueLines: buildVenueLines(runtimeState),
        hasTradingCapability: tradingTickWorkPlan.hasTradingCapability,
      });
      redis.set(scoutSystemPromptKey, scoutSystemPrompt, 'EX', 3600).catch((err: unknown) => {
        logger.warn({ err }, 'Failed to persist scout system prompt to Redis');
      });
      redis.set(scoutUserContextPromptKey, userContext, 'EX', 3600).catch((err: unknown) => {
        logger.warn({ err }, 'Failed to persist scout user-context to Redis');
      });

      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.LLM_DISPATCH, {
        tickId,
        phase: 'scout',
        model: lightModel,
        maxTurns: scoutLoopConfig.maxTurns,
      });

      scoutReasoning = resolveRunReasoning(
        sharedRunClassification,
        agentConfig.resolvedRuntimePolicy?.scoutReasoning ?? AGENT_STYLE_RUNTIME_DEFAULTS.balanced.scoutReasoning,
        agentConfig.resolvedRuntimePolicy?.adaptScoutReasoning !== false,
      );
      // What the provider was last sent, which differs from the level after a provider fallback (D23).
      let scoutReasoningSent: string | undefined;
      const scoutBudget = resolveCallOutputBudget('scout', lightModel, scoutLoopConfig.maxTokens, scoutReasoning.level);
      const scoutLoopResult = await runStructuredToolLoop({
        providerConfig: {
          provider: provider,
          model: lightModel,
          maxTokens: scoutBudget.maxTokens,
          timeoutMs: scoutBudget.timeoutMs,
          baseUrl: resolvedBaseUrl,
          providersBaseUrlMap,
          thinking: agentRuntimePolicy.llm.thinking,
          openRouterProviderControls: OPENROUTER_PROVIDER_CONTROLS,
        },
        requestBase: {
          maxTokens: scoutBudget.maxTokens,
          temperature: scoutLoopConfig.temperature,
          reasoning: resolveReasoningParams(
            scoutReasoning.level,
            lightModel,
            agentRuntimePolicy.llm.thinking,
          ),
        },
        maxTurns: scoutLoopConfig.maxTurns,
        lengthRecovery: buildLengthRecovery('scout', scoutReasoning.level),
        toolResultFullRetentionTurns: runtimeState.runtimeDescriptor.budgets.toolResultFullRetentionTurns,
        toolResultMaxStaleChars: runtimeState.runtimeDescriptor.budgets.toolResultMaxStaleChars,
        describeCutResult,
        initialMessages: [
          { role: 'system', content: scoutSystemPrompt },
          { role: 'user', content: userContext },
        ],
        tools: readOnlyScoutDefinitions,
        retryPolicy: agentRuntimePolicy.llm.retry,
        executeTool: async (toolCall) => {
          const allowedReadOnlyTool = readOnlyScoutTools.includes(toolCall.name);

          if (!allowedReadOnlyTool) {
            logger.warn({ tool: toolCall.name, phase: 'scout' }, 'Scout attempted write or unavailable tool — rejecting');
            const rejectedToolCorrelationId = crypto.randomUUID();
            emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.TOOL_CALL, {
              tickId: currentTickId,
              phase: 'scout',
              toolName: toolCall.name,
              correlationId: rejectedToolCorrelationId,
              args: sanitiseToolArgs(toolCall.args as Record<string, unknown>),
            });
            emitToolResultEvent({
              phase: 'scout',
              toolName: toolCall.name,
              status: 'error',
              correlationId: rejectedToolCorrelationId,
              summary: `tool rejected: ${toolCall.name}`,
            });
            return JSON.stringify({ ok: false, error: `tool rejected: ${toolCall.name}`, retryable: false, fault: false });
          }

          try {
            return await executeTool({ tool: toolCall.name, args: toolCall.args }, 'scout');
          } catch (err) {
            logger.warn({ err, tool: toolCall.name, phase: 'scout' }, 'Scout tool execution threw unexpectedly');
            return JSON.stringify({ ok: false, error: 'tool_failed', note: 'Tool timed out or failed. Skip or retry later.' });
          }
        },
        onAssistantTurn: ({ result, turnIndex }) => {
          scoutReasoningSent = result.data.reasoningSent;
          recordSessionCost(runtimeState, {
            tokensUsed: result.data.tokensUsed,
            thinkingTokens: result.data.thinkingTokens,
            costUsd: estimateLlmCostUsd(lightModel, result.data.tokensUsed),
          });
          usageBillingService?.recordLlmUsage({
            provider: result.data.provider,
            model: result.data.model,
            responseId: result.data.responseId,
            inputTokens: result.data.inputTokens,
            outputTokens: result.data.outputTokens,
            thinkingTokens: result.data.thinkingTokens,
            cachedInputTokens: result.data.cachedInputTokens,
            tokensUsed: result.data.tokensUsed,
            phase: 'scout',
            turnIndex,
          });
        },
        onRetry: ({ attempt, delayMs, classification }) => {
          logger.warn({ phase: 'scout', attempt, delayMs, reasonCode: classification.reasonCode, message: classification.message }, 'Retrying scout tool turn after backoff');
        },
        // Surfaces the previously-silent stale-result truncation (bug 002) and
        // gives per-tick visibility into context pressure (lesson #9).
        onToolResultTruncated: ({ turnIndex, toolName, toolCallId, originalChars, retainedChars, ageTurns }) => {
          logger.info({ phase: 'scout', turnIndex, toolName, toolCallId, originalChars, retainedChars, ageTurns }, 'Truncated stale tool result');
        },
        onFailedAttempt: ({ turnIndex, attempt, classification }) => {
          if (classification.reasonCode === 'llm.timeout' || classification.reasonCode === 'llm.server_error') {
            usageBillingService?.recordFailedLlmCall({
              provider,
              model: lightModel,
              maxTokens: scoutBudget.maxTokens,
              phase: 'scout',
              turnIndex,
              attemptIndex: attempt,
            });
          }
        },
        onBeforeTurn: ({ turnsRemaining }) => {
          if (turnsRemaining === 1) {
            return {
              message: 'This is your final tool call round — respond with JSON only, with disposition "hold" or "escalate" and a short reason. Do not request any more tools.',
              toolChoice: 'none',
            };
          }
          if (turnsRemaining === 2) {
            return 'You have 2 tool call rounds left. Consolidate your remaining calls now.';
          }
          return undefined;
        },
      });

      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.LLM_COMPLETED, {
        tickId,
        phase: 'scout',
        model: lightModel,
        turnsUsed: scoutLoopResult.ok ? scoutLoopResult.turnsUsed : 0,
        finishReason: !scoutLoopResult.ok ? 'error' : scoutLoopResult.terminatedByLimit ? 'turn_limit' : 'stop',
        ...toReasoningEventFields(scoutReasoning, scoutReasoningSent),
        errorMessage: !scoutLoopResult.ok ? scoutLoopResult.error.message : undefined,
      });

      if (!scoutLoopResult.ok) {
        const scoutFailure = classifyRuntimeError('llm', scoutLoopResult.error);
        if (scoutFailure.mode === 'fatal') {
          redis.del(judgeUserContextPromptKey).catch((err: unknown) => {
            logger.warn({ err }, 'Failed to clear stale judge prompt surfaces from Redis after fatal scout failure');
          });
          await handleRuntimeFailure('llm', scoutLoopResult.error);
          return;
        }
        logger.warn({ error: scoutLoopResult.error }, 'Scout tool loop failed — falling back to judge');
      }

      if (scoutLoopResult.ok && scoutLoopResult.terminatedByLimit) {
        logger.warn({ phase: 'scout' }, 'Scout tool loop reached its turn limit');
      }

      resolvedScoutDecision = !scoutLoopResult.ok || scoutLoopResult.terminatedByLimit
        ? { disposition: 'escalate', reason: 'scout_tool_loop_limit' }
        : parseScoutDecision(scoutLoopResult.assistantResponse);
    }

    // Only mark protective triggered watches as notified when they actually
    // caused a surviving escalation to judge. Hard-limit skips must not suppress
    // future escalation once billing constraints clear.
    // Non-protective watches (e.g. informational) do not belong in the dedup set
    // because they are not used for nag-loop prevention.
    // triggeredProtectiveWatchIds already computed above (right after triggeredWatchIds).
    if (
      preScoutResolution.source === 'forced_open_positions'
      && preScoutResolution.decision?.reason === 'watch_triggered'
      && resolvedScoutDecision.disposition === 'escalate'
      && resolvedScoutDecision.reason === 'watch_triggered'
      && triggeredProtectiveWatchIds.length > 0
    ) {
      try {
        await redis.sadd(notifiedWatchesKey, ...triggeredProtectiveWatchIds);
        await redis.expire(notifiedWatchesKey, 86400); // 24 h
      } catch (err) {
        logger.warn({ err, watchIds: triggeredProtectiveWatchIds }, 'Failed to update notified watch set after watch-triggered escalation');
      }
    }

    if (resolvedScoutDecision.disposition === 'hold') {
      const maxHoldMs = agentRuntimePolicy.llm.scout.maxHoldDurationMs;
      if (maxHoldMs != null && lastEscalationTimestamp > 0 && (Date.now() - lastEscalationTimestamp) >= maxHoldMs) {
        resolvedScoutDecision = { disposition: 'escalate', reason: 'max_hold_duration_exceeded' };
        logger.info({ maxHoldMs, msSinceLastEscalation: Date.now() - lastEscalationTimestamp }, 'Overriding scout hold — max hold duration exceeded');
      } else {
        redis.del(judgeUserContextPromptKey).catch((err: unknown) => {
          logger.warn({ err }, 'Failed to clear skipped judge prompt surfaces from Redis');
        });
        const escalationRate = scoutTickCount > 0 ? scoutEscalationCount / scoutTickCount : 0;
        logger.info({
          metric: 'agent.escalation_rate',
          escalationRate,
          reason: resolvedScoutDecision.reason,
          ...(scoutReasoning ? toReasoningEventFields(scoutReasoning) : {}),
        }, 'Scout held the tick');
        emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.SCOUT_HELD, {
          tickId,
          reason: resolvedScoutDecision.reason ?? 'unspecified',
        });
        handleTickSuccess();
        await sendHeartbeat('ready');
        return;
      }
    }

    if (preScoutResolution.source === 'scout') {
      scoutEscalationCount++;
      const escalationRate = scoutTickCount > 0 ? scoutEscalationCount / scoutTickCount : 0;
      logger.info({
        metric: 'agent.escalation_rate',
        escalationRate,
        reason: resolvedScoutDecision.reason,
        ...(scoutReasoning ? toReasoningEventFields(scoutReasoning) : {}),
      }, 'Scout escalated to judge');
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.SCOUT_ESCALATED, {
        tickId,
        reason: resolvedScoutDecision.reason ?? 'unspecified',
      });
    } else {
      logger.info({ reason: resolvedScoutDecision.reason, source: preScoutResolution.source }, 'Escalated to judge before scout dispatch');
      emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.SCOUT_ESCALATED, {
        tickId,
        reason: resolvedScoutDecision.reason ?? 'unspecified',
      });
    }
    userContext = `${fullUserContext}\n\nEscalation reason: ${resolvedScoutDecision.reason ?? 'unspecified'}`;
    redis.set(judgeUserContextPromptKey, userContext, 'EX', 3600).catch((err: unknown) => {
      logger.warn({ err }, 'Failed to persist judge user-context to Redis');
    });

    addToHistory('user', userContext);
    const recentHistory = conversationHistory.slice(
      -(agentRuntimePolicy.promptStyle === 'enriched'
        ? agentRuntimePolicy.promptEnrichment.judgeHistory.tickMaxDisplayed
        : 10),
    );
    const judgeToolDefinitions: LlmToolDefinition[] = toolRegistry.getDefinitions([...allowedTools()]).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }> = [
      { role: 'system', content: systemPrompt },
      ...recentHistory,
    ];

    const judgeRunClassification = resolveJudgeRunClassification(sharedRunClassification, costProfile.defaultThinking === 'deep');
    const judgeReasoning = resolveRunReasoning(
      judgeRunClassification,
      agentConfig.resolvedRuntimePolicy?.judgeReasoning ?? AGENT_STYLE_RUNTIME_DEFAULTS.balanced.judgeReasoning,
      agentConfig.resolvedRuntimePolicy?.adaptJudgeReasoning !== false,
    );
    previousRegimePass = skipDecision.regime?.pass ?? previousRegimePass;
    const judgeBudget = resolveCallOutputBudget('judge', costProfile.heavyModel, judgeMaxTokens, judgeReasoning.level);
    logger.info({
      phase: 'judge',
      ...toReasoningEventFields(judgeReasoning),
    }, 'Resolved tick thinking level');

    emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.LLM_DISPATCH, {
      tickId,
      phase: 'judge',
      model: costProfile.heavyModel,
      maxTurns: judgeLoopConfig.maxTurns,
    });

    let judgeSentReply = false;
    // The DECISION entry this tick pushed, kept so a plain-text reply delivered afterwards can take it back out.
    const judgeDecision: { event: ActivityTimelineEvent | null } = { event: null };
    // Advances the answered-up-to marker after a successful reply. Monotonic: never regresses.
    const advanceAnsweredMarker = (): void => {
      if (!conversationWindowEnabled()) return;
      // The target is the newest USER-message timestamp in the window. With none
      // visible there is nothing to advance to, so the marker stays where it is.
      const nextMarker = computeAdvancedAnsweredMarker(runtimeState);
      if (nextMarker === null) return;
      runtimeState.metrics.answeredUpToTs = nextMarker;
      // Persist asynchronously; a write failure must not fail the tick —
      // the in-memory value already advanced (worst case: duplicate reply
      // after a restart before the write lands, per the plan's risk note).
      void redis
        .set(`agent:conversation:answered_at:${AGENT_ID}`, String(nextMarker))
        .catch((err: unknown) => {
          logger.warn({ err }, 'Failed to persist conversation answered marker');
        });
    };
    let judgeToolCallsUsed = 0;
    // Set by a successful finish_run call. Its status says why the agent stopped; it is NOT the replied/no_reply
    // outcome of the tick, which depends only on whether a message was sent (activeTick.replied).
    let judgeFinishRun: FinishRunRecord | undefined;
    let judgeNudgesSent = 0;
    let judgeLengthRecoveries = 0;
    // What the provider was last sent, which differs from the level after a provider fallback (D23).
    let judgeReasoningSent: string | undefined;
    const judgeToolFailures = new UnresolvedToolFailureTracker();
    // Text of the latest turn that called finish_run; stored after the loop if that turn ended the run.
    let judgeFinishTurnText: string | undefined;
    // Stores a closing reply (no tool calls, not nudged) in history, the judge response history and the timeline.
    const persistJudgeFinalText = (assistantResponse: string): void => {
      addToHistory('assistant', assistantResponse);
      // ── Prompt enrichment: judge response history ────────────────────
      if (agentRuntimePolicy.promptStyle === 'enriched') {
        judgeResponseHistory.push(assistantResponse);
        const tickMax = agentRuntimePolicy.promptEnrichment.judgeHistory.tickMaxDisplayed;
        while (judgeResponseHistory.length > tickMax) {
          judgeResponseHistory.shift();
        }
        // ── Activity timeline: capture judge decisions ─────────────────
        // A tick that already sent the user a message has said it in the Conversation section; its closing text
        // would repeat that message, cut short.
        if (agentRuntimePolicy.promptEnrichment.activityTimeline.enabled && !judgeSentReply) {
          const maxEvents = agentRuntimePolicy.promptEnrichment.activityTimeline.maxEvents;
          // Truncate to a brief summary — first 200 chars
          const summary = assistantResponse.length > 200
            ? assistantResponse.slice(0, 200) + '…'
            : assistantResponse;
          judgeDecision.event = { kind: 'DECISION', text: summary, timestamp: Date.now() };
          runtimeState.metrics.activityTimeline.push(judgeDecision.event);
          while (runtimeState.metrics.activityTimeline.length > maxEvents) {
            runtimeState.metrics.activityTimeline.shift();
          }
        }
      }
    };
    // The judge is a new conversation: a skill the scout read is not in its history, so read_skill must return it in full.
    skillReads.startConversation();
    const judgeLoopResult = await runStructuredToolLoop({
      providerConfig: {
        provider: provider,
        model: costProfile.heavyModel,
        maxTokens: judgeBudget.maxTokens,
        timeoutMs: judgeBudget.timeoutMs,
        baseUrl: resolvedBaseUrl,
        providersBaseUrlMap,
        thinking: agentRuntimePolicy.llm.thinking,
        openRouterProviderControls: OPENROUTER_PROVIDER_CONTROLS,
      },
      requestBase: {
        maxTokens: judgeBudget.maxTokens,
        temperature: judgeLoopConfig.temperature,
        reasoning: resolveReasoningParams(
          judgeReasoning.level,
          costProfile.heavyModel,
          agentRuntimePolicy.llm.thinking,
        ),
      },
      maxTurns: judgeLoopConfig.maxTurns,
      lengthRecovery: buildLengthRecovery('judge', judgeReasoning.level, () => {
        judgeLengthRecoveries += 1;
      }),
      // Fresh clock for this run: the system prompt's time is fixed at tick start. Sent for the request only.
      getTurnContext: ({ turnIndex }) => {
        const { enabled, minTurnsBeforeShown } = agentRuntimePolicy.runStatusHint;
        if (!enabled || turnIndex < minTurnsBeforeShown) return undefined;
        const runStatusLine = formatRunStatusHint({ nowMs: Date.now(), runStartedAtMs: tickStartedAtMs });
        // Same level as 'LLM response received': the agent logger has no LOG_LEVEL support, so debug would never print.
        // The line holds only the time and elapsed run time, nothing from the user or the conversation.
        logger.info({ tickId, turnIndex, runStatusLine }, 'Run status line sent to model');
        return runStatusLine;
      },
      toolResultFullRetentionTurns: runtimeState.runtimeDescriptor.budgets.toolResultFullRetentionTurns,
      toolResultMaxStaleChars: runtimeState.runtimeDescriptor.budgets.toolResultMaxStaleChars,
      describeCutResult,
      initialMessages: messages,
      tools: judgeToolDefinitions,
      getTools: () => toolRegistry.getDefinitions([...allowedTools()]).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
      retryPolicy: agentRuntimePolicy.llm.retry,
      executeTool: async (toolCall) => executeTool({ tool: toolCall.name, args: toolCall.args }),
      // Opt-in is the tool being visible now (decided by the agent's skills), checked when the model stops.
      onNoToolCalls: ({ turnIndex, nudgesUsed }) => {
        const nudge = decideContinuationNudge({
          toolVisible: allowedTools().has('finish_run'),
          finishRunCalled: judgeFinishRun !== undefined,
          nudgesUsed,
          maxNudges: agentRuntimePolicy.continuationGuard.maxNudges,
          turnIndex,
          maxTurns: judgeLoopConfig.maxTurns,
        });
        if (nudge === undefined) return undefined;
        judgeNudgesSent += 1;
        return { nudge };
      },
      shouldStopAfterToolResults: () => judgeFinishRun !== undefined,
      onAssistantTurn: ({ result, assistantResponse, toolCalls, turnIndex, continues }) => {
        judgeReasoningSent = result.data.reasoningSent;
        recordSessionCost(runtimeState, {
          tokensUsed: result.data.tokensUsed,
          thinkingTokens: result.data.thinkingTokens,
          costUsd: estimateLlmCostUsd(costProfile.heavyModel, result.data.tokensUsed),
        });
        usageBillingService?.recordLlmUsage({
          provider: result.data.provider,
          model: result.data.model,
          responseId: result.data.responseId,
          inputTokens: result.data.inputTokens,
          outputTokens: result.data.outputTokens,
          thinkingTokens: result.data.thinkingTokens,
          cachedInputTokens: result.data.cachedInputTokens,
          tokensUsed: result.data.tokensUsed,
          phase: 'judge',
          turnIndex,
        });
        logger.info({ tokensUsed: result.data.tokensUsed, thinkingTokens: result.data.thinkingTokens ?? 0, latencyMs: result.data.latencyMs, toolCalls: toolCalls.length }, 'LLM response received');
        logger.debug({ response: assistantResponse.slice(0, 500) }, 'LLM response preview');
        // A reply with no tool call and no visible text ends the run without a status and is never nudged.
        // Say why it was empty (finish reason, tokens spent, text removed as thinking) so it can be diagnosed.
        if (toolCalls.length === 0 && assistantResponse.trim() === '') {
          logger.warn({
            turnIndex,
            finishReason: result.data.finishReason,
            outputTokens: result.data.outputTokens,
            thinkingTokens: result.data.thinkingTokens ?? 0,
            contentCharsBeforeStrip: result.data.contentCharsBeforeStrip,
            latencyMs: result.data.latencyMs,
            finishRunCalled: judgeFinishRun !== undefined,
            // True when a cut-off recovery retry follows, so this reply does not end the run.
            continues,
          }, 'Judge model returned an empty reply with no tool call');
        }
        // A nudged turn is not the end of the run, so its reply must not reach history or the timeline.
        const finalText = decideFinalTextPersistence({
          continues,
          toolCallNames: toolCalls.map((call) => call.name),
          assistantResponse,
        });
        if (finalText?.when === 'now') {
          persistJudgeFinalText(finalText.text);
        }
        // Reset on every finish_run turn (not only text-bearing ones) so a retried bare call drops the earlier text.
        if (toolCalls.some((call) => call.name === 'finish_run')) {
          judgeFinishTurnText = finalText?.when === 'if_terminal' ? finalText.text : undefined;
        }
      },
      onToolResult: async ({ toolCall, toolResult }) => {
        judgeToolCallsUsed += 1;
        judgeToolFailures.record(toolCall.name, toolCall.args, toolResult);
        if (toolResult) {
          if (toolCall.name === 'finish_run' && judgeFinishRun === undefined) {
            judgeFinishRun = recordFinishRun(toolResult, toolCall.args);
          }
          addToHistory('user', toolResult, { truncateToToolBudget: true });
          if (toolResultIndicatesFailure(toolResult)) {
            recordToolFailure(toolCall.name);
          } else {
            recordToolSuccess(toolCall.name);
            if (toolCall.name === CREATE_CHILD_AGENT_TOOL_NAME) {
              // A new child changes the allowance; re-expose the creator tools for the next turn of this tick.
              await refreshAgentPlatformToolExposure();
            }
          }
          // ── Activity timeline: capture memory writes ────────────────────
          if (
            agentRuntimePolicy.promptStyle === 'enriched'
            && agentRuntimePolicy.promptEnrichment.activityTimeline.enabled
            && (toolCall.name === 'set_memory' || toolCall.name === 'delete_memory')
            && !toolResultIndicatesFailure(toolResult)
          ) {
            const maxEvents = agentRuntimePolicy.promptEnrichment.activityTimeline.maxEvents;
            const key = typeof toolCall.args['key'] === 'string' ? toolCall.args['key'] : 'unknown';
            runtimeState.metrics.activityTimeline = pushMemoryTimelineEvent(runtimeState.metrics.activityTimeline, {
              kind: 'MEMORY',
              action: toolCall.name === 'delete_memory' ? 'delete' : 'set',
              key,
              timestamp: Date.now(),
            });
            while (runtimeState.metrics.activityTimeline.length > maxEvents) {
              runtimeState.metrics.activityTimeline.shift();
            }
          }
          if (toolCall.name === 'send_message' && !toolResultIndicatesFailure(toolResult)) {
            judgeSentReply = true;
            if (activeTick) activeTick.replied = true;
            // The agent's own message joins the Conversation window; the result carries its short ref.
            const sentRef = sentMessageRefFromToolResult(toolResult);
            if (sentRef && typeof toolCall.args['body'] === 'string') {
              pushAgentConversationEntry(sentRef, toolCall.args['body']);
            }
            // Conversation state: a successful send_message marks all user messages up to
            // this tick as answered (coarse single-marker; see plan "Conversation state").
            advanceAnsweredMarker();
          }
        }
      },
      onRetry: ({ attempt, delayMs, classification }) => {
        logger.warn({ phase: 'judge', attempt, delayMs, reasonCode: classification.reasonCode, message: classification.message }, 'Retrying judge LLM call after backoff');
      },
      // Surfaces the previously-silent stale-result truncation (bug 002) and
      // gives per-tick visibility into context pressure (lesson #9).
      onToolResultTruncated: ({ turnIndex, toolName, toolCallId, originalChars, retainedChars, ageTurns }) => {
        logger.info({ phase: 'judge', turnIndex, toolName, toolCallId, originalChars, retainedChars, ageTurns }, 'Truncated stale tool result');
      },
      onFailedAttempt: ({ turnIndex, attempt, classification }) => {
        if (classification.reasonCode === 'llm.timeout' || classification.reasonCode === 'llm.server_error') {
          usageBillingService?.recordFailedLlmCall({
            provider,
            model: costProfile.heavyModel,
            maxTokens: judgeBudget.maxTokens,
            phase: 'judge',
            turnIndex,
            attemptIndex: attempt,
          });
        }
      },
    });

    // A run ended by finish_run has no closing no-tool turn, so store its final text the way that turn would be.
    // Only the finish_run turn's own text counts, never an earlier (nudged) turn's text from the loop's fallback.
    if (judgeLoopResult.ok && judgeLoopResult.endedBy === 'terminal_tool' && judgeFinishTurnText !== undefined) {
      persistJudgeFinalText(judgeFinishTurnText);
    }

    // Deliver the judge's plain-text reply when it never called send_message. No extra LLM call.
    if (judgeLoopResult.ok && hasPendingUserMessage && !judgeSentReply && !judgeLoopResult.terminatedByLimit) {
      const delivery = resolveReplyDelivery(judgeLoopResult.assistantResponse);
      if (delivery.unclosedTag) {
        logger.warn({ agentId: AGENT_ID, tickId }, 'Judge response has an unclosed <reply> tag; ignored');
      }
      let deliveredCount = 0;
      for (const body of delivery.bodies) {
        try {
          const messageId = crypto.randomUUID();
          await publishToInbound(AGENT_MESSAGE_TYPES.SEND_MESSAGE, { body, messageId });
          pushAgentConversationEntry(messageId, body);
          deliveredCount += 1;
        } catch (err: unknown) {
          logger.warn({ err, agentId: AGENT_ID, tickId }, 'Failed to deliver fallback reply');
        }
      }
      if (deliveredCount > 0) {
        judgeSentReply = true;
        if (activeTick) activeTick.replied = true;
        // The reply is now in the Conversation section; its DECISION entry would repeat it.
        if (judgeDecision.event) {
          const delivered = judgeDecision.event;
          runtimeState.metrics.activityTimeline = runtimeState.metrics.activityTimeline.filter((event) => event !== delivered);
        }
        advanceAnsweredMarker();
        logger.info({
          agentId: AGENT_ID,
          sessionId: SESSION_ID,
          tickId,
          deliveredVia: delivery.mode,
          replyCount: deliveredCount,
        }, 'Delivered plain-text judge response as fallback reply');
      }
    }

    emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.LLM_COMPLETED, {
      tickId,
      phase: 'judge',
      model: costProfile.heavyModel,
      turnsUsed: judgeLoopResult.ok ? judgeLoopResult.turnsUsed : 0,
      elapsedMs: Date.now() - tickStartedAtMs,
      toolCallsUsed: judgeToolCallsUsed,
      finishReason: !judgeLoopResult.ok ? 'error' : judgeLoopResult.terminatedByLimit ? 'turn_limit' : (hasPendingUserMessage && !judgeSentReply) ? 'stop_without_reply' : 'stop',
      ...buildContinuationCompletionFields({
        toolVisible: allowedTools().has('finish_run'),
        nudgesUsed: judgeNudgesSent,
        finishRun: judgeFinishRun,
        lengthRecoveries: judgeLengthRecoveries,
      }),
      ...judgeToolFailures.summary(),
      ...toReasoningEventFields(judgeReasoning, judgeReasoningSent),
      errorMessage: !judgeLoopResult.ok ? judgeLoopResult.error.message : undefined,
    });

    if (judgeLoopResult.ok && hasPendingUserMessage && !judgeSentReply) {
      // Plain-text output is not delivered; log it so the gap stays visible.
      logger.warn({
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        tickId,
        finishReason: 'stop_without_reply',
        responseLength: judgeLoopResult.assistantResponse.length,
        responsePreview: judgeLoopResult.assistantResponse.slice(0, 200),
      }, 'User message received but no send_message reply was made');
    }

    if (!judgeLoopResult.ok) {
      await handleRuntimeFailure('llm', judgeLoopResult.error);
      return;
    }

    if (judgeLoopResult.terminatedByLimit) {
      logger.warn({ phase: 'judge' }, 'Judge tool loop reached its turn limit');
      await sendHeartbeat('degraded', 'llm.tool_loop_limit');
      return;
    }

    // Only persist context hash after judge ran — prevents context_unchanged gate
    // from locking the agent when the scout held and no work was done.
    // maxHoldDurationMs is checked at gate-evaluation time in runTick()
    // (holdDurationExceeded), not by accelerating the next-tick schedule.
    lastEscalationTimestamp = Date.now();
    previousContextHash = tickContextHash;

    handleTickSuccess();
    await sendHeartbeat('ready');
  } catch (err: unknown) {
    if (err instanceof TickGateUnexpectedError) {
      throw err.cause instanceof Error ? err.cause : new Error(String(err.cause));
    }
    // Safety-net catch for the remaining tick phases: message ingestion, context building,
    // prompt assembly, tool execution, and transport. Tick-gate and venue-intelligence
    // failures are handled by their own inner catches above and do not reach here.
    const source =
      err instanceof Error && /redis|xreadgroup|xadd|connection is closed|econn/i.test(err.message)
        ? 'redis'
        : 'tool';
    await handleRuntimeFailure(source, err);
  }
}

/**
 * Resolve backend-approved tool visibility over MCP discovery (Phase 4 T8) and
 * swap the result into the live runtime descriptor. Replaces the removed
 * descriptor-file visibility. Safe to call at start, on hot-reload, and at tick
 * start (docs/features/2026/10/05/001-backend-tool-discovery-retry). Never
 * throws — a discovery failure hides the approved tools and logs a warning.
 * Records the outcome into `backendDiscoveryRetry` so a `backend_unreachable`
 * result schedules a tick-start retry instead of leaving tools hidden all
 * session.
 */
interface BackendResolution {
  skills: SkillDefinition[];
  outcomes: BackendSkillOutcome[];
}

async function resolveBackendApprovedSkills(resolvedSkills: readonly SkillDefinition[]): Promise<BackendResolution> {
  try {
    const result = await buildBackendToolVisibility({
      rawConfigJson: EXTERNAL_BACKEND_CONFIG_RAW,
      resolvedSkills,
      registryToolNames,
      logger,
    });
    const hadUnreachableBackend = result.outcomes.some((outcome) => outcome.outcome === 'backend_unreachable');
    backendDiscoveryRetry.recordOutcome(hadUnreachableBackend, Date.now());
    return { skills: result.resolvedSkills, outcomes: result.outcomes };
  } catch (err) {
    logger.warn({ err }, 'Backend tool visibility resolution failed — leaving skills unchanged');
    backendDiscoveryRetry.recordOutcome(true, Date.now());
    return { skills: [...resolvedSkills], outcomes: [] };
  }
}

/**
 * Replace the per-session tool report with the latest discovery outcomes, so
 * read_skill can tell the agent which tools it can call. Warns when an approved
 * skill's tools are not all visible after discovery.
 */
function recordBackendToolReport(outcomes: readonly BackendSkillOutcome[]): void {
  const { reports, notVisible } = summarizeBackendToolVisibility(outcomes);
  runtimeState.externalSkills.toolReport = reports;
  if (notVisible.length > 0) {
    logger.warn({ notVisible }, 'Approved external skill tools are not all visible after discovery');
  }
}

async function main(): Promise<void> {
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  logger.info(
    {
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      provider: provider,
      lightModel: lightModel,
      heavyModel: heavyModel,
      skillIds: runtimeDescriptor.resolvedSkills.map((skill) => skill.id).filter((id) => id !== 'base'),
    },
    'Agent runtime starting',
  );
  runtimeState.sessionStartMs = Date.now();

  await redis.ping();
  logger.info('Redis connected');
  await wakeRedis.ping();
  logger.info('Wake-signal Redis connected');

  // Crash handlers need checked (non-null) copies of these identifiers.
  // Passing them explicitly avoids ! non-null assertions in the crash path.
  const checkedAgentId = AGENT_ID!;
  const checkedSessionId = SESSION_ID!;
  armCrashHandlers(checkedAgentId, checkedSessionId);

  // A software update starts this runtime while the agent is paused. Wait for the resume before any shared
  // side effect below (scanner flag, stream claims, wake polling, first tick). A normal start is not paused
  // and passes straight through. shutdown() exits the process, so a stop during the wait ends start-up here.
  const startupGate = await waitWhileAgentPaused({
    readStatus: agentRepo ? () => agentRepo.getAgentStatus(checkedAgentId) : null,
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    beat: () => sendHeartbeat('starting'),
    isStopping: () => shuttingDown,
    pollIntervalMs: Math.min(HEARTBEAT_INTERVAL_MS, PAUSE_STATUS_POLL_MS),
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    onWaiting: () => logger.info({ agentId: checkedAgentId, sessionId: checkedSessionId }, 'Agent is paused — runtime start-up is waiting for resume'),
    onReleased: () => logger.info({ agentId: checkedAgentId, sessionId: checkedSessionId }, 'Agent resumed — continuing runtime start-up'),
    onReadError: (err) => logger.warn({ err }, 'Failed to read agent status at start-up — still waiting'),
  });
  if (startupGate === 'stopping') return;
  runtimeState.sessionStartMs = Date.now();

  // 004: Publish scanner_gated flag so the market monitor can adjust wake
  // delivery for this agent. Expires after 24h as a safety net in case the
  // shutdown path fails to clean up (the agent container has a wall-clock limit).
  if (IS_SCANNER_GATED) {
    // Set before the write: a SIGTERM while the SET is in flight must still release the flag.
    scannerFlagPublished = true;
    await redis.set(scannerGatedKey(AGENT_ID!), '1', 'EX', 86400);
    logger.info('Agent is scanner-gated — published flag to Redis');
  }

  await claimStalePendingEntries();
  await ensureWakeSignalConsumerGroup();
  startWakeSignalPolling();

  sandboxEnforcer.registerSession(SESSION_ID!);

  await sendHeartbeat('starting');

  // Phase 4 T5: install every assigned external skills.sh skill into the
  // workspace, refreshing name/description from frontmatter and recording
  // per-session availability for progressive disclosure (T7). Never throws into
  // agent start — a failed install leaves the skill listed-but-unavailable.
  try {
    const externalSkillsToInstall: InstallableExternalSkill[] = runtimeState.runtimeDescriptor.resolvedSkills
      .filter((s): s is typeof s & { sourceRef: string } => typeof s.sourceRef === 'string')
      .map((s) => ({ id: s.id, name: s.name, description: s.description, sourceRef: s.sourceRef }));
    if (externalSkillsToInstall.length > 0) {
      const availability = await installExternalSkillsAtStart({
        externalSkills: externalSkillsToInstall,
        workspaceRoot: workspacePaths.root,
        installer: npxSkillsCliInstaller,
        db: db ?? undefined,
      });
      runtimeState.externalSkills.availability = availability;
      logger.info(
        { installed: [...availability.values()].filter((s) => s.available).length, total: availability.size },
        'External skills installed at agent start',
      );

      // Skill requirements (plan 001): add the platform skills the installed skills ask for in `metadata.requires`.
      // This runs before tool visibility is baselined below, so the added skills' tools are visible from tick 1.
      if (db && agentRepo) {
        await applySkillRequirementsAtStart({
          agentId: checkedAgentId,
          config: agentRuntimePolicy.skillRequirements,
          workspaceRoot: workspacePaths.root,
          skills: externalSkillsToInstall
            .filter((skill) => availability.get(skill.sourceRef)?.available === true)
            .map((skill) => ({ skillId: skill.id, ref: skill.sourceRef })),
          db,
          channel: {
            publishToInbound,
            blpop: (key, timeoutSeconds) => redis.blpop(key, timeoutSeconds) as Promise<[string, string] | null>,
          },
          getCapabilityDescriptor: () => agentRepo.getRuntimeCapabilityDescriptor(checkedAgentId),
          // A new descriptor object: the tool visibility controller re-baselines on a changed reference (bug 2026-10-05/004).
          applyCapabilityDescriptor: (capability) => {
            runtimeState.runtimeDescriptor = {
              ...runtimeState.runtimeDescriptor,
              resolvedSkills: capability.resolvedSkills,
              focus: capability.focus,
              grantedConnectionsByFamily: capability.grantedConnectionsByFamily,
              readinessByFamily: capability.readinessByFamily,
              defaultConnectionByFamily: capability.defaultConnectionByFamily,
            };
          },
          setRequirementLines: (ref, lines) => runtimeState.externalSkills.requirementLines.set(ref, lines),
          heartbeat: { beat: () => sendHeartbeat('starting'), intervalMs: HEARTBEAT_INTERVAL_MS },
        });
      }
    }
  } catch (err) {
    logger.warn({ err }, 'External skill install loop failed — continuing without external skill bodies');
  }

  // Phase 4 T8: resolve backend-approved tool visibility over MCP tools/list
  // (after install, so an approved skill's tools reflect the installed ref) and
  // swap the result into the live runtime descriptor before the first tick.
  const startupDiscovery = await resolveBackendApprovedSkills(runtimeState.runtimeDescriptor.resolvedSkills);
  runtimeState.runtimeDescriptor.resolvedSkills = startupDiscovery.skills;
  recordBackendToolReport(startupDiscovery.outcomes);
  // Re-baseline tool visibility on the discovered tools. Without this the
  // per-tick applyToolVisibility() resets each skill's requiredTools from the
  // pre-discovery baseline (an external skill's DB revision has none), hiding
  // every backend tool from tick 1 on.
  toolVisibility.snapshotToolBaselines();
  applyToolVisibility();

  await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  await sendHeartbeat('ready');

  heartbeatTimer = setInterval(() => {
    if (sandboxEnforcer.isExpired(SESSION_ID!)) {
      logger.warn({ sessionId: SESSION_ID }, 'Session wall-clock limit exceeded — shutting down');
      void shutdown('wall_clock_expired');
      return;
    }
    usageBillingService?.flushRuntimeWindow();
    void sendHeartbeat('ready').catch((err: unknown) => logger.warn({ err }, 'Heartbeat error'));
  }, HEARTBEAT_INTERVAL_MS);

  tickInFlight = true;
  try {
    await settleTick(outboundInbox, runTick);
  } finally {
    tickInFlight = false;
    scheduleNextTick(effectiveTickIntervalMs);
  }
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'Agent runtime crashed');
  process.exit(1);
});
