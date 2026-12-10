import { describe, it, expect, vi } from 'vitest';
import { recoverInterruptedUpdates, sweepAgentContainers } from './agent-container-sweep.js';

const logError = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ error: logError, warn: logWarn, info: vi.fn(), debug: vi.fn() }),
}));
const liveUpdates = vi.hoisted(() => new Set<string>());
vi.mock('./agent-update-orchestrator.js', () => ({ isAgentUpdateLive: (id: string) => liveUpdates.has(id) }));

const NOW = new Date('2026-06-01T12:00:00Z');
const STALE = new Date(NOW.getTime() - 60 * 60_000);
const FRESH = new Date(NOW.getTime() - 60_000);

type Container = {
  containerId: string;
  name: string;
  agentId: string;
  sessionId: string | null;
  status: 'running' | 'stopped' | 'crashed' | 'unknown';
};

function makeContainers(list: Container[]) {
  const stopped: string[] = [];
  const discarded: string[] = [];
  const manager = {
    listAgentContainers: vi.fn(async () => list),
    stopByContainerId: vi.fn(async (id: string) => { stopped.push(id); return { ok: true as const, data: undefined }; }),
    discardCandidate: vi.fn(async (id: string) => { discarded.push(id); return { ok: true as const, data: undefined }; }),
  };
  return { manager, stopped, discarded };
}

function makeRepository(options: {
  inFlightAgents?: string[];
  currentSessionByAgent?: Record<string, string>;
  retainedSessions?: string[];
  updates?: Array<{ id: string; agentId: string; state: string; updatedAt: Date; sourceSessionId?: string | null; candidateSessionId?: string | null; meta?: Record<string, unknown> }>;
  /** Result of every update transition. False means another replica moved the row first. */
  transitionResult?: boolean;
  markStandbyCrashedError?: Error;
  promoteUnknown?: Array<{ id: string; agentId: string; state: string; updatedAt: Date; sourceSessionId: string | null; candidateSessionId?: string | null; meta?: Record<string, unknown> }>;
  activeOverride?: Record<string, { id: string; agentId: string; state: string; updatedAt: Date }>;
  nonTerminalListing?: Array<{ id: string; agentId: string; state: string; updatedAt: Date }>;
}) {
  const updates = options.updates ?? [];
  const activeRows = updates.length > 0 ? updates : (options.inFlightAgents ?? []).map((agentId) => ({ id: `u-${agentId}`, agentId, state: 'verifying', updatedAt: FRESH }));
  return {
    listNonTerminalAgentUpdates: vi.fn(async () => options.nonTerminalListing ?? activeRows),
    listPromoteUnknownAgentUpdates: vi.fn(async () => options.promoteUnknown ?? []),
    getActiveAgentUpdate: vi.fn(async (agentId: string) => options.activeOverride?.[agentId] ?? activeRows.find((row) => row.agentId === agentId) ?? null),
    transitionAgentUpdate: vi.fn(async () => options.transitionResult ?? true),
    markStandbySessionCrashed: vi.fn(async (_sessionId: string, _stoppedAt: Date) => {
      if (options.markStandbyCrashedError) throw options.markStandbyCrashedError;
      return true;
    }),
    getCurrentSession: vi.fn(async (agentId: string) => {
      const id = options.currentSessionByAgent?.[agentId];
      return id ? { id } : null;
    }),
    isSessionRetainedByUpdate: vi.fn(async (sessionId: string) => (options.retainedSessions ?? []).includes(sessionId)),
    restoreSkillAssignments: vi.fn(async (_agentId: string, moves: readonly unknown[]) => [...moves]),
    mergeAgentUpdateMeta: vi.fn(async (_id: string, _meta: Record<string, unknown>) => true),
  };
}

