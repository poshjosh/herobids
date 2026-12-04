import { describe, expect, it } from 'vitest';
import {
  UsageBillingConfigSchema,
  BotConfigSchema,
  AgentRuntimePolicySchema,
  StrategySchema,
  LlmParamsSchema,
  TechnicalConfigSchema,
  StrictTechnicalConfigSchema,
  AgentRuntimePolicyOverridesSchema,
  AgentStyleSchema,
  ReasoningLevelSchema,
  PermissionLevelSchema,
  RUNTIME_POLICY_CEILINGS,
  AGENT_STYLE_RUNTIME_DEFAULTS,
  DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL,
  findModelMaxOutputTokens,
  DEFAULT_SCOUT_MAX_TURNS,
  DEFAULT_JUDGE_MAX_TURNS,
  resolveAgentRuntimePolicy,
  CapabilityModeSchema,
  HybridModeSchema,
  AuthorizationModeSchema,
  UnifiedAgentConfigSchema,
  RiskConfigSchema,
  BotRiskSchema,
  ExecutionDefaultsSchema,
  AppConfigSchema,
  NomadConfigSchema,
  PlanLimitsEntitlementsSchema,
  type AgentStyleValue,
  type ReasoningLevel,
} from './schema.js';

// ── Helpers for reasoning-level ordering (mirrors schema.ts internals for testing) ──
const REASONING_LEVEL_ORDER = ['none', 'low', 'medium', 'high'] as const;
function reasoningLevelIndex(level: string): number {
  return REASONING_LEVEL_ORDER.indexOf(level as typeof REASONING_LEVEL_ORDER[number]);
}

describe('UsageBillingConfigSchema', () => {
  it('rejects unknown provider keys in top-up mappings', () => {
    expect(() => UsageBillingConfigSchema.parse({
      topUpProductsByProvider: {
        unknown: [
          { packId: 'starter_500', externalId: 'external_1', cents: 500 },
        ],
      },
    })).toThrow();
  });

  it('allows duplicate pack IDs across providers (same logical product, different payment processing)', () => {
    expect(() => UsageBillingConfigSchema.parse({
      topUpProductsByProvider: {
        stripe: [
          { packId: 'starter_500', externalId: 'price_1', cents: 500 },
        ],
        creem: [
          { packId: 'starter_500', externalId: 'product_1', cents: 500 },
        ],
      },
    })).not.toThrow();
  });

  it('rejects duplicate pack IDs within a single provider', () => {
    expect(() => UsageBillingConfigSchema.parse({
      topUpProductsByProvider: {
        stripe: [
          { packId: 'starter_500', externalId: 'price_1', cents: 500 },
          { packId: 'starter_500', externalId: 'price_2', cents: 750 },
        ],
      },
    })).toThrow();
  });
});

describe('BotConfigSchema', () => {
  const validBase = {
    strategy: { type: 'momentum', decisionMode: 'mechanical' },
    venue: 'hyperliquid',
    symbol: 'SOL/USDC',
  };

  it('accepts valid config with swapAssets', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      venue: 'jupiter',
      venueType: 'swap',
      execution: { mode: 'shadow' },
      swapAssets: { baseAsset: 'SOL', quoteAsset: 'USDC', baseDecimals: 9, quoteDecimals: 6 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.swapAssets).toEqual({ baseAsset: 'SOL', quoteAsset: 'USDC', baseDecimals: 9, quoteDecimals: 6 });
    }
  });

  it('swapAssets is optional — defaults to undefined', () => {
    const result = BotConfigSchema.safeParse(validBase);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.swapAssets).toBeUndefined();
    }
  });

  it('rejects swapAssets with missing baseAsset', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      swapAssets: { quoteAsset: 'USDC' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects swapAssets with missing quoteAsset', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      swapAssets: { baseAsset: 'SOL' },
    });
    expect(result.success).toBe(false);
  });

  it('accepts config without venue and venueType (stamped by broker)', () => {
    const result = BotConfigSchema.safeParse({
      strategy: { type: 'momentum', decisionMode: 'mechanical' },
      symbol: 'SOL/USDC',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.venue).toBeUndefined();
      expect(result.data.venueType).toBeUndefined();
    }
  });

  it('defaults shadowPollIntervalMs to 2000', () => {
    const result = BotConfigSchema.safeParse(validBase);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.shadowPollIntervalMs).toBe(2000);
    }
  });

  it('rejects shadowPollIntervalMs below 100', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      shadowPollIntervalMs: 50,
    });
    expect(result.success).toBe(false);
  });

  it('rejects venueType swap without swapAssets', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      venue: 'jupiter',
      venueType: 'swap',
      execution: { mode: 'shadow' },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toContain('swapAssets');
    }
  });

  it('rejects venueType swap with paper mode', () => {
    const result = BotConfigSchema.safeParse({
      ...validBase,
      venue: 'jupiter',
      venueType: 'swap',
      execution: { mode: 'paper' },
      swapAssets: { baseAsset: 'SOL', quoteAsset: 'USDC', baseDecimals: 9, quoteDecimals: 6 },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path);
      expect(paths).toContainEqual(['execution', 'mode']);
    }
  });
});

