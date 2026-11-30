import { describe, it, expect, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { shouldHoldForRestoreGate, openRestoreGate, closeRestoreGate } from './restore-gate.js';

/** In-memory stand-in for the three Redis commands the gate uses. */
function makeFakeRedis() {
  const keys = new Set<string>();
  const redis = {
    exists: vi.fn(async (key: string) => (keys.has(key) ? 1 : 0)),
    set: vi.fn(async (key: string) => {
      keys.add(key);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => (keys.delete(key) ? 1 : 0)),
  };
  return { redis, keys };
}

describe('restore gate', () => {
  it('holds a standby runtime until its gate is opened, then releases it', async () => {
    const { redis } = makeFakeRedis();
    const r = redis as unknown as Redis;

    expect(await shouldHoldForRestoreGate('standby', r, 'sess-new')).toBe(true);

    await openRestoreGate(r, 'sess-new');
    expect(await shouldHoldForRestoreGate('standby', r, 'sess-new')).toBe(false);

    await closeRestoreGate(r, 'sess-new');
    expect(await shouldHoldForRestoreGate('standby', r, 'sess-new')).toBe(true);
  });

  it('never holds an active runtime and does not read the gate for it', async () => {
    const { redis } = makeFakeRedis();
    const r = redis as unknown as Redis;

    expect(await shouldHoldForRestoreGate('active', r, 'sess-live')).toBe(false);
    expect(await shouldHoldForRestoreGate(undefined, r, 'sess-live')).toBe(false);
    expect(redis.exists).not.toHaveBeenCalled();
  });

  it('scopes the gate to the session, so opening one candidate does not open another', async () => {
    const { redis } = makeFakeRedis();
    const r = redis as unknown as Redis;

    await openRestoreGate(r, 'sess-a');

    expect(await shouldHoldForRestoreGate('standby', r, 'sess-b')).toBe(true);
  });

  it('holds a standby runtime when Redis cannot be read, rather than releasing it', async () => {
    const redis = { exists: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) };

    expect(await shouldHoldForRestoreGate('standby', redis as unknown as Redis, 'sess-new')).toBe(true);
  });
});
