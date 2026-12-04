import { describe, it, expect } from 'vitest';
import { FINISH_RUN_REASON_MAX_LENGTH } from './tools.js';
import {
  PEER_MESSAGE_SAFETY_MAX_CHARS,
  PeerDropPayloadSchema,
  PeerMessagePayloadSchema,
  PeerSendPayloadSchema,
  AgentWakePayloadSchema,
  LlmCompletedPayloadSchema,
  TickCompletedPayloadSchema,
  TickStartedPayloadSchema,
  ReminderWakeContextSchema,
  WatchThresholdWakeContextSchema,
  DiscoveryDeltaWakeContextSchema,
  RegimeChangeWakeContextSchema,
  ScannerWakeContextSchema,
  MarketWatchTriggeredPayloadSchema,
  SendMessagePayloadSchema,
  ManageAgentSkillsPayloadSchema,
  BROKER_MAX_SKILL_IDS,
  ManageAgentSkillsResultSchema,
  ConnectionRequestPayloadSchema,
  ConnectionRequestResultSchema,
  ConnectionRequestRecordSchema,
  AGENT_MESSAGE_TYPES,
  MESSAGE_PAYLOAD_SCHEMAS,
} from './agent-protocol.js';

// Shared base fields for all wake payloads
const BASE = {
  wakeId: 'w-1',
  reason: 'test reason',
  eventIds: ['e-1'],
  priority: 'normal' as const,
  requestedAt: '2024-01-01T00:00:00.000Z',
};

describe('AgentWakePayloadSchema', () => {
  describe('reminder wake', () => {
    it('accepts a valid reminder wake payload', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'reminder',
        context: { reminderId: 'r-1', message: 'Check price', scheduledBy: 'scout' },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.source).toBe('reminder');
      if (result.data.source === 'reminder') {
        expect(result.data.context.reminderId).toBe('r-1');
        expect(result.data.context.message).toBe('Check price');
        expect(result.data.context.scheduledBy).toBe('scout');
      }
    });

    it('rejects reminder payload with invalid context fields', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'reminder',
        context: { symbol: 'BTC', network: 'eth' }, // missing required reminder fields
      });
      expect(result.success).toBe(false);
    });

    it('rejects reminder payload without context (context is required)', () => {
      const result = AgentWakePayloadSchema.safeParse({ ...BASE, source: 'reminder' });
      expect(result.success).toBe(false);
    });
  });

  describe('watch_threshold wake', () => {
    it('accepts a valid watch_threshold wake payload', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'watch_threshold',
        context: {
          watchId: 'wt-1',
          symbol: 'BTC',
          chain: 'ethereum',
          condition: 'above',
          thresholdPrice: 50000,
          currentPrice: 51000,
          stale: false,
          triggeredAt: '2024-01-01T00:00:00.000Z',
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      if (result.data.source === 'watch_threshold') {
        expect(result.data.context.symbol).toBe('BTC');
        expect(result.data.context.condition).toBe('above');
      }
    });

    it('accepts optional note field in watch_threshold context', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'watch_threshold',
        context: {
          watchId: 'wt-2',
          symbol: 'ETH',
          chain: 'ethereum',
          condition: 'below',
          thresholdPrice: 2000,
          currentPrice: 1990,
          stale: true,
          triggeredAt: '2024-01-01T00:00:00.000Z',
          note: 'circuit-breaker level',
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects watch_threshold payload with partial context (missing required fields)', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'watch_threshold',
        context: { symbol: 'BTC' }, // missing required watch_threshold fields
      });
      expect(result.success).toBe(false);
    });
  });

  describe('discovery_delta wake', () => {
    it('accepts a valid discovery_delta wake payload', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'discovery_delta',
        context: {
          symbol: 'PEPE',
          network: 'solana',
          address: '0xabc123',
          reason: 'entered_top_set',
          detectedAt: '2024-01-01T00:00:00.000Z',
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      if (result.data.source === 'discovery_delta') {
        expect(result.data.context.symbol).toBe('PEPE');
        expect(result.data.context.reason).toBe('entered_top_set');
      }
    });

    it('accepts optional rank and liquidity fields', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'discovery_delta',
        context: {
          symbol: 'DOGE',
          network: 'ethereum',
          address: '0xdef456',
          reason: 'multi_vector_confirmation',
          rank: 5,
          liquidityUsd: 1_000_000,
          volume24hUsd: 500_000,
          detectedAt: '2024-01-01T00:00:00.000Z',
        },
      });
      expect(result.success).toBe(true);
    });
  });

  describe('regime_change wake', () => {
    it('accepts a valid regime_change wake payload', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'regime_change',
        context: {
          benchmarkSymbol: 'BTC',
          previousState: 'bull',
          currentState: 'bear',
          changedAt: '2024-01-01T00:00:00.000Z',
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      if (result.data.source === 'regime_change') {
        expect(result.data.context.benchmarkSymbol).toBe('BTC');
        expect(result.data.context.currentState).toBe('bear');
      }
    });
  });

  describe('scanner wake', () => {
    it('accepts a valid scanner wake payload', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'scanner',
        context: {
          scannerKind: 'signal_scoring',
          signalCount: 3,
          topSymbol: 'SOL',
          topConfidence: 0.85,
          regimePass: true,
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      if (result.data.source === 'scanner') {
        expect(result.data.context.scannerKind).toBe('signal_scoring');
        expect(result.data.context.signalCount).toBe(3);
        expect(result.data.context.topSymbol).toBe('SOL');
      }
    });

    it('accepts scanner context with minimal fields (signalCount: 0 for exit-only wakes)', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'scanner',
        context: { scannerKind: 'signal_scoring', signalCount: 0 },
      });
      expect(result.success).toBe(true);
    });

    it('rejects scanner context with missing signalCount', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'scanner',
        context: {},
      });
      expect(result.success).toBe(false);
    });
  });

  describe('connection wake', () => {
    it('accepts a valid connection wake payload with a connectionId', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'connection',
        context: { requestId: 'req-1', provider: 'hyperliquid', connectionId: 'conn-1', reason: 'completed' },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      if (result.data.source === 'connection') {
        expect(result.data.context.requestId).toBe('req-1');
        expect(result.data.context.provider).toBe('hyperliquid');
        expect(result.data.context.connectionId).toBe('conn-1');
        expect(result.data.context.reason).toBe('completed');
      }
    });

    it('accepts a connection wake without a connectionId (declined/expired)', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'connection',
        context: { requestId: 'req-2', provider: 'gmail', reason: 'expired' },
      });
      expect(result.success).toBe(true);
    });

    it('rejects a connection wake with an invalid reason', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'connection',
        context: { requestId: 'req-3', provider: 'gmail', reason: 'cancelled' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a connection wake missing the requestId', () => {
      const result = AgentWakePayloadSchema.safeParse({
        ...BASE,
        source: 'connection',
        context: { provider: 'gmail', reason: 'completed' },
      });
      expect(result.success).toBe(false);
    });
  });

  it('rejects payload with unknown source', () => {
    const result = AgentWakePayloadSchema.safeParse({
      ...BASE,
      source: 'unknown_source',
      context: {},
    });
    expect(result.success).toBe(false);
  });

  it('rejects payload missing source', () => {
    const result = AgentWakePayloadSchema.safeParse({ ...BASE });
    expect(result.success).toBe(false);
  });
});

