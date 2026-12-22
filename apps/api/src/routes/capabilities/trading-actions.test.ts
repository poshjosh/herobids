import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { agents, agentUpdates } from '@herobids/db';
import { tradingCapabilityRoutes } from './trading.js';

const USER_ID = 'user-1';
const AGENT_ID = 'agent-1';
const RUNTIME_BUDGETS = {
  maxHistoryMessages: 20,
  maxRecentToolMessages: 6,
  maxToolResultChars: 4000,
  maxVisibleToolSchemas: 37,
  maxContextBlockChars: 4000,
};

/** Awaitable query chain that resolves to `rows` whichever builder methods are called on it. */
function chainOf(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'limit', 'orderBy', 'for', 'returning']) chain[method] = () => chain;
  chain['then'] = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

/**
 * Fake database for the action route. Reads are routed by table, so the update guard sees an active update
 * only when asked to, and every write is recorded.
 */
function buildDb(options: { agentStatus: string; activeUpdate: boolean; teardownStartedAt?: Date | null }) {
  const updateSets: Array<Record<string, unknown>> = [];
  const insertedValues: unknown[] = [];
  const agentRow = { id: AGENT_ID, userId: USER_ID, status: options.agentStatus, blueprintId: null, notificationPolicy: null, permissionLevel: 'standard', teardownStartedAt: options.teardownStartedAt ?? null };
  const rowsFor = (table: unknown): unknown[] => {
    if (table === agents) return [agentRow];
    if (table === agentUpdates) return options.activeUpdate ? [{ id: 'update-1' }] : [];
    return [];
  };
  const executor = {
    select: () => ({ from: (table: unknown) => chainOf(rowsFor(table)) }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updateSets.push(values);
        return chainOf([{ id: AGENT_ID }]);
      },
    }),
    insert: () => ({
      values: (values: unknown) => {
        insertedValues.push(values);
        return chainOf([]);
      },
    }),
  };
  const db = {
    ...executor,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(executor),
  };
  return { db: db as never, updateSets, insertedValues };
}

async function post(
  options: { agentStatus: string; activeUpdate: boolean; teardownStartedAt?: Date | null },
  action: string,
  body?: Record<string, unknown>,
) {
  const built = buildDb(options);
  const app = Fastify();
  app.decorateRequest('userId', '');
  app.addHook('onRequest', async (request) => {
    request.userId = USER_ID;
  });
  await tradingCapabilityRoutes(app, built.db, undefined, RUNTIME_BUDGETS as never);
  const res = await app.inject({
    method: 'POST',
    url: `/agents/${AGENT_ID}/capabilities/trading/actions/${action}`,
    ...(body ? { payload: body } : {}),
  });
  return { res, ...built };
}

describe('trading capability lifecycle actions and the update guard', () => {
  it.each([
    ['start', 'stopped', undefined],
    ['stop', 'active', undefined],
    ['pause', 'active', { reason: 'taking a break' }],
    ['resume', 'paused', undefined],
  ])('refuses %s with 409 agent.update_in_progress while an update is active, and writes nothing', async (action, agentStatus, body) => {
    const { res, updateSets, insertedValues } = await post({ agentStatus, activeUpdate: true }, action, body);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_in_progress', params: { updateId: 'update-1' } });
    expect(updateSets).toEqual([]);
    expect(insertedValues).toEqual([]);
  });

  it('refuses start with 409 agent.teardown_in_progress while a Shutdown or Delete runs, and writes nothing', async () => {
    const { res, updateSets, insertedValues } = await post({ agentStatus: 'stopped', activeUpdate: false, teardownStartedAt: new Date() }, 'start');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.teardown_in_progress' });
    expect(updateSets).toEqual([]);
    expect(insertedValues).toEqual([]);
  });

  it('starts a stopped agent whose teardown flag is older than the stale window', async () => {
    const { res, updateSets } = await post({ agentStatus: 'stopped', activeUpdate: false, teardownStartedAt: new Date(Date.now() - 11 * 60_000) }, 'start');

    expect(res.statusCode).toBe(202);
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'starting' }));
  });

  it('starts a stopped agent when no update is active, keeping the 202 response shape', async () => {
    const { res, updateSets, insertedValues } = await post({ agentStatus: 'stopped', activeUpdate: false }, 'start');

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ action: 'start', agentId: AGENT_ID, status: 'starting', sessionId: expect.any(String) });
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'starting', pauseState: null }));
    expect(insertedValues).toHaveLength(1);
  });

  it('writes the started config snapshot into the start claim', async () => {
    const { res, updateSets } = await post({ agentStatus: 'stopped', activeUpdate: false }, 'start');

    expect(res.statusCode).toBe(202);
    expect(updateSets).toContainEqual(expect.objectContaining({
      status: 'starting',
      startedConfigSnapshot: { connectionIds: [], notificationPolicy: null, permissionLevel: 'standard' },
    }));
  });

  it('refuses start with 409 agent.not_stopped for an agent that is not stopped', async () => {
    const { res } = await post({ agentStatus: 'active', activeUpdate: false }, 'start');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.not_stopped' });
  });

  it('stops an agent when no update is active', async () => {
    const { res, updateSets } = await post({ agentStatus: 'active', activeUpdate: false }, 'stop');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ action: 'stop', agentId: AGENT_ID, status: 'stopped' });
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'stopped', pauseState: null }));
  });

  it('pauses an agent with the requested reason when no update is active', async () => {
    const { res, updateSets } = await post({ agentStatus: 'active', activeUpdate: false }, 'pause', { reason: 'taking a break' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ action: 'pause', agentId: AGENT_ID, status: 'paused' });
    expect(updateSets).toContainEqual(expect.objectContaining({
      status: 'paused',
      pauseState: expect.objectContaining({ reason: 'taking a break', requestedBy: 'user' }),
    }));
  });

  it('rejects a pause without a reason before touching the agent', async () => {
    const { res, updateSets } = await post({ agentStatus: 'active', activeUpdate: false }, 'pause', {});

    expect(res.statusCode).toBe(400);
    expect(updateSets).toEqual([]);
  });

  it('resumes a paused agent when no update is active', async () => {
    const { res, updateSets } = await post({ agentStatus: 'paused', activeUpdate: false }, 'resume');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ action: 'resume', agentId: AGENT_ID, status: 'active' });
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'active', pauseState: null }));
  });

  it('refuses resume with 409 agent.not_paused for an agent that is not paused', async () => {
    const { res, updateSets } = await post({ agentStatus: 'active', activeUpdate: false }, 'resume');

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'agent.not_paused', message: 'Agent is not paused' });
    expect(updateSets).toEqual([]);
  });
});