describe('sweepAgentContainers', () => {
  it('never touches containers of an agent with an in-flight update', async () => {
    const repository = makeRepository({ inFlightAgents: ['agent-a'] });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'c1', name: 'herobids-agent-agent-a', agentId: 'agent-a', sessionId: 'sess-a', status: 'running' },
      { containerId: 'c2', name: 'herobids-agent-agent-a-12345678', agentId: 'agent-a', sessionId: 'sess-cand', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.skippedInFlight).toBe(2);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('keeps the current runtime and leaves it untouched', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-b': 'sess-current' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'cur', name: 'herobids-agent-agent-b', agentId: 'agent-b', sessionId: 'sess-current', status: 'unknown' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
    expect(counts.kept).toBe(1);
  });

  it('stops a live source held by an unresolved update, and keeps an already-stopped one', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-c': 'sess-new' }, retainedSessions: ['sess-old'] });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'old', name: 'herobids-agent-agent-c', agentId: 'agent-c', sessionId: 'sess-old', status: 'running' },
      { containerId: 'oldStopped', name: 'herobids-agent-agent-c', agentId: 'agent-c', sessionId: 'sess-old', status: 'stopped' },
    ]);

    await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(stopped).toEqual(['old']);
    expect(discarded).toEqual([]);
  });

  it('keeps a stopped canonical container with no update reference (user-stopped agent)', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'canon', name: 'herobids-agent-agent-d', agentId: 'agent-d', sessionId: 'sess-d', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.kept).toBe(1);
    expect(discarded).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('discards an unreferenced staged-name candidate of an agent with no current session without stopping it', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'leftover', name: 'herobids-agent-agent-e-deadbeef', agentId: 'agent-e', sessionId: 'sess-crash', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(discarded).toEqual(['leftover']);
    expect(stopped).toEqual([]);
    expect(counts.discarded).toBe(1);
  });

  it('discards a stopped non-canonical container no update references', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'old-cand', name: 'herobids-agent-agent-s-deadbeef', agentId: 'agent-s', sessionId: 'sess-s', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(discarded).toEqual(['old-cand']);
    expect(stopped).toEqual([]);
    expect(counts.discarded).toBe(1);
  });

  it('discards a stopped canonical container left by a retire fallback once another session is current', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-u': 'sess-new' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'old-canon', name: 'herobids-agent-agent-u', agentId: 'agent-u', sessionId: 'sess-old', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(discarded).toEqual(['old-canon']);
    expect(stopped).toEqual([]);
    expect(counts.discarded).toBe(1);
    expect(counts.kept).toBe(0);
  });

  it('stops then discards a still-live canonical container of a superseded session', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-v': 'sess-new' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'old-live', name: 'herobids-agent-agent-v', agentId: 'agent-v', sessionId: 'sess-old', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(stopped).toEqual(['old-live']);
    expect(discarded).toEqual(['old-live']);
    expect(manager.stopByContainerId.mock.invocationCallOrder[0]).toBeLessThan(
      manager.discardCandidate.mock.invocationCallOrder[0] as number,
    );
    expect(counts.stopped).toBe(1);
    expect(counts.discarded).toBe(1);
  });

  it('keeps the canonical container of a user-stopped agent that has no current session', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'user-stopped', name: 'herobids-agent-agent-w', agentId: 'agent-w', sessionId: 'sess-w', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.kept).toBe(1);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('stops but does not discard a live canonical container of an agent with no current session', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'live-canon', name: 'herobids-agent-agent-x', agentId: 'agent-x', sessionId: 'sess-x', status: 'running' },
    ]);

    await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(stopped).toEqual(['live-canon']);
    expect(discarded).toEqual([]);
  });

  it('keeps an update_failed source with a canonical name while stopped, even though another session is current', async () => {
    const repository = makeRepository({
      currentSessionByAgent: { 'agent-y': 'sess-promoted' },
      retainedSessions: ['sess-held'],
    });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'held', name: 'herobids-agent-agent-y', agentId: 'agent-y', sessionId: 'sess-held', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.kept).toBe(1);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('keeps the current session container whatever its name, including a staged candidate name', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-z': 'sess-promoted' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'promoted', name: 'herobids-agent-agent-z-1a2b3c4d', agentId: 'agent-z', sessionId: 'sess-promoted', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.kept).toBe(1);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('reads the current session only after confirming the agent has no active update', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-o2': 'sess-new' } });
    const { manager } = makeContainers([
      { containerId: 'c', name: 'herobids-agent-agent-o2', agentId: 'agent-o2', sessionId: 'sess-old', status: 'stopped' },
    ]);

    await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(repository.getActiveAgentUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      repository.getCurrentSession.mock.invocationCallOrder[0] as number,
    );
  });

  it('continues with remaining containers when one container fails', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-er': 'sess-new' } });
    const { manager, discarded } = makeContainers([
      { containerId: 'bad', name: 'herobids-agent-agent-er', agentId: 'agent-er', sessionId: 'sess-old-1', status: 'stopped' },
      { containerId: 'good', name: 'herobids-agent-agent-er-aaaa0000', agentId: 'agent-er', sessionId: 'sess-old-2', status: 'stopped' },
    ]);
    manager.discardCandidate.mockImplementationOnce(async () => { throw new Error('docker down'); });

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.errors).toBe(1);
    expect(counts.discarded).toBe(1);
    expect(discarded).toEqual(['good']);
  });

  it('skips containers that carry no session label without touching them', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'unlabelled', name: 'herobids-agent-agent-f', agentId: 'agent-f', sessionId: null, status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.skippedNoSession).toBe(1);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });
  it('skips a container whose update started after the listing was read (no stale snapshot)', async () => {
    const repository = makeRepository({
      nonTerminalListing: [],
      activeOverride: { 'agent-j': { id: 'u-late', agentId: 'agent-j', state: 'requested', updatedAt: FRESH } },
    });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'late', name: 'herobids-agent-agent-j-cafe0000', agentId: 'agent-j', sessionId: 'sess-j', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.skippedInFlight).toBe(1);
    expect(discarded).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('leaves containers of a stale non-terminal update alone, since recovery must fail the row first', async () => {
    const repository = makeRepository({
      currentSessionByAgent: { 'agent-k': 'sess-new', 'agent-l': 'sess-new-l' },
      retainedSessions: ['sess-old-k', 'sess-old-l'],
      activeOverride: {
        'agent-k': { id: 'u-stale-k', agentId: 'agent-k', state: 'verifying', updatedAt: STALE },
        'agent-l': { id: 'u-fresh-l', agentId: 'agent-l', state: 'verifying', updatedAt: FRESH },
      },
    });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'oldK', name: 'herobids-agent-agent-k', agentId: 'agent-k', sessionId: 'sess-old-k', status: 'running' },
      { containerId: 'oldL', name: 'herobids-agent-agent-l', agentId: 'agent-l', sessionId: 'sess-old-l', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(counts.skippedInFlight).toBe(2);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('stops then discards a live non-current container no update holds (a pre-upgrade `-retired-` name)', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-r': 'sess-new-r' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'src', name: 'herobids-agent-agent-r-retired-cafe1234', agentId: 'agent-r', sessionId: 'sess-old-r', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never });

    expect(stopped).toEqual(['src']);
    expect(discarded).toEqual(['src']);
    expect(counts.discarded).toBe(1);
  });
});

