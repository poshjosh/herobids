import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { useIntl } from 'react-intl';
import {
  ApiError,
  agents as agentsApi,
  bots as botsApi,
  type Position,
} from '../../lib/api-client.js';
import { PageShell, Card, LoadingRows, ErrorState, EmptyState, RelativeTime, SectionLabel } from '../../lib/ui.js';
import { localizeApiError } from '../../lib/localize-api-error.js';
import {
  advancedConfigLines,
  botStatusLabel,
  botTitleFromConfig,
  formatFees,
  journalLine,
  sideLabel,
  sortJournalNewestFirst,
} from './bot-detail-format.js';

// Same activity rule as the Trading tab: poll only while the agent can trade.
const ACTIVE_AGENT_STATUSES = ['active', 'starting', 'paused', 'unhealthy'];
const POLL_INTERVAL_MS = 30_000;

const cellStyle = { padding: '6px 8px', textAlign: 'left' as const, borderBottom: '1px solid var(--color-border)' };

export function TradingBotDetailPage() {
  const { agentId, botId } = useParams<{ agentId: string; botId: string }>();
  const intl = useIntl();

  const agentQuery = useQuery({
    queryKey: ['agents', agentId],
    queryFn: () => agentsApi.get(agentId!),
    enabled: Boolean(agentId),
  });

  const isActive = agentQuery.data ? ACTIVE_AGENT_STATUSES.includes(agentQuery.data.status) : false;
  const refetchInterval = isActive ? POLL_INTERVAL_MS : false;

  const botQuery = useQuery({
    queryKey: ['bots', botId],
    queryFn: () => botsApi.get(botId!),
    enabled: Boolean(botId),
    refetchInterval,
  });

  // Agent-scoped: a bot that belongs to another agent or to a user is not
  // shown here. The server's own filter uses the same creator rule. Dependent
  // reads wait for this check so a non-owned bot triggers no further reads.
  const botOwned = botQuery.data !== undefined && botQuery.data.creatorType === 'agent' && botQuery.data.creatorId === agentId;
  const dependentEnabled = Boolean(botId) && botOwned;

  const positionsQuery = useQuery({
    queryKey: ['bots', botId, 'positions'],
    queryFn: () => botsApi.positions(botId!),
    enabled: dependentEnabled,
    refetchInterval,
  });

  const journalQuery = useQuery({
    queryKey: ['bots', botId, 'journal'],
    queryFn: () => botsApi.journal(botId!, { limit: 20 }),
    enabled: dependentEnabled,
    refetchInterval,
  });

  const journalSummaryQuery = useQuery({
    queryKey: ['bots', botId, 'journal', 'summary'],
    queryFn: () => botsApi.journalSummary(botId!),
    enabled: dependentEnabled,
    refetchInterval,
  });

  const sessionsQuery = useQuery({
    queryKey: ['bots', botId, 'sessions'],
    queryFn: () => botsApi.sessions(botId!, { limit: 10 }),
    enabled: dependentEnabled,
    refetchInterval,
  });

  if (!agentId || !botId) {
    return <BotNotFoundState />;
  }

  // A failed refetch keeps the last good data on screen. Only a failure with
  // nothing to show replaces the page.
  if (agentQuery.isError && !agentQuery.data) {
    return <PageShell><ErrorState message={localizeApiError(intl, agentQuery.error, 'common.errorTitle')} onRetry={() => void agentQuery.refetch()} /></PageShell>;
  }

  if (botQuery.isError && !botQuery.data) {
    const isNotFound = botQuery.error instanceof ApiError && botQuery.error.status === 404;
    if (isNotFound) {
      return <BotNotFoundState />;
    }
    return <PageShell><ErrorState message={localizeApiError(intl, botQuery.error, 'common.errorTitle')} onRetry={() => void botQuery.refetch()} /></PageShell>;
  }

  if (agentQuery.isLoading || botQuery.isLoading) {
    return <PageShell><LoadingRows count={4} /></PageShell>;
  }

  const agent = agentQuery.data;
  const bot = botQuery.data;

  if (!agent || !bot || !botOwned) {
    return <BotNotFoundState />;
  }

  const sessions = sessionsQuery.data?.sessions ?? [];
  const positions = positionsQuery.data?.positions ?? [];
  const openPositions = positions.filter((position) => position.closedAt === null);
  const closedPositions = positions.filter((position) => position.closedAt !== null);
  const journalEvents = sortJournalNewestFirst(journalQuery.data?.events ?? []);
  const summary = journalSummaryQuery.data;
  const agentTradingHref = `/agents/${agentId}/capabilities/trading`;
  const title = botTitleFromConfig(bot.config) ?? intl.formatMessage({ id: 'agents.tradingBot.title', defaultMessage: 'Trading bot' });
  const sectionErrorText = intl.formatMessage({ id: 'agents.tradingBot.section.error', defaultMessage: 'Could not load this right now. It will retry shortly.' });
  const cardErrorText = intl.formatMessage({ id: 'agents.tradingBot.summary.error', defaultMessage: 'Could not load' });

  return (
    <PageShell>
      <nav aria-label={intl.formatMessage({ id: 'agents.tradingBot.breadcrumb.label', defaultMessage: 'Breadcrumb' })} style={{ fontSize: '13px', marginBottom: '12px' }}>
        <Link to={`/agents/${agentId}`}>{agent.name}</Link>
        {' → '}
        <span>{intl.formatMessage({ id: 'agents.tradingBot.breadcrumb.capabilities', defaultMessage: 'Capabilities' })}</span>
        {' → '}
        <Link to={agentTradingHref}>
          {intl.formatMessage({ id: 'agents.tradingBot.breadcrumb.trading', defaultMessage: 'Trading' })}
        </Link>
        {' → '}
        <span>{intl.formatMessage({ id: 'agents.tradingBot.breadcrumb.bot', defaultMessage: 'Bot' })}</span>
      </nav>

      <header style={{ marginBottom: '16px' }}>
        <h1 style={{ margin: 0, fontSize: '22px' }}>{title}</h1>
        <p style={{ margin: '4px 0 0', color: 'var(--color-text-muted)' }}>
          {botStatusLabel(intl, bot.status)}
          {bot.status === 'running' && bot.startedAt ? (
            <>
              {' · '}
              {intl.formatMessage({ id: 'agents.tradingBot.runningSince', defaultMessage: 'Running since' })}{' '}
              <RelativeTime timestamp={bot.startedAt} />
            </>
          ) : null}
        </p>
      </header>

      <section aria-label={intl.formatMessage({ id: 'agents.tradingBot.summary.label', defaultMessage: 'Summary' })} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px', marginBottom: '20px' }}>
        <Card>
          <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.summary.profitOrLoss', defaultMessage: 'Profit or loss' })}</SectionLabel>
          <div>—</div>
        </Card>
        <Card>
          <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.summary.fees', defaultMessage: 'Fees paid' })}</SectionLabel>
          <div>{summary ? formatFees(summary.feesByCurrency) : journalSummaryQuery.isError ? cardErrorText : '—'}</div>
        </Card>
        <Card>
          <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.summary.trades', defaultMessage: 'Trades' })}</SectionLabel>
          <div>{summary ? summary.tradeCount : journalSummaryQuery.isError ? cardErrorText : '—'}</div>
        </Card>
        <Card>
          <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.summary.holding', defaultMessage: 'Holding now' })}</SectionLabel>
          <div>{positionsQuery.data ? openPositions.length : positionsQuery.isError ? cardErrorText : '—'}</div>
        </Card>
      </section>

      <section aria-labelledby="bot-holdings-heading" style={{ marginBottom: '20px' }}>
        <h2 id="bot-holdings-heading" style={{ fontSize: '16px' }}>
          {intl.formatMessage({ id: 'agents.tradingBot.holdings.title', defaultMessage: 'Holdings' })}
        </h2>
        {positionsQuery.isLoading ? (
          <LoadingRows count={2} />
        ) : positionsQuery.isError && !positionsQuery.data ? (
          <p role="alert">{sectionErrorText}</p>
        ) : openPositions.length === 0 ? (
          <p>{intl.formatMessage({ id: 'agents.tradingBot.holdings.empty', defaultMessage: 'This bot is not holding anything right now.' })}</p>
        ) : (
          <PositionTable positions={openPositions} />
        )}
      </section>

      <section aria-labelledby="bot-activity-heading" style={{ marginBottom: '20px' }}>
        <h2 id="bot-activity-heading" style={{ fontSize: '16px' }}>
          {intl.formatMessage({ id: 'agents.tradingBot.activity.title', defaultMessage: 'Recent activity' })}
        </h2>
        {journalQuery.isLoading ? (
          <LoadingRows count={2} />
        ) : journalQuery.isError && !journalQuery.data ? (
          <p role="alert">{sectionErrorText}</p>
        ) : journalEvents.length === 0 ? (
          <p>{intl.formatMessage({ id: 'agents.tradingBot.activity.empty', defaultMessage: 'No activity yet.' })}</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {journalEvents.map((event) => (
              <li key={event.id} style={{ ...cellStyle, display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                <span>{journalLine(intl, event)}</span>
                <RelativeTime timestamp={event.createdAt} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="bot-trades-heading" style={{ marginBottom: '20px' }}>
        <h2 id="bot-trades-heading" style={{ fontSize: '16px' }}>
          {intl.formatMessage({ id: 'agents.tradingBot.trades.title', defaultMessage: 'Trades' })}
        </h2>
        {positionsQuery.isLoading ? (
          <LoadingRows count={2} />
        ) : positionsQuery.isError && !positionsQuery.data ? (
          <p role="alert">{sectionErrorText}</p>
        ) : closedPositions.length === 0 ? (
          <p>{intl.formatMessage({ id: 'agents.tradingBot.trades.empty', defaultMessage: 'No closed trades yet.' })}</p>
        ) : (
          <PositionTable positions={closedPositions} showClosed />
        )}
      </section>

      <details data-testid="bot-advanced" style={{ marginBottom: '20px' }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
          {intl.formatMessage({ id: 'agents.tradingBot.advanced.title', defaultMessage: 'Advanced' })}
        </summary>
        <div style={{ marginTop: '12px', display: 'grid', gap: '12px' }}>
          <div>
            <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.advanced.config', defaultMessage: 'Configuration' })}</SectionLabel>
            <dl style={{ margin: 0, fontSize: '13px' }}>
              {advancedConfigLines(bot.config ?? {}).map(([key, value]) => (
                <div key={key} style={{ display: 'flex', gap: '8px' }}>
                  <dt style={{ color: 'var(--color-text-muted)' }}>{key}</dt>
                  <dd style={{ margin: 0 }}>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div>
            <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.advanced.sessions', defaultMessage: 'Run sessions' })}</SectionLabel>
            {sessionsQuery.isLoading ? (
              <LoadingRows count={1} />
            ) : sessionsQuery.isError && !sessionsQuery.data ? (
              <p role="alert">{sectionErrorText}</p>
            ) : sessions.length === 0 ? (
              <p style={{ margin: 0 }}>{intl.formatMessage({ id: 'agents.tradingBot.advanced.sessionsEmpty', defaultMessage: 'No runs recorded yet.' })}</p>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, fontSize: '13px' }}>
                {sessions.map((session, index) => (
                  <li key={index} style={{ display: 'flex', gap: '12px' }}>
                    <span style={{ color: 'var(--color-text-muted)' }}>
                      {intl.formatMessage({ id: 'agents.tradingBot.advanced.sessionStarted', defaultMessage: 'Started' })}
                    </span>
                    <RelativeTime timestamp={typeof session['startedAt'] === 'string' ? session['startedAt'] : null} />
                    <span style={{ color: 'var(--color-text-muted)' }}>
                      {intl.formatMessage({ id: 'agents.tradingBot.advanced.sessionStopped', defaultMessage: 'Stopped' })}
                    </span>
                    <RelativeTime timestamp={typeof session['stoppedAt'] === 'string' ? session['stoppedAt'] : null} />
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <SectionLabel>{intl.formatMessage({ id: 'agents.tradingBot.advanced.ids', defaultMessage: 'Identifiers' })}</SectionLabel>
            <div style={{ fontSize: '12px' }}>{bot.id}</div>
          </div>
        </div>
      </details>
    </PageShell>
  );
}

function BotNotFoundState() {
  const intl = useIntl();
  return (
    <PageShell>
      <EmptyState
        title={intl.formatMessage({ id: 'agents.tradingBot.notFound.title', defaultMessage: 'We could not find this bot' })}
        message={intl.formatMessage({ id: 'agents.tradingBot.notFound.message', defaultMessage: 'Check the link and try again.' })}
      />
    </PageShell>
  );
}

function PositionTable({ positions, showClosed = false }: { positions: Position[]; showClosed?: boolean }) {
  const intl = useIntl();
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
        <thead>
          <tr>
            <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.symbol', defaultMessage: 'Symbol' })}</th>
            <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.side', defaultMessage: 'Side' })}</th>
            <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.size', defaultMessage: 'Size' })}</th>
            <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.entryPrice', defaultMessage: 'Entry price' })}</th>
            {showClosed ? (
              <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.profitOrLoss', defaultMessage: 'Profit or loss' })}</th>
            ) : null}
            <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.opened', defaultMessage: 'Opened' })}</th>
            {showClosed ? (
              <th style={cellStyle}>{intl.formatMessage({ id: 'agents.tradingBot.table.closed', defaultMessage: 'Closed' })}</th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {positions.map((position) => (
            <tr key={position.id}>
              <td style={cellStyle}>{position.symbol}</td>
              <td style={cellStyle}>{sideLabel(intl, position.side)}</td>
              <td style={cellStyle}>{position.size}</td>
              <td style={cellStyle}>{position.entryPrice}</td>
              {showClosed ? <td style={cellStyle}>—</td> : null}
              <td style={cellStyle}><RelativeTime timestamp={position.openedAt} /></td>
              {showClosed ? <td style={cellStyle}><RelativeTime timestamp={position.closedAt} /></td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
