import { createIntl } from 'react-intl';
import { describe, expect, it } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { BotJournalEvent } from '../../lib/api-client.js';
import {
  advancedConfigLines,
  botTitleFromConfig,
  formatFees,
  journalLine,
  sortJournalNewestFirst,
} from './bot-detail-format.js';

const intl = createIntl({ locale: 'en', messages });

function event(id: string, createdAt: string, payload: Record<string, unknown> = {}, type = 'order.filled'): BotJournalEvent {
  return { id, actorId: null, type, payload, createdAt };
}

describe('sortJournalNewestFirst', () => {
  it('orders events by createdAt, newest first, without mutating the input', () => {
    const input = [
      event('old', '2026-11-20T10:00:00.000Z'),
      event('new', '2026-11-23T10:00:00.000Z'),
      event('mid', '2026-11-22T10:00:00.000Z'),
    ];

    const sorted = sortJournalNewestFirst(input);

    expect(sorted.map((e) => e.id)).toEqual(['new', 'mid', 'old']);
    expect(input.map((e) => e.id)).toEqual(['old', 'new', 'mid']);
  });

  it('puts events with an unreadable createdAt last', () => {
    const sorted = sortJournalNewestFirst([
      event('bad', 'not-a-date'),
      event('good', '2026-11-23T10:00:00.000Z'),
    ]);

    expect(sorted.map((e) => e.id)).toEqual(['good', 'bad']);
  });

  it('keeps the input order when both createdAt values are unreadable', () => {
    const sorted = sortJournalNewestFirst([
      event('first-bad', 'not-a-date'),
      event('second-bad', 'also-not-a-date'),
    ]);

    expect(sorted.map((e) => e.id)).toEqual(['first-bad', 'second-bad']);
  });
});

describe('botTitleFromConfig', () => {
  it('returns the symbol only when it is a non-empty string', () => {
    expect(botTitleFromConfig({ symbol: 'BTC-USD' })).toBe('BTC-USD');
    expect(botTitleFromConfig({ symbol: { ticker: 'BTC' } })).toBeNull();
    expect(botTitleFromConfig({ symbol: '' })).toBeNull();
    expect(botTitleFromConfig({ symbol: 42 })).toBeNull();
    expect(botTitleFromConfig(undefined)).toBeNull();
  });
});

describe('advancedConfigLines', () => {
  it('shows only whitelisted scalar keys', () => {
    const lines = advancedConfigLines({
      symbol: 'BTC-USD',
      venue: 'kraken',
      venueType: 'spot',
      apiSecret: 'do-not-show',
      nested: { a: 1 },
      leverage: 3,
    });

    expect(lines).toEqual([
      ['symbol', 'BTC-USD'],
      ['venue', 'kraken'],
      ['venueType', 'spot'],
    ]);
  });

  it('drops whitelisted keys that are not scalars', () => {
    expect(advancedConfigLines({ symbol: { x: 1 }, venue: null })).toEqual([]);
  });
});

describe('formatFees', () => {
  it('shows a dash when there are no fees', () => {
    expect(formatFees({})).toBe('—');
    expect(formatFees(undefined)).toBe('—');
  });

  it('lists each currency without summing across them', () => {
    expect(formatFees({ USD: '1.20', BTC: '0.0001' })).toBe('1.20 USD, 0.0001 BTC');
  });
});

describe('journalLine', () => {
  it('describes a filled buy from its payload', () => {
    const line = journalLine(intl, event('e1', '2026-11-23T10:00:00.000Z', { symbol: 'BTC-USD', side: 'buy', fillQuantity: '0.5', fillPrice: '60000' }));
    expect(line).toBe('Bought 0.5 BTC-USD at 60000');
  });

  it('does not read the old quantity and price keys, which Traderton does not send', () => {
    const line = journalLine(intl, event('e3', '2026-11-23T10:00:00.000Z', { symbol: 'BTC-USD', side: 'sell', quantity: '0.5', price: '60000' }));
    expect(line).toBe('Bot activity recorded');
  });

  it('falls back to a generic line when the payload is incomplete', () => {
    const line = journalLine(intl, event('e2', '2026-11-23T10:00:00.000Z', { symbol: 'BTC-USD' }));
    expect(line).toBe('Bot activity recorded');
  });
});