describe('recoverInterruptedUpdates', () => {
  it('fails a stale pre-promotion update so its candidate can be reclaimed', async () => {
    const repository = makeRepository({ updates: [{ id: 'u-stale', agentId: 'agent-g', state: 'verifying', updatedAt: STALE }] });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(1);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-stale', 'verifying', 'failed', { failureReason: 'interrupted' });
  });

  describe('candidate session of a failed pre-promotion update', () => {
    it.each(['requested', 'starting_candidate', 'verifying'])('marks the standby candidate session crashed when it fails a stale %s row', async (state) => {
      const repository = makeRepository({ updates: [{ id: 'u-1', agentId: 'agent-g', state, updatedAt: STALE, candidateSessionId: 'sess-cand' }] });

      await recoverInterruptedUpdates(repository as never, NOW);

      expect(repository.markStandbySessionCrashed).toHaveBeenCalledExactlyOnceWith('sess-cand', expect.any(Date));
    });

    it('does nothing for a row that never recorded a candidate session', async () => {
      const repository = makeRepository({ updates: [{ id: 'u-1', agentId: 'agent-g', state: 'requested', updatedAt: STALE, candidateSessionId: null }] });

      const recovered = await recoverInterruptedUpdates(repository as never, NOW);

      expect(recovered).toBe(1);
      expect(repository.markStandbySessionCrashed).not.toHaveBeenCalled();
    });

    it('leaves the session alone when another replica moved the row first', async () => {
      const repository = makeRepository({
        updates: [{ id: 'u-1', agentId: 'agent-g', state: 'verifying', updatedAt: STALE, candidateSessionId: 'sess-cand' }],
        transitionResult: false,
      });

      const recovered = await recoverInterruptedUpdates(repository as never, NOW);

      expect(recovered).toBe(0);
      expect(repository.markStandbySessionCrashed).not.toHaveBeenCalled();
    });

    it('does not touch the session of a row that is not failed here: fresh, live, transferring, promoting or retiring', async () => {
      liveUpdates.add('u-live');
      const repository = makeRepository({
        updates: [
          { id: 'u-fresh', agentId: 'a1', state: 'verifying', updatedAt: FRESH, candidateSessionId: 'c1' },
          { id: 'u-live', agentId: 'a2', state: 'verifying', updatedAt: STALE, candidateSessionId: 'c2' },
          { id: 'u-xfer', agentId: 'a3', state: 'transferring', updatedAt: STALE, candidateSessionId: 'c3' },
          { id: 'u-prom', agentId: 'a4', state: 'promoting', updatedAt: STALE, sourceSessionId: 's4', candidateSessionId: 'c4' },
          { id: 'u-ret', agentId: 'a5', state: 'retiring', updatedAt: STALE, candidateSessionId: 'c5' },
        ],
        currentSessionByAgent: { a4: 'c4' },
      });

      try {
        await recoverInterruptedUpdates(repository as never, NOW);
      } finally {
        liveUpdates.delete('u-live');
      }

      expect(repository.markStandbySessionCrashed).not.toHaveBeenCalled();
    });

    it('still counts the recovery and goes on to the next row when ending the session fails', async () => {
      const repository = makeRepository({
        updates: [
          { id: 'u-1', agentId: 'agent-g', state: 'verifying', updatedAt: STALE, candidateSessionId: 'sess-1' },
          { id: 'u-2', agentId: 'agent-h', state: 'verifying', updatedAt: STALE, candidateSessionId: 'sess-2' },
        ],
        markStandbyCrashedError: new Error('db down'),
      });
      logError.mockClear();

      const recovered = await recoverInterruptedUpdates(repository as never, NOW);

      expect(recovered).toBe(2);
      expect(repository.markStandbySessionCrashed).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenCalledTimes(2);
    });
  });

  it('never auto-fails a stale workspace transfer, since the copy does not refresh updatedAt', async () => {
    const repository = makeRepository({ updates: [{ id: 'u-xfer', agentId: 'agent-m', state: 'transferring', updatedAt: STALE }] });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(0);
    expect(repository.transitionAgentUpdate).not.toHaveBeenCalled();
  });

  it('fails a stale promoting update whose source is still current, since the promotion never committed', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-prom', agentId: 'agent-n', state: 'promoting', updatedAt: STALE, sourceSessionId: 'sess-src' }],
      currentSessionByAgent: { 'agent-n': 'sess-src' },
    });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(1);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-prom', 'promoting', 'failed', { failureReason: 'interrupted' });
  });

  it('holds a stale promoting update whose candidate is already current', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-prom2', agentId: 'agent-o', state: 'promoting', updatedAt: STALE, sourceSessionId: 'sess-src' }],
      currentSessionByAgent: { 'agent-o': 'sess-cand' },
    });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(0);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-prom2', 'promoting', 'update_failed', { failureReason: 'promoted_before_crash' });
  });

  it('fails a promote_unknown update when the source is still current, proving the promotion did not commit', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pu', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-p' }],
      currentSessionByAgent: { 'agent-p': 'sess-p' },
    });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(1);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-pu', 'update_failed', 'failed', { failureReason: 'promote_unknown_source_current' });
  });

  it('ends the standby candidate session of a promote_unknown update once the source is proven current', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pu3', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-p', candidateSessionId: 'sess-cand' }],
      currentSessionByAgent: { 'agent-p': 'sess-p' },
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.markStandbySessionCrashed).toHaveBeenCalledExactlyOnceWith('sess-cand', expect.any(Date));
  });
  it('leaves the candidate session of a promote_unknown update alone when the row has none, or another replica moved it first', async () => {
    const noSession = makeRepository({
      promoteUnknown: [{ id: 'u-pu4', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-p', candidateSessionId: null }],
      currentSessionByAgent: { 'agent-p': 'sess-p' },
    });
    await recoverInterruptedUpdates(noSession as never, NOW);
    expect(noSession.markStandbySessionCrashed).not.toHaveBeenCalled();
    const lostRace = makeRepository({
      promoteUnknown: [{ id: 'u-pu5', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-p', candidateSessionId: 'sess-cand' }],
      currentSessionByAgent: { 'agent-p': 'sess-p' },
      transitionResult: false,
    });
    await recoverInterruptedUpdates(lostRace as never, NOW);
    expect(lostRace.markStandbySessionCrashed).not.toHaveBeenCalled();
  });
  it('leaves the candidate session of a promote_unknown update alone while the promotion outcome is unconfirmed', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pu6', agentId: 'agent-q', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-q', candidateSessionId: 'sess-cand' }],
      currentSessionByAgent: { 'agent-q': 'sess-other' },
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.markStandbySessionCrashed).not.toHaveBeenCalled();
  });
  it('leaves a promote_unknown update untouched when the promotion outcome cannot be confirmed', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pu2', agentId: 'agent-q', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-q' }],
      currentSessionByAgent: { 'agent-q': 'sess-other' },
    });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(0);
    expect(repository.transitionAgentUpdate).not.toHaveBeenCalled();
  });

  it('leaves a fresh pre-promotion update alone, since another replica may be driving it', async () => {
    const repository = makeRepository({ updates: [{ id: 'u-fresh', agentId: 'agent-h', state: 'requested', updatedAt: FRESH }] });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(0);
    expect(repository.transitionAgentUpdate).not.toHaveBeenCalled();
  });

  it('holds a stale retiring update as update_failed for the operator', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-promoted', agentId: 'agent-i', state: 'retiring', updatedAt: STALE }],
    });

    const recovered = await recoverInterruptedUpdates(repository as never, NOW);

    expect(recovered).toBe(0);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-promoted', 'retiring', 'update_failed', { failureReason: 'crashed_after_promotion' });
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: 'u-promoted', agentId: 'agent-i' }),
      expect.any(String),
    );
  });

  it('leaves a fresh retiring update alone, since another replica may still be driving it', async () => {
    const repository = makeRepository({ updates: [{ id: 'u-fresh-ret', agentId: 'agent-t', state: 'retiring', updatedAt: FRESH }] });

    await recoverInterruptedUpdates(repository as never, NOW);

    expect(repository.transitionAgentUpdate).not.toHaveBeenCalled();
  });

  it('never recovers a stale update that a live in-process execution still owns', async () => {
    liveUpdates.add('u-live');
    try {
      const repository = makeRepository({ updates: [{ id: 'u-live', agentId: 'agent-t', state: 'verifying', updatedAt: STALE }] });

      const recovered = await recoverInterruptedUpdates(repository as never, NOW);

      expect(recovered).toBe(0);
      expect(repository.transitionAgentUpdate).not.toHaveBeenCalled();
    } finally {
      liveUpdates.delete('u-live');
    }
  });
});