describe('Source-specific context schemas', () => {
  it('ReminderWakeContextSchema rejects unknown scheduledBy values', () => {
    const result = ReminderWakeContextSchema.safeParse({
      reminderId: 'r-1',
      message: 'hello',
      scheduledBy: 'user', // not scout | judge
    });
    expect(result.success).toBe(false);
  });

  it('WatchThresholdWakeContextSchema rejects unknown condition', () => {
    const result = WatchThresholdWakeContextSchema.safeParse({
      watchId: 'w-1',
      symbol: 'BTC',
      chain: 'ethereum',
      condition: 'sideways', // not above | below
      thresholdPrice: 50000,
      currentPrice: 50001,
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
    });
    expect(result.success).toBe(false);
  });

  it('WatchThresholdWakeContextSchema accepts optional purpose, instrument, positionKey, and schemaVersion', () => {
    const result = WatchThresholdWakeContextSchema.safeParse({
      watchId: 'w-1',
      symbol: 'BTC',
      chain: 'ethereum',
      condition: 'above',
      thresholdPrice: 50000,
      currentPrice: 51000,
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
      purpose: 'stop_loss',
      instrumentVenue: 'hyperliquid',
      instrumentId: 'BTC-USD',
      positionKey: 'pos-btc-1',
      schemaVersion: 2,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.purpose).toBe('stop_loss');
      expect(result.data.instrumentVenue).toBe('hyperliquid');
      expect(result.data.instrumentId).toBe('BTC-USD');
      expect(result.data.positionKey).toBe('pos-btc-1');
      expect(result.data.schemaVersion).toBe(2);
    }
  });

  it('WatchThresholdWakeContextSchema accepts minimal payload without new fields', () => {
    const result = WatchThresholdWakeContextSchema.safeParse({
      watchId: 'w-1',
      symbol: 'BTC',
      chain: 'ethereum',
      condition: 'above',
      thresholdPrice: 50000,
      currentPrice: 51000,
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.purpose).toBeUndefined();
      expect(result.data.instrumentVenue).toBeUndefined();
      expect(result.data.instrumentId).toBeUndefined();
      expect(result.data.positionKey).toBeUndefined();
      expect(result.data.schemaVersion).toBeUndefined();
    }
  });

  it('MarketWatchTriggeredPayloadSchema accepts optional purpose, instrument, positionKey, and schemaVersion', () => {
    const result = MarketWatchTriggeredPayloadSchema.safeParse({
      eventId: 'evt-1',
      monitorType: 'watch_threshold',
      watchId: 'w-1',
      symbol: 'SOL',
      chain: 'solana',
      condition: 'above',
      thresholdPrice: 200,
      currentPrice: 204,
      priceSource: 'dex',
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
      purpose: 'entry',
      instrumentVenue: 'jupiter',
      instrumentId: 'SOL-USDC',
      positionKey: 'pos-sol-1',
      schemaVersion: 2,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.purpose).toBe('entry');
      expect(result.data.instrumentVenue).toBe('jupiter');
      expect(result.data.instrumentId).toBe('SOL-USDC');
      expect(result.data.positionKey).toBe('pos-sol-1');
      expect(result.data.schemaVersion).toBe(2);
    }
  });

  it('MarketWatchTriggeredPayloadSchema rejects unknown purpose value', () => {
    const result = MarketWatchTriggeredPayloadSchema.safeParse({
      eventId: 'evt-1',
      monitorType: 'watch_threshold',
      watchId: 'w-1',
      symbol: 'SOL',
      chain: 'solana',
      condition: 'above',
      thresholdPrice: 200,
      currentPrice: 204,
      priceSource: 'dex',
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
      purpose: 'unknown_purpose',
    });
    expect(result.success).toBe(false);
  });

  it('WatchThresholdWakeContextSchema rejects unknown purpose value', () => {
    const result = WatchThresholdWakeContextSchema.safeParse({
      watchId: 'w-1',
      symbol: 'BTC',
      chain: 'ethereum',
      condition: 'above',
      thresholdPrice: 50000,
      currentPrice: 51000,
      stale: false,
      triggeredAt: '2024-01-01T00:00:00.000Z',
      purpose: 'not_valid',
    });
    expect(result.success).toBe(false);
  });

  it('DiscoveryDeltaWakeContextSchema rejects non-integer rank', () => {
    const result = DiscoveryDeltaWakeContextSchema.safeParse({
      symbol: 'TOKEN',
      network: 'eth',
      address: '0x123',
      reason: 'new',
      rank: 1.5, // not integer
      detectedAt: '2024-01-01T00:00:00.000Z',
    });
    expect(result.success).toBe(false);
  });

  it('RegimeChangeWakeContextSchema requires all non-optional fields', () => {
    const result = RegimeChangeWakeContextSchema.safeParse({
      benchmarkSymbol: 'BTC',
      // missing previousState, currentState, changedAt
    });
    expect(result.success).toBe(false);
  });

  it('ScannerWakeContextSchema accepts valid signal_scoring variant', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'signal_scoring',
      signalCount: 3,
      topSymbol: 'SOL',
      topConfidence: 0.85,
      regimePass: true,
    });
    expect(result.success).toBe(true);
  });

  it('ScannerWakeContextSchema rejects signal_scoring without signalCount', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'signal_scoring',
    });
    expect(result.success).toBe(false);
  });

  it('ScannerWakeContextSchema rejects without scannerKind discriminator', () => {
    const result = ScannerWakeContextSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('ScannerWakeContextSchema accepts valid preset_review variant', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'preset_review',
      assessmentRef: 'ma_20260718_001',
      recommendedPreset: 'premium',
      currentPreset: 'standard',
      relativeUplift: 0.15,
      confidence: 0.82,
    });
    expect(result.success).toBe(true);
  });

  it('ScannerWakeContextSchema rejects preset_review without required fields', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'preset_review',
    });
    expect(result.success).toBe(false);
  });

  it('validates assessment_review payloads without optional assessment fields (backward compat)', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'assessment_review',
      checkedAt: '2026-07-31T12:00:00.000Z',
      nextEligibleAt: '2026-08-01T12:00:00.000Z',
      advice: [
        {
          identity: { instrumentKind: 'orderbook', venueFamily: 'hyperliquid', styleTier: 'standard', symbol: 'BTC' },
          candidateRank: 1,
          activePreset: 'momentum',
          presetBehaviorVersion: 'v1',
          reasons: ['peer_outperformance_detected'],
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('validates assessment_review payloads with optional assessment fields', () => {
    const result = ScannerWakeContextSchema.safeParse({
      scannerKind: 'assessment_review',
      checkedAt: '2026-07-31T12:00:00.000Z',
      nextEligibleAt: '2026-08-01T12:00:00.000Z',
      advice: [
        {
          identity: { instrumentKind: 'orderbook', venueFamily: 'hyperliquid', styleTier: 'standard', symbol: 'BTC' },
          candidateRank: 1,
          activePreset: 'momentum',
          presetBehaviorVersion: 'v1',
          reasons: ['peer_outperformance_detected'],
          assessmentArtifactId: 'artifact-abc',
          recommendedPreset: 'range',
          confidence: 0.85,
          expiresAt: '2026-07-31T18:00:00.000Z',
        },
      ],
    });
    expect(result.success).toBe(true);
  });
});

// ── SendMessagePayloadSchema — email/messaging split validation ─────────────

describe('SendMessagePayloadSchema', () => {
  it('accepts body, subject, messageClass, and contextRef as valid keys', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello user!',
      subject: 'Status update',
      messageClass: 'alert',
      contextRef: 'ctx-123',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body).toBe('Hello user!');
      expect(result.data.subject).toBe('Status update');
      expect(result.data.messageClass).toBe('alert');
      expect(result.data.contextRef).toBe('ctx-123');
    }
  });

  it('accepts body only (the only required field)', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Minimal message',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body).toBe('Minimal message');
      expect(result.data.subject).toBeUndefined();
      expect(result.data.messageClass).toBeUndefined();
      expect(result.data.contextRef).toBeUndefined();
    }
  });

  it('does NOT include emailDelivery in the schema shape', () => {
    const shape = (SendMessagePayloadSchema as unknown as { shape: Record<string, unknown> }).shape;
    const keys = Object.keys(shape);
    expect(keys).toContain('body');
    expect(keys).toContain('subject');
    expect(keys).toContain('messageClass');
    expect(keys).toContain('contextRef');
    expect(keys).toContain('messageId');
    expect(keys).toContain('documentIds');
    expect(keys).not.toContain('emailDelivery');
    expect(keys).toHaveLength(6);
  });

  it('silently strips unknown keys like emailDelivery (Zod default behavior)', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello',
      emailDelivery: 'if_allowed',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      // emailDelivery is stripped, not in output
      expect((result.data as Record<string, unknown>).emailDelivery).toBeUndefined();
      expect(result.data.body).toBe('Hello');
    }
  });

  it('rejects body exceeding 2000 characters', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'x'.repeat(2001),
    });
    expect(result.success).toBe(false);
  });

  it('rejects empty body', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: '',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid messageClass value', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello',
      messageClass: 'urgent', // not in enum
    });
    expect(result.success).toBe(false);
  });

  it('rejects subject exceeding 200 characters', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello',
      subject: 'y'.repeat(201),
    });
    expect(result.success).toBe(false);
  });

  it('accepts all valid messageClass enum values', () => {
    for (const cls of ['routine', 'alert', 'reminder']) {
      const result = SendMessagePayloadSchema.safeParse({
        body: 'Test',
        messageClass: cls,
      });
      expect(result.success).toBe(true);
    }
  });

  it('accepts contextRef at exactly 200 chars', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello',
      contextRef: 'x'.repeat(200),
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.contextRef).toHaveLength(200);
    }
  });

  it('rejects contextRef exceeding 200 chars', () => {
    const result = SendMessagePayloadSchema.safeParse({
      body: 'Hello',
      contextRef: 'x'.repeat(201),
    });
    expect(result.success).toBe(false);
  });
});


