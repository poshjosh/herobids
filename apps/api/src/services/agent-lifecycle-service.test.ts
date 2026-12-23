import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agents, agentRuntimeSessions, agentUpdates, AgentRepository, createDatabase, type Database } from '@herobids/db';
import { pauseAgent, requestAgentUpdate, resumeAgent, type AgentUpdateTarget } from './agent-lifecycle-service.js';
import { captureStartedConfigSnapshot, ensurePublishedBlueprintForAgent, hasUnappliedAgentChanges } from './agent-blueprint-sync-service.js';

vi.mock('./agent-blueprint-sync-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agent-blueprint-sync-service.js')>()),
  hasUnappliedAgentChanges: vi.fn(),
}));

const USER_ID = 'user-1';
const AGENT_ID = 'agent-1';
const TARGET: AgentUpdateTarget = {
  runtimeBackend: 'docker',
  latestImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new5678',
};
/** The image the fake session runs (see fakeDb), so a target with this ref is a same-image rebuild. */
const CURRENT_IMAGE = 'ghcr.io/poshjosh/herobids-agent:sha-old1234';
const USER_PAUSE = { reason: 'user_requested', requestedBy: 'user', pausedAt: '2026-12-01T10:00:00.000Z' };
const UPDATE_PAUSE = { reason: 'software_update', requestedBy: 'system', pausedAt: '2026-12-01T10:00:00.000Z' };

/**
 * Just enough of the drizzle chain that requestAgentUpdate and AgentRepository use: rows are picked by table
 * identity, and every chain step resolves to them. The inserted update rows are recorded.
 */
function fakeDb(options: {
  agentStatus: string;
  pauseState?: unknown;
  blueprintId?: string | null;
  startedConfigSnapshot?: unknown;
  hasSession?: boolean;
  /** The image the fake session runs. Defaults to a tagged ref. */
  sessionImageRef?: string;
  activeUpdateId?: string;
  /** Appears on the second update read onward, so the first read (the pre-read) sees no update. */
  racingUpdateId?: string;
}) {
  const inserted: Array<Record<string, unknown>> = [];
  const updateSets: Array<Record<string, unknown>> = [];
  let updateReads = 0;
  const rowsFor = (table: unknown): Array<Record<string, unknown>> => {
    if (table === agents) {
      return [{
        id: AGENT_ID,
        userId: USER_ID,
        status: options.agentStatus,
        pauseState: options.pauseState ?? null,
        blueprintId: options.blueprintId ?? null,
        startedConfigSnapshot: options.startedConfigSnapshot ?? null,
        teardownStartedAt: null,
        teardownFailedAt: null,
      }];
    }
    if (table === agentRuntimeSessions) {
      return options.hasSession === false
        ? []
        : [{ id: 'sess-old', agentId: AGENT_ID, status: 'running', imageRef: options.sessionImageRef ?? 'ghcr.io/poshjosh/herobids-agent:sha-old1234' }];
    }
    if (table === agentUpdates) {
      updateReads += 1;
      const id = options.activeUpdateId ?? (updateReads > 1 ? options.racingUpdateId : undefined);
      return id ? [{ id, agentId: AGENT_ID, state: 'requested' }] : [];
    }
    return [];
  };
  const chain = (table: unknown) => {
    const query: Record<string, unknown> = {};
    const step = () => query;
    Object.assign(query, {
      from: (next: unknown) => chain(next),
      where: step,
      orderBy: step,
      for: step,
      limit: step,
      then: (resolve: (rows: unknown) => unknown, reject: (cause: unknown) => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject),
    });
    return query;
  };
  const tx = {
    select: () => chain(undefined),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updateSets.push(values);
        return { where: async () => [] };
      },
    }),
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
  const db = {
    select: () => chain(undefined),
    transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  };
  return { db: db as never, inserted, updateSets };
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
    expect(inserted[0]!['meta']).toMatchObject({
      requestedBy: USER_ID, sourceKind: 'paused', runtimeBackend: 'docker', reason: 'apply_edits', pausedUserState: USER_PAUSE,
    });
    // The baseline the worker publishes on done: no blueprint yet, so the publish creates one.
    expect(inserted[0]!['meta']).toHaveProperty('appliedBaseline.blueprintId', null);
    expect(inserted[0]!['meta']).toHaveProperty('appliedBaseline.userId', USER_ID);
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

  it('applies pending edits as a rebuild on the same image, creating an apply_edits update', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, { runtimeBackend: 'docker', latestImageRef: CURRENT_IMAGE }, { applyPendingEdits: true });

    expect(result).toMatchObject({ ok: true, data: { created: true } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['targetImageRef']).toBe(CURRENT_IMAGE);
    expect(inserted[0]!['meta']).toMatchObject({ reason: 'apply_edits' });
  });

  it('targets the current image for pending edits when no pin is configured', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, { runtimeBackend: 'docker', latestImageRef: null }, { applyPendingEdits: true });

    expect(result).toMatchObject({ ok: true, data: { created: true } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['targetImageRef']).toBe(CURRENT_IMAGE);
    expect(inserted[0]!['meta']).toMatchObject({ reason: 'apply_edits' });
  });

  it('refuses a no-pin apply-edits rebuild on Nomad when the running image is not pinned, creating no update', async () => {
    const { db, inserted } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, sessionImageRef: 'ghcr.io/poshjosh/herobids-agent' });

    const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, { runtimeBackend: 'nomad', latestImageRef: null }, { applyPendingEdits: true });

    expect(result).toEqual({ ok: false, error: expect.objectContaining({ code: 'agent.update_no_target' }) });
    expect(inserted).toHaveLength(0);
  });

  it('keeps the no-pin apply-edits rebuild on Docker and on a pinned Nomad image', async () => {
    const unpinned = 'ghcr.io/poshjosh/herobids-agent';
    const docker = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, sessionImageRef: unpinned });
    expect(await requestAgentUpdate(docker.db, AGENT_ID, USER_ID, { runtimeBackend: 'docker', latestImageRef: null }, { applyPendingEdits: true }))
      .toMatchObject({ ok: true, data: { created: true } });

    const pinnedNomad = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });
    expect(await requestAgentUpdate(pinnedNomad.db, AGENT_ID, USER_ID, { runtimeBackend: 'nomad', latestImageRef: null }, { applyPendingEdits: true }))
      .toMatchObject({ ok: true, data: { created: true } });
  });

  it('keeps refusing the user-facing update on the same image and with no pin, creating no update', async () => {
    const cases = [
      { target: { runtimeBackend: 'docker', latestImageRef: CURRENT_IMAGE }, code: 'agent.update_not_available' },
      { target: { runtimeBackend: 'docker', latestImageRef: null }, code: 'agent.update_no_target' },
    ];
    for (const { target, code } of cases) {
      const { db, inserted } = fakeDb({ agentStatus: 'active' });

      const result = await requestAgentUpdate(db, AGENT_ID, USER_ID, target);

      expect(result).toEqual({ ok: false, error: expect.objectContaining({ code }) });
      expect(inserted).toHaveLength(0);
    }
  });
});