describe('AgentRuntimePolicySchema', () => {
  const REQUIRED_RUNTIME_BUDGETS = {
    maxHistoryMessages: 40,
    maxHistoryTokens: 80_000,
    maxRecentToolMessages: 12,
    maxToolResultChars: 8_000,
    maxVisibleToolSchemas: 128,
    maxContextBlockChars: 8_000,
  };

  it('accepts the worker-forwarded llm subtree and applies defaults', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        retry: { maxRetries: 4 },
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.llm.retry.maxRetries).toBe(4);
      expect(result.data.llm.scout.maxHoldDurationMs).toBeUndefined();
      expect(result.data.llm.scout.maxTurns).toBe(50);
      expect(result.data.llm.scout.maxTokens).toBe(1_024);
      expect(result.data.llm.scout.temperature).toBe(0);
      expect(result.data.llm.judge.maxTurns).toBe(500);
      expect(result.data.llm.judge.temperature).toBe(0.3);
      expect(result.data.llm.thinking.deepBudgetTokens).toBe(10_240);
      expect(result.data.llm.timeoutMsPerOutputToken).toBe(6);
      expect(result.data.llm.defaultMaxOutputTokens).toBe(32_000);
      expect(result.data.llm.lengthRecovery.maxRetries).toBe(1);
      expect(result.data.llm.maxOutputTokensByModel['claude-sonnet-4-5']).toBe(64_000);
      expect(result.data.wake.minIntervalMs).toBe(15_000);
      expect(result.data.wake.pollMs).toBe(1_000);
      expect(result.data.marketIntelligence.maxTrackedPerps).toBe(3);
      expect(result.data.marketIntelligence.maxTrackedDexTargets).toBe(3);
      expect(result.data.marketIntelligence.maxRefreshedDexTargetsPerTick).toBe(2);
      expect(result.data.sandboxDefaults.memoryMb).toBe(512);
    }
  });

  it('applies pause defaults and rejects pause values below their minimums', () => {
    const defaults = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: {} });
    expect(defaults.success).toBe(true);
    if (defaults.success) {
      expect(defaults.data.pause.statusPollMs).toBe(30_000);
      expect(defaults.data.pause.maxHeldMessages).toBe(500);
    }

    const tooLow = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      pause: { statusPollMs: 1_000, maxHeldMessages: 1 },
    });
    expect(tooLow.success).toBe(false);
  });

  it('accepts an explicit scout maxHoldDurationMs override', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        scout: { maxHoldDurationMs: 120_000 },
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.llm.scout.maxHoldDurationMs).toBe(120_000);
    }
  });

  it('accepts explicit runtime loop-control overrides', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        scout: { maxTurns: 7, maxTokens: 768, temperature: 0.1 },
        judge: { maxTurns: 12, temperature: 0.6 },
      },
      wake: { minIntervalMs: 20_000, pollMs: 1_500 },
      marketIntelligence: {
        maxTrackedPerps: 4,
        maxTrackedDexTargets: 5,
        maxRefreshedDexTargetsPerTick: 3,
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.llm.scout.maxTurns).toBe(7);
      expect(result.data.llm.scout.maxTokens).toBe(768);
      expect(result.data.llm.scout.temperature).toBe(0.1);
      expect(result.data.llm.judge.maxTurns).toBe(12);
      expect(result.data.llm.judge.temperature).toBe(0.6);
      expect(result.data.wake.minIntervalMs).toBe(20_000);
      expect(result.data.wake.pollMs).toBe(1_500);
      expect(result.data.marketIntelligence.maxTrackedPerps).toBe(4);
      expect(result.data.marketIntelligence.maxTrackedDexTargets).toBe(5);
      expect(result.data.marketIntelligence.maxRefreshedDexTargetsPerTick).toBe(3);
    }
  });

  it('rejects invalid runtime loop-control overrides', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        scout: { maxTurns: 0, maxTokens: 0, temperature: 3 },
        judge: { maxTurns: 0, temperature: -0.1 },
      },
      wake: { minIntervalMs: 500, pollMs: 0 },
      marketIntelligence: {
        maxTrackedPerps: 0,
        maxTrackedDexTargets: 0,
        maxRefreshedDexTargetsPerTick: 0,
      },
    });

    expect(result.success).toBe(false);
  });

  it('accepts optional toolResultFullRetentionTurns and toolResultMaxStaleChars', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: {
        ...REQUIRED_RUNTIME_BUDGETS,
        toolResultFullRetentionTurns: 4,
        toolResultMaxStaleChars: 600,
      },
      llm: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.defaultBudgets.toolResultFullRetentionTurns).toBe(4);
      expect(result.data.defaultBudgets.toolResultMaxStaleChars).toBe(600);
    }
  });

  it('rejects toolResultMaxStaleChars of 0 (min 1)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: {
        ...REQUIRED_RUNTIME_BUDGETS,
        toolResultMaxStaleChars: 0,
      },
      llm: {},
    });

    expect(result.success).toBe(false);
  });

  it('accepts toolResultFullRetentionTurns of 0 (min 0)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: {
        ...REQUIRED_RUNTIME_BUDGETS,
        toolResultFullRetentionTurns: 0,
      },
      llm: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.defaultBudgets.toolResultFullRetentionTurns).toBe(0);
    }
  });

  it('rejects negative toolResultFullRetentionTurns', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: {
        ...REQUIRED_RUNTIME_BUDGETS,
        toolResultFullRetentionTurns: -1,
      },
      llm: {},
    });

    expect(result.success).toBe(false);
  });

  it('rejects missing defaultBudgets', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      llm: {},
    });

    expect(result.success).toBe(false);
  });

  it('runtime loop-control fields are accessible via agent.ts destructuring pattern', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        scout: { maxTurns: 8, maxTokens: 512, temperature: 0.2 },
        judge: { maxTurns: 20, temperature: 0.4 },
      },
      wake: { minIntervalMs: 30_000, pollMs: 2_000 },
      marketIntelligence: { maxRefreshedDexTargetsPerTick: 4 },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    // Mirrors the destructuring pattern used in apps/worker/src/agent.ts.
    // If agent.ts ever reintroduces hardcoded literals, this test still passes —
    // its purpose is to guard the config interface so the fields remain reachable
    // and that overrides flow through to the values the agent uses.
    const agentRuntimePolicy = result.data;
    const scoutLoopConfig = agentRuntimePolicy.llm.scout;
    const judgeLoopConfig = agentRuntimePolicy.llm.judge;
    const marketIntelligencePolicy = agentRuntimePolicy.marketIntelligence;

    expect(scoutLoopConfig.maxTurns).toBe(8);
    expect(judgeLoopConfig.maxTurns).toBe(20);
    expect(marketIntelligencePolicy.maxRefreshedDexTargetsPerTick).toBe(4);
    expect(agentRuntimePolicy.wake.pollMs).toBe(2_000);
    expect(agentRuntimePolicy.wake.minIntervalMs).toBe(30_000);
  });

  // ── promptStyle ─────────────────────────────────────────────────────────

  it('promptStyle defaults to "enriched"', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.promptStyle).toBe('enriched');
    }
  });

  it('promptStyle accepts "classic"', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      promptStyle: 'classic',
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.promptStyle).toBe('classic');
    }
  });

  it('promptStyle rejects invalid values', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      promptStyle: 'legacy',
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
    });
    expect(result.success).toBe(false);
  });

  // ── promptEnrichment ─────────────────────────────────────────────────────

  it('promptEnrichment applies all defaults', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      const pe = result.data.promptEnrichment;
      expect(pe.memory.enabled).toBe(true);
      expect(pe.memory.maxInlineKeys).toBe(12);
      expect(pe.judgeHistory.hybridMaxResponses).toBe(3);
      expect(pe.judgeHistory.tickMaxDisplayed).toBe(10);
      expect(pe.configReference.enabled).toBe(true);
      expect(pe.queuedSignals.enabled).toBe(true);
      expect(pe.queuedSignals.max).toBe(5);
      expect(pe.wakeEmphasis.enabled).toBe(true);
      expect(pe.activityTimeline.enabled).toBe(true);
      expect(pe.activityTimeline.maxEvents).toBe(10);
      expect(pe.conversation.enabled).toBe(true);
      expect(pe.conversation.maxMessages).toBe(8);
      expect(pe.conversation.olderMessageMaxChars).toBe(500);
    }
  });

  it('promptEnrichment memory maxInlineKeys rejects 0 (min 1)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { memory: { maxInlineKeys: 0 } },
    });
    expect(result.success).toBe(false);
  });

  it('promptEnrichment memory maxInlineKeys rejects 51 (max 50)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { memory: { maxInlineKeys: 51 } },
    });
    expect(result.success).toBe(false);
  });

  it('promptEnrichment judgeHistory tickMaxDisplayed rejects 0 (min 1)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { judgeHistory: { tickMaxDisplayed: 0 } },
    });
    expect(result.success).toBe(false);
  });

  it('promptEnrichment judgeHistory tickMaxDisplayed rejects 31 (max 30)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { judgeHistory: { tickMaxDisplayed: 31 } },
    });
    expect(result.success).toBe(false);
  });

  it('promptEnrichment queuedSignals max rejects 0 (min 1)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { queuedSignals: { max: 0 } },
    });
    expect(result.success).toBe(false);
  });

  it('promptEnrichment conversation bounds: maxMessages 2 to 30, olderMessageMaxChars 100 to 2000', () => {
    const parse = (conversation: Record<string, number>) => AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { conversation },
    }).success;

    expect(parse({ maxMessages: 2 })).toBe(true);
    expect(parse({ maxMessages: 30 })).toBe(true);
    expect(parse({ maxMessages: 1 })).toBe(false);
    expect(parse({ maxMessages: 31 })).toBe(false);
    expect(parse({ olderMessageMaxChars: 99 })).toBe(false);
    expect(parse({ olderMessageMaxChars: 2001 })).toBe(false);
  });

  it('promptEnrichment activityTimeline maxEvents rejects 2 (min 3)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { activityTimeline: { maxEvents: 2 } },
    });
    expect(result.success).toBe(false);
  });

  it('applies reminders and nonTradingDefaults defaults', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.reminders.pollIntervalMs).toBe(10_000);
      expect(result.data.reminders.minRepeatIntervalMs).toBe(900_000);
      expect(result.data.reminders.maxRepeatIntervalMs).toBe(2_678_400_000);
      expect(result.data.reminders.maxActivePerAgent).toBe(50);
      expect(result.data.reminders.promptMaxEntries).toBe(10);
      expect(result.data.reminders.coordinatorLeaseTtlSeconds).toBe(30);
      expect(result.data.nonTradingDefaults.tickIntervalMs).toBe(86_400_000);
    }
  });

  it('leaves the run-status hint off by default and shows it from the second judge turn', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.runStatusHint).toEqual({ enabled: false, minTurnsBeforeShown: 1 });
    }
  });

  it('accepts an enabled run-status hint and rejects a negative first turn', () => {
    const enabled = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      runStatusHint: { enabled: true, minTurnsBeforeShown: 0 },
    });
    const negative = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      runStatusHint: { minTurnsBeforeShown: -1 },
    });

    expect(enabled.success).toBe(true);
    expect(negative.success).toBe(false);
  });

  it('defaults the continuation guard to two nudges when the key is missing', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.continuationGuard).toEqual({ maxNudges: 2 });
    }
  });

  it('accepts a configured nudge cap including zero and rejects a negative one', () => {
    const configured = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      continuationGuard: { maxNudges: 5 },
    });
    const zero = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      continuationGuard: { maxNudges: 0 },
    });
    const negative = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      continuationGuard: { maxNudges: -1 },
    });

    expect(configured.success && configured.data.continuationGuard.maxNudges).toBe(5);
    expect(zero.success && zero.data.continuationGuard.maxNudges).toBe(0);
    expect(negative.success).toBe(false);
  });

  it('defaults the skill requirement limits when the key is missing', () => {
    const result = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: {} });
    expect(result.success && result.data.skillRequirements).toEqual({ maxAutoAssigned: 5, maxWordsPerSkill: 10, brokerTimeoutSeconds: 15 });
  });
  it('accepts skill requirement limits up to their ceilings and rejects a value above one', () => {
    const parse = (skillRequirements: unknown) => AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: {}, skillRequirements });
    expect(parse({ maxAutoAssigned: 0 }).success).toBe(true);
    expect(parse({ maxAutoAssigned: 8, maxWordsPerSkill: 20, brokerTimeoutSeconds: 60 }).success).toBe(true);
    expect(parse({ maxAutoAssigned: 9 }).success).toBe(false);
    expect(parse({ maxWordsPerSkill: 21 }).success).toBe(false);
    expect(parse({ brokerTimeoutSeconds: 61 }).success).toBe(false);
    expect(parse({ brokerTimeoutSeconds: 0 }).success).toBe(false);
  });
  it('defaults the skill index description limit and keeps it within its ceiling', () => {
    const parse = (skillIndex?: unknown) => AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: {}, ...(skillIndex === undefined ? {} : { skillIndex }) });
    expect(parse().success && parse().data?.skillIndex).toEqual({ descriptionMaxChars: 300 });
    expect(parse({ descriptionMaxChars: 1000 }).success).toBe(true);
    expect(parse({ descriptionMaxChars: 40 }).success).toBe(true);
    expect(parse({ descriptionMaxChars: 1001 }).success).toBe(false);
    expect(parse({ descriptionMaxChars: 39 }).success).toBe(false);
  });
  it('defaults the read_skill heading limits and keeps them within their ceilings', () => {
    const parse = (skillRead?: unknown) => AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: {}, ...(skillRead === undefined ? {} : { skillRead }) });
    expect(parse().success && parse().data?.skillRead).toEqual({ maxHeadings: 200, headingMaxChars: 120 });
    expect(parse({ maxHeadings: 1000, headingMaxChars: 500 }).success).toBe(true);
    expect(parse({ maxHeadings: 1, headingMaxChars: 20 }).success).toBe(true);
    expect(parse({ maxHeadings: 1001 }).success).toBe(false);
    expect(parse({ maxHeadings: 0 }).success).toBe(false);
    expect(parse({ headingMaxChars: 501 }).success).toBe(false);
    expect(parse({ headingMaxChars: 19 }).success).toBe(false);
  });
  it('rejects reminders when minRepeatIntervalMs exceeds maxRepeatIntervalMs', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {},
      reminders: {
        minRepeatIntervalMs: 2_678_400_000,
        maxRepeatIntervalMs: 900_000,
      },
    });

    expect(result.success).toBe(false);
  });

  it('promptEnrichment activityTimeline maxEvents rejects 31 (max 30)', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      promptEnrichment: { activityTimeline: { maxEvents: 31 } },
    });
    expect(result.success).toBe(false);
  });

  it('merges the operator model output table over the built-in one', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: {
        maxOutputTokensByModel: { 'my-model': 16_000, 'Claude-Sonnet-4.5': 32_000 },
        timeoutMsPerOutputToken: 0,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.llm.maxOutputTokensByModel).toEqual({
        ...DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL,
        'my-model': 16_000,
        'claude-sonnet-4-5': 32_000,
      });
      expect(result.data.llm.timeoutMsPerOutputToken).toBe(0);
    }
  });

  it('rejects a maximum call timeout above 30 minutes', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: { maxCallTimeoutMs: 1_800_001 },
    });
    expect(result.success).toBe(false);
  });

  it('includes the Claude 3 output maximums in the default model table', () => {
    expect(DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL).toMatchObject({
      'claude-3-5-sonnet': 8_192,
      'claude-3-7-sonnet': 64_000,
      'claude-3-opus': 4_096,
      'claude-3-haiku': 4_096,
      'claude-3-5-haiku': 8_192,
    });
  });

  it('defaults the maximum call timeout and rejects a per-token timeout above 60 ms', () => {
    const defaults = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS });
    expect(defaults.success && defaults.data.llm.maxCallTimeoutMs).toBe(600_000);
    const tooSlow = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: { timeoutMsPerOutputToken: 61 },
    });
    expect(tooSlow.success).toBe(false);
  });

  it('rejects a model output maximum below 1', () => {
    const result = AgentRuntimePolicySchema.safeParse({
      defaultBudgets: REQUIRED_RUNTIME_BUDGETS,
      llm: { maxOutputTokensByModel: { 'my-model': 0 } },
    });
    expect(result.success).toBe(false);
  });

  it('defaults length recovery to one retry, accepts 0 and rejects a negative count', () => {
    const defaults = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS });
    expect(defaults.success && defaults.data.llm.lengthRecovery.maxRetries).toBe(1);
    const off = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: { lengthRecovery: { maxRetries: 0 } } });
    expect(off.success && off.data.llm.lengthRecovery.maxRetries).toBe(0);
    const negative = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: { lengthRecovery: { maxRetries: -1 } } });
    expect(negative.success).toBe(false);
    const tooMany = AgentRuntimePolicySchema.safeParse({ defaultBudgets: REQUIRED_RUNTIME_BUDGETS, llm: { lengthRecovery: { maxRetries: 4 } } });
    expect(tooMany.success).toBe(false);
  });
});