// ── AGENT_MESSAGE_TYPES — skill management constant ─────────────────────────

describe('AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS', () => {
  it('equals "agent.manage_skills"', () => {
    expect(AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS).toBe('agent.manage_skills');
  });
});

// ── MESSAGE_PAYLOAD_SCHEMAS — skill management registration ─────────────────

describe('MESSAGE_PAYLOAD_SCHEMAS registration', () => {
  it('has ManageAgentSkillsPayloadSchema registered for agent.manage_skills', () => {
    const schema = MESSAGE_PAYLOAD_SCHEMAS['agent.manage_skills'];
    expect(schema).toBeDefined();
    expect(schema).toBe(ManageAgentSkillsPayloadSchema);
  });
});

// ── ManageAgentSkillsPayloadSchema ──────────────────────────────────────────

describe('ManageAgentSkillsPayloadSchema', () => {
  it('accepts a valid add payload', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'add',
      skillIds: ['traderton/skills/crypto-trading'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.action).toBe('add');
      expect(result.data.skillIds).toEqual(['traderton/skills/crypto-trading']);
    }
  });

  it('accepts a valid remove payload', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'remove',
      skillIds: ['web-access'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.action).toBe('remove');
      expect(result.data.skillIds).toEqual(['web-access']);
    }
  });

  it('accepts skillIds with exactly BROKER_MAX_SKILL_IDS entries (upper boundary)', () => {
    expect(BROKER_MAX_SKILL_IDS).toBe(10);
    const ids = Array.from({ length: BROKER_MAX_SKILL_IDS }, (_, i) => `skill-${i}`);
    const result = ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ids });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.skillIds).toHaveLength(10);
    }
  });

  it('accepts skillIds with exactly 1 entry (lower boundary)', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ['solo'] });
    expect(result.success).toBe(true);
  });

  // --- Rejection edge cases ---

  it('rejects empty skillIds array', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'add',
      skillIds: [],
    });
    expect(result.success).toBe(false);
  });

  it('rejects skillIds with more than 10 entries', () => {
    const ids = Array.from({ length: 11 }, (_, i) => `skill-${i}`);
    const result = ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ids });
    expect(result.success).toBe(false);
  });

  it('rejects invalid action value', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'update',
      skillIds: ['traderton/skills/crypto-trading'],
    });
    expect(result.success).toBe(false);
  });

  it('rejects missing action field', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      skillIds: ['traderton/skills/crypto-trading'],
    });
    expect(result.success).toBe(false);
  });

  it('rejects missing skillIds field', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'add',
    });
    expect(result.success).toBe(false);
  });

  it('rejects skillIds containing empty strings', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'add',
      skillIds: [''],
    });
    expect(result.success).toBe(false);
  });

  it('rejects skillIds with non-string elements', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({
      action: 'add',
      skillIds: [123],
    });
    expect(result.success).toBe(false);
  });

  describe('dependency additions (skill requirements)', () => {
    const requiredBy = [{ skillId: 'ext-skill', requirement: 'task-continuity' }];

    it('accepts a dependency add with its requirer and marker', () => {
      const result = ManageAgentSkillsPayloadSchema.safeParse({
        action: 'add',
        skillIds: ['long-running-task', 'file-management'],
        source: 'dependency',
        requiredBy,
        resolvedFor: 'abc123',
      });
      expect(result.success).toBe(true);
    });

    it('accepts a marker-only add: no skills, a marker and exactly one requirer', () => {
      const result = ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: [], requiredBy, resolvedFor: 'abc123' });
      expect(result.success).toBe(true);
    });

    it('still rejects an empty skillIds without a marker', () => {
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: [], requiredBy }).success).toBe(false);
    });

    it('rejects a dependency source with no requirer', () => {
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ['programming'], source: 'dependency' }).success).toBe(false);
    });

    it('rejects a marker that does not name exactly one skill', () => {
      const two = [...requiredBy, { skillId: 'other-skill', requirement: 'filesystem' }];
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ['programming'], source: 'dependency', requiredBy: two, resolvedFor: 'abc' }).success).toBe(false);
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ['programming'], resolvedFor: 'abc' }).success).toBe(false);
    });

    it('rejects an unknown source and any of the dependency fields on a remove', () => {
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'add', skillIds: ['programming'], source: 'user_select', requiredBy }).success).toBe(false);
      expect(ManageAgentSkillsPayloadSchema.safeParse({ action: 'remove', skillIds: ['programming'], source: 'dependency', requiredBy }).success).toBe(false);
    });
  });

  it('rejects completely empty object', () => {
    const result = ManageAgentSkillsPayloadSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

// ── ManageAgentSkillsResultSchema ───────────────────────────────────────────

describe('ManageAgentSkillsResultSchema', () => {
  it('accepts a valid ok result', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'ok',
      action: 'add',
      skillIds: ['traderton/skills/crypto-trading', 'web-access'],
      warnings: [],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe('ok');
      expect(result.data.action).toBe('add');
      expect(result.data.skillIds).toEqual(['traderton/skills/crypto-trading', 'web-access']);
      expect(result.data.warnings).toEqual([]);
    }
  });

  it('accepts a valid error result with error message', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'error',
      action: 'remove',
      skillIds: [],
      warnings: [],
      error: 'Skill not found',
      errorCode: 'SKILL_NOT_FOUND',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe('error');
      expect(result.data.error).toBe('Skill not found');
      expect(result.data.errorCode).toBe('SKILL_NOT_FOUND');
    }
  });

  it('defaults skillIds and warnings to [] when omitted', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'ok',
      action: 'add',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.skillIds).toEqual([]);
      expect(result.data.warnings).toEqual([]);
    }
  });

  it('accepts a result with warnings', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'ok',
      action: 'add',
      skillIds: ['traderton/skills/crypto-trading'],
      warnings: ['Skill already assigned'],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.warnings).toEqual(['Skill already assigned']);
    }
  });

  it('rejects invalid status value', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'pending',
      action: 'add',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid action value', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'ok',
      action: 'update',
    });
    expect(result.success).toBe(false);
  });

  it('rejects missing status field', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      action: 'add',
    });
    expect(result.success).toBe(false);
  });

  it('rejects missing action field', () => {
    const result = ManageAgentSkillsResultSchema.safeParse({
      status: 'ok',
    });
    expect(result.success).toBe(false);
  });
});