describe('resumeAgent', () => {
  beforeEach(() => {
    vi.mocked(hasUnappliedAgentChanges).mockReset();
  });

  it('refuses a user-paused agent with pending edits and no current session, leaving the pause and starting no update', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, hasSession: false });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });

  it('refuses skipPendingEdits for a user-paused agent with pending edits and no current session, with the same 409', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, hasSession: false });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET, { skipPendingEdits: true });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });

  it('runs the plain resume, starting no update, for a user-paused agent with no pending edits and no current session', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(false);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, hasSession: false });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'active', pauseState: null }));
  });

  it('starts the apply-edits update for a user-paused agent with pending edits and returns its id', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({
      ok: true,
      data: { kind: 'applying_edits', updateId: inserted[0]!['id'] },
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['meta']).toMatchObject({ reason: 'apply_edits', pausedUserState: USER_PAUSE });
    expect(updateSets).toEqual([]);
  });

  it('runs the normal resume, creating no update, when a user-paused agent has no pending edits', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(false);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'active', pauseState: null }));
  });

  it('resumes through the apply-edits path, targeting the current image, when no pin is configured', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, { runtimeBackend: 'docker', latestImageRef: null });

    expect(result).toEqual({ ok: true, data: { kind: 'applying_edits', updateId: inserted[0]!['id'] } });
    expect(inserted[0]!['targetImageRef']).toBe(CURRENT_IMAGE);
    expect(updateSets).toEqual([]);
  });

  it('treats a null startedConfigSnapshot with a blueprint as pending, so resume takes the apply-edits path, not the normal path', async () => {
    // The real check short-circuits on a null snapshot before any database read, so no query fake is needed.
    const actual = await vi.importActual<typeof import('./agent-blueprint-sync-service.js')>('./agent-blueprint-sync-service.js');
    vi.mocked(hasUnappliedAgentChanges).mockImplementation(actual.hasUnappliedAgentChanges);
    const { db, inserted, updateSets } = fakeDb({
      agentStatus: 'paused', pauseState: USER_PAUSE, blueprintId: 'bp-1', startedConfigSnapshot: null,
    });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({ ok: true, data: { kind: 'applying_edits', updateId: inserted[0]!['id'] } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!['meta']).toMatchObject({ reason: 'apply_edits' });
    expect(updateSets).toEqual([]);
  });

  it('refuses a pending-edit resume that lost a race to another update, reporting that update', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    // The pre-read (first update read) sees no active update; the locked read inside requestAgentUpdate sees one.
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, racingUpdateId: 'upd-race' });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_in_progress', updateId: 'upd-race' }),
    });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });

  it('decides the pending check on the row-locked transaction, not on an outside read', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(false);
    const { db } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(hasUnappliedAgentChanges).toHaveBeenCalledTimes(1);
    expect(vi.mocked(hasUnappliedAgentChanges).mock.calls[0]![0]).not.toBe(db);
  });

  it('runs the normal resume, creating no update, when the user resumes with pending edits and skipPendingEdits', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET, { skipPendingEdits: true });

    expect(result).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(inserted).toHaveLength(0);
    expect(hasUnappliedAgentChanges).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'active', pauseState: null }));
  });

  it('refuses skipPendingEdits for a software_update pause, creating no update and leaving the pause', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: UPDATE_PAUSE });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET, { skipPendingEdits: true });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });

  it('keeps reporting update_in_progress for a pending-edit resume while an update is active', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValue(true);
    const { db, inserted, updateSets } = fakeDb({ agentStatus: 'paused', pauseState: USER_PAUSE, activeUpdateId: 'upd-live' });

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_in_progress', updateId: 'upd-live' }),
    });
    expect(inserted).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });
});

