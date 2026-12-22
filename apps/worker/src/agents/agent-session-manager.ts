import type {
  MessageEnvelope,
  HeartbeatPayload,
  PauseRequestPayload,
  RuntimeCandidateLaunchConfig,
  StopRequestPayload,
  RuntimeBudgetPolicy,
  PlansConfig,
  UsageBillingConfig,
  ProvidersYaml,
  OperatorModelDefaults,
} from '@herobids/domain';
import {
  NON_TRADING_DEFAULT_TICK_INTERVAL_MS,
  readSkillPresetId,
  resolveAgentRuntimePolicy,
  resolveEffectiveTickIntervalMs,
} from '@herobids/domain';
import { deriveHasTradingCapability } from '../agent-capabilities.js';
import { buildRuntimeDescriptor, generateAgentApiKey } from '@herobids/db';
import type { AgentRepository, UsageBillingRepository } from '@herobids/db';
import { BillingRefusedError, type BillingRefusalCode } from './handover.js';
import type { InstanceEventPublisher } from './instance-event-publisher.js';
import type { AgentReconnectHandler } from './agent-reconnect-handler.js';
import type { AgentRuntimeLauncher } from './agent-runtime-launcher.js';
import type { PlatformAlertService } from '../alerting/platform-alert-service.js';
import { PLATFORM_ALERT_EVENTS } from '../alerting/platform-alert-service.js';
import { resolveEffectiveLlmSelection } from '../llm-selection.js';
import type { Redis } from 'ioredis';
import { createLogger } from '../logger.js';
import { cleanupEphemeralAgentRedisState } from './agent-ephemeral-redis-cleanup.js';
import { isCrashLaunchBlocked, recordCrashEvent, shouldFireCrashLoopAlert } from './agent-crash-loop-guard.js';
import type { CrashLoopGuardConfig } from './agent-crash-loop-guard.js';
import type { StartupDeadlineReason } from '@herobids/domain';

const STARTUP_EXPIRY_MESSAGES: Record<StartupDeadlineReason, string> = {
  start_timeout: 'Agent runtime failed to start — the runtime did not connect within the expected window.',
  queue_deadline: 'Agent runtime was not placed on capacity before the capacity wait expired.',
  boot_deadline: 'Agent runtime was placed on capacity but did not connect before the boot window expired.',
  observation_failure: 'Agent runtime startup could not be confirmed with the scheduler before the startup deadline.',
};

const logger = createLogger('agent-session-manager');

/** Per-agent timeout for Redis stream subscription during survived-session recovery. */
const STREAM_SUBSCRIBE_TIMEOUT_MS = 10_000;

export interface AgentSessionManagerConfig {
  /** Heartbeat timeout in ms — mark runtime unhealthy after this. Default: 30000 */
  heartbeatTimeoutMs: number;
  /** Interval in ms to check for stale sessions. Default: 10000 */
  healthCheckIntervalMs: number;
  /** Interval in ms to reconcile Docker containers against the DB. Default: 60000 */
  containerReconcileIntervalMs?: number;
  /** Resolved runtime budget policy from operator config. */
  budgets: RuntimeBudgetPolicy;
  /**
   * Called after a session's container is successfully launched.
   * Used to subscribe the agent's inbound Redis stream so that heartbeats
   * published by the runtime (or stub) are actually consumed by this worker.
   * Without this, heartbeats are written to Redis but never read, so the
   * session never transitions from 'starting' → 'running' and the health
   * monitor's startup timeout fires and stops the agent.
   */
  streamSubscribe?: (agentId: string) => Promise<void>;
  /** P6: record scheduler registration after launch and honour stop requests during launch. */
  capacityAwareStartEnabled?: boolean;
  /**
   * Called when an agent's status changes (best-effort, non-blocking).
   * Used to publish real-time UI events to the user's event channel.
   */
  onAgentStatusChange?: (agentId: string, userId: string, status: string) => void;
  /**
   * Called when an agent session becomes active (first successful heartbeat).
   * Used to create and register the AgentTradingActor in the actorRegistry.
    * Return `false` when the runtime is healthy but no trading actor/fallback was
    * established yet, so activation should be retried on a later heartbeat.
   */
  onSessionActive?: (agentId: string, sessionId: string) => boolean | void | Promise<boolean | void>;
  /**
   * Called once for brand-new sessions after they become active.
   * Used to send an initial user-facing anchor message without duplicating it on recovery.
   */
  onSessionStarted?: (agentId: string, sessionId: string) => void | Promise<void>;
  /**
   * Called when an agent session is stopped.
   * Used to stop and deregister the AgentTradingActor from the actorRegistry.
   */
  onSessionStopped?: (agentId: string, sessionId: string) => void;
  /** Optional usage billing repo — used to check spend state before session launch */
  usageBillingRepo?: UsageBillingRepository;
  /** Optional plan and usage-billing configs — used to apply plan packaging to billing periods */
  plansConfig?: PlansConfig;
  usageBillingConfig?: UsageBillingConfig;
  /** Provider registry — forwarded to agent containers for per-model rate card seeding */
  providersYaml?: ProvidersYaml;
  generatedWalletProviders?: string[];
  /** Cross-session crash-loop guard config — if unset, guard is disabled */
  crashLoopGuard?: CrashLoopGuardConfig;
  /** Operator model defaults — final fallback tier for model resolution when neither agent nor user has explicit selection */
  operatorModelDefaults?: OperatorModelDefaults;
  /** Operator agentRuntime.nonTradingDefaults.tickIntervalMs — tick for non-trading agents with no explicit interval. */
  nonTradingDefaultTickIntervalMs?: number;
}

type AgentRecord = NonNullable<Awaited<ReturnType<AgentRepository['getAgent']>>>;
type UserModelDefaults = Awaited<ReturnType<AgentRepository['getUserAiModelConfig']>>;
type CapabilityDescriptor = Awaited<ReturnType<AgentRepository['getRuntimeCapabilityDescriptor']>>;
type PlanUsage = NonNullable<PlansConfig['plans'][string]['usage']>;

/** Reads needed to build launch inputs; shared by the start loop and the update candidate builder. */
export interface AgentLaunchContext {
  resolvedPlanId: string;
  planUsage: PlanUsage | undefined;
  capabilityDescriptor: CapabilityDescriptor;
  userModelDefaults: UserModelDefaults;
}

export type AgentLaunchConfigInput = Pick<
  AgentSessionManagerConfig,
  'budgets' | 'usageBillingConfig' | 'providersYaml' | 'generatedWalletProviders' | 'operatorModelDefaults' | 'nonTradingDefaultTickIntervalMs'
>;

export interface AgentLaunchInputs {
  agentConfig: Record<string, unknown>;
  toolPolicy: Record<string, unknown>;
  runtimeDescriptor: ReturnType<typeof buildRuntimeDescriptor>;
  hasTradingCapability: boolean;
  tick: ReturnType<typeof resolveEffectiveTickIntervalMs>;
}

export type AgentLaunchInputsResult =
  | { ok: true; data: AgentLaunchInputs }
  | { ok: false; code: string; message: string; details: Record<string, unknown> };

/**
 * Pure: derives the container launch inputs for an agent from already-read context.
 * Side-effecting gates (billing, refusal persistence) stay with the caller.
 */