// ── ConnectionRequestPayloadSchema ──────────────────────────────────────────

describe('ConnectionRequestPayloadSchema', () => {
  it('accepts a valid payload', () => {
    const result = ConnectionRequestPayloadSchema.safeParse({
      provider: 'gmail',
      requestMessageId: 'req-1',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.provider).toBe('gmail');
      expect(result.data.requestMessageId).toBe('req-1');
    }
  });

  it('rejects an empty provider', () => {
    const result = ConnectionRequestPayloadSchema.safeParse({
      provider: '',
      requestMessageId: 'req-3',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a missing requestMessageId', () => {
    const result = ConnectionRequestPayloadSchema.safeParse({ provider: 'gmail' });
    expect(result.success).toBe(false);
  });
});

// ── ConnectionRequestResultSchema ───────────────────────────────────────────

describe('ConnectionRequestResultSchema', () => {
  it('accepts a valid ok result', () => {
    const result = ConnectionRequestResultSchema.safeParse({
      status: 'ok',
      requestId: 'req-1',
      link: 'http://localhost:3000/auth/connection-request/callback?token=abc',
      expiresAt: '2026-10-13T12:00:00.000Z',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.requestId).toBe('req-1');
      expect(result.data.link).toContain('token=abc');
    }
  });

  it('accepts a valid error result', () => {
    const result = ConnectionRequestResultSchema.safeParse({
      status: 'error',
      error: 'Unknown provider',
      errorCode: 'connection.unknown_provider',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.errorCode).toBe('connection.unknown_provider');
    }
  });

  it('rejects an invalid status', () => {
    const result = ConnectionRequestResultSchema.safeParse({ status: 'pending' });
    expect(result.success).toBe(false);
  });

  it('rejects an ok result missing the link', () => {
    const result = ConnectionRequestResultSchema.safeParse({
      status: 'ok',
      requestId: 'req-1',
      expiresAt: '2026-10-13T12:00:00.000Z',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an error result missing the errorCode', () => {
    const result = ConnectionRequestResultSchema.safeParse({
      status: 'error',
      error: 'Unknown provider',
    });
    expect(result.success).toBe(false);
  });
});

// ── ConnectionRequestRecordSchema ───────────────────────────────────────────

describe('ConnectionRequestRecordSchema', () => {
  const validRecord = {
    requestId: 'req-1',
    token: 'token-abc',
    agentId: 'agent-1',
    userId: 'user-1',
    provider: 'gmail',
    status: 'pending',
    createdAt: '2026-10-13T11:00:00.000Z',
    expiresAt: '2026-10-13T11:30:00.000Z',
  };

  it('accepts a valid pending record', () => {
    const result = ConnectionRequestRecordSchema.safeParse(validRecord);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe('pending');
      expect(result.data.token).toBe('token-abc');
    }
  });

  it('accepts each terminal status', () => {
    for (const status of ['completed', 'declined', 'expired'] as const) {
      const result = ConnectionRequestRecordSchema.safeParse({ ...validRecord, status });
      expect(result.success).toBe(true);
    }
  });

  it('rejects an invalid status', () => {
    const result = ConnectionRequestRecordSchema.safeParse({ ...validRecord, status: 'unknown' });
    expect(result.success).toBe(false);
  });

  it('rejects a missing token', () => {
    const { token: _token, ...rest } = validRecord;
    const result = ConnectionRequestRecordSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects a non-datetime expiresAt', () => {
    const result = ConnectionRequestRecordSchema.safeParse({ ...validRecord, expiresAt: 'soon' });
    expect(result.success).toBe(false);
  });
});

// ── REQUEST_CONNECTION message type + registration ──────────────────────────

describe('AGENT_MESSAGE_TYPES.REQUEST_CONNECTION', () => {
  it('equals "agent.request_connection"', () => {
    expect(AGENT_MESSAGE_TYPES.REQUEST_CONNECTION).toBe('agent.request_connection');
  });

  it('has ConnectionRequestPayloadSchema registered in MESSAGE_PAYLOAD_SCHEMAS', () => {
    const schema = MESSAGE_PAYLOAD_SCHEMAS['agent.request_connection'];
    expect(schema).toBeDefined();
    expect(schema).toBe(ConnectionRequestPayloadSchema);
  });
});

describe('tick turn events', () => {
  it('accepts a tick start that names the user messages and connection requests it handles', () => {
    const parsed = TickStartedPayloadSchema.safeParse({
      tickId: 'tick-1',
      trigger: 'wake',
      hasWakeSignal: true,
      userMessageIds: ['msg-1'],
      connectionRequestIds: ['req-1'],
    });
    expect(parsed.success).toBe(true);
  });

  it('still accepts a tick start from a runtime that does not report handled ids', () => {
    expect(TickStartedPayloadSchema.safeParse({ tickId: 'tick-1', trigger: 'scheduled', hasWakeSignal: false }).success).toBe(true);
  });

  it('accepts only the defined outcomes for a tick completion', () => {
    expect(TickCompletedPayloadSchema.safeParse({ tickId: 'tick-1', outcome: 'replied' }).success).toBe(true);
    expect(TickCompletedPayloadSchema.safeParse({ tickId: 'tick-1', outcome: 'maybe' }).success).toBe(false);
  });

  describe('LlmCompletedPayloadSchema run length fields', () => {
    const base = { tickId: 'tick-1', phase: 'judge' as const, model: 'm', turnsUsed: 7, finishReason: 'stop' };

    it('keeps the elapsed time and tool-call count so they reach the stored event', () => {
      const parsed = LlmCompletedPayloadSchema.parse({ ...base, elapsedMs: 46_000, toolCallsUsed: 9 });
      expect(parsed.elapsedMs).toBe(46_000);
      expect(parsed.toolCallsUsed).toBe(9);
    });

    it('still accepts a completion from an older runtime that does not report them', () => {
      expect(LlmCompletedPayloadSchema.safeParse(base).success).toBe(true);
    });

    it('keeps the nudge count and finish_run status and reason so they reach the stored event', () => {
      const parsed = LlmCompletedPayloadSchema.parse({
        ...base,
        nudgeCount: 2,
        finishRunStatus: 'waiting',
        finishRunReason: 'waiting for the user',
      });
      expect(parsed.nudgeCount).toBe(2);
      expect(parsed.finishRunStatus).toBe('waiting');
      expect(parsed.finishRunReason).toBe('waiting for the user');
    });

    it('keeps the unresolved tool failure count and names so they reach the stored event', () => {
      const parsed = LlmCompletedPayloadSchema.parse({ ...base, unresolvedToolFailureCount: 2, unresolvedToolFailures: ['set_memory'] });
      expect(parsed.unresolvedToolFailureCount).toBe(2);
      expect(parsed.unresolvedToolFailures).toEqual(['set_memory']);
    });
    it('keeps the length recovery count so it reaches the stored event', () => {
      expect(LlmCompletedPayloadSchema.parse({ ...base, lengthRecoveries: 1 }).lengthRecoveries).toBe(1);
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, lengthRecoveries: 0 }).success).toBe(false);
    });
    it('keeps the effective reasoning level, its reason and the user ceiling so they reach the stored event', () => {
      const parsed = LlmCompletedPayloadSchema.parse({
        ...base,
        reasoningLevel: 'low',
        reasoningReason: 'open_positions',
        reasoningCeiling: 'medium',
        adaptiveReasoning: true,
      });
      expect(parsed).toMatchObject({ reasoningLevel: 'low', reasoningReason: 'open_positions', reasoningCeiling: 'medium', adaptiveReasoning: true });
    });
    it('keeps the reasoning actually sent next to the level, so a provider fallback is visible', () => {
      expect(LlmCompletedPayloadSchema.parse({ ...base, reasoningLevel: 'none', reasoningSent: 'omitted' }).reasoningSent).toBe('omitted');
      expect(LlmCompletedPayloadSchema.parse(base).reasoningSent).toBeUndefined();
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, reasoningSent: '' }).success).toBe(false);
    });
    it('rejects a reasoning level outside none, low, medium and high', () => {
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, reasoningLevel: 'deep' }).success).toBe(false);
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, reasoningCeiling: 'xhigh' }).success).toBe(false);
    });
    it('rejects an unknown finish_run status', () => {
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, finishRunStatus: 'done' }).success).toBe(false);
    });

    it('rejects a finish_run reason longer than the limit', () => {
      const tooLong = 'x'.repeat(FINISH_RUN_REASON_MAX_LENGTH + 1);
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, finishRunReason: tooLong }).success).toBe(false);
      const atLimit = 'x'.repeat(FINISH_RUN_REASON_MAX_LENGTH);
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, finishRunReason: atLimit }).success).toBe(true);
    });

    it('rejects an empty finish_run reason', () => {
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, finishRunReason: '' }).success).toBe(false);
    });
    it('rejects a negative nudge count', () => {
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, nudgeCount: -1 }).success).toBe(false);
    });

    it('rejects a negative elapsed time', () => {
      expect(LlmCompletedPayloadSchema.safeParse({ ...base, elapsedMs: -1 }).success).toBe(false);
    });
  });
});


