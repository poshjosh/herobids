import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';
import type { Database } from '@herobids/db';
import { publishAgentRuntimeRefresh } from './agent-runtime-refresh.js';

vi.mock('@herobids/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@herobids/db')>();
  return {
    ...actual,
    resolveRuntimeCapabilityDescriptor: vi.fn().mockResolvedValue({
      resolvedSkills: [],
      focus: null,
      grantedConnectionsByFamily: {},
    }),
  };
});

const BUDGETS = {} as never;

function buildDb(rows: unknown[]) {
  const chain = {
    from: vi.fn(() => chain),
    where: vi.fn(() => Promise.resolve(rows)),
  };
  return { select: vi.fn(() => chain) } as unknown as Database;
}

function buildRedis() {
  return { xadd: vi.fn().mockResolvedValue('1-0') } as unknown as Redis & { xadd: ReturnType<typeof vi.fn> };
}

function agentRow(status: string) {
  return {
    id: 'agent-1',
    name: 'Momentum',
    prompt: 'Trade momentum',
    toolPolicy: null,
    maxBots: 1,
    unifiedConfig: null,
    status,
  };
}

describe('publishAgentRuntimeRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not publish a config update for a paused agent', async () => {
    const redis = buildRedis();
    await publishAgentRuntimeRefresh(buildDb([agentRow('paused')]), redis, BUDGETS, 'agent-1');
    expect(redis.xadd).not.toHaveBeenCalled();
  });

  it('publishes a config update for a stopped agent', async () => {
    const redis = buildRedis();
    await publishAgentRuntimeRefresh(buildDb([agentRow('stopped')]), redis, BUDGETS, 'agent-1');
    expect(redis.xadd).toHaveBeenCalledWith(
      'agent:outbound:agent-1',
      'MAXLEN',
      '~',
      expect.anything(),
      '*',
      'envelope',
      expect.stringContaining('agent.runtime.config_update'),
    );
  });

  it('does nothing when the agent does not exist', async () => {
    const redis = buildRedis();
    await publishAgentRuntimeRefresh(buildDb([]), redis, BUDGETS, 'agent-1');
    expect(redis.xadd).not.toHaveBeenCalled();
  });
});
