import { describe, it, expect } from 'vitest';
import { agents, agentRuntimeSessions, agentUpdates } from '@herobids/db';
import { requestAgentUpdate, type AgentUpdateTarget } from './agent-lifecycle-service.js';

const USER_ID = 'user-1';
const AGENT_ID = 'agent-1';
const TARGET: AgentUpdateTarget = {
  runtimeBackend: 'docker',
  latestImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new5678',
};
const USER_PAUSE = { reason: 'user_requested', requestedBy: 'user', pausedAt: '2026-12-01T10:00:00.000Z' };
const UPDATE_PAUSE = { reason: 'software_update', requestedBy: 'system', pausedAt: '2026-12-01T10:00:00.000Z' };

/**
 * Just enough of the drizzle chain that requestAgentUpdate and AgentRepository use: rows are picked by table
 * identity, and every chain step resolves to them. The inserted update rows are recorded.
 */
function fakeDb(options: { agentStatus: string; pauseState?: unknown; hasSession?: boolean }) {
  const inserted: Array<Record<string, unknown>> = [];
  const rowsFor = (table: unknown): Array<Record<string, unknown>> => {
    if (table === agents) {
      return [{
        status: options.agentStatus,
        pauseState: options.pauseState ?? null,
        teardownStartedAt: null,
        teardownFailedAt: null,
      }];
    }
    if (table === agentRuntimeSessions) {
      return options.hasSession === false
        ? []
        : [{ id: 'sess-old', agentId: AGENT_ID, status: 'running', imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-old1234' }];
    }
    return [];
  };
  const chain = (table: unknown) => {
    const query: Record<string, unknown> = {};
    const step = () => query;
    Object.assign(query, {
      from: (next: unknown) => chain(next),
      where: step,
      for: step,
      limit: step,
      then: (resolve: (rows: unknown) => unknown, reject: (cause: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject),
    });
    return query;
  };
  const tx = {
    select: () => chain(undefined),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (table === agentUpdates) inserted.push(values);
            return [values];
          },
        }),
      }),
    }),
  };
  const db = { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) };
  return { db: db as never, inserted };
}

describe('requestAgentUpdate', () => {
  it('starts a normal update from an active agent with the active source kind and no edit marker', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'active' });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toMatchObject({ ok: true, data: { created: true } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['meta']).toEqual({ requestedBy: USER_ID, sourceKind: 'active', runtimeBackend: 'docker' });
  });

  it('refuses a paused agent without the apply-edits flag, creating no update', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused' });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
  });

  it('starts an apply-edits update from a user pause, snapshotting that pause on the update row', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });

    expect(result).toMatchObject({ ok: true, data: { created: true } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['meta']).toEqual({
      requestedBy: USER_ID, sourceKind: 'paused', runtimeBackend: 'docker', reason: 'apply_edits', pausedUserState: USER_PAUSE,
    });
  });

  it('refuses an apply-edits update while the agent is held by a software_update pause, creating no update', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: UPDATE_PAUSE });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
  });

  it('lifts only a user pause: guardrail and agent pauses refuse an apply-edits update, a user pause starts one', async () => {
    const pausedAt = '2026-12-01T10:00:00.000Z';
    for (const requestedBy of ['guardrail', 'agent:agent-2']) {
      const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: { reason: 'checking_in', requestedBy, pausedAt } });

      const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });

      expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'agent.update_not_running' }) });
      expect(inserted).toHaveLength(0);
    }

    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });
    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });
    expect(result).toMatchObject({ ok: true, data: { created: true } });
    expect(inserted).toHaveLength(1);
  });

  it('refuses the apply-edits flag on an active agent, so no edit marker is written without a user pause', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'active' });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
  });

  it('refuses an apply-edits update for a paused agent with no current session', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, hasSession: false });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, TARGET, { applyPendingEdits: true });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
  });
});