describe('StrategySchema', () => {
  it('accepts momentum strategy with mechanical decisionMode', () => {
    const result = StrategySchema.safeParse({ type: 'momentum', decisionMode: 'mechanical' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('momentum');
      expect(result.data.decisionMode).toBe('mechanical');
    }
  });

  it('accepts momentum strategy with llm decisionMode', () => {
    const result = StrategySchema.safeParse({ type: 'momentum', decisionMode: 'llm' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('momentum');
      expect(result.data.decisionMode).toBe('llm');
    }
  });

  it('accepts dca strategy without decisionMode (timer-driven)', () => {
    const result = StrategySchema.safeParse({ type: 'dca' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('dca');
      expect(result.data.decisionMode).toBeUndefined();
    }
  });

  it('accepts all trading styles with decisionMode', () => {
    const styles = ['range', 'contrarian', 'swing', 'scalper'] as const;
    for (const style of styles) {
      const result = StrategySchema.safeParse({ type: style, decisionMode: 'mechanical' });
      expect(result.success).toBe(true);
    }
  });

  it('rejects non-DCA strategy without decisionMode', () => {
    const result = StrategySchema.safeParse({ type: 'momentum' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toContain('decisionMode');
    }
  });

  it('rejects invalid trading style', () => {
    const result = StrategySchema.safeParse({ type: 'unknown', decisionMode: 'mechanical' });
    expect(result.success).toBe(false);
  });

  it('rejects missing type field', () => {
    const result = StrategySchema.safeParse({ decisionMode: 'mechanical' });
    expect(result.success).toBe(false);
  });

  it('accepts strategy with params', () => {
    const result = StrategySchema.safeParse({
      type: 'momentum',
      decisionMode: 'mechanical',
      params: { lookbackPeriod: 10, threshold: 0.05 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.params?.lookbackPeriod).toBe(10);
    }
  });

  it('accepts strategy stringified as the old "type" was a string — new schema requires object', () => {
    // This tests the error message when agent sends strategy as a string
    const result = StrategySchema.safeParse('momentum');
    expect(result.success).toBe(false);
  });
});

describe('LlmParamsSchema', () => {
  it('rejects empty object (requires provider and model)', () => {
    const result = LlmParamsSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('accepts minimal valid config', () => {
    const result = LlmParamsSchema.safeParse({ provider: 'openai', model: 'gpt-4' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxTokens).toBe(1024);
      expect(result.data.timeoutMs).toBe(30_000);
      expect(result.data.positionSize).toBe('1');
    }
  });

  it('rejects non-integer maxTokens', () => {
    const result = LlmParamsSchema.safeParse({ provider: 'openai', model: 'gpt-4', maxTokens: 1.5 });
    expect(result.success).toBe(false);
  });
});

describe('StrategySchema (BotConfigSchema.strategy)', () => {
  it('accepts momentum with mechanical decisionMode and accepts type-specific params in params', () => {
    const result = StrategySchema.safeParse({ type: 'momentum', decisionMode: 'mechanical', params: { lookbackPeriod: 10 } });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('momentum');
      expect(result.data.decisionMode).toBe('mechanical');
    }
  });

  it('allows params to carry any trading-style tuning data', () => {
    const result = StrategySchema.safeParse({
      type: 'momentum',
      decisionMode: 'mechanical',
      params: { lookbackPeriod: 10, threshold: 0.05, positionSize: '2.5' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.params).toEqual({
        lookbackPeriod: 10,
        threshold: 0.05,
        positionSize: '2.5',
      });
    }
  });

  it('rejects invalid type string', () => {
    const result = StrategySchema.safeParse({ type: 'llm', decisionMode: 'mechanical' });
    expect(result.success).toBe(false);
  });

  it('rejects momentum without decisionMode (non-DCA)', () => {
    const result = StrategySchema.safeParse({ type: 'momentum' });
    expect(result.success).toBe(false);
  });

  it('accepts dca without decisionMode', () => {
    const result = StrategySchema.safeParse({ type: 'dca' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('dca');
      expect(result.data.decisionMode).toBeUndefined();
    }
  });

  it('passes params through as-is — params are intentionally unvalidated (flexible tuning)', () => {
    // params is z.record(z.unknown()) by design — each trading style has its
    // own tuning surface and no single param schema fits all. Validation of
    // type-specific params is done at the strategy execution layer, not at config parse time.
    const result = StrategySchema.safeParse({
      type: 'momentum',
      decisionMode: 'mechanical',
      params: { lookbackPeriod: -1, threshold: 'invalid', extraField: true },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.params).toEqual({
        lookbackPeriod: -1,
        threshold: 'invalid',
        extraField: true,
      });
    }
  });
});

describe('LlmParamsSchema', () => {
  it('requires provider and model', () => {
    const result = LlmParamsSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('applies defaults for optional numeric fields', () => {
    const result = LlmParamsSchema.safeParse({ provider: 'openai', model: 'gpt-4' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxTokens).toBe(1024);
      expect(result.data.timeoutMs).toBe(30_000);
      expect(result.data.positionSize).toBe('1');
    }
  });

  it('rejects maxTokens as float', () => {
    const result = LlmParamsSchema.safeParse({ provider: 'x', model: 'y', maxTokens: 10.5 });
    expect(result.success).toBe(false);
  });
});

describe('TechnicalConfigSchema', () => {
  it('defaults autonomousExit to false', () => {
    const result = TechnicalConfigSchema.safeParse({
      filters: { venue: 'hyperliquid', venueType: 'orderbook' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.autonomousExit).toBe(false);
    }
  });

  it('accepts explicit autonomousExit true', () => {
    const result = TechnicalConfigSchema.safeParse({
      filters: { venue: 'hyperliquid', venueType: 'orderbook' },
      autonomousExit: true,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.autonomousExit).toBe(true);
    }
  });
});

describe('TechnicalConfigSchema — defaults', () => {
  const minimal = { filters: { venue: 'hyperliquid', venueType: 'orderbook' } };

  it('defaults scanBatchSize to 5', () => {
    const result = TechnicalConfigSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scanBatchSize).toBe(5);
    }
  });

  it('defaults scanIntervalMs to 60_000', () => {
    const result = TechnicalConfigSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scanIntervalMs).toBe(60_000);
    }
  });

  it('defaults candles to { interval: "15m", limit: 100 }', () => {
    const result = TechnicalConfigSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.candles).toEqual({ interval: '15m', limit: 100 });
    }
  });

  it('defaults signalBias to "trend-following"', () => {
    const result = TechnicalConfigSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.signalBias).toBe('trend-following');
    }
  });

  it('defaults indicators to {}', () => {
    const result = TechnicalConfigSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.indicators).toBeDefined();
      expect(typeof result.data.indicators).toBe('object');
      expect(result.data.indicators).not.toBeNull();
    }
  });
});

describe('StrictTechnicalConfigSchema', () => {
  const minimalValid = {
    filters: { venue: 'hyperliquid', venueType: 'orderbook' as const },
    indicators: {},
    candles: {},
    signalBias: 'trend-following' as const,
    scanIntervalMs: 60_000,
    scanBatchSize: 5,
    autonomousExit: false,
  };

  it('accepts a fully-specified scanner-gated config', () => {
    const result = StrictTechnicalConfigSchema.safeParse(minimalValid);
    expect(result.success).toBe(true);
  });

  it('rejects config missing scanBatchSize', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).scanBatchSize;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('rejects config missing scanIntervalMs', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).scanIntervalMs;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('rejects config missing signalBias', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).signalBias;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('rejects config missing autonomousExit', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).autonomousExit;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('rejects config missing indicators object', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).indicators;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('rejects config missing candles object', () => {
    const missing = { ...minimalValid };
    delete (missing as Record<string, unknown>).candles;
    const result = StrictTechnicalConfigSchema.safeParse(missing);
    expect(result.success).toBe(false);
  });

  it('allows inner candles fields (interval, limit) to be absent — they default within the object', () => {
    const result = StrictTechnicalConfigSchema.safeParse({
      ...minimalValid,
      candles: {}, // no interval, no limit provided
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.candles.interval).toBe('15m');
      expect(result.data.candles.limit).toBe(100);
    }
  });

  it('accepts a realistic scanner-gated config with all fields populated', () => {
    const result = StrictTechnicalConfigSchema.safeParse({
      filters: {
        venue: 'hyperliquid',
        venueType: 'orderbook',
        minVolume24hUsd: 1_000_000,
        symbols: ['BTC', 'ETH'],
        excludeSymbols: ['DOGE'],
      },
      indicators: {
        rsi: { period: 14, overbought: 70, oversold: 30, enabled: true },
        macd: { fast: 12, slow: 26, signal: 9, enabled: true },
        volume: { enabled: true, threshold: 1.5 },
        choch: { enabled: true, lookback: 20 },
        supportResistance: { enabled: true, lookback: 50 },
        vwap: { enabled: false },
        priceAction: { enabled: true },
        confidence: {},
      },
      candles: { interval: '1h', limit: 100 },
      signalBias: 'trend-following',
      scanIntervalMs: 120_000,
      scanBatchSize: 10,
      autonomousExit: true,
    });
    expect(result.success).toBe(true);
  });

  it('rejects scanBatchSize of 0 (below min of 1)', () => {
    const result = StrictTechnicalConfigSchema.safeParse({
      ...minimalValid,
      scanBatchSize: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects scanIntervalMs below 10_000', () => {
    const result = StrictTechnicalConfigSchema.safeParse({
      ...minimalValid,
      scanIntervalMs: 5_000,
    });
    expect(result.success).toBe(false);
  });
});

// ── Per-agent runtime policy ────────────────────────────────────────────────

describe('AgentStyleSchema', () => {
  it('accepts valid styles', () => {
    expect(AgentStyleSchema.safeParse('careful').success).toBe(true);
    expect(AgentStyleSchema.safeParse('balanced').success).toBe(true);
    expect(AgentStyleSchema.safeParse('bold').success).toBe(true);
  });

  it('rejects invalid styles', () => {
    expect(AgentStyleSchema.safeParse('aggressive').success).toBe(false);
    expect(AgentStyleSchema.safeParse('').success).toBe(false);
  });
});

describe('AgentRuntimePolicyOverridesSchema', () => {
  it('accepts empty object (no overrides)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutMaxTurns).toBeUndefined();
    }
  });

  it('accepts a single override field', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ scoutMaxTurns: 50 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutMaxTurns).toBe(50);
      expect(result.data.judgeMaxTurns).toBeUndefined();
    }
  });

  it('accepts multiple override fields', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutMaxTurns: 50,
      maxHistoryTokens: 60_000,
      weekendPause: false,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutMaxTurns).toBe(50);
      expect(result.data.maxHistoryTokens).toBe(60_000);
      expect(result.data.weekendPause).toBe(false);
    }
  });

  it('rejects scoutMaxTurns below minimum (1)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ scoutMaxTurns: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects scoutMaxTurns above operator ceiling (500)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ scoutMaxTurns: 501 });
    expect(result.success).toBe(false);
  });

  it('accepts scoutMaxTurns at operator ceiling (500)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ scoutMaxTurns: 500 });
    expect(result.success).toBe(true);
  });

  it('rejects judgeMaxTurns above operator ceiling (10000)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ judgeMaxTurns: 10_001 });
    expect(result.success).toBe(false);
  });

  it('accepts judgeMaxTurns at operator ceiling (10000)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ judgeMaxTurns: 10_000 });
    expect(result.success).toBe(true);
  });

  it('rejects maxHistoryTokens above operator ceiling (160000)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ maxHistoryTokens: 160_001 });
    expect(result.success).toBe(false);
  });

  it('accepts null to signal reset-to-default', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ scoutMaxTurns: null });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutMaxTurns).toBeNull();
    }
  });

  it('rejects negative maxHoldDurationMs', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ maxHoldDurationMs: -1 });
    expect(result.success).toBe(false);
  });

  it('accepts maxHoldDurationMs of 0 (no forced escalation)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ maxHoldDurationMs: 0 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxHoldDurationMs).toBe(0);
    }
  });

  it('rejects invalid allowedHoursUtc values', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ allowedHoursUtc: [25] });
    expect(result.success).toBe(false);
  });

  it('accepts valid allowedHoursUtc', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ allowedHoursUtc: [0, 8, 16, 23] });
    expect(result.success).toBe(true);
  });

  it('accepts tradingSessions in AgentRuntimePolicyOverridesSchema', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      tradingSessions: ['asia', 'london'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown session name', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      tradingSessions: ['bogus'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts empty tradingSessions array', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      tradingSessions: [],
    });
    expect(result.success).toBe(true);
  });

  it('accepts tradingSessions null', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      tradingSessions: null,
    });
    expect(result.success).toBe(true);
  });
});

