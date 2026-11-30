import type { Redis } from 'ioredis';
import type { RuntimeMode } from '@herobids/domain';
import { restoreGateKey } from '../redis-keys.js';
import { createLogger } from '../logger.js';

const logger = createLogger('restore-gate');

// Redis rather than in-process state: the handover runs in the worker, but the gate is read by the agent container.
// Key presence means open. Absence means closed, so a standby runtime that never gets opened stays inert.

export async function isRestoreGateOpen(redis: Redis, sessionId: string): Promise<boolean> {
  return (await redis.exists(restoreGateKey(sessionId))) === 1;
}

export async function openRestoreGate(redis: Redis, sessionId: string): Promise<void> {
  await redis.set(restoreGateKey(sessionId), '1');
}

export async function closeRestoreGate(redis: Redis, sessionId: string): Promise<void> {
  await redis.del(restoreGateKey(sessionId));
}

/**
 * Fails closed: if Redis cannot be read, the standby runtime is held rather than released.
 * The session ID is the only identifier logged.
 */
export async function shouldHoldForRestoreGate(
  mode: RuntimeMode | undefined,
  redis: Redis,
  sessionId: string,
): Promise<boolean> {
  if (mode !== 'standby') return false;
  try {
    return !(await isRestoreGateOpen(redis, sessionId));
  } catch (cause) {
    logger.warn({ sessionId, error: cause instanceof Error ? cause.message : String(cause) }, 'restore gate unreadable; holding standby runtime');
    return true;
  }
}
