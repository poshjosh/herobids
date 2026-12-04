import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'react-intl';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { CapabilityReadiness } from '../../lib/api-client.js';
import { EditAgentModal } from './EditAgentModal.js';

const TECHNICAL_CONFIG = {
  filters: {
    venue: 'hyperliquid',
    venueType: 'orderbook',
  },
  indicators: {
    rsi: { enabled: true, period: 14, healthyMin: 40, healthyMax: 70, overbought: 80, weakBelow: 30 },
    macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
    volume: { enabled: true, strongRatio: 1.5, weakRatio: 0.5, recentBars: 4, avgBars: 20 },
    choch: { enabled: false, swingLookback: 5, minSwingPct: 0.01, confirmBars: 2, rejectOnBearish: false },
    supportResistance: { enabled: false, lookback: 50, breakoutThreshold: 0.005 },
    confidence: {
      rsiWeight: 0.15,
      macdCrossoverWeight: 0.2,
      macdIncreasingWeight: 0.1,
      volumeWeight: 0.15,
      breakoutWeight: 0.15,
      chochBullishWeight: 0.15,
      chochBearishPenalty: 0.1,
      priceActionWeight: 0.1,
      minConfidence: 0.45,
      minReasons: 2,
    },
  },
  candles: { interval: '15m', limit: 100 },
  signalBias: 'trend-following',
  scanIntervalMs: 60_000,
  scanBatchSize: 5,
} as const;