describe('AGENT_STYLE_RUNTIME_DEFAULTS', () => {
  it('has entries for all three styles', () => {
    const styles: AgentStyleValue[] = ['careful', 'balanced', 'bold'];
    for (const style of styles) {
      expect(AGENT_STYLE_RUNTIME_DEFAULTS[style]).toBeDefined();
    }
  });

  it('careful has conservative defaults', () => {
    const d = AGENT_STYLE_RUNTIME_DEFAULTS.careful;
    expect(d.scoutMaxTurns).toBe(50);
    expect(d.judgeMaxTurns).toBe(500);
    expect(d.maxHistoryTokens).toBe(40_000);
    expect(d.weekendPause).toBe(false);
    expect(d.allowedHoursUtc).toEqual([]);  // careful no longer restricts hours
    expect(d.costPreset).toBe('minimal');
  });

  it('balanced has moderate defaults', () => {
    const d = AGENT_STYLE_RUNTIME_DEFAULTS.balanced;
    expect(d.scoutMaxTurns).toBe(50);
    expect(d.judgeMaxTurns).toBe(500);
    expect(d.maxHistoryTokens).toBe(80_000);
    expect(d.costPreset).toBe('standard');
  });

  it('bold has aggressive defaults', () => {
    const d = AGENT_STYLE_RUNTIME_DEFAULTS.bold;
    expect(d.scoutMaxTurns).toBe(50);
    expect(d.judgeMaxTurns).toBe(500);
    expect(d.maxHistoryTokens).toBe(160_000);
    expect(d.weekendPause).toBe(false);
    expect(d.costPreset).toBe('premium');
  });

  it('every style uses the shared default turn caps, so the style and operator tiers agree', () => {
    expect(DEFAULT_SCOUT_MAX_TURNS).toBe(50);
    expect(DEFAULT_JUDGE_MAX_TURNS).toBe(500);
    for (const style of ['careful', 'balanced', 'bold'] as const) {
      expect(AGENT_STYLE_RUNTIME_DEFAULTS[style].scoutMaxTurns).toBe(DEFAULT_SCOUT_MAX_TURNS);
      expect(AGENT_STYLE_RUNTIME_DEFAULTS[style].judgeMaxTurns).toBe(DEFAULT_JUDGE_MAX_TURNS);
    }
  });
  it('all defaults are within operator ceilings', () => {
    for (const style of ['careful', 'balanced', 'bold'] as const) {
      const d = AGENT_STYLE_RUNTIME_DEFAULTS[style];
      expect(d.scoutMaxTurns).toBeLessThanOrEqual(RUNTIME_POLICY_CEILINGS.scoutMaxTurns);
      expect(d.judgeMaxTurns).toBeLessThanOrEqual(RUNTIME_POLICY_CEILINGS.judgeMaxTurns);
      expect(d.maxHistoryTokens).toBeLessThanOrEqual(RUNTIME_POLICY_CEILINGS.maxHistoryTokens);
      expect(d.maxHoldDurationMs).toBeLessThanOrEqual(RUNTIME_POLICY_CEILINGS.maxHoldDurationMs);
      // Reasoning-level ceilings
      expect(reasoningLevelIndex(d.scoutReasoning)).toBeLessThanOrEqual(
        reasoningLevelIndex(RUNTIME_POLICY_CEILINGS.scoutReasoningMax),
      );
      expect(reasoningLevelIndex(d.judgeReasoning)).toBeLessThanOrEqual(
        reasoningLevelIndex(RUNTIME_POLICY_CEILINGS.judgeReasoningMax),
      );
    }
  });
});

