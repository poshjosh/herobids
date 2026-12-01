import { describe, it, expect, vi } from 'vitest';
import { recoverInterruptedUpdates, sweepAgentContainers } from './agent-container-sweep.js';

const logError = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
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
  updates?: Array<{ id: string; agentId: string; state: string; updatedAt: Date; sourceSessionId?: string | null }>;
  promoteUnknown?: Array<{ id: string; agentId: string; state: string; updatedAt: Date; sourceSessionId: string | null }>;
  activeOverride?: Record<string, { id: string; agentId: string; state: string; updatedAt: Date }>;
  nonTerminalListing?: Array<{ id: string; agentId: string; state: string; updatedAt: Date }>;
}) {
  const updates = options.updates ?? [];
  const activeRows = updates.length > 0 ? updates : (options.inFlightAgents ?? []).map((agentId) => ({ id: `u-${agentId}`, agentId, state: 'verifying', updatedAt: FRESH }));
  return {
    listNonTerminalAgentUpdates: vi.fn(async () => options.nonTerminalListing ?? activeRows),
    listPromoteUnknownAgentUpdates: vi.fn(async () => options.promoteUnknown ?? []),
    getActiveAgentUpdate: vi.fn(async (agentId: string) => options.activeOverride?.[agentId] ?? activeRows.find((row) => row.agentId === agentId) ?? null),
    transitionAgentUpdate: vi.fn(async () => true),
    getCurrentSession: vi.fn(async (agentId: string) => {
      const id = options.currentSessionByAgent?.[agentId];
      return id ? { id } : null;
    }),
    isSessionRetainedByUpdate: vi.fn(async (sessionId: string) => (options.retainedSessions ?? []).includes(sessionId)),
  };
}

describe('sweepAgentContainers', () => {
  it('never touches containers of an agent with an in-flight update', async () => {
    const repository = makeRepository({ inFlightAgents: ['agent-a'] });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'c1', name: 'herobids-agent-agent-a', agentId: 'agent-a', sessionId: 'sess-a', status: 'running' },
      { containerId: 'c2', name: 'herobids-agent-agent-a-12345678', agentId: 'agent-a', sessionId: 'sess-cand', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(counts.skippedInFlight).toBe(2);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('keeps the current runtime and leaves it untouched', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-b': 'sess-current' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'cur', name: 'herobids-agent-agent-b', agentId: 'agent-b', sessionId: 'sess-current', status: 'unknown' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
    expect(counts.kept).toBe(1);
  });

  it('stops a live source retained for rollback, and keeps an already-stopped one', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-c': 'sess-new' }, retainedSessions: ['sess-old'] });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'old', name: 'herobids-agent-agent-c-retired-abcd1234', agentId: 'agent-c', sessionId: 'sess-old', status: 'running' },
      { containerId: 'oldStopped', name: 'herobids-agent-agent-c-retired-ffff0000', agentId: 'agent-c', sessionId: 'sess-old', status: 'stopped' },
    ]);

    await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(stopped).toEqual(['old']);
    expect(discarded).toEqual([]);
  });

  it('keeps a stopped canonical container with no update reference (user-stopped agent)', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'canon', name: 'herobids-agent-agent-d', agentId: 'agent-d', sessionId: 'sess-d', status: 'stopped' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(counts.kept).toBe(1);
    expect(discarded).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('discards an unreferenced candidate container and never stops it', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-e': 'sess-e' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'leftover', name: 'herobids-agent-agent-e-deadbeef', agentId: 'agent-e', sessionId: 'sess-crash', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(discarded).toEqual(['leftover']);
    expect(stopped).toEqual([]);
    expect(counts.discarded).toBe(1);
  });

  it('skips containers that carry no session label without touching them', async () => {
    const repository = makeRepository({});
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'unlabelled', name: 'herobids-agent-agent-f', agentId: 'agent-f', sessionId: null, status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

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

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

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
      { containerId: 'oldK', name: 'herobids-agent-agent-k-retired-aaaa1111', agentId: 'agent-k', sessionId: 'sess-old-k', status: 'running' },
      { containerId: 'oldL', name: 'herobids-agent-agent-l-retired-bbbb2222', agentId: 'agent-l', sessionId: 'sess-old-l', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(counts.skippedInFlight).toBe(2);
    expect(stopped).toEqual([]);
    expect(discarded).toEqual([]);
  });

  it('discards a live non-current source whose rollback window has ended, without stopping it first', async () => {
    const repository = makeRepository({ currentSessionByAgent: { 'agent-r': 'sess-new-r' } });
    const { manager, stopped, discarded } = makeContainers([
      { containerId: 'src', name: 'herobids-agent-agent-r-retired-cafe1234', agentId: 'agent-r', sessionId: 'sess-old-r', status: 'running' },
    ]);

    const counts = await sweepAgentContainers({ repository: repository as never, manager: manager as never, now: () => NOW });

    expect(discarded).toEqual(['src']);
    expect(stopped).toEqual([]);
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