export function buildAgentLaunchInputs(
  agent: AgentRecord,
  context: AgentLaunchContext,
  config: AgentLaunchConfigInput,
): AgentLaunchInputsResult {
  const { resolvedPlanId, planUsage, capabilityDescriptor, userModelDefaults } = context;
  const runtimeDescriptor = buildRuntimeDescriptor({
    agentId: agent.id,
    name: agent.name,
    skillPresetId: readSkillPresetId(agent.unifiedConfig),
    goal: agent.prompt,
    toolPolicy: (agent.toolPolicy as Record<string, unknown> | null) ?? {},
    maxBots: agent.maxBots,
    budgets: config.budgets,
    capabilityDescriptor,
  });
  const toolPolicy = (agent.toolPolicy as Record<string, unknown> | null) ?? {};
  const modelPolicy = (agent.modelPolicy as Record<string, unknown> | null | undefined) ?? null;
  const provider = typeof modelPolicy?.['provider'] === 'string' ? modelPolicy['provider'] : undefined;
  const lightModel = typeof modelPolicy?.['lightModel'] === 'string' ? modelPolicy['lightModel'] : undefined;
  const heavyModel = typeof modelPolicy?.['heavyModel'] === 'string' ? modelPolicy['heavyModel'] : undefined;

  // Validate model selection before launch — fail loudly rather than letting the container crash silently.
  const effectiveSelection = resolveEffectiveLlmSelection({
    agentConfig: { provider, lightModel, heavyModel, userModelDefaults: userModelDefaults ?? null, operatorModelDefaults: config.operatorModelDefaults ?? null },
  });
  if (!effectiveSelection.provider || !effectiveSelection.lightModel || !effectiveSelection.heavyModel) {
    return {
      ok: false,
      code: 'config.model_selection_incomplete',
      message: 'Agent cannot start — provider, lightModel, and heavyModel must be set in agent config or user AI settings',
      details: { ...effectiveSelection },
    };
  }

  // Explicit stored tick wins; non-trading unset gets the operator default;
  // trading unset stays omitted so cost-profile/style cadence applies.
  const hasTradingCapability = deriveHasTradingCapability(runtimeDescriptor.resolvedSkills);
  const tick = resolveEffectiveTickIntervalMs({
    storedTickIntervalMs: agent.tickIntervalMs ?? null,
    hasTradingCapability,
    nonTradingDefaultTickIntervalMs: config.nonTradingDefaultTickIntervalMs ?? NON_TRADING_DEFAULT_TICK_INTERVAL_MS,
  });

  const agentConfig: Record<string, unknown> = {
    name: agent.name,
    userId: agent.userId,
    usageBillingPlanId: resolvedPlanId,
    usageBillingIncludedCreditMicrousd: (planUsage?.includedCreditCents ?? 0) * 10_000,
    usageBillingSoftCapMicrousd: planUsage?.softCapCents != null ? planUsage.softCapCents * 10_000 : null,
    usageBillingHardCapMicrousd: planUsage?.hardCapCents != null ? planUsage.hardCapCents * 10_000 : null,
    ...(config.usageBillingConfig?.defaultRateCardItems
      ? { usageBillingRateCardItems: config.usageBillingConfig.defaultRateCardItems }
      : {}),
    ...(config.usageBillingConfig?.fallbackCacheReadPct !== undefined
      ? { usageBillingFallbackCacheReadPct: config.usageBillingConfig.fallbackCacheReadPct }
      : {}),
    ...(config.usageBillingConfig?.failedRequestOutputPct !== undefined
      ? { usageBillingFailedRequestOutputPct: config.usageBillingConfig.failedRequestOutputPct }
      : {}),
    ...(config.providersYaml
      ? { providersYaml: config.providersYaml }
      : {}),
    generatedWalletProviders: config.generatedWalletProviders ?? [],
    ...(provider ? { provider } : {}),
    ...(lightModel ? { lightModel } : {}),
    ...(heavyModel ? { heavyModel } : {}),
    ...(userModelDefaults ? { userModelDefaults } : {}),
    ...(config.operatorModelDefaults ? { operatorModelDefaults: config.operatorModelDefaults } : {}),
    ...(typeof modelPolicy?.['costPreset'] === 'string'
      ? { costPreset: modelPolicy['costPreset'] }
      : {}),
    ...(typeof modelPolicy?.['dailySpendBudgetUsd'] === 'number'
      ? { dailySpendBudgetUsd: modelPolicy['dailySpendBudgetUsd'] }
      : {}),
    ...(Array.isArray(modelPolicy?.['dexWatchlistSymbols'])
      ? {
        dexWatchlistSymbols: (modelPolicy['dexWatchlistSymbols'] as unknown[])
          .filter((value): value is string => typeof value === 'string')
      }
      : {}),
    prompt: agent.prompt,
    ...(agent.maxBots != null && { maxBots: agent.maxBots }),
    ...(tick.tickIntervalMs !== null && { tickIntervalMs: tick.tickIntervalMs }),
    runtimeDescriptor,
    // 004: Explicit capability / hybrid mode from UnifiedAgentConfig
    capabilityMode: agent.unifiedConfig?.capabilityMode ?? 'intelligence',
    hybridMode: agent.unifiedConfig?.hybridMode
      ?? (agent.unifiedConfig?.capabilityMode === 'hybrid' ? 'mixed' : undefined),
    permissionLevel: agent.permissionLevel ?? 'standard',
    openPositionEscalationToJudgePolicy: agent.openPositionEscalationToJudgePolicy,
    // Per-agent runtime policy — resolved from style + overrides, sent as env var to container
    resolvedRuntimePolicy: resolveAgentRuntimePolicy(
      agent.style ?? null,
      agent.runtimePolicyOverrides ?? null,
      {
        // D6: style-default active hours apply only to trading agents.
        hasTradingCapability,
        onOutputBudgetRaised: (adjustment) => {
          logger.warn(
            { agentId: agent.id, ...adjustment },
            'Raised output-token limit so it leaves the output reserve after thinking',
          );
        },
      },
    ),
  };

  return { ok: true, data: { agentConfig, toolPolicy, runtimeDescriptor, hasTradingCapability, tick } };
}

/**
 * AgentSessionManager — owns session lifecycle, heartbeats, cleanup, and reconnect policy.
 *
 * Monitors agent runtime health and marks sessions unhealthy when heartbeats stop.
 */
export class AgentSessionManager {
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private containerReconcileTimer?: ReturnType<typeof setInterval>;
  private liveDocRefreshTimer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private readonly config: AgentSessionManagerConfig;
  /** Sessions whose trading actor has been bootstrapped on this worker. Prevents
   * conflating "runtime handle registered for stop reachability" with "actor activated". */
  private readonly activatedSessions = new Set<string>();
  /** Resolves once survived-session preregistration completes. Actions that need
   * runtime handle reachability (stop, health checks) await this before proceeding. */
  private readyPromise: Promise<void> = Promise.resolve();

  constructor(
    private readonly agentRepo: AgentRepository,
    private readonly eventPublisher: InstanceEventPublisher,
    private readonly runtimeLauncher: AgentRuntimeLauncher,
    config: Pick<AgentSessionManagerConfig, 'budgets'> & Partial<Omit<AgentSessionManagerConfig, 'budgets'>>,
    private readonly reconnectHandler?: AgentReconnectHandler,
    private readonly platformAlerts?: PlatformAlertService,
    private readonly redis?: Redis,
  ) {
    this.config = {
      heartbeatTimeoutMs: 30_000,
      healthCheckIntervalMs: 10_000,
      ...config,
    };
  }

  /** Start the launch reconciliation loop. */
  start(): void {
    // Pre-register launcher handles for sessions that survived a worker restart so that
    // stop() and health-monitor cleanup can reach those containers even if a stop request
    // arrives before the container sends its first heartbeat to the new worker.
    // Actions that need handle reachability await this.readyPromise before proceeding.
    this.readyPromise = this.registerSurvivedSessions().catch((err: unknown) => {
      logger.error({ err }, 'Failed to register survived sessions on startup');
    });
    void this.reconcileStartingSessions().catch((err: unknown) => logger.error({ err }, 'Failed to reconcile starting sessions'));
    this.reconcileTimer = setInterval(() => {
      void this.reconcileStartingSessions().catch((err: unknown) => logger.error({ err }, 'Failed to reconcile starting sessions'));
    }, this.config.healthCheckIntervalMs);
    // Docker container reconciliation runs on a separate, longer interval.
    // Not called immediately — registerSurvivedSessions() must complete first
    // so survived containers are not mistaken for orphans on startup.
    this.containerReconcileTimer = setInterval(() => {
      void this.runtimeLauncher.reconcile().catch((err: unknown) =>
        logger.error({ err }, 'Docker container reconciliation failed'),
      );
    }, this.config.containerReconcileIntervalMs ?? 60_000);
    // Live document refresh — materialize documents that were uploaded while
    // agents are running. No-op when the launcher has no document deps.
    this.liveDocRefreshTimer = setInterval(() => {
      this.runtimeLauncher.refreshLiveDocuments().catch((err: unknown) =>
        logger.error({ err }, 'Live document refresh failed'),
      );
    }, 30_000);
  }