describe('resolveAgentRuntimePolicy', () => {
  it('returns balanced defaults when style is undefined', () => {
    const resolved = resolveAgentRuntimePolicy(undefined, null);
    expect(resolved.scoutMaxTurns).toBe(50);
    expect(resolved.judgeMaxTurns).toBe(500);
  });

  it('returns balanced defaults when style is null', () => {
    const resolved = resolveAgentRuntimePolicy(null, null);
    expect(resolved.scoutMaxTurns).toBe(50);
  });

  it('returns balanced defaults when style is invalid', () => {
    const resolved = resolveAgentRuntimePolicy('aggressive', null);
    expect(resolved.scoutMaxTurns).toBe(50);
  });

  it('returns bold defaults for bold style', () => {
    const resolved = resolveAgentRuntimePolicy('bold', null);
    expect(resolved.scoutMaxTurns).toBe(50);
    expect(resolved.judgeMaxTurns).toBe(500);
    expect(resolved.maxHistoryTokens).toBe(160_000);
    expect(resolved.weekendPause).toBe(false);
  });

  it('returns careful defaults for careful style', () => {
    const resolved = resolveAgentRuntimePolicy('careful', null);
    expect(resolved.scoutMaxTurns).toBe(50);
    expect(resolved.weekendPause).toBe(false);
  });

  it('overrides win over style defaults', () => {
    const resolved = resolveAgentRuntimePolicy('bold', { scoutMaxTurns: 25 });
    expect(resolved.scoutMaxTurns).toBe(25); // override wins
    expect(resolved.judgeMaxTurns).toBe(500); // style default preserved
  });

  it('multiple overrides all win', () => {
    const resolved = resolveAgentRuntimePolicy('balanced', {
      scoutMaxTurns: 15,
      maxHistoryTokens: 10_000,
      weekendPause: false,
    });
    expect(resolved.scoutMaxTurns).toBe(15);
    expect(resolved.maxHistoryTokens).toBe(10_000);
    expect(resolved.weekendPause).toBe(false);
    // style defaults for non-overridden fields
    expect(resolved.judgeMaxTurns).toBe(500);
    expect(resolved.maxHistoryMessages).toBe(40);
  });

  it('handles empty overrides object', () => {
    const resolved = resolveAgentRuntimePolicy('careful', {});
    expect(resolved.scoutMaxTurns).toBe(50);
    expect(resolved.maxHoldDurationMs).toBe(27_000_000);  // careful: 5 × tick interval (90 min → 450 min)
  });
});

// ── ReasoningLevel ──────────────────────────────────────────────────────────

describe('ReasoningLevelSchema', () => {
  it('accepts all valid reasoning levels', () => {
    const levels: ReasoningLevel[] = ['none', 'low', 'medium', 'high'];
    for (const level of levels) {
      expect(ReasoningLevelSchema.safeParse(level).success).toBe(true);
    }
  });

  it('rejects invalid reasoning levels', () => {
    expect(ReasoningLevelSchema.safeParse('off').success).toBe(false);
    expect(ReasoningLevelSchema.safeParse('extreme').success).toBe(false);
    expect(ReasoningLevelSchema.safeParse('').success).toBe(false);
    expect(ReasoningLevelSchema.safeParse(0).success).toBe(false);
    expect(ReasoningLevelSchema.safeParse(null).success).toBe(false);
  });
});