describe('recoverInterruptedUpdates system skill pins', () => {
  const MOVE = { skillId: 'file-management', fromRevisionId: 'file-management:1', toRevisionId: 'file-management:2' };
  it('restores the recorded pins of a crashed pre-promotion update before failing it', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'verifying', updatedAt: STALE, meta: { skillPinMoves: [MOVE] } }],
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).toHaveBeenCalledExactlyOnceWith('agent-p', [MOVE]);
    expect(repository.mergeAgentUpdateMeta).toHaveBeenCalledWith('u-pins', { skillPinsRestoredAt: expect.any(String) });
    expect(repository.restoreSkillAssignments.mock.invocationCallOrder[0]!)
      .toBeLessThan(repository.transitionAgentUpdate.mock.invocationCallOrder[0]!);
  });
  it('restores the recorded pins of a stale promoting update whose source is still current', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'promoting', updatedAt: STALE, sourceSessionId: 'sess-src', meta: { skillPinMoves: [MOVE] } }],
      currentSessionByAgent: { 'agent-p': 'sess-src' },
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).toHaveBeenCalledExactlyOnceWith('agent-p', [MOVE]);
  });
  it('restores the recorded pins of a promote_unknown update once the source is proven current', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pins', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-src', meta: { skillPinMoves: [MOVE] } }],
      currentSessionByAgent: { 'agent-p': 'sess-src' },
      nonTerminalListing: [],
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).toHaveBeenCalledExactlyOnceWith('agent-p', [MOVE]);
  });
  it('leaves the pins of a promote_unknown update while the source is not proven current', async () => {
    const repository = makeRepository({
      promoteUnknown: [{ id: 'u-pins', agentId: 'agent-p', state: 'update_failed', updatedAt: STALE, sourceSessionId: 'sess-src', meta: { skillPinMoves: [MOVE] } }],
      currentSessionByAgent: { 'agent-p': 'sess-cand' },
      nonTerminalListing: [],
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).not.toHaveBeenCalled();
  });
  it('leaves the pins of a stale retiring update and records why', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'retiring', updatedAt: STALE, meta: { skillPinMoves: [MOVE] } }],
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).not.toHaveBeenCalled();
    expect(repository.mergeAgentUpdateMeta).toHaveBeenCalledWith('u-pins', { skillPinsLeftReason: 'crashed_after_promotion' });
  });
  it('does not restore pins that were already restored', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'verifying', updatedAt: STALE, meta: { skillPinMoves: [MOVE], skillPinsRestoredAt: NOW.toISOString() } }],
    });
    await recoverInterruptedUpdates(repository as never, NOW);
    expect(repository.restoreSkillAssignments).not.toHaveBeenCalled();
  });
  it('ignores recorded pins in an invalid shape, warns, and still fails the update', async () => {
    logWarn.mockClear();
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'verifying', updatedAt: STALE, meta: { skillPinMoves: 'not-a-list' } }],
    });
    const recovered = await recoverInterruptedUpdates(repository as never, NOW);
    expect(recovered).toBe(1);
    expect(repository.restoreSkillAssignments).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ updateId: 'u-pins' }),
      expect.stringContaining('malformed recorded skill pin moves'),
    );
  });
  it('still fails the update when restoring the pins throws', async () => {
    const repository = makeRepository({
      updates: [{ id: 'u-pins', agentId: 'agent-p', state: 'verifying', updatedAt: STALE, meta: { skillPinMoves: [MOVE] } }],
    });
    repository.restoreSkillAssignments.mockRejectedValueOnce(new Error('db down'));
    const recovered = await recoverInterruptedUpdates(repository as never, NOW);
    expect(recovered).toBe(1);
    expect(repository.transitionAgentUpdate).toHaveBeenCalledWith('u-pins', 'verifying', 'failed', { failureReason: 'interrupted' });
  });
});
