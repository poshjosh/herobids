// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'react-intl';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { Agent, Bot } from '../../lib/api-client.js';

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  return {
    ...actual,
    agents: { ...actual.agents, get: vi.fn() },
    bots: {
      ...actual.bots,
      get: vi.fn(),
      positions: vi.fn(),
      journal: vi.fn(),
      journalSummary: vi.fn(),
      sessions: vi.fn(),
    },
  };
});

import * as api from '../../lib/api-client.js';
import { TradingBotDetailPage } from './TradingBotDetailPage.js';

const AGENT_ID = 'agent-1';
const BOT_ID = 'bot-1';

function makeAgent(): Agent {
  return { id: AGENT_ID, name: 'Trading agent', status: 'stopped' } as unknown as Agent;
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: BOT_ID,
    status: 'stopped',
    venueAccountId: 'va-1',
    creatorType: 'agent',
    creatorId: AGENT_ID,
    config: { symbol: 'BTC-USD' },
    createdAt: '2026-11-23T00:00:00.000Z',
    updatedAt: '2026-11-23T00:00:00.000Z',
    startedAt: null,
    stoppedAt: null,
    ...overrides,
  };
}

function renderPage(): { container: HTMLElement; queryClient: QueryClient } {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <MemoryRouter initialEntries={[`/agents/${AGENT_ID}/capabilities/trading/bots/${BOT_ID}`]}>
          <Routes>
            <Route path="/agents/:agentId/capabilities/trading/bots/:botId" element={<TradingBotDetailPage />} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { container, queryClient };
}

function mockBotData(): void {
  vi.mocked(api.agents.get).mockResolvedValue(makeAgent());
  vi.mocked(api.bots.get).mockResolvedValue(makeBot());
  vi.mocked(api.bots.positions).mockResolvedValue({ botId: BOT_ID, positions: [] });
  vi.mocked(api.bots.journal).mockResolvedValue({ botId: BOT_ID, events: [], limit: 20, offset: 0 });
  vi.mocked(api.bots.journalSummary).mockResolvedValue({ botId: BOT_ID, tradeCount: 0, feesByCurrency: {} });
  vi.mocked(api.bots.sessions).mockResolvedValue({ botId: BOT_ID, sessions: [], limit: 10, offset: 0 });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TradingBotDetailPage', () => {
  it('shows the plain not-found state when the bot is missing', async () => {
    mockBotData();
    vi.mocked(api.bots.get).mockRejectedValue(new api.ApiError(404, 'not_found', 'Not found'));

    renderPage();

    expect(await screen.findByText('We could not find this bot')).toBeTruthy();
  });

  it('renders the bot title from config and shows a dash for profit or loss', async () => {
    mockBotData();

    renderPage();

    expect(await screen.findByRole('heading', { name: 'BTC-USD' })).toBeTruthy();
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Profit or loss').nextElementSibling?.textContent).toBe('—');
  });

  it('shows only whitelisted config fields and keeps Advanced collapsed', async () => {
    mockBotData();
    vi.mocked(api.bots.get).mockResolvedValue(
      makeBot({ config: { symbol: 'ETH-USD', venue: 'kraken', apiSecret: 'do-not-show', nested: { a: 1 } } }),
    );

    renderPage();

    const advanced = await screen.findByTestId('bot-advanced');
    expect(advanced.hasAttribute('open')).toBe(false);
    expect(advanced.textContent).toContain('ETH-USD');
    expect(advanced.textContent).toContain('kraken');
    expect(advanced.textContent).not.toContain('do-not-show');
    expect(advanced.textContent).not.toContain('"nested"');
  });

  it('shows a short error hint in a summary card when its query fails with no data', async () => {
    mockBotData();
    vi.mocked(api.bots.journalSummary).mockRejectedValue(new api.ApiError(500, 'internal', 'Boom'));

    renderPage();

    await waitFor(() => expect(screen.getAllByText('Could not load').length).toBeGreaterThanOrEqual(2));
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Profit or loss').nextElementSibling?.textContent).toBe('—');
  });

  it('shows not-found and reads nothing else when the bot belongs to a user', async () => {
    mockBotData();
    vi.mocked(api.bots.get).mockResolvedValue(makeBot({ creatorType: 'user', creatorId: 'user-1' }));

    renderPage();

    expect(await screen.findByText('We could not find this bot')).toBeTruthy();
    expect(api.bots.positions).not.toHaveBeenCalled();
    expect(api.bots.journal).not.toHaveBeenCalled();
    expect(api.bots.journalSummary).not.toHaveBeenCalled();
    expect(api.bots.sessions).not.toHaveBeenCalled();
  });

  it('reads run sessions with a 10-row limit once the bot is confirmed as owned', async () => {
    mockBotData();

    renderPage();

    await screen.findByRole('heading', { name: 'BTC-USD' });
    await waitFor(() => expect(api.bots.sessions).toHaveBeenCalledWith(BOT_ID, { limit: 10 }));
  });

  it('shows the session end time from endedAt in the Advanced run sessions list', async () => {
    mockBotData();
    vi.mocked(api.bots.sessions).mockResolvedValue({
      botId: BOT_ID,
      sessions: [{ startedAt: '2026-11-23T10:00:00.000Z', endedAt: '2026-11-23T11:00:00.000Z', durationMs: 3600000, startEventId: 'a', endEventId: 'b' }],
      limit: 10,
      offset: 0,
    } as unknown as Awaited<ReturnType<typeof api.bots.sessions>>);

    renderPage();

    const advanced = await screen.findByTestId('bot-advanced');
    await waitFor(() => expect(within(advanced).getByText('Stopped')).toBeTruthy());
    expect(advanced.querySelector('span[title="2026-11-23T11:00:00.000Z"]')).not.toBeNull();
  });

  it('shows a plain error in the Advanced run sessions list when the sessions read fails', async () => {
    mockBotData();
    vi.mocked(api.bots.sessions).mockRejectedValue(new api.ApiError(500, 'internal', 'Boom'));

    renderPage();

    const advanced = await screen.findByTestId('bot-advanced');
    await waitFor(() => expect(within(advanced).getByRole('alert').textContent).toBe(
      'Could not load this right now. It will retry shortly.',
    ));
  });

  it.each([
    ['active', 2],
    ['stopped', 1],
  ])('polls the bot every 30s only while the agent is %s', async (agentStatus, expectedBotReads) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockBotData();
      vi.mocked(api.agents.get).mockResolvedValue({ ...makeAgent(), status: agentStatus } as Agent);

      renderPage();
      await screen.findByRole('heading', { name: 'BTC-USD' });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(api.bots.get).toHaveBeenCalledTimes(expectedBotReads);
    } finally {
      vi.useRealTimers();
    }
  });
});