  /**
   * Pre-register launcher handles for sessions that are already running/launching/unhealthy
   * in the DB but have no in-memory handle on this worker.
   *
   * Also re-subscribes to the Redis inbound stream for each survived agent so that
   * heartbeats published by the still-running container are consumed by this worker.
   * Without the stream subscription, heartbeats accumulate in Redis but are never read,
   * causing the health monitor to falsely mark the agent as unhealthy after deploy.
   *
   * Called at startup so that stop requests issued before the first post-restart heartbeat
   * do not leave survived containers running outside platform control.
   */
  private async registerSurvivedSessions(): Promise<void> {
    if (this.stopping) return;
    const sessions = await this.agentRepo.getSessionsByStatuses(['running', 'launching', 'unhealthy']);

    // Register recovered runtime handles for all survived sessions.
    // This is synchronous and must complete before we accept any stop requests
    // (stopSession awaits this.readyPromise).
    for (const session of sessions) {
      if (!this.runtimeLauncher.hasRuntime(session.id)) {
        this.runtimeLauncher.registerRecoveredRuntime(session.agentId, session.id, session.runtimeRef);
      }
    }

    // Rebuild Redis projection for survived sessions so that the ref counter
    // and active set reflect the true state before any heartbeats can arrive.
    // Without this, handleHeartbeat() re-increments the counter on the first
    // post-restart heartbeat, causing unbounded growth across deploys.
    if (this.redis && sessions.length > 0) {
      try {
        const agentCounts = new Map<string, number>();
        for (const session of sessions) {
          agentCounts.set(session.agentId, (agentCounts.get(session.agentId) ?? 0) + 1);
        }
        const uniqueAgentIds = [...agentCounts.keys()];
        const agentRecords = await Promise.all(
          uniqueAgentIds.map((id) => this.agentRepo.getAgent(id).catch(() => null)),
        );
        const agentMap = new Map<string, (typeof agentRecords)[number]>();
        for (let index = 0; index < uniqueAgentIds.length; index++) {
          const agentId = uniqueAgentIds[index]!;
          const record = agentRecords[index];
          if (record) agentMap.set(agentId, record);
        }
        for (const [agentId, count] of agentCounts) {
          await this.redis.set(`agent:sessions:count:${agentId}`, String(count));
          await this.redis.sadd('agent:sessions:active', agentId);
          const agentRecord = agentMap.get(agentId);
          if (agentRecord?.wakePreferences) {
            await this.redis.set(`agent:wake:prefs:${agentId}`, JSON.stringify(agentRecord.wakePreferences));
          }
        }
      } catch (err) {
        logger.warn({ err }, 'Failed to rebuild Redis projection for survived sessions');
      }
    }

    // Re-subscribe to agent Redis inbound streams concurrently so that one
    // slow or hanging subscription (e.g. unresponsive Redis) does not block
    // registration of all remaining survived sessions. Each subscription is
    // wrapped in a timeout as a safety net.
    if (this.config.streamSubscribe) {
      const uniqueAgentIds = [...new Set(sessions.map((s) => s.agentId))];
      let failedCount = 0;
      await Promise.allSettled(
        uniqueAgentIds.map((agentId) => {
          let timeoutId: ReturnType<typeof setTimeout>;
          return Promise.race([
            this.config.streamSubscribe!(agentId).then(() => clearTimeout(timeoutId)),
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(
                () => reject(new Error(`streamSubscribe timed out after ${STREAM_SUBSCRIBE_TIMEOUT_MS}ms`)),
                STREAM_SUBSCRIBE_TIMEOUT_MS,
              );
            }),
          ]).catch((err: unknown) => {
            failedCount += 1;
            logger.error({ err, agentId }, 'Failed to subscribe to survived agent stream');
          });
        }),
      );
      if (failedCount > 0) {
        logger.warn(
          { failedCount, total: uniqueAgentIds.length },
          'Some survived agent stream subscriptions failed during recovery',
        );
      }
    }
  }

  /**
   * Stop the reconciliation loop.
   *
   * ## Ownership contract: containers outlive the worker process.
   *
   * Agent runtime containers are intentionally NOT killed on worker shutdown.
   * They continue running independently and reconnect to the next worker via
   * the heartbeat recovery path in `handleHeartbeat`. This allows the worker
   * to be redeployed, restarted, or crash without interrupting live agents.
   *
   * To explicitly stop a specific agent's container, call `stopSession()`.
   * `AgentRuntimeLauncher.stopAll()` exists only for tests and emergency teardowns.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    if (this.containerReconcileTimer) {
      clearInterval(this.containerReconcileTimer);
      this.containerReconcileTimer = undefined;
    }
    if (this.liveDocRefreshTimer) {
      clearInterval(this.liveDocRefreshTimer);
      this.liveDocRefreshTimer = undefined;
    }
    // Deliberately NOT calling runtimeLauncher.stopAll() — containers outlive the worker.
  }

  /** Start a new agent runtime session */
  async startSession(agentId: string, sessionId?: string): Promise<string> {
    const createdSessionId = await this.agentRepo.createSession({ id: sessionId, agentId });
    logger.info({ agentId, sessionId: createdSessionId }, 'Agent session created');
    return createdSessionId;
  }

  /** Reads the plan, capability and model defaults that launch inputs depend on. */
  private async readLaunchContext(agent: AgentRecord): Promise<AgentLaunchContext> {
    const userPlanId = this.config.usageBillingRepo
      ? await this.config.usageBillingRepo.getUserPlanId(agent.userId)
      : null;
    const resolvedPlanId = userPlanId ?? this.config.plansConfig?.defaultPlanId ?? 'free';
    const planUsage = this.config.plansConfig?.plans[resolvedPlanId]?.usage;
    const capabilityDescriptor = await this.agentRepo.getRuntimeCapabilityDescriptor(agent.id);
    const userModelDefaults = await this.agentRepo.getUserAiModelConfig(agent.userId);
    return { resolvedPlanId, planUsage, capabilityDescriptor, userModelDefaults };
  }

  /**
   * Billing gate for a launch. Reconciles the billing account and period, then checks the account can spend. Returns
   * the refusal, or null when the launch may proceed. Shared by the session start and the apply-edits candidate launch,
   * so both refuse on the same spend state.
   */
  private async checkBillingForLaunch(
    agent: AgentRecord,
    launchContext: AgentLaunchContext,
  ): Promise<{ code: BillingRefusalCode; message: string; billingStatus: string; availableMicrousd: number } | null> {
    const { resolvedPlanId, planUsage } = launchContext;
    if (!this.config.usageBillingRepo) return null;
    const usageBillingRepo = this.config.usageBillingRepo;
    // Reconcile billing account and period FIRST — the period reconciliation
    // may increase included credit and recompute spend state (e.g. after a
    // plan upgrade), which can move the account out of hard_limited.
    // Spend caps are operator-controlled (plan config). User overrides set
    // via POST /billing/spend-caps (admin-only) are intentionally
    // overwritten here with plan-derived caps on every session start.
    // This ensures the plan tier remains the authoritative ceiling.
    // See ADR-006: docs/tech/architecture/adrs/2026/08/006-spend-caps-operator-only.md
    const includedCreditMicrousd = (planUsage?.includedCreditCents ?? 0) * 10_000;
    const softCapMicrousd = planUsage?.softCapCents != null ? planUsage.softCapCents * 10_000 : null;
    const hardCapMicrousd = planUsage?.hardCapCents != null ? planUsage.hardCapCents * 10_000 : null;

    const billingAccount = await usageBillingRepo.getOrCreateBillingAccountForUser(
      agent.userId,
      resolvedPlanId,
      {
        softCapMicrousd,
        hardCapMicrousd,
      },
    );
    const activeRateCard = await usageBillingRepo.ensureActiveRateCard(this.config.usageBillingConfig?.defaultRateCardName ?? 'default');
    await usageBillingRepo.getOrCreateOpenPeriod(
      billingAccount.id,
      new Date(),
      resolvedPlanId,
      activeRateCard.id,
      includedCreditMicrousd,
      softCapMicrousd,
      hardCapMicrousd,
    );

    // Gate check AFTER reconciliation — spend state is now fresh.
    // getOrCreateOpenPeriod recomputes account status when credit increases
    // or caps change. recomputeSpendState below re-derives the status from
    // the open period regardless, so a stale persisted status (e.g. written
    // by an older worker image before a billing-semantics change) can never
    // deadlock session launches. See docs/bug-reports/2026/08/12/001.
    // Fail-open: if the billing DB is unreachable, allow the session to
    // launch rather than crashing the reconciliation loop.
    let canSpendResult: import('@herobids/db').CanSpendNowResult;
    try {
      await usageBillingRepo.recomputeSpendState(billingAccount.id);
      canSpendResult = await usageBillingRepo.canSpendNow(billingAccount.id);
    } catch (err) {
      logger.error({ agentId: agent.id, userId: agent.userId, err }, 'Failed to check canSpendNow — allowing session launch (fail-open)');
      canSpendResult = { canSpend: true, availableMicrousd: 0, hardCapMicrousd: null, status: 'active', reason: 'ok' };
    }
    if (canSpendResult.canSpend) return null;

    const topUpsEnabled = Boolean(this.config.usageBillingConfig?.creditTopUpsEnabled) && (planUsage?.topUpPackIds?.length ?? 0) > 0;
    const code = canSpendResult.reason === 'suspended'
      ? 'billing.account_suspended'
      : canSpendResult.reason === 'no_available_credit'
        ? 'billing.insufficient_funds'
        : (topUpsEnabled ? 'billing.top_up_required' : 'billing.limit_exceeded');
    const message = canSpendResult.reason === 'suspended'
      ? 'Account suspended — agent session start blocked'
      : canSpendResult.reason === 'no_available_credit'
        ? 'Insufficient billing credit — agent session start blocked'
        : (topUpsEnabled
          ? 'Usage limit reached — top-up required before agent can start'
          : 'Usage limit reached — agent session start blocked');
    return { code, message, billingStatus: canSpendResult.reason, availableMicrousd: canSpendResult.availableMicrousd };
  }

  /**
   * Builds the launch config for an update candidate session, and persists the candidate's API key hash as the launch
   * path does. The billing gate runs only with `checkBilling` (an apply-edits update, which launches a new runtime for
   * the user's pending edits). A user-facing update skips it, because the agent is already running.
   */
  async buildUpdateCandidateConfig(
    candidateSessionId: string,
    updateShortId: string,
    image?: string,
    options: { checkBilling?: boolean } = {},
  ): Promise<RuntimeCandidateLaunchConfig> {
    const session = await this.agentRepo.getSession(candidateSessionId);
    if (!session) {
      throw new Error(`Update candidate session ${candidateSessionId} not found`);
    }
    const agent = await this.agentRepo.getAgent(session.agentId);
    if (!agent) {
      throw new Error(`Agent ${session.agentId} not found for update candidate`);
    }
    const launchContext = await this.readLaunchContext(agent);
    if (options.checkBilling) {
      const refusal = await this.checkBillingForLaunch(agent, launchContext);
      if (refusal) throw new BillingRefusedError(refusal.code, refusal.message);
    }
    const launch = buildAgentLaunchInputs(agent, launchContext, this.config);
    if (!launch.ok) {
      throw new Error(`${launch.code}: ${launch.message}`);
    }
    const { rawKey: agentApiKey, keyHash: apiKeyHash } = generateAgentApiKey();
    await this.agentRepo.updateSession(candidateSessionId, { apiKeyHash });
    return this.runtimeLauncher.buildCandidateConfig({
      agentId: session.agentId,
      sessionId: candidateSessionId,
      updateShortId,
      image,
      agentConfig: launch.data.agentConfig,
      runtimeDescriptor: launch.data.runtimeDescriptor,
      toolPolicy: launch.data.toolPolicy,
      agentApiKey,
    });
  }

  /** Launch any starting sessions that have not yet been connected. */
  async reconcileStartingSessions(): Promise<void> {
    if (this.stopping) return;
    const sessions = await this.agentRepo.getLaunchableStartingSessions();

    for (const session of sessions) {
      if (this.stopping) return;
      if (this.runtimeLauncher.hasRuntime(session.id)) {
        continue;
      }

      // Crash-loop guard: block launch if the agent has crashed too many times
      // within the sliding window. A blocked session never reaches first-boot
      // heartbeat, so it never increments agent:sessions:count.
      if (this.redis && this.config.crashLoopGuard?.enabled) {
        const blocked = await isCrashLaunchBlocked(this.redis, session.agentId, this.config.crashLoopGuard, Date.now());
        if (blocked) {
          await this.agentRepo.markSessionStopped(session.id, new Date());
          await this.agentRepo.updateAgent(session.agentId, { status: 'crashed' });
          await this.eventPublisher.emitGuardrailTriggered(session.agentId, {
            scope: 'agent_guardrail',
            code: 'runtime.crash_loop_blocked',
            message: 'Agent launch blocked — repeated crashes detected within the crash-loop window.',
            details: { sessionId: session.id },
          });
          await this.eventPublisher.emitInstanceStatus(session.agentId, {
            status: 'crashed',
            reason: 'runtime.crash_loop_blocked',
            updatedAt: new Date().toISOString(),
          });
          logger.warn({ agentId: session.agentId, sessionId: session.id }, 'Agent launch blocked by crash-loop guard');
          continue; // do not launch
        }
      }

      // Atomically claim the session (starting → launching) before launching.
      // This prevents duplicate launches when multiple worker processes reconcile concurrently.
      const claimed = await this.agentRepo.claimStartingSession(session.id);
      if (!claimed) {
        continue;
      }

      try {
        // Fetch full agent so the container gets its prompt, skills, and policy.
        const agent = await this.agentRepo.getAgent(session.agentId);
        if (!agent) {
          logger.error({ sessionId: session.id, agentId: session.agentId }, 'Agent not found during session launch — skipping');
          continue;
        }
        const launchContext = await this.readLaunchContext(agent);

        const billingRefusal = await this.checkBillingForLaunch(agent, launchContext);
        if (billingRefusal) {
          logger.warn({ agentId: agent.id, userId: agent.userId, billingStatus: billingRefusal.billingStatus, availableMicrousd: billingRefusal.availableMicrousd }, 'Session launch blocked by billing spend state');
          // The parent reads this on its status and list calls; the child's own guardrail event is unchanged.
          await this.agentRepo.updateAgent(agent.id, {
            status: 'stopped',
            lastStartRefusal: { code: billingRefusal.code, message: billingRefusal.message, at: new Date().toISOString() },
          });
          await this.agentRepo.markSessionStopped(session.id, new Date());
          await this.eventPublisher.emitGuardrailTriggered(agent.id, {
            scope: 'agent_guardrail',
            code: billingRefusal.code,
            message: billingRefusal.message,
            details: {
              sessionId: session.id,
              billingStatus: billingRefusal.billingStatus,
            },
          });
          await this.eventPublisher.emitInstanceStatus(agent.id, {
            status: 'stopped',
            reason: billingRefusal.code,
            updatedAt: new Date().toISOString(),
          });
          // Notify the user via real-time channel (Telegram/email) so they
          // know why their agent was blocked, consistent with the tick-level path.
          this.eventPublisher.publishUserNotification(agent.userId, {
            type: billingRefusal.code,
            payload: {
              agentId: agent.id,
              agentName: agent.name,
              sessionId: session.id,
              billingStatus: billingRefusal.billingStatus,
              availableMicrousd: billingRefusal.availableMicrousd,
              message: billingRefusal.message,
            },
          }).catch((err: unknown) => {
            logger.warn({ err, agentId: agent.id, userId: agent.userId }, 'Failed to publish billing-block user notification');
          });
          continue;
        }

        const launch = buildAgentLaunchInputs(agent, launchContext, this.config);
        if (!launch.ok) {
          logger.warn(
            { agentId: agent.id, userId: agent.userId, ...launch.details },
            launch.message,
          );
          await this.agentRepo.updateAgent(agent.id, { status: 'stopped' });
          await this.agentRepo.markSessionStopped(session.id, new Date());
          await this.eventPublisher.emitGuardrailTriggered(agent.id, {
            scope: 'agent_guardrail',
            code: launch.code,
            message: launch.message,
            details: { sessionId: session.id },
          });
          await this.eventPublisher.emitInstanceStatus(agent.id, {
            status: 'stopped',
            reason: launch.code,
            updatedAt: new Date().toISOString(),
          });
          continue;
        }
        const { agentConfig, toolPolicy, runtimeDescriptor, hasTradingCapability, tick } = launch.data;
        const { tickIntervalMs: effectiveTickIntervalMs, source: tickSource } = tick;
        logger.info(
          { agentId: agent.id, hasTradingCapability, tickSource, resolvedTickIntervalMs: effectiveTickIntervalMs },
          'Resolved agent tick interval at launch',
        );
        // The API classifies trading from skill ids / registered backend refs; the worker from the stored
        // capabilityFamilies of the resolved skill rows. An installed external skill whose row has no families
        // is classified non-trading here, so a null tick would launch at the 24h default. The worker cannot
        // see the API's backend-ref registry (the backend config is only forwarded to the container), so this
        // warns on the observable symptom instead of the exact disagreement.
        if (tickSource === 'non_trading_default') {
          const emptyFamilyExternalSkills = runtimeDescriptor.resolvedSkills.filter(
            (skill) => typeof skill.sourceRef === 'string'
              && (!Array.isArray(skill.capabilityFamilies) || skill.capabilityFamilies.length === 0),
          );
          if (emptyFamilyExternalSkills.length > 0) {
            logger.warn(
              {
                agentId: agent.id,
                resolvedTickIntervalMs: effectiveTickIntervalMs,
                skills: emptyFamilyExternalSkills.map((skill) => ({ skillId: skill.id, sourceRef: skill.sourceRef })),
              },
              'Agent with an unset tick has external skills without capability families; classified non-trading, launching at the non-trading default tick. If one of them is a trading skill, set its capability families or an explicit tick',
            );
          }
        }

        const { rawKey: agentApiKey, keyHash: apiKeyHash } = generateAgentApiKey();
        await this.agentRepo.updateSession(session.id, { apiKeyHash });
        const runtimeHandle = await this.runtimeLauncher.launch({
          agentId: session.agentId,
          sessionId: session.id,
          agentConfig,
          runtimeDescriptor,
          toolPolicy,
          agentApiKey,
        });
        // The container is already running: a metadata write failure must not abort launch,
        // otherwise the failure path would stop the session while the runtime keeps running.
        await this.agentRepo.updateSession(session.id, {
          imageRef: runtimeHandle.imageRef ?? null,
          imageDigest: runtimeHandle.imageDigest ?? null,
          runtimeRef: runtimeHandle.runtimeRef ?? null,
        }).catch((metaErr: unknown) => {
          logger.warn({ metaErr, sessionId: session.id, agentId: session.agentId }, 'Failed to record runtime metadata after launch');
        });
        if (this.isCapacityAwareStartEnabled()) {
          const registered = await this.agentRepo.markRuntimeRegistered(session.id, new Date());
          if (!registered) {
            // A stop that landed during a slow launch must not be resurrected; reclaim the job we just submitted.
            const current = await this.agentRepo.getSession(session.id);
            if (current && (current.status === 'stopped' || current.status === 'crashed')) {
              await this.runtimeLauncher.stop(session.id);
              continue;
            }
          }
        }
        await this.agentRepo.updateAgent(session.agentId, { lastStartRefusal: null }).catch((clearErr: unknown) => {
          logger.warn({ clearErr, agentId: session.agentId }, 'Failed to clear last start refusal after launch');
        });

        if (this.config.streamSubscribe) {
          await this.config.streamSubscribe(session.agentId);
        }
      } catch (err) {
        logger.error({ err, sessionId: session.id, agentId: session.agentId }, 'Failed to launch starting session');

        // Clean up the session and revert agent status so the agent can be retried.
        // Without this, the session stays in 'launching' and the agent in 'starting'
        // indefinitely — the health monitor eventually times it out, but the error
        // is silent and the operator sees an unresponsive agent with no diagnostics.
        await this.agentRepo.markSessionStopped(session.id, new Date()).catch((cleanupErr: unknown) => {
          logger.error({ cleanupErr, sessionId: session.id }, 'Failed to mark session stopped after launch failure');
        });
        await this.agentRepo.updateAgent(session.agentId, { status: 'stopped' }).catch((cleanupErr: unknown) => {
          logger.error({ cleanupErr, agentId: session.agentId }, 'Failed to revert agent status after launch failure');
        });

        this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.EXECUTION_CRITICAL_FAILURE, {
          agentId: session.agentId,
          sessionId: session.id,
          message: 'Agent session launch failed — the runtime could not be started.',
          detail: err instanceof Error ? err.message : String(err),
        }).catch((alertErr: unknown) => logger.warn({ alertErr }, 'Failed to send critical_execution_failure alert'));
      }
    }
  }

  /** Stop an agent session gracefully */
  async stopSession(sessionId: string): Promise<void> {
    // Ensure survived-session handles are registered before we attempt to reach the container.
    await this.readyPromise;

    const session = await this.agentRepo.getSession(sessionId);
    if (!session) return;

    await this.runtimeLauncher.stop(sessionId);

    // Reset materialized documents to staged so they can be re-materialized
    // on next agent launch. Best-effort — failures are logged internally.
    await this.runtimeLauncher.cleanupSessionDocuments(session.agentId, sessionId);

    const stopped = await this.agentRepo.markSessionStopped(sessionId, new Date());
    if (!stopped) {
      return;
    }

    this.activatedSessions.delete(sessionId);

    // Clean up Redis projection used by market-monitor recipient lookup (C3).
    // Ref-counted: only remove from active set and delete prefs when all sessions
    // for this agent have stopped (supports multi-session agents).
    if (this.redis) {
      try {
        const count = await this.redis.decr(`agent:sessions:count:${session.agentId}`);
        if (count <= 0) {
          await this.redis.srem('agent:sessions:active', session.agentId);
          await this.redis.del(`agent:wake:prefs:${session.agentId}`);
          await this.redis.del(`agent:sessions:count:${session.agentId}`);
          // Last session stopped — clean up ephemeral runtime keys
          await cleanupEphemeralAgentRedisState(this.redis, session.agentId);
        }
      } catch (err) {
        logger.warn({ err, agentId: session.agentId }, 'Failed to clean up wake preferences from Redis on session stop');
      }
    }

    // Stop and deregister the agent trading actor
    if (this.config.onSessionStopped) {
      this.config.onSessionStopped(session.agentId, session.id);
    }

    // Update agent status
    await this.agentRepo.updateAgent(session.agentId, { status: 'stopped' });
    logger.info({ sessionId, agentId: session.agentId }, 'Agent session stopped');
    // Notify real-time event stream (best-effort)
    if (this.config.onAgentStatusChange) {
      const agent = await this.agentRepo.getAgent(session.agentId).catch(() => null);
      if (agent) {
        this.config.onAgentStatusChange(session.agentId, agent.userId, 'stopped');
      }
    }
  }

  /**
   * Handle a runtime-initiated session end (the container sent session_ended before dying).
   * Session-aware: verifies the session is still active before acting and preserves the
   * runtime-reported terminal status so graceful stops stay stopped and crashes stay crashed.
   */
  async handleRuntimeSessionEnd(sessionId: string, agentId: string, status: 'stopped' | 'crashed'): Promise<void> {
    const ended = await this.agentRepo.markSessionEnded(sessionId, status, new Date());
    if (!ended) {
      // Session already stopped/superseded — stale farewell from a previous container.
      logger.debug({ sessionId, agentId, status }, 'Ignoring stale session_ended — session already terminated');
      return;
    }

    this.activatedSessions.delete(sessionId);

    // Clean up Redis projection used by market-monitor recipient lookup (C3).
    // Ref-counted: only remove from active set and delete prefs when all sessions
    // for this agent have ended (supports multi-session agents).
    if (this.redis) {
      try {
        const count = await this.redis.decr(`agent:sessions:count:${agentId}`);
        if (count <= 0) {
          await this.redis.srem('agent:sessions:active', agentId);
          await this.redis.del(`agent:wake:prefs:${agentId}`);
          await this.redis.del(`agent:sessions:count:${agentId}`);
          // Last session ended — clean up ephemeral runtime keys
          await cleanupEphemeralAgentRedisState(this.redis, agentId);
        }
      } catch (err) {
        logger.warn({ err, agentId }, 'Failed to clean up wake preferences from Redis on runtime session end');
      }
    }

    // Record crash for cross-session crash-loop guard (runtime-reported crash path).
    // Deduped by sessionId — if onContainerDie already recorded this session, it's a no-op.
    if (status === 'crashed' && this.redis) {
      const cfg = this.config.crashLoopGuard;
      if (cfg?.enabled) {
        try {
          const result = await recordCrashEvent(this.redis, agentId, sessionId, cfg, Date.now());
          if (result.blocked && await shouldFireCrashLoopAlert(this.redis, agentId, cfg.windowMs)) {
            this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.CRASH_LOOP_BLOCKED, {
              agentId,
              sessionId,
              message: `Agent crash loop detected — ${result.crashCount} crashes within ${Math.round(cfg.windowMs / 1000)}s. Automatic relaunch is blocked until the crash window clears.`,
              detail: 'The agent will not be restarted automatically. Investigate the crash cause before restarting.',
            }).catch((err: unknown) => logger.warn({ err, agentId }, 'Failed to send crash-loop alert'));
          }
        } catch (err) {
          logger.warn({ err, agentId }, 'Failed to record crash event in handleRuntimeSessionEnd');
        }
      }
    }

    // Reset materialized documents to staged so they can be re-materialized
    // on next agent launch. Best-effort — failures are logged internally.
    await this.runtimeLauncher.cleanupSessionDocuments(agentId, sessionId);

    // Trigger in-memory actor cleanup (same path as stopSession)
    if (this.config.onSessionStopped) {
      this.config.onSessionStopped(agentId, sessionId);
    }

    // Update agent status
    await this.agentRepo.updateAgent(agentId, { status });
    logger.info({ sessionId, agentId, status }, 'Agent runtime session ended');

    // Notify real-time event stream (best-effort)
    if (this.config.onAgentStatusChange) {
      const agent = await this.agentRepo.getAgent(agentId).catch(() => null);
      if (agent) {
        this.config.onAgentStatusChange(agentId, agent.userId, status);
      }
    }
  }

  /**
   * Called when an agent crashes (all its sessions have been retired as 'crashed').
   * Fully clears the Redis session projection and ephemeral runtime keys, then
   * records the crash for the cross-session crash-loop guard.
   */
  async handleAgentCrashed(agentId: string, sessionId?: string): Promise<void> {
    if (this.redis) {
      try {
        // Clear session projection fully (not decrement — all sessions are retired)
        await this.redis.srem('agent:sessions:active', agentId);
        await this.redis.del(`agent:sessions:count:${agentId}`);
        await this.redis.del(`agent:wake:prefs:${agentId}`);

        // Clean up ephemeral runtime keys
        await cleanupEphemeralAgentRedisState(this.redis, agentId);
      } catch (err) {
        logger.warn({ err, agentId }, 'Failed to clean up agent session projection on crash');
      }

      // Record crash for cross-session loop guard
      const cfg = this.config.crashLoopGuard;
      if (cfg?.enabled) {
        try {
          const result = await recordCrashEvent(this.redis, agentId, sessionId, cfg, Date.now());
          if (result.blocked && await shouldFireCrashLoopAlert(this.redis, agentId, cfg.windowMs)) {
            this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.CRASH_LOOP_BLOCKED, {
              agentId,
              message: `Agent crash loop detected — ${result.crashCount} crashes within ${Math.round(cfg.windowMs / 1000)}s. Automatic relaunch is blocked until the crash window clears.`,
              detail: 'The agent will not be restarted automatically. Investigate the crash cause before restarting.',
            }).catch((err: unknown) => logger.warn({ err, agentId }, 'Failed to send crash-loop alert'));
          }
        } catch (err) {
          logger.warn({ err, agentId }, 'Failed to record crash event for crash-loop guard');
        }
      }
    }

    logger.info({ agentId, sessionId }, 'Agent crash handler completed — session projection cleared');
  }

  /** Handle heartbeat from agent runtime */
  async handleHeartbeat(envelope: MessageEnvelope, payload: HeartbeatPayload): Promise<void> {
    const session = await this.agentRepo.getSession(payload.sessionId);
    if (!session) {
      logger.warn({ sessionId: payload.sessionId, agentId: envelope.initiatorId }, 'Heartbeat for unknown session');
      return;
    }


      // Bootstrap recovery covers two cases:
      // 1. Normal startup: session is starting/launching and needs to become running.
      // 2. Worker restart recovery: session is already 'running' in the DB but this worker has
      //    not yet bootstrapped its trading actor. We check `activatedSessions` rather than
      //    `hasRuntime()` because `registerSurvivedSessions()` pre-registers runtime handles
      //    for stop-reachability but that should NOT suppress actor activation on first heartbeat.
      //
      // Unhealthy sessions that recover via heartbeat are NOT re-bootstrapped — the actor
      // is still running in-memory. They only need to be marked running again and get a
      // reconnect snapshot. Re-calling onSessionActive would create a duplicate actor.
      const isFirstBoot = session.status === 'starting' || session.status === 'launching';
      const isUnhealthyRecovery = session.status === 'unhealthy' && this.activatedSessions.has(payload.sessionId);
      const shouldBootstrapRecovery = !isUnhealthyRecovery && (
        isFirstBoot
        || session.status === 'unhealthy'
        || (session.status === 'running' && !this.activatedSessions.has(payload.sessionId))
      );

    // Only accept heartbeats for running/starting/launching sessions.
    if (session.status !== 'running' && session.status !== 'starting' && session.status !== 'launching' && session.status !== 'unhealthy') {
      return;
    }

    const markedRunning = await this.agentRepo.markSessionRunning(payload.sessionId, new Date());
    if (!markedRunning) {
      return;
    }

    if (isFirstBoot) {
      await this.agentRepo.recordSessionStartedSkillUsage(session.agentId, payload.sessionId)
        .catch((err: unknown) => logger.warn({ err, sessionId: payload.sessionId }, 'Failed to persist session_started skill usage events'));
    }

    if (payload.cpuPct !== undefined || payload.memoryBytes !== undefined) {
      await this.agentRepo.updateSession(payload.sessionId, {
        cpuPct: payload.cpuPct,
        memoryBytes: payload.memoryBytes,
      });
    }

    if (shouldBootstrapRecovery) {
      // Re-register the runtime handle so that stop() and health-monitor cleanup
      // can find this container on the new worker after a restart. Without this,
      // runtimeLauncher.stop(sessionId) is a no-op and the container escapes control.
      this.runtimeLauncher.registerRecoveredRuntime(session.agentId, payload.sessionId, session.runtimeRef);
      // Create and register the AgentTradingActor for direct agent trading
      let activationEstablished = true;
      if (this.config.onSessionActive) {
        const agent = await this.agentRepo.getAgent(session.agentId).catch(() => null);
        try {
            activationEstablished = await this.config.onSessionActive(session.agentId, session.id) !== false;
        } catch (err) {
          await this.handleActivationFailure(session.id, session.agentId, agent?.userId, err);
          return;
        }
      }
      if (activationEstablished) {
        this.activatedSessions.add(payload.sessionId);
        // Maintain Redis projection for market-monitor recipient lookup (C3).
        // Only increment for genuinely new sessions (starting/launching → active).
        // Survived sessions were already rebuilt by registerSurvivedSessions() and
        // must NOT increment here, or the counter grows without bound on each restart.
        if (this.redis && isFirstBoot) {
          const agentRecord = await this.agentRepo.getAgent(session.agentId).catch(() => null);
          if (agentRecord) {
            try {
              // Increment session count for this agent — ref-counted to support multi-session agents.
              // Only add to active set when the first session becomes active.
              const count = await this.redis.incr(`agent:sessions:count:${session.agentId}`);
              if (count === 1) {
                await this.redis.sadd('agent:sessions:active', session.agentId);
              }
              if (agentRecord.wakePreferences) {
                await this.redis.set(`agent:wake:prefs:${session.agentId}`, JSON.stringify(agentRecord.wakePreferences));
              }
            } catch (err) {
              logger.warn({ err, agentId: session.agentId }, 'Failed to write wake preferences to Redis on session active');
            }
          }
        }
      }
      // Conditional write: a paused agent must stay paused across worker restarts
      // and first boot (bug 2026-10-05/001). The guard is atomic in the UPDATE so a
      // pause landing concurrently is never lost.
      const resultingStatus = await this.agentRepo.activateAgentUnlessPaused(session.agentId);
      if (resultingStatus === 'paused') {
        logger.info({ agentId: session.agentId, sessionId: payload.sessionId }, 'Agent is paused — session activated without changing agent status');
      }
      // Notify real-time event stream (best-effort) with the actual resulting status.
      if (this.config.onAgentStatusChange && resultingStatus) {
        const agent = await this.agentRepo.getAgent(session.agentId).catch(() => null);
        if (agent) {
          this.config.onAgentStatusChange(session.agentId, agent.userId, resultingStatus);
        }
      }
      if (isFirstBoot && activationEstablished && this.config.onSessionStarted) {
        Promise.resolve(this.config.onSessionStarted(session.agentId, session.id)).catch((err: unknown) => {
          logger.warn({ err, sessionId: session.id, agentId: session.agentId }, 'Failed to run onSessionStarted callback');
        });
      }
    }

    // First successful connect and unhealthy recovery both send the latest
    // instance status/context via the reconnect handler.
    if ((shouldBootstrapRecovery || isUnhealthyRecovery) && this.reconnectHandler) {
      this.reconnectHandler.handleReconnect(session.agentId, payload.sessionId).catch(
        (err: unknown) => logger.error({ err, sessionId: payload.sessionId }, 'Reconnect recovery failed'),
      );
    }
  }

  /** Handle pause request from agent */
  async handlePauseRequest(envelope: MessageEnvelope, payload: PauseRequestPayload): Promise<void> {
    const agent = await this.agentRepo.getAgent(envelope.initiatorId);
    if (!agent) return;

    // Idempotent: already paused is success
    if (agent.status === 'paused') return;

    // Session-scoped authorization: only the current runtime session can pause the agent.
    // Defense-in-depth: also checked at broker boundary (processInbound step 3).
    if (envelope.initiatorType === 'agent') {
      const runtimeSessionId = envelope.correlationId;
      const isActive = await this.agentRepo.isActiveSession(agent.id, runtimeSessionId);
      if (!isActive) {
        logger.warn({ agentId: agent.id, sessionId: runtimeSessionId }, 'Pause request rejected — stale runtime session');
        return;
      }
    }

    await this.agentRepo.updateAgent(agent.id, {
      status: 'paused',
      pauseState: {
        reason: payload.reason,
        requestedBy: payload.requestedBy ?? envelope.initiatorType,
        pausedAt: new Date().toISOString(),
      },
    });

    await this.eventPublisher.emitInstanceStatus(agent.id, {
      status: 'paused',
      reason: payload.reason,
      updatedAt: new Date().toISOString(),
    });

    logger.info({ agentId: agent.id, reason: payload.reason }, 'Agent paused');

    // Only fire a platform safety alert when the pause was guardrail- or system-initiated.
    // Agent self-pauses (requestedBy: 'agent') are normal workflow pauses, not safety events.
    const requestedBy = payload.requestedBy ?? envelope.initiatorType;
    const isGuardrailPause = requestedBy === 'guardrail' || requestedBy === 'system';
    if (isGuardrailPause) {
      this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.PAUSED_BY_GUARDRAIL, {
        agentId: agent.id,
        message: `Agent paused by guardrail: ${payload.reason ?? 'no reason given'}`,
      }).catch((err: unknown) => logger.warn({ err }, 'Failed to send paused_by_guardrail alert'));
    }
  }

  /** Handle stop request from agent */
  async handleStopRequest(envelope: MessageEnvelope, payload: StopRequestPayload): Promise<void> {
    const agent = await this.agentRepo.getAgent(envelope.initiatorId);
    if (!agent) return;

    // Idempotent: already stopped is success
    if (agent.status === 'stopped') return;

    // Session-scoped authorization: only the current runtime session can stop the agent.
    // Defense-in-depth: also checked at broker boundary (processInbound step 3).
    if (envelope.initiatorType === 'agent') {
      const runtimeSessionId = envelope.correlationId;
      const isActive = await this.agentRepo.isActiveSession(agent.id, runtimeSessionId);
      if (!isActive) {
        logger.warn({ agentId: agent.id, sessionId: runtimeSessionId }, 'Stop request rejected — stale runtime session');
        return;
      }
    }

    const session = await this.agentRepo.getActiveSession(agent.id);
    if (session) {
      await this.stopSession(session.id);
    } else {
      await this.agentRepo.updateAgent(agent.id, { status: 'stopped' });
      // No active session: notify real-time stream directly (best-effort)
      if (this.config.onAgentStatusChange) {
        this.config.onAgentStatusChange(agent.id, agent.userId, 'stopped');
      }
    }

    logger.info({ agentId: agent.id, reason: payload.reason }, 'Agent stop requested');
  }

  /** Mark a never-connected session as stopped after launch timeout. */
  async handleStartTimeout(sessionId: string): Promise<void> {
    await this.readyPromise;

    const session = await this.agentRepo.getSession(sessionId);
    if (!session || (session.status !== 'starting' && session.status !== 'launching')) {
      return;
    }

    const timedOut = await this.agentRepo.markSessionStartTimedOut(sessionId, new Date(), 'start_timeout');
    if (!timedOut) {
      return;
    }

    await this.finishStartupExpiry(session.agentId, sessionId, 'start_timeout');
  }

  /** P6: whether capacity-aware startup is active for this manager (gate on and Nomad-style observation). */
  isCapacityAwareStartEnabled(): boolean {
    return this.config.capacityAwareStartEnabled === true && this.runtimeLauncher.supportsStartupObservation();
  }

  /** P6: record scheduler registration. NULL-only and stop-aware in the repository. */
  async recordRuntimeRegistered(sessionId: string, registeredAt: Date): Promise<void> {
    await this.readyPromise;
    const recorded = await this.agentRepo.markRuntimeRegistered(sessionId, registeredAt);
    if (recorded) {
      logger.info({ sessionId, registeredAt }, 'Agent runtime registered with scheduler');
    }
  }

  /** P6: record the earliest observed placement. Monotonic in the repository. */
  async recordFirstPlacement(sessionId: string, placedAt: Date, allocationId: string): Promise<void> {
    await this.readyPromise;
    const recorded = await this.agentRepo.recordFirstPlacement(sessionId, placedAt, allocationId);
    if (recorded) {
      logger.info({ sessionId, placedAt, allocationId }, 'Agent runtime first placement recorded');
    }
  }

  /**
   * P6: expire a launching session whose startup deadline passed. The claim only succeeds while the
   * session still has the status and startup facts the deadline was computed from. Returns false when
   * the claim lost a race (stop, heartbeat, or placement), so the caller must re-evaluate.
   */
  async expireStartupDeadline(
    agentId: string,
    sessionId: string,
    expected: {
      status: 'launching';
      runtimeRegisteredAt: Date | null;
      firstPlacedAt: Date | null;
    },
    reason: StartupDeadlineReason,
  ): Promise<boolean> {
    await this.readyPromise;
    const expired = await this.agentRepo.expireStartingSession(sessionId, new Date(), expected, reason);
    if (!expired) {
      return false;
    }
    await this.finishStartupExpiry(agentId, sessionId, reason);
    return true;
  }

  /** Shared tail for a claimed startup expiry: stop the runtime, persist agent state, and notify. */
  private async finishStartupExpiry(agentId: string, sessionId: string, reason: StartupDeadlineReason): Promise<void> {
    await this.runtimeLauncher.stop(sessionId);
    await this.agentRepo.updateAgent(agentId, { status: 'stopped' });

    // Clean up ephemeral runtime keys (do NOT decrement agent:sessions:count —
    // a timed-out session may never have reached first-boot heartbeat).
    if (this.redis) {
      await cleanupEphemeralAgentRedisState(this.redis, agentId);
    }

    logger.warn({ sessionId, agentId, reason }, 'Agent session start timed out');
    // Notify real-time event stream (best-effort)
    if (this.config.onAgentStatusChange) {
      const agent = await this.agentRepo.getAgent(agentId).catch(() => null);
      if (agent) {
        // Start-timeout persists 'stopped' in the DB; emit the same status so UI is consistent.
        this.config.onAgentStatusChange(agentId, agent.userId, 'stopped');
      }
    }

    if (reason !== 'start_timeout') {
      await this.eventPublisher.emitGuardrailTriggered(agentId, {
        scope: 'agent_guardrail',
        code: `startup.${reason}`,
        message: STARTUP_EXPIRY_MESSAGES[reason],
      });
    }

    this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.RUNTIME_FAILED, {
      agentId,
      sessionId,
      message: STARTUP_EXPIRY_MESSAGES[reason],
    }).catch((err: unknown) => logger.warn({ err }, 'Failed to send platform start-timeout alert'));
  }

  /** Mark a session as unhealthy (called by health monitor) */
  async markUnhealthy(sessionId: string): Promise<void> {
    const session = await this.agentRepo.getSession(sessionId);
    if (!session || session.status !== 'running') return;

    await this.agentRepo.updateSession(sessionId, { status: 'unhealthy' });

    // Emit guardrail triggered
    await this.eventPublisher.emitGuardrailTriggered(session.agentId, {
      scope: 'agent_guardrail',
      code: 'heartbeat.timeout',
      message: 'Agent runtime heartbeat lost — new decisions will not be trusted',
    });

    logger.warn({ sessionId, agentId: session.agentId }, 'Agent session marked unhealthy — heartbeat lost');

    this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.RUNTIME_UNHEALTHY, {
      agentId: session.agentId,
      sessionId,
      message: 'Agent runtime heartbeat lost. New decisions will not be accepted until the runtime reconnects.',
    }).catch((err: unknown) => logger.warn({ err }, 'Failed to send platform unhealthy alert'));
  }

  async handleRuntimeFailure(
    sessionId: string,
    agentId: string,
    userId: string | undefined,
    err: unknown,
  ): Promise<void> {
    await this.handleTradingActorFailure({
      sessionId,
      agentId,
      userId,
      err,
      guardrailCode: 'trading_actor.runtime_failed',
      guardrailMessage: 'Agent trading context failed while running — session stopped',
      instanceReason: 'trading_actor_runtime_failed',
      logMessage: 'Agent trading actor failed while running',
      stopFailureLogMessage: 'Failed to stop runtime after trading actor runtime failure',
      platformMessage: 'Agent trading context failed while running — the runtime was stopped.',
    });
  }

  private async handleActivationFailure(
    sessionId: string,
    agentId: string,
    userId: string | undefined,
    err: unknown,
  ): Promise<void> {
    await this.handleTradingActorFailure({
      sessionId,
      agentId,
      userId,
      err,
      guardrailCode: 'trading_actor.start_failed',
      guardrailMessage: 'Agent trading context failed to initialize — session stopped',
      instanceReason: 'trading_actor_start_failed',
      logMessage: 'Agent trading actor failed to initialize',
      stopFailureLogMessage: 'Failed to stop runtime after trading actor initialization failure',
      platformMessage: 'Agent trading context failed to initialize — the runtime was stopped.',
    });
  }

  private async handleTradingActorFailure(args: {
    sessionId: string;
    agentId: string;
    userId: string | undefined;
    err: unknown;
    guardrailCode: string;
    guardrailMessage: string;
    instanceReason: string;
    logMessage: string;
    stopFailureLogMessage: string;
    platformMessage: string;
  }): Promise<void> {
    const {
      sessionId,
      agentId,
      userId,
      err,
      guardrailCode,
      guardrailMessage,
      instanceReason,
      logMessage,
      stopFailureLogMessage,
      platformMessage,
    } = args;
    const detail = err instanceof Error ? err.message : String(err);
    const session = await this.agentRepo.getSession(sessionId);

    if (!session || session.status === 'stopped' || session.status === 'crashed') {
      logger.info({ sessionId, agentId, status: session?.status }, 'Agent trading actor failure ignored — session already terminal');
      return;
    }
    // Deliberate: standby is not a terminal session, so its failures are ignored here and must not
    // crash the agent or stop the runtime. The candidate lifecycle owns standby (Phase 2).
    if (session.status === 'standby') {
      logger.info({ sessionId, agentId }, 'Agent trading actor failure ignored — session is standby and not current');
      return;
    }

    const activeSession = await this.agentRepo.getActiveSession(agentId);
    if (activeSession && activeSession.id !== sessionId) {
      logger.info(
        { sessionId, agentId, activeSessionId: activeSession.id },
        'Agent trading actor failure ignored — a newer session is already active',
      );
      return;
    }

    logger.error({ err, sessionId, agentId }, logMessage);

    await this.runtimeLauncher.stop(sessionId).catch((stopErr: unknown) => {
      logger.warn({ stopErr, sessionId, agentId }, stopFailureLogMessage);
    });

    await this.agentRepo.updateSession(sessionId, {
      status: 'crashed',
      stoppedAt: new Date(),
    });
    await this.agentRepo.updateAgent(agentId, { status: 'crashed' });

    await this.eventPublisher.emitGuardrailTriggered(agentId, {
      scope: 'agent_guardrail',
      code: guardrailCode,
      message: guardrailMessage,
      details: { sessionId, detail },
    });

    await this.eventPublisher.emitInstanceStatus(agentId, {
      status: 'stopped',
      reason: instanceReason,
      updatedAt: new Date().toISOString(),
    });

    if (this.config.onAgentStatusChange && userId) {
      this.config.onAgentStatusChange(agentId, userId, 'crashed');
    }

    this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.RUNTIME_FAILED, {
      agentId,
      sessionId,
      message: platformMessage,
      detail,
    }).catch((alertErr: unknown) => logger.warn({ alertErr }, 'Failed to send platform actor-start failure alert'));
  }
}