describe('AgentRuntimePolicyOverridesSchema — reasoning', () => {
  it('accepts scoutReasoning and judgeReasoning as nullable optional', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutReasoning: 'low',
      judgeReasoning: 'high',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutReasoning).toBe('low');
      expect(result.data.judgeReasoning).toBe('high');
    }
  });

  // ── Operator ceiling enforcement ──

  it('rejects scoutReasoning high (exceeds medium ceiling)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutReasoning: 'high',
    });
    expect(result.success).toBe(false);
  });

  it('accepts scoutReasoning medium (at ceiling)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutReasoning: 'medium',
    });
    expect(result.success).toBe(true);
  });

  it('accepts judgeReasoning high (at ceiling)', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      judgeReasoning: 'high',
    });
    expect(result.success).toBe(true);
  });

  // ── end ceiling enforcement ──

  it('accepts null scoutReasoning and judgeReasoning', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutReasoning: null,
      judgeReasoning: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutReasoning).toBeNull();
      expect(result.data.judgeReasoning).toBeNull();
    }
  });

  it('defaults to undefined when not provided', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scoutReasoning).toBeUndefined();
      expect(result.data.judgeReasoning).toBeUndefined();
    }
  });

  it('rejects invalid reasoning level', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      scoutReasoning: 'extreme',
    });
    expect(result.success).toBe(false);
  });
});

describe('findModelMaxOutputTokens', () => {
  it('uses the table entry for a known model, with or without a provider prefix or a dotted version', () => {
    expect(findModelMaxOutputTokens('anthropic/claude-sonnet-4-5')).toBe(64_000);
    expect(findModelMaxOutputTokens('claude-sonnet-4-5-20250929')).toBe(64_000);
    expect(findModelMaxOutputTokens('anthropic/claude-sonnet-4.5')).toBe(64_000);
  });

  it('prefers the most specific matching key', () => {
    expect(findModelMaxOutputTokens('claude-opus-4-5')).toBe(64_000);
    expect(findModelMaxOutputTokens('claude-opus-4-20250514')).toBe(32_000);
    expect(findModelMaxOutputTokens('anthropic/claude-3.5-sonnet')).toBe(8_192);
    expect(findModelMaxOutputTokens('claude-3-haiku-20240307')).toBe(4_096);
  });

  it('matches a key only between separators or the ends of the model ID', () => {
    const table = { 'gpt-4': 8_192 };
    expect(findModelMaxOutputTokens('openai/gpt-4o', table)).toBeUndefined();
    expect(findModelMaxOutputTokens('chatgpt-4', table)).toBeUndefined();
    expect(findModelMaxOutputTokens('gpt-4:extended', table)).toBe(8_192);
    expect(findModelMaxOutputTokens('gpt-4@2024', table)).toBe(8_192);
    expect(findModelMaxOutputTokens('ft:gpt-4', table)).toBe(8_192);
    expect(findModelMaxOutputTokens('org-gpt-4', table)).toBe(8_192);
  });

  it('covers the default scout model and Claude Haiku 5.5', () => {
    expect(findModelMaxOutputTokens('xiaomi/mimo-v2.6-flash')).toBe(131_072);
    expect(findModelMaxOutputTokens('anthropic/claude-haiku-5.5')).toBe(128_000);
  });

  it('returns undefined for a model not in the table', () => {
    expect(findModelMaxOutputTokens('qwen3.6:35b-a3b-q4_K_M')).toBeUndefined();
  });
});

describe('AGENT_STYLE_RUNTIME_DEFAULTS — reasoning', () => {
  it('careful style thinks least: scout none, judge low', () => {
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.careful.scoutReasoning).toBe('none');
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.careful.judgeReasoning).toBe('low');
  });

  it('balanced style uses scout low, judge medium', () => {
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.balanced.scoutReasoning).toBe('low');
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.balanced.judgeReasoning).toBe('medium');
  });

  it('bold style thinks most: scout medium, judge high', () => {
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.bold.scoutReasoning).toBe('medium');
    expect(AGENT_STYLE_RUNTIME_DEFAULTS.bold.judgeReasoning).toBe('high');
  });
});

describe('resolveAgentRuntimePolicy — reasoning', () => {
  it('returns style default when no overrides', () => {
    const resolved = resolveAgentRuntimePolicy('careful', null);
    expect(resolved.scoutReasoning).toBe('none');
    expect(resolved.judgeReasoning).toBe('low');
  });

  it('null override falls back to style default', () => {
    const resolved = resolveAgentRuntimePolicy('balanced', {
      scoutReasoning: null,
      judgeReasoning: null,
    });
    expect(resolved.scoutReasoning).toBe('low'); // balanced default
    expect(resolved.judgeReasoning).toBe('medium'); // balanced default
  });

  it('undefined override falls back to style default', () => {
    const resolved = resolveAgentRuntimePolicy('bold', {});
    expect(resolved.scoutReasoning).toBe('medium'); // bold default
    expect(resolved.judgeReasoning).toBe('high'); // bold default
  });

  it('explicit override wins over style default', () => {
    const resolved = resolveAgentRuntimePolicy('careful', {
      scoutReasoning: 'medium',
      judgeReasoning: 'high',
    });
    expect(resolved.scoutReasoning).toBe('medium');
    expect(resolved.judgeReasoning).toBe('high');
  });

  it('partial override: one explicit, one style default', () => {
    const resolved = resolveAgentRuntimePolicy('balanced', {
      judgeReasoning: 'high',
    });
    expect(resolved.scoutReasoning).toBe('low'); // balanced default
    expect(resolved.judgeReasoning).toBe('high'); // override
  });

  it('falls back to balanced reasoning defaults when style is invalid', () => {
    const resolved = resolveAgentRuntimePolicy('aggressive', null);
    expect(resolved.scoutReasoning).toBe('low'); // balanced default
    expect(resolved.judgeReasoning).toBe('medium'); // balanced default
  });
});

// ── Adaptive reasoning ──────────────────────────────────────────────────────

describe('adaptive reasoning defaults', () => {
  it('AGENT_STYLE_RUNTIME_DEFAULTS has adaptScoutReasoning true for all styles', () => {
    for (const style of ['careful', 'balanced', 'bold'] as const) {
      expect(AGENT_STYLE_RUNTIME_DEFAULTS[style].adaptScoutReasoning).toBe(true);
    }
  });

  it('AGENT_STYLE_RUNTIME_DEFAULTS has adaptJudgeReasoning true for all styles', () => {
    for (const style of ['careful', 'balanced', 'bold'] as const) {
      expect(AGENT_STYLE_RUNTIME_DEFAULTS[style].adaptJudgeReasoning).toBe(true);
    }
  });

  it('AgentRuntimePolicyOverridesSchema accepts adaptScoutReasoning boolean', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ adaptScoutReasoning: false });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.adaptScoutReasoning).toBe(false);
    }
  });

  it('AgentRuntimePolicyOverridesSchema accepts adaptJudgeReasoning boolean', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({ adaptJudgeReasoning: false });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.adaptJudgeReasoning).toBe(false);
    }
  });

  it('AgentRuntimePolicyOverridesSchema accepts null for adaptive fields', () => {
    const result = AgentRuntimePolicyOverridesSchema.safeParse({
      adaptScoutReasoning: null,
      adaptJudgeReasoning: null,
    });
    expect(result.success).toBe(true);
  });

  it('resolveAgentRuntimePolicy returns adaptive defaults when no overrides', () => {
    const resolved = resolveAgentRuntimePolicy('balanced', null);
    expect(resolved.adaptScoutReasoning).toBe(true);
    expect(resolved.adaptJudgeReasoning).toBe(true);
  });

  it('resolveAgentRuntimePolicy allows overrides to set adaptive flags to false', () => {
    const resolved = resolveAgentRuntimePolicy('balanced', {
      adaptScoutReasoning: false,
      adaptJudgeReasoning: false,
    });
    expect(resolved.adaptScoutReasoning).toBe(false);
    expect(resolved.adaptJudgeReasoning).toBe(false);
  });

  it('resolveAgentRuntimePolicy falls back to style default when adaptive override is null', () => {
    const resolved = resolveAgentRuntimePolicy('bold', {
      adaptScoutReasoning: null,
      adaptJudgeReasoning: null,
    });
    expect(resolved.adaptScoutReasoning).toBe(true); // bold default
    expect(resolved.adaptJudgeReasoning).toBe(true); // bold default
  });
});

// ── Hybrid mode split (004) — CapabilityMode / HybridMode ───────────────────

describe('CapabilityModeSchema', () => {
  it('accepts "intelligence"', () => {
    expect(CapabilityModeSchema.safeParse('intelligence').success).toBe(true);
  });

  it('accepts "hybrid"', () => {
    expect(CapabilityModeSchema.safeParse('hybrid').success).toBe(true);
  });

  it('rejects invalid values', () => {
    expect(CapabilityModeSchema.safeParse('technical').success).toBe(false);
    expect(CapabilityModeSchema.safeParse('').success).toBe(false);
    expect(CapabilityModeSchema.safeParse(0).success).toBe(false);
    expect(CapabilityModeSchema.safeParse(null).success).toBe(false);
  });
});

