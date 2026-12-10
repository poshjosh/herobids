import type { IntlShape } from 'react-intl';
import type { Bot, BotJournalEvent, Position } from '../../lib/api-client.js';

export function botStatusLabel(intl: IntlShape, status: Bot['status']): string {
  switch (status) {
    case 'running':
      return intl.formatMessage({ id: 'agents.tradingBot.status.running', defaultMessage: 'Running' });
    case 'starting':
      return intl.formatMessage({ id: 'agents.tradingBot.status.starting', defaultMessage: 'Starting' });
    case 'stopped':
      return intl.formatMessage({ id: 'agents.tradingBot.status.stopped', defaultMessage: 'Stopped' });
    case 'crashed':
      return intl.formatMessage({ id: 'agents.tradingBot.status.crashed', defaultMessage: 'Stopped unexpectedly' });
    default:
      return status;
  }
}

export function sideLabel(intl: IntlShape, side: Position['side']): string {
  switch (side) {
    case 'long':
      return intl.formatMessage({ id: 'agents.tradingBot.side.long', defaultMessage: 'Long' });
    case 'short':
      return intl.formatMessage({ id: 'agents.tradingBot.side.short', defaultMessage: 'Short' });
    default:
      return intl.formatMessage({ id: 'agents.tradingBot.side.flat', defaultMessage: 'Flat' });
  }
}

// The title comes from raw config, so it is only used when it is a real string.
export function botTitleFromConfig(config: Record<string, unknown> | null | undefined): string | null {
  const symbol = config?.['symbol'];
  return typeof symbol === 'string' && symbol.length > 0 ? symbol : null;
}

// Turns a journal event into a short sentence when its payload has the fields
// we expect. Anything else gets a generic line, so nothing is invented.
export function journalLine(intl: IntlShape, event: BotJournalEvent): string {
  const { payload } = event;
  const symbol = typeof payload['symbol'] === 'string' ? payload['symbol'] : null;
  const quantity = typeof payload['fillQuantity'] === 'string' || typeof payload['fillQuantity'] === 'number' ? String(payload['fillQuantity']) : null;
  const price = typeof payload['fillPrice'] === 'string' || typeof payload['fillPrice'] === 'number' ? String(payload['fillPrice']) : null;
  const side = payload['side'];

  if (event.type === 'order.filled' && symbol && quantity && price && (side === 'buy' || side === 'sell')) {
    return side === 'buy'
      ? intl.formatMessage(
          { id: 'agents.tradingBot.journal.bought', defaultMessage: 'Bought {quantity} {symbol} at {price}' },
          { quantity, symbol, price },
        )
      : intl.formatMessage(
          { id: 'agents.tradingBot.journal.sold', defaultMessage: 'Sold {quantity} {symbol} at {price}' },
          { quantity, symbol, price },
        );
  }
  return intl.formatMessage({ id: 'agents.tradingBot.journal.other', defaultMessage: 'Bot activity recorded' });
}

// Newest first. Events with an unreadable createdAt sort last, and events that
// are both unreadable keep their input order, instead of producing NaN comparisons.
export function sortJournalNewestFirst(events: BotJournalEvent[]): BotJournalEvent[] {
  const time = (event: BotJournalEvent): number | null => {
    const parsed = Date.parse(event.createdAt);
    return Number.isNaN(parsed) ? null : parsed;
  };
  return [...events].sort((a, b) => {
    const timeA = time(a);
    const timeB = time(b);
    if (timeA === null && timeB === null) return 0;
    if (timeA === null) return 1;
    if (timeB === null) return -1;
    return timeB - timeA;
  });
}

// Only scalar, display-safe config fields are shown. The raw config is not
// strictly validated on create, so it is never rendered wholesale.
const ADVANCED_CONFIG_KEYS = ['symbol', 'venue', 'venueType'] as const;

export function advancedConfigLines(config: Record<string, unknown>): Array<[string, string]> {
  return ADVANCED_CONFIG_KEYS.flatMap((key): Array<[string, string]> => {
    const value = config[key];
    return typeof value === 'string' || typeof value === 'number' ? [[key, String(value)]] : [];
  });
}

export function formatFees(fees: Record<string, string> | undefined): string {
  const entries = Object.entries(fees ?? {});
  if (entries.length === 0) return '—';
  return entries.map(([currency, amount]) => `${amount} ${currency}`).join(', ');
}