function renderModal(options: {
  capabilityReadiness?: CapabilityReadiness;
  capital?: string;
  dailyMaxLossPct?: string;
  maxDrawdownPct?: number | null;
  maxSlippageBps?: number | '';
  maxOpenPositions?: number | '';
  maxPositionSizePct?: string;
  stopLossPct?: string;
  stopLossCooldownMs?: number | null;
  prompt?: string;
  tickIntervalMs?: number | null;
  technical?: Record<string, unknown> | null;
  availableConnections?: Array<{ connectionId: string; label: string; provider: string; status: string; connectionStatus?: string; profile?: Record<string, unknown> | null }>;
  allConnections?: Array<{ id: string; label: string; provider: string; status: string; profile?: Record<string, unknown> | null }>;
} = {}): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  if (options.capabilityReadiness) {
    queryClient.setQueryData(['agents', 'agent-123', 'capability-readiness', 'trading'], options.capabilityReadiness);
  }
  queryClient.setQueryData(['agents', 'risk-defaults'], {
    maxOpenPositions: 10,
    maxPositionSizePct: 100,
    stopLossPct: 10,
    stopLossCooldownMs: 300000,
  });
  queryClient.setQueryData(['capabilities', 'trading', 'connections'], {
    connections: options.availableConnections ?? [],
  });
  queryClient.setQueryData(['connections'], {
    connections: options.allConnections ?? [],
  });

  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <EditAgentModal
          agentId="agent-123"
          onClose={() => undefined}
          initialData={{
            id: 'agent-123',
            userId: 'user-1',
            name: 'Momentum scout',
            prompt: options.prompt ?? 'Watch BTC and trade breakouts.',
            skillIds: [],
            focusSkillId: null,
            focusSource: null,
            status: 'stopped',
            pauseState: null,
            toolPolicy: null,
            modelPolicy: null,
            provider: null,
            lightModel: null,
            heavyModel: null,
            costPreset: 'custom',
            dailySpendBudgetUsd: 0.5,
            dailyLlmTokenBudget: 45000,
            chatAddresses: [],
            executionMode: 'paper',
            dailyLossLimit: options.dailyMaxLossPct ?? '250',
            maxDrawdownPct: options.maxDrawdownPct ?? null,
            maxSlippageBps: options.maxSlippageBps === '' ? null : (options.maxSlippageBps ?? 25),
            maxOpenPositions: options.maxOpenPositions === '' ? null : (options.maxOpenPositions ?? 5),
            maxBots: null,
            maxPositionSizePct: options.maxPositionSizePct ?? '100',
            stopLossPct: options.stopLossPct ?? '10',
            stopLossCooldownMs: options.stopLossCooldownMs === undefined ? 300000 : options.stopLossCooldownMs,
            tickIntervalMs: options.tickIntervalMs ?? null,
            technical: options.technical ?? null,
            strategyPreset: null,
            strategyPresetName: null,
            capital: options.capital ?? '1500',
            style: null,
            runtimePolicyOverrides: null,
            resolvedRuntimePolicy: null,
            openPositionEscalationToJudgePolicy: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('EditAgentModal rendering', () => {
  it('renders the shared controls and derived summaries for existing values', () => {
    const html = renderModal({
      tickIntervalMs: 14_400_000,
      capabilityReadiness: {
        family: 'trading',
        state: 'ready',
        connectionReadiness: 'ready',
        agentEligibility: 'eligible',
        effectiveReady: true,
        connectionId: 'binding-1',
        reasons: [],
      },
    });
    expect(html).toContain(messages['agents.controls.costPreset']);
    expect(html).toContain(messages['agents.controls.dailySpendBudget']);
    // Capital controls are now inside the (collapsed) generic Capabilities advanced tab.
    expect(html).toContain(messages['agents.advanced.capabilities']);
    expect(html).toContain('Base cadence: every 4h');
    expect(html).toContain('Estimated daily LLM spend: ~$0.50');
    expect(html).not.toContain(messages['agents.controls.dailyLlmTokenBudget']);
  });

  it('exposes the capabilities tab when trading values are present', () => {
    const html = renderModal({
      capabilityReadiness: {
        family: 'trading',
        state: 'ready',
        connectionReadiness: 'ready',
        agentEligibility: 'eligible',
        effectiveReady: true,
        connectionId: 'binding-1',
        reasons: [],
      },
    });

    // Trading guardrails now live in the (non-default) generic "Capabilities" tab.
    // The static render only emits the active tab's panel, so we assert the tab is present.
    expect(html).toContain(messages['agents.advanced.capabilities']);
  });

  it('omits the capabilities tab when no trading skills or values are set', () => {
    const html = renderModal({
      capital: '',
      dailyMaxLossPct: '',
      maxSlippageBps: '',
      maxOpenPositions: '',
      maxPositionSizePct: '',
      stopLossPct: '',
      stopLossCooldownMs: null,
    });

    // With no trading skills and no stored trading values, the generic
    // Capabilities tab (and the capital field it contains) must not render.
    expect(html).not.toContain(messages['agents.advanced.capabilities']);
    expect(html).not.toContain(messages['agents.controls.capital']);
    expect(html).not.toContain(messages['agents.controls.capital.help']);
  });

  it('shows a preservation notice for legacy non-minute cadences', () => {
    const html = renderModal({ tickIntervalMs: 30_000 });

    expect(html).toContain(messages['agents.controls.tickInterval.legacyNotice']);
    expect(html).toContain('value="1"');
    expect(html).toContain('Base cadence: every 30s');
  });

  it('initializes in technical-only mode for agents with technical config and no objective text', () => {
    const html = renderModal({
      prompt: '',
      technical: TECHNICAL_CONFIG,
    });

    // Strategy config is only rendered inside the Capabilities tab for genuine
    // trading-family agents. A technical-only agent with no trading skills does
    // not surface the trading strategy section, so the filter-trades control is
    // absent. The objective field is always visible (it drives capability mode).
    // The skills picker is now always available — the agent is known by its skills.
    expect(html).not.toContain(messages['agents.technical.filterTrades.label']);
    expect(html).toContain(messages['agents.edit.objective']);
    expect(html).toContain(messages['agents.create.skills']);
  });

  it('hides execution mode controls in technical-only mode even if the stored agent previously had a trading mode', () => {
    const html = renderModal({
      prompt: '',
      technical: TECHNICAL_CONFIG,
    });

    expect(html).not.toContain(messages['agents.executionMode.label']);
    expect(html).not.toContain((messages['agents.edit.executionModeHelp'] ?? '').replace('{mode}', ''));
  });

  it('shows the add-connection empty state for non-trading agents with no existing connections', () => {
    const html = renderModal({
      prompt: '',
      technical: TECHNICAL_CONFIG,
      availableConnections: [],
      allConnections: [],
    });

    expect(html).toContain(messages['agents.create.connections']);
    expect(html).toContain(messages['agents.create.noConnections']);
    expect(html).toContain(messages['agents.create.addConnection']);
  });

  it('renders connection dropdown when active connections exist', () => {
    const html = renderModal({
      prompt: '',
      technical: TECHNICAL_CONFIG,
      availableConnections: [
        { connectionId: 'conn-1', label: 'Hyperliquid Main', provider: 'hyperliquid', status: 'active' },
      ],
      allConnections: [
        { id: 'conn-1', label: 'Hyperliquid Main', provider: 'hyperliquid', status: 'active' },
      ],
    });

    expect(html).toContain(messages['agents.create.connections']);
    expect(html).toContain(messages['agents.create.chooseConnection']);
    // Should show trading group label
    expect(html).toContain(messages['agents.create.connections.trading']);
    // Should show the connection in the dropdown
    expect(html).toContain('Hyperliquid Main');
  });

  it('renders secondary Add Connection link below the connection picker when connections exist', () => {
    const html = renderModal({
      prompt: '',
      technical: TECHNICAL_CONFIG,
      availableConnections: [
        { connectionId: 'conn-1', label: 'My Gmail', provider: 'gmail', status: 'active' },
      ],
      allConnections: [
        { id: 'conn-1', label: 'My Gmail', provider: 'gmail', status: 'active' },
      ],
    });

    // The "Add Connection" text-link should appear below the dropdown
    expect(html).toContain(messages['agents.create.addConnection']);
    // Non-trading connections appear in the "Other" group
    expect(html).toContain(messages['agents.create.connections.other']);
  });

  it('renders loading state when connections query is pending', () => {
    // Simulate loading by not providing any query data
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    queryClient.setQueryData(['agents', 'risk-defaults'], {
      maxOpenPositions: 10,
      maxPositionSizePct: 100,
      stopLossPct: 10,
      stopLossCooldownMs: 300000,
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <EditAgentModal
            agentId="agent-123"
            onClose={() => undefined}
            initialData={{
              id: 'agent-123',
              userId: 'user-1',
              name: 'Momentum scout',
              prompt: '',
              skillIds: [],
              focusSkillId: null,
              focusSource: null,
              status: 'stopped',
              pauseState: null,
              toolPolicy: null,
              modelPolicy: null,
              provider: null,
              lightModel: null,
              heavyModel: null,
              costPreset: 'custom',
              dailySpendBudgetUsd: 0.5,
              dailyLlmTokenBudget: 45000,
              chatAddresses: [],
              executionMode: 'paper',
              dailyLossLimit: '250',
              maxDrawdownPct: null,
              maxSlippageBps: 25,
              maxOpenPositions: 5,
              maxBots: null,
              maxPositionSizePct: '100',
              stopLossPct: '10',
              stopLossCooldownMs: 300000,
              tickIntervalMs: null,
              technical: TECHNICAL_CONFIG,
              strategyPreset: null,
              strategyPresetName: null,
              capital: '1500',
              style: null,
              runtimePolicyOverrides: null,
              resolvedRuntimePolicy: null,
              openPositionEscalationToJudgePolicy: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    // When connections query is still loading (no data cached), show loading text
    expect(html).toContain(messages['agents.create.loadingConnections']);
  });
});