describe('HybridModeSchema', () => {
  it('accepts "mixed"', () => {
    expect(HybridModeSchema.safeParse('mixed').success).toBe(true);
  });

  it('accepts "scanner_gated"', () => {
    expect(HybridModeSchema.safeParse('scanner_gated').success).toBe(true);
  });

  it('rejects invalid values', () => {
    expect(HybridModeSchema.safeParse('intelligence').success).toBe(false);
    expect(HybridModeSchema.safeParse('').success).toBe(false);
    expect(HybridModeSchema.safeParse(null).success).toBe(false);
  });
});

describe('UnifiedAgentConfigSchema — capabilityMode / hybridMode', () => {
  const validTechnical = {
    filters: { venue: 'hyperliquid', venueType: 'orderbook' as const },
  };

  it('defaults capabilityMode to "intelligence" and hybridMode to undefined', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter', lightModel: 'test' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.capabilityMode).toBe('intelligence');
      expect(result.data.hybridMode).toBeUndefined();
    }
  });

  it('accepts capabilityMode "hybrid" with technical config', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      technical: validTechnical,
      capabilityMode: 'hybrid',
    });
    expect(result.success).toBe(true);
  });

  it('accepts capabilityMode "hybrid" with hybridMode "mixed"', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      technical: validTechnical,
      capabilityMode: 'hybrid',
      hybridMode: 'mixed',
    });
    expect(result.success).toBe(true);
  });

  it('accepts capabilityMode "hybrid" with hybridMode "scanner_gated"', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      technical: validTechnical,
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
    });
    expect(result.success).toBe(true);
  });

  it('rejects capabilityMode "hybrid" without technical config', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
      capabilityMode: 'hybrid',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path);
      expect(paths).toContainEqual(['capabilityMode']);
    }
  });

  it('rejects capabilityMode "intelligence" with hybridMode set', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
      capabilityMode: 'intelligence',
      hybridMode: 'mixed',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path);
      expect(paths).toContainEqual(['hybridMode']);
    }
  });

  it('rejects capabilityMode "intelligence" with hybridMode "scanner_gated"', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
      capabilityMode: 'intelligence',
      hybridMode: 'scanner_gated',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path);
      expect(paths).toContainEqual(['hybridMode']);
    }
  });

  it('accepts existing agent with technical config (migration: capabilityMode stamped as "hybrid")', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      technical: validTechnical,
      capabilityMode: 'hybrid',
      hybridMode: 'mixed',
    });
    expect(result.success).toBe(true);
  });

  it('accepts existing agent without technical config (migration: capabilityMode "intelligence")', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.capabilityMode).toBe('intelligence');
    }
  });

  it('rejects capabilityMode "hybrid" without technical config (no intelligence either)', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      capabilityMode: 'hybrid',
    });
    expect(result.success).toBe(false);
    // Only the "technical required for hybrid" error — the generic
    // "at least one of technical or intelligence" check was removed
    // because intelligence-only agents legitimately have neither.
    expect(result.error!.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ['capabilityMode'] }),
      ]),
    );
  });

  it('accepts intelligence-mode agent with neither technical nor intelligence', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      capabilityMode: 'intelligence',
    });
    expect(result.success).toBe(true);
  });

  it('rejects invalid capabilityMode value', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
      capabilityMode: 'technical',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid hybridMode value', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      technical: validTechnical,
      capabilityMode: 'hybrid',
      hybridMode: 'invalid',
    });
    expect(result.success).toBe(false);
  });

  it('hybridMode is optional — defaults to undefined when not provided', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      intelligence: { provider: 'openrouter' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.hybridMode).toBeUndefined();
    }
  });
});

describe('UnifiedAgentConfigSchema — authorizationMode', () => {
  const validBase = {
    intelligence: { provider: 'openrouter', lightModel: 'test' },
  };

  it('defaults to "direct"', () => {
    const result = UnifiedAgentConfigSchema.safeParse(validBase);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.authorizationMode).toBe('direct');
    }
  });

  it('accepts "approval_required"', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      ...validBase,
      authorizationMode: 'approval_required',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.authorizationMode).toBe('approval_required');
    }
  });

  it('accepts explicit "direct"', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      ...validBase,
      authorizationMode: 'direct',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.authorizationMode).toBe('direct');
    }
  });

  it('rejects invalid authorizationMode values', () => {
    const result = UnifiedAgentConfigSchema.safeParse({
      ...validBase,
      authorizationMode: 'admin_only',
    });
    expect(result.success).toBe(false);
  });

  it('AuthorizationModeSchema rejects invalid strings', () => {
    expect(() => AuthorizationModeSchema.parse('invalid')).toThrow();
  });

  it('AuthorizationModeSchema rejects empty string', () => {
    expect(() => AuthorizationModeSchema.parse('')).toThrow();
  });
});

// ── RiskConfigSchema backward-compat preprocess ────────────────────────────

describe('RiskConfigSchema legacy field normalization', () => {
  it('normalizes stopLossMaxUnrealizedLossPct → stopLossPct when only legacy field is present', () => {
    const result = RiskConfigSchema.safeParse({ stopLossMaxUnrealizedLossPct: 10 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.stopLossPct).toBe(10);
      expect((result.data as Record<string, unknown>)['stopLossMaxUnrealizedLossPct']).toBeUndefined();
    }
  });

  it('passes stopLossPct through unchanged (preprocess is a no-op)', () => {
    const result = RiskConfigSchema.safeParse({ stopLossPct: 5 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.stopLossPct).toBe(5);
    }
  });

  it('stopLossPct wins when both fields are present', () => {
    const result = RiskConfigSchema.safeParse({ stopLossPct: 5, stopLossMaxUnrealizedLossPct: 10 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.stopLossPct).toBe(5);
    }
  });
});

// ── BotRiskSchema ────────────────────────────────────────────────────────────

describe('BotRiskSchema', () => {
  it('accepts valid canonical risk fields', () => {
    const result = BotRiskSchema.parse({
      maxPositionSizePct: 50,
      maxOpenPositions: 3,
      stopLossPct: 5,
      dailyMaxLossPct: 10,
      maxDrawdownPct: 15,
      maxOrderNotional: 1000,
    });
    expect(result.maxOrderNotional).toBe(1000); // number, not string
    expect(result.maxPositionSizePct).toBe(50);
  });

  it('rejects unknown legacy keys', () => {
    expect(() => BotRiskSchema.parse({
      stopLossMaxUnrealizedLossPct: 5,
    })).toThrow(); // strict mode
  });

  it('rejects deprecated token safety fields', () => {
    expect(() => BotRiskSchema.parse({
      minSwapTokenLiquidityUsd: 10000,
    })).toThrow();
    expect(() => BotRiskSchema.parse({
      allowSwapTokenSafetyOverride: true,
    })).toThrow();
  });

  it('rejects maxOrderNotional as string', () => {
    expect(() => BotRiskSchema.parse({
      maxOrderNotional: '1000',
    })).toThrow();
  });

  it('rejects absolute maxPositionSize and maxDrawdown', () => {
    expect(() => BotRiskSchema.parse({
      maxPositionSize: '100',
    })).toThrow();
    expect(() => BotRiskSchema.parse({
      maxDrawdown: '1000',
    })).toThrow();
  });

  it('allows all fields to be omitted (optional)', () => {
    const result = BotRiskSchema.parse({});
    expect(result).toEqual({});
  });

  it('accepts all 9 risk posture fields', () => {
    const result = BotRiskSchema.parse({
      maxPositionSizePct: 50,
      maxOpenPositions: 3,
      stopLossPct: 5,
      stopLossCooldownMs: 60000,
      dailyMaxLossPct: 10,
      maxDrawdownPct: 15,
      maxNewPositionsPerDay: 5,
      avoidParabolicMovePct: 30,
      maxOrderNotional: 1000,
    });
    expect(result.maxNewPositionsPerDay).toBe(5);
    expect(result.avoidParabolicMovePct).toBe(30);
  });
});

// ── Regression: sliageBps must accept null ──────────────────────────────

