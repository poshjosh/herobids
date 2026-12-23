import { describe, expect, it } from 'vitest';
import { isTradingInputEdit, TRADING_INPUT_FIELDS } from './trading-input-fields.js';

describe('isTradingInputEdit', () => {
  it('returns false for a tick-only body', () => {
    expect(isTradingInputEdit({ tickIntervalMs: 60_000 })).toBe(false);
  });

  it('returns false for prompt, name and notification-only bodies', () => {
    expect(isTradingInputEdit({ prompt: 'new prompt' })).toBe(false);
    expect(isTradingInputEdit({ name: 'renamed' })).toBe(false);
    expect(isTradingInputEdit({ notificationPolicy: null })).toBe(false);
  });

  it('returns false for an empty body', () => {
    expect(isTradingInputEdit({})).toBe(false);
  });

  it('returns true for a capital body', () => {
    expect(isTradingInputEdit({ capital: '500' })).toBe(true);
  });

  it('returns true when a trading key is explicitly null', () => {
    expect(isTradingInputEdit({ capital: null })).toBe(true);
    expect(isTradingInputEdit({ connectionIds: [] })).toBe(true);
  });

  it('ignores keys whose value is undefined', () => {
    expect(isTradingInputEdit({ capital: undefined, tickIntervalMs: 60_000 })).toBe(false);
  });

  it('returns true when a trading key appears alongside non-trading keys', () => {
    expect(isTradingInputEdit({ prompt: 'p', risk: { stopLossPct: 2 } })).toBe(true);
  });

  it('returns false for skillIds, which need the stored skill set to decide', () => {
    expect(isTradingInputEdit({ skillIds: ['trading-skill'] })).toBe(false);
  });

  it('lists the PATCH trading inputs without tick, prompt or name', () => {
    expect(TRADING_INPUT_FIELDS).not.toContain('tickIntervalMs');
    expect(TRADING_INPUT_FIELDS).not.toContain('prompt');
    expect(TRADING_INPUT_FIELDS).not.toContain('name');
  });
});