describe('outbound documentIds payload schemas', () => {
  const peer = { fromAgentId: 'a1', fromAgentName: 'Momo' };
  const cases = [
    ['SendMessagePayloadSchema', SendMessagePayloadSchema, { body: 'See attached' }],
    ['PeerSendPayloadSchema', PeerSendPayloadSchema, { agent: 'Kofi', message: 'See attached', requestMessageId: 'r1' }],
    ['PeerMessagePayloadSchema', PeerMessagePayloadSchema, { message: 'See attached', peer }],
  ] as const;

  it.each(cases)('%s accepts up to 3 non-empty document ids', (_name, schema, base) => {
    expect(schema.safeParse({ ...base, documentIds: ['doc-1'] }).success).toBe(true);
    expect(schema.safeParse({ ...base, documentIds: ['doc-1', 'doc-2', 'doc-3'] }).success).toBe(true);
  });

  it.each(cases)('%s rejects more than 3 document ids', (_name, schema, base) => {
    expect(schema.safeParse({ ...base, documentIds: ['a', 'b', 'c', 'd'] }).success).toBe(false);
  });

  it.each(cases)('%s rejects an empty document id', (_name, schema, base) => {
    expect(schema.safeParse({ ...base, documentIds: [''] }).success).toBe(false);
  });

  it.each(cases)('%s parses when documentIds is omitted', (_name, schema, base) => {
    expect(schema.safeParse(base).success).toBe(true);
  });
});