// Real database: runs only when DATABASE_URL is set. Truncates the tables it uses, so point it at a scratch database.
describe.skipIf(!process.env['DATABASE_URL'])('resume after apply-edits (integration)', () => {
  let db: Database;

  beforeAll(async () => {
    // The file mocks hasUnappliedAgentChanges; this block needs the real check.
    const actual = await vi.importActual<typeof import('./agent-blueprint-sync-service.js')>('./agent-blueprint-sync-service.js');
    vi.mocked(hasUnappliedAgentChanges).mockImplementation(actual.hasUnappliedAgentChanges);
    db = createDatabase(process.env['DATABASE_URL']!);
  });

  afterAll(async () => {
    vi.mocked(hasUnappliedAgentChanges).mockReset();
  });

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE agent_updates, agent_runtime_sessions, agents, blueprint_revisions, blueprints, users CASCADE`);
    await db.execute(sql`INSERT INTO users (id, username, display_name, email) VALUES ('user-1', 'owner', 'Owner', 'owner@example.test')`);
    await db.insert(agents).values({ id: AGENT_ID, userId: USER_ID, name: 'Momo', prompt: 'original prompt', status: 'active' });
    await db.insert(agentRuntimeSessions).values({ id: 'sess-1', agentId: AGENT_ID, status: 'running', imageRef: CURRENT_IMAGE });
    // Start-time baseline: a published blueprint and the start snapshot, as startAgent writes them.
    expect((await ensurePublishedBlueprintForAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, AGENT_ID));
    await db.update(agents).set({ startedConfigSnapshot: await captureStartedConfigSnapshot(db, agent!) }).where(eq(agents.id, AGENT_ID));
  });

  it('resumes a paused agent with no edits through the normal path, starting no update', async () => {
    expect((await pauseAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);

    const result = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);

    expect(result).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(await db.select({ id: agentUpdates.id }).from(agentUpdates)).toHaveLength(0);
  });

  it('resume without applying edits keeps the edits pending, so the next resume applies them', async () => {
    expect((await pauseAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);
    await db.update(agents).set({ prompt: 'edited prompt' }).where(eq(agents.id, AGENT_ID));

    const skipped = await resumeAgent(db, AGENT_ID, USER_ID, TARGET, { skipPendingEdits: true });
    expect(skipped).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(await db.select({ id: agentUpdates.id }).from(agentUpdates)).toHaveLength(0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, AGENT_ID));
    expect(await hasUnappliedAgentChanges(db, agent!)).toBe(true);

    expect((await pauseAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);
    const applied = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);
    expect(applied).toEqual({ ok: true, data: { kind: 'applying_edits', updateId: expect.any(String) } });
    expect(await db.select({ id: agentUpdates.id }).from(agentUpdates)).toHaveLength(1);
  });

  it('after a pending-edit update is done, the next resume is a plain resume and starts no second update', async () => {
    expect((await pauseAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);
    await db.update(agents).set({ prompt: 'edited prompt' }).where(eq(agents.id, AGENT_ID));

    // First resume: the edit is pending, so the apply-edits update starts and the user pause is kept.
    const first = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);
    expect(first).toEqual({ ok: true, data: { kind: 'applying_edits', updateId: expect.any(String) } });
    const updateId = (first as { data: { updateId: string } }).data.updateId;
    const [update] = await db.select().from(agentUpdates).where(eq(agentUpdates.id, updateId));
    const pausedUserState = update!.meta!['pausedUserState'] as { reason: string; requestedBy: string; pausedAt: string };

    // The worker's done transition for the promoted container: writes the baseline and lifts the pause.
    await db.update(agentUpdates).set({ state: 'retiring' }).where(eq(agentUpdates.id, updateId));
    const outcome = await new AgentRepository(db).completeApplyEditsUpdate(
      updateId, AGENT_ID, 'retiring', { promotedAt: new Date() }, pausedUserState,
    );
    expect(outcome).toEqual({ outcome: 'done', lift: 'lifted' });

    // Pause again, then resume: nothing is pending, so this is the normal resume and no update is created.
    expect((await pauseAgent(db, AGENT_ID, USER_ID)).ok).toBe(true);
    const second = await resumeAgent(db, AGENT_ID, USER_ID, TARGET);
    expect(second).toEqual({ ok: true, data: { kind: 'resumed', status: 'active' } });
    expect(await db.select({ id: agentUpdates.id }).from(agentUpdates)).toHaveLength(1);
  });
});