describe('ExecutionDefaultsSchema — sliageBps null tolerance', () => {
  it('accepts sliageBps: null (defense-in-depth)', () => {
    const result = ExecutionDefaultsSchema.parse({
      mode: 'paper',
      slippageBps: null,
    });
    expect(result.slippageBps).toBeNull();
  });

  it('accepts sliageBps: undefined (omitted key)', () => {
    const result = ExecutionDefaultsSchema.parse({ mode: 'shadow' });
    expect(result.slippageBps).toBeUndefined();
  });

  it('accepts a numeric slippageBps', () => {
    const result = ExecutionDefaultsSchema.parse({ mode: 'shadow', slippageBps: 50 });
    expect(result.slippageBps).toBe(50);
  });

  it('rejects a negative slippageBps', () => {
    expect(() => ExecutionDefaultsSchema.parse({ mode: 'paper', slippageBps: -1 })).toThrow();
  });
});

// ── PermissionLevelSchema ───────────────────────────────────────────────────

describe('PermissionLevelSchema', () => {
  it.each(['restricted', 'standard', 'full'])(
    'accepts valid permission level "%s"',
    (level) => {
      expect(PermissionLevelSchema.parse(level)).toBe(level);
    },
  );

  it('rejects an invalid permission level', () => {
    expect(() => PermissionLevelSchema.parse('admin')).toThrow();
  });

  it('rejects an empty string', () => {
    expect(() => PermissionLevelSchema.parse('')).toThrow();
  });

  it('rejects numeric input', () => {
    expect(() => PermissionLevelSchema.parse(1)).toThrow();
  });

  it('rejects null', () => {
    expect(() => PermissionLevelSchema.parse(null)).toThrow();
  });

  it('rejects undefined', () => {
    expect(() => PermissionLevelSchema.parse(undefined)).toThrow();
  });

  it('has exactly three valid values', () => {
    expect(PermissionLevelSchema.options).toEqual(['restricted', 'standard', 'full']);
  });
});

// ── externalBackendObservability.latencyTargets (measurement budgets) ────────

describe('AppConfigSchema — externalBackendObservability.latencyTargets', () => {
  // Minimal valid AppConfig: only fields without a Zod default are supplied.
  const minimalAppConfig = {
    app: {},
    database: { url: 'postgres://localhost/test' },
    redis: {},
    execution: {},
    agentRuntime: {
      defaultBudgets: {
        maxHistoryMessages: 40,
        maxHistoryTokens: 80000,
        maxRecentToolMessages: 12,
        maxToolResultChars: 8000,
        maxVisibleToolSchemas: 128,
        maxContextBlockChars: 8000,
      },
    },
  };

  it('defaults external-backend latency targets to 200/500/2000 when the block is absent', () => {
    const result = AppConfigSchema.safeParse(minimalAppConfig);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.externalBackendObservability.latencyTargets).toEqual({
        p50Ms: 200,
        p95Ms: 500,
        p99Ms: 2000,
      });
    }
  });

  it('accepts operator overrides for the external-backend latency targets', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      externalBackendObservability: {
        latencyTargets: { p50Ms: 100, p95Ms: 250, p99Ms: 1000 },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.externalBackendObservability.latencyTargets).toEqual({
        p50Ms: 100,
        p95Ms: 250,
        p99Ms: 1000,
      });
    }
  });
});

describe('AppConfigSchema — connectionRequests', () => {
  const minimalAppConfig = {
    app: {},
    database: { url: 'postgres://localhost/test' },
    redis: {},
    execution: {},
    agentRuntime: {
      defaultBudgets: {
        maxHistoryMessages: 40,
        maxHistoryTokens: 80000,
        maxRecentToolMessages: 12,
        maxToolResultChars: 8000,
        maxVisibleToolSchemas: 128,
        maxContextBlockChars: 8000,
      },
    },
  };

  it('defaults ttlSecs to 1800 and maxPendingPerAgent to 3 when the block is absent', () => {
    const result = AppConfigSchema.safeParse(minimalAppConfig);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.connectionRequests).toEqual({
        ttlSecs: 1800,
        maxPendingPerAgent: 3,
        expiryGraceSecs: 300,
      });
    }
  });

  it('accepts operator overrides for connectionRequests', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      connectionRequests: { ttlSecs: 900, maxPendingPerAgent: 5 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.connectionRequests).toEqual({
        ttlSecs: 900,
        maxPendingPerAgent: 5,
        expiryGraceSecs: 300,
      });
    }
  });

  it('rejects a ttlSecs below the 60-second minimum', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      connectionRequests: { ttlSecs: 30 },
    });
    expect(result.success).toBe(false);
  });
});

describe('AppConfigSchema — agentCreation', () => {
  const minimalAppConfig = {
    app: {},
    database: { url: 'postgres://localhost/test' },
    redis: {},
    execution: {},
    agentRuntime: {
      defaultBudgets: {
        maxHistoryMessages: 40,
        maxHistoryTokens: 80000,
        maxRecentToolMessages: 12,
        maxToolResultChars: 8000,
        maxVisibleToolSchemas: 128,
        maxContextBlockChars: 8000,
      },
    },
  };

  it('defaults the agent-creation limits to 10 / 20 / 6 with a 300 s duplicate window when the block is absent', () => {
    const result = AppConfigSchema.safeParse(minimalAppConfig);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agentCreation).toEqual({
        agentCreateRatePerMinute: 10,
        creatorMessageRatePerMinute: 20,
        maxAgentDepth: 6,
        duplicateChildWindowSeconds: 300,
        platformApiTimeoutMs: 10000,
      });
    }
  });

  it('accepts zero and positive operator overrides', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      agentCreation: { agentCreateRatePerMinute: 0, creatorMessageRatePerMinute: 4, maxAgentDepth: 2 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.agentCreation).toEqual({
        agentCreateRatePerMinute: 0,
        creatorMessageRatePerMinute: 4,
        maxAgentDepth: 2,
        duplicateChildWindowSeconds: 300,
        platformApiTimeoutMs: 10000,
      });
    }
  });

  it('accepts a zero duplicate window, which disables the check', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      agentCreation: { duplicateChildWindowSeconds: 0 },
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.agentCreation.duplicateChildWindowSeconds).toBe(0);
  });

  it.each(['agentCreateRatePerMinute', 'creatorMessageRatePerMinute', 'maxAgentDepth', 'duplicateChildWindowSeconds'])(
    'rejects a negative %s',
    (key) => {
      const result = AppConfigSchema.safeParse({
        ...minimalAppConfig,
        agentCreation: { [key]: -1 },
      });
      expect(result.success).toBe(false);
    },
  );

  it('rejects a non-integer maxAgentDepth', () => {
    const result = AppConfigSchema.safeParse({
      ...minimalAppConfig,
      agentCreation: { maxAgentDepth: 1.5 },
    });
    expect(result.success).toBe(false);
  });
});

describe('PlanLimitsEntitlementsSchema — childAgentLimitCeiling', () => {
  it('leaves childAgentLimitCeiling unset when omitted', () => {
    const parsed = PlanLimitsEntitlementsSchema.parse({ maxAgents: 10 });
    expect(parsed.childAgentLimitCeiling).toBeUndefined();
  });

  it('accepts an explicit non-negative integer', () => {
    const parsed = PlanLimitsEntitlementsSchema.parse({ maxAgents: 10, childAgentLimitCeiling: 4 });
    expect(parsed.childAgentLimitCeiling).toBe(4);
  });

  it('rejects a negative childAgentLimitCeiling', () => {
    expect(PlanLimitsEntitlementsSchema.safeParse({ childAgentLimitCeiling: -1 }).success).toBe(false);
  });
});

describe('NomadConfigSchema — candidateSweep', () => {
  it('leaves the orphan purge off and caps it at 5 per run by default', () => {
    expect(NomadConfigSchema.parse({}).candidateSweep).toEqual({ purgeOrphans: false, maxOrphanPurgesPerRun: 5 });
  });

  it('keeps the other candidateSweep default when only one key is set', () => {
    expect(NomadConfigSchema.parse({ candidateSweep: { purgeOrphans: true } }).candidateSweep)
      .toEqual({ purgeOrphans: true, maxOrphanPurgesPerRun: 5 });
  });

  it.each([0, -1, 1.5])('rejects maxOrphanPurgesPerRun %s', (value) => {
    expect(NomadConfigSchema.safeParse({ candidateSweep: { maxOrphanPurgesPerRun: value } }).success).toBe(false);
  });

  it('rejects a non-boolean purgeOrphans instead of coercing it', () => {
    expect(NomadConfigSchema.safeParse({ candidateSweep: { purgeOrphans: 'true' } }).success).toBe(false);
  });
});