describe('peer message size cap', () => {
  const peer = { fromAgentId: 'a1', fromAgentName: 'Momo' };

  it('accepts a body at the safety cap on both the brokered and the stream payload', () => {
    const message = 'x'.repeat(PEER_MESSAGE_SAFETY_MAX_CHARS);

    expect(PeerSendPayloadSchema.safeParse({ agent: 'Kofi', message, requestMessageId: 'r1' }).success).toBe(true);
    expect(PeerMessagePayloadSchema.safeParse({ message, peer }).success).toBe(true);
  });

  it('refuses a body above the safety cap on both the brokered and the stream payload', () => {
    const message = 'x'.repeat(PEER_MESSAGE_SAFETY_MAX_CHARS + 1);

    expect(PeerSendPayloadSchema.safeParse({ agent: 'Kofi', message, requestMessageId: 'r1' }).success).toBe(false);
    expect(PeerMessagePayloadSchema.safeParse({ message, peer }).success).toBe(false);
  });
});

describe('PeerDropPayloadSchema (DEC-57 c)', () => {
  const drop = { messageId: 'm1', fromAgentId: 'a1', reason: 'paused' };

  it('accepts both drop reasons and carries no message text', () => {
    expect(PeerDropPayloadSchema.safeParse(drop).success).toBe(true);
    expect(PeerDropPayloadSchema.safeParse({ ...drop, reason: 'paused_check_failed' }).success).toBe(true);
    expect(Object.keys(PeerDropPayloadSchema.parse({ ...drop, message: 'secret' }))).toEqual(['messageId', 'fromAgentId', 'reason']);
  });

  it.each([
    ['another reason', { reason: 'peer.rate_limited' }],
    ['an empty message id', { messageId: '' }],
    ['a missing sender', { fromAgentId: undefined }],
  ])('refuses %s', (_label, override) => {
    expect(PeerDropPayloadSchema.safeParse({ ...drop, ...override }).success).toBe(false);
  });
});
