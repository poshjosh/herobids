import { beforeEach, describe, expect, it, vi } from 'vitest';
import { err, ok } from '@herobids/domain';
import { sweepNomadCandidateJobs } from './nomad-candidate-sweep.js';
import { UPDATE_STALE_AFTER_MS } from './agent-container-sweep.js';
import { NomadRuntimeAdapter, type NomadCandidateJob } from './nomad-runtime-adapter.js';
import type { NomadClient } from './nomad-client.js';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }));
vi.mock('../logger.js', () => ({ createLogger: () => log }));

const AGENT_ID = '11111111-2222-3333-4444-555555555555';
const JOB = `agent-${AGENT_ID}-abcdef12`;
const NOW = new Date('2026-12-02T12:00:00.000Z');
const OLD = new Date(NOW.getTime() - UPDATE_STALE_AFTER_MS - 1_000);
const YOUNG = new Date(NOW.getTime() - UPDATE_STALE_AFTER_MS + 60_000);

interface SessionRow { id: string; status: string }
interface MetaSessionRow extends SessionRow { agentId: string }

const OTHER_AGENT = '99999999-2222-3333-4444-555555555555';
const META_SESSION_ID = 'sess-meta';

interface World {
  /** Agent row exists. */
  agentExists: boolean;
  activeUpdate: boolean;
  /** Sessions that record the job as their runtimeRef. */
  sessions: SessionRow[];
  /** Session IDs held by a non-terminal or `update_failed` update. */
  retainedSessionIds: string[];
  currentRuntimeRef: string | null;
  /** The session row the job's Meta `herobids.sessionId` names. Null when this database has no such row. */
  metaSession: MetaSessionRow | null;
}

const OLD_JOB: NomadCandidateJob = {
  runtimeRef: JOB, agentId: AGENT_ID, submittedAt: OLD, metaAgentId: AGENT_ID, metaSessionId: META_SESSION_ID,
};

interface SweepOptions { purgeOrphans: boolean; maxOrphanPurgesPerRun: number }

function setup(
  partial: Partial<World> = {},
  jobs: NomadCandidateJob[] = [OLD_JOB],
  options: Partial<SweepOptions> = {},
) {
  const world: World = {
    agentExists: true,
    activeUpdate: false,
    sessions: [],
    retainedSessionIds: [],
    currentRuntimeRef: null,
    metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status: 'stopped' },
    ...partial,
  };
  const repository = {
    getAgent: vi.fn(async () => (world.agentExists ? { id: AGENT_ID } : null)),
    getSession: vi.fn(async (id: string) => (world.metaSession?.id === id ? world.metaSession : null)),
    getActiveAgentUpdate: vi.fn(async () => (world.activeUpdate ? { id: 'upd-1' } : null)),
    getCurrentSession: vi.fn(async () => (world.currentRuntimeRef ? { id: 'sess-current', runtimeRef: world.currentRuntimeRef } : null)),
    getSessionsByRuntimeRef: vi.fn(async () => world.sessions),
    isSessionRetainedByUpdate: vi.fn(async (sessionId: string) => world.retainedSessionIds.includes(sessionId)),
  };
  const adapter = {
    listCandidateJobs: vi.fn(async () => ok(jobs)),
    discardCandidate: vi.fn(async (_runtimeRef: string) => ok(undefined)),
  };
  const sweep = () => sweepNomadCandidateJobs({
    repository: repository as never,
    adapter: adapter as never,
    purgeOrphans: false,
    maxOrphanPurgesPerRun: 5,
    ...options,
    now: NOW,
  });
  return { world, repository, adapter, sweep };
}

describe('sweepNomadCandidateJobs', () => {
  it('purges an old candidate job that no session or update references', async () => {
    const { adapter, sweep } = setup();

    const counts = await sweep();

    expect(adapter.discardCandidate).toHaveBeenCalledExactlyOnceWith(JOB);
    expect(counts).toMatchObject({ scanned: 1, purged: 1, purgedOrphans: 0 });
  });

  it('purges a replaced job whose session ended and is held by no update', async () => {
    const { adapter, sweep } = setup({ sessions: [{ id: 'sess-old', status: 'stopped' }], currentRuntimeRef: `agent-${AGENT_ID}-0badc0de` });

    await sweep();

    expect(adapter.discardCandidate).toHaveBeenCalledWith(JOB);
  });

  describe('orphans (agent row missing)', () => {
    beforeEach(() => { vi.clearAllMocks(); });

    it('leaves the job alone and logs it at warn by default, so a worker with the wrong database cannot purge a live job', async () => {
      const { adapter, sweep } = setup({ agentExists: false });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts).toMatchObject({ purged: 0, purgedOrphans: 0, skippedOrphan: 1 });
      expect(log.warn).toHaveBeenCalledWith({ agentId: AGENT_ID, runtimeRef: JOB }, expect.stringContaining('purgeOrphans is off'));
      expect(log.error).not.toHaveBeenCalled();
    });

    it('still purges a job of an existing agent that nothing references, with purgeOrphans off', async () => {
      const { adapter, sweep } = setup({ agentExists: true });

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledWith(JOB);
      expect(counts).toMatchObject({ purged: 1, purgedOrphans: 0, skippedOrphan: 0 });
    });

    it('purges the job of a deleted agent when purgeOrphans is on', async () => {
      const { adapter, sweep } = setup({ agentExists: false }, [OLD_JOB], { purgeOrphans: true });

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledWith(JOB);
      expect(counts).toMatchObject({ purged: 1, purgedOrphans: 1, skippedOrphan: 0 });
    });

    it('purges up to the per-run cap, then skips the rest and logs operator_action_required with the count', async () => {
      const refs = ['aaaaaaa1', 'aaaaaaa2', 'aaaaaaa3', 'aaaaaaa4', 'aaaaaaa5'].map((short) => `agent-${AGENT_ID}-${short}`);
      const { adapter, sweep } = setup({ agentExists: false }, refs.map((runtimeRef) => ({ ...OLD_JOB, runtimeRef })), {
        purgeOrphans: true,
        maxOrphanPurgesPerRun: 2,
      });

      const counts = await sweep();

      expect(adapter.discardCandidate.mock.calls.map(([ref]) => ref)).toEqual(refs.slice(0, 2));
      expect(counts).toMatchObject({ purgedOrphans: 2, skippedOrphanOverCap: 3 });
      expect(log.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ alert: 'operator_action_required', skippedOrphans: 3, maxOrphanPurgesPerRun: 2 }),
        expect.any(String),
      );
    });

    it('counts a failed orphan purge against the cap', async () => {
      const refs = ['aaaaaaa1', 'aaaaaaa2', 'aaaaaaa3'].map((short) => `agent-${AGENT_ID}-${short}`);
      const { adapter, sweep } = setup({ agentExists: false }, refs.map((runtimeRef) => ({ ...OLD_JOB, runtimeRef })), {
        purgeOrphans: true,
        maxOrphanPurgesPerRun: 1,
      });
      adapter.discardCandidate.mockResolvedValueOnce(err({ code: 'runtime.stop_failed', message: 'boom' }) as never);

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledTimes(1);
      expect(counts).toMatchObject({ errors: 1, purgedOrphans: 0, skippedOrphanOverCap: 2 });
    });

    it('does not apply the cap to jobs of agents that still exist', async () => {
      const refs = ['aaaaaaa1', 'aaaaaaa2', 'aaaaaaa3'].map((short) => `agent-${AGENT_ID}-${short}`);
      const { adapter, sweep } = setup({ agentExists: true }, refs.map((runtimeRef) => ({ ...OLD_JOB, runtimeRef })), {
        purgeOrphans: true,
        maxOrphanPurgesPerRun: 1,
      });

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledTimes(3);
      expect(counts).toMatchObject({ purged: 3, purgedOrphans: 0, skippedOrphanOverCap: 0 });
    });

    it('logs no operator alert when the cap is not reached', async () => {
      const { sweep } = setup({ agentExists: false }, [OLD_JOB], { purgeOrphans: true, maxOrphanPurgesPerRun: 1 });

      await sweep();

      expect(log.error).not.toHaveBeenCalled();
    });
  });

  describe('session evidence (agent row exists)', () => {
    it('keeps and counts a job whose Meta session this database does not know', async () => {
      const { adapter, sweep } = setup({ metaSession: null });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts).toMatchObject({ purged: 0, skippedUnknownSession: 1 });
    });

    it('keeps and counts a job whose Meta names no session', async () => {
      const { adapter, repository, sweep } = setup({}, [{ ...OLD_JOB, metaSessionId: null }]);

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(repository.getSession).not.toHaveBeenCalled();
      expect(counts).toMatchObject({ purged: 0, skippedUnknownSession: 1 });
    });

    it('keeps and counts a job whose Meta session belongs to another agent', async () => {
      const { adapter, sweep } = setup({ metaSession: { id: META_SESSION_ID, agentId: OTHER_AGENT, status: 'stopped' } });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts).toMatchObject({ purged: 0, skippedUnknownSession: 1 });
    });

    it.each(['starting', 'launching', 'running', 'unhealthy'])('keeps a job whose Meta session is %s', async (status) => {
      const { adapter, sweep } = setup({ metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status } });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts.purged).toBe(0);
    });

    it.each(['stopped', 'crashed'])('purges a job whose Meta session is %s and not retained by an update', async (status) => {
      const { adapter, sweep } = setup({ metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status } });

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledExactlyOnceWith(JOB);
      expect(counts).toMatchObject({ purged: 1, skippedUnknownSession: 0 });
    });

    it('keeps a job whose terminal Meta session is retained by an update', async () => {
      const { adapter, sweep } = setup({ retainedSessionIds: [META_SESSION_ID] });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts.purged).toBe(0);
    });

    it('purges a job whose Meta session is standby while the agent has no active update, even when that session records the job', async () => {
      const standby = { id: META_SESSION_ID, agentId: AGENT_ID, status: 'standby' };
      const { adapter, sweep } = setup({ metaSession: standby, sessions: [standby] });

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledExactlyOnceWith(JOB);
      expect(counts).toMatchObject({ purged: 1, kept: 0 });
    });

    it('keeps a job whose Meta session is standby while the agent has an active update', async () => {
      const { adapter, sweep } = setup({ metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status: 'standby' }, activeUpdate: true });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts.skippedInFlight).toBe(1);
    });

    it('keeps a standby job that another live session also records', async () => {
      const { adapter, sweep } = setup({
        metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status: 'standby' },
        sessions: [{ id: 'sess-other', status: 'running' }],
      });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts.kept).toBe(1);
    });

    it('keeps a standby job that is the current session’s ref', async () => {
      const { adapter, sweep } = setup({ metaSession: { id: META_SESSION_ID, agentId: AGENT_ID, status: 'standby' }, currentRuntimeRef: JOB });

      await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
    });

    it('needs no session evidence for an orphan the operator chose to purge', async () => {
      const { adapter, repository, sweep } = setup({ agentExists: false, metaSession: null }, [OLD_JOB], { purgeOrphans: true });

      const counts = await sweep();

      expect(repository.getSession).not.toHaveBeenCalled();
      expect(adapter.discardCandidate).toHaveBeenCalledWith(JOB);
      expect(counts).toMatchObject({ purgedOrphans: 1, skippedUnknownSession: 0 });
    });

    it('does not purge on a failed session lookup', async () => {
      const { adapter, repository, sweep } = setup();
      repository.getSession.mockRejectedValue(new Error('db down'));

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(counts.errors).toBe(1);
    });
  });

  describe('job Meta', () => {
    it.each([
      ['absent', null],
      ['naming another agent', '99999999-2222-3333-4444-555555555555'],
    ])('skips and counts a job whose Meta agent ID is %s', async (_name, metaAgentId) => {
      const { adapter, repository, sweep } = setup({}, [{ ...OLD_JOB, metaAgentId }], { purgeOrphans: true });

      const counts = await sweep();

      expect(adapter.discardCandidate).not.toHaveBeenCalled();
      expect(repository.getAgent).not.toHaveBeenCalled();
      expect(counts).toMatchObject({ scanned: 1, skippedMetaMismatch: 1, purged: 0 });
    });

    it('purges only the job whose Meta names its agent when the list mixes both', async () => {
      const other = `agent-${AGENT_ID}-0badc0de`;
      const { adapter, sweep } = setup({}, [{ ...OLD_JOB, metaAgentId: null }, { ...OLD_JOB, runtimeRef: other }]);

      const counts = await sweep();

      expect(adapter.discardCandidate).toHaveBeenCalledExactlyOnceWith(other);
      expect(counts).toMatchObject({ purged: 1, skippedMetaMismatch: 1 });
    });
  });

  it('keeps an orphan that is younger than the stale threshold', async () => {
    const { adapter, sweep } = setup({ agentExists: false }, [{ ...OLD_JOB, submittedAt: YOUNG }], { purgeOrphans: true });

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.skippedYoung).toBe(1);
  });

  it('never purges a job whose age is unknown', async () => {
    const { adapter, repository, sweep } = setup({ agentExists: false }, [{ ...OLD_JOB, submittedAt: null }], { purgeOrphans: true });

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(repository.getAgent).not.toHaveBeenCalled();
    expect(counts.skippedNoAge).toBe(1);
  });

  it('purges a job exactly at the stale threshold', async () => {
    const atThreshold = new Date(NOW.getTime() - UPDATE_STALE_AFTER_MS);
    const { adapter, sweep } = setup({}, [{ ...OLD_JOB, submittedAt: atThreshold }]);

    await sweep();

    expect(adapter.discardCandidate).toHaveBeenCalledWith(JOB);
  });

  it('skips an agent with a non-terminal update, even for an old job', async () => {
    const { adapter, sweep } = setup({ activeUpdate: true });

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.skippedInFlight).toBe(1);
  });

  it('skips when an update starts after the first check and before the purge', async () => {
    const { adapter, repository, sweep } = setup();
    repository.getActiveAgentUpdate.mockResolvedValueOnce(null).mockResolvedValue({ id: 'upd-late' } as never);

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.skippedInFlight).toBe(1);
  });

  it.each(['starting', 'launching', 'running', 'unhealthy', 'standby'])('keeps a job recorded by a %s session', async (status) => {
    const { adapter, sweep } = setup({ sessions: [{ id: 'sess-1', status }] });

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.kept).toBe(1);
  });

  it('keeps a job whose ended session is held by an update_failed row', async () => {
    const { adapter, sweep } = setup({ sessions: [{ id: 'sess-held', status: 'stopped' }], retainedSessionIds: ['sess-held'] });

    await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
  });

  it('keeps the current session’s job even if no session row records it', async () => {
    const { adapter, sweep } = setup({ currentRuntimeRef: JOB });

    await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
  });

  it('never treats a failed lookup as a missing agent row', async () => {
    const { adapter, repository, sweep } = setup({ agentExists: false }, [OLD_JOB], { purgeOrphans: true });
    repository.getAgent.mockRejectedValue(new Error('db down'));

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.errors).toBe(1);
  });

  it('keeps going after one job fails to purge', async () => {
    const other = `agent-${AGENT_ID}-0badc0de`;
    const { adapter, sweep } = setup({}, [
      OLD_JOB,
      { ...OLD_JOB, runtimeRef: other },
    ]);
    adapter.discardCandidate.mockResolvedValueOnce(err({ code: 'runtime.stop_failed', message: 'boom' }) as never);

    const counts = await sweep();

    expect(adapter.discardCandidate).toHaveBeenCalledTimes(2);
    expect(counts).toMatchObject({ purged: 1, errors: 1 });
  });

  it('does nothing when the listing fails', async () => {
    const { adapter, sweep } = setup();
    adapter.listCandidateJobs.mockResolvedValue(err({ code: 'runtime.list_failed', message: 'down' }) as never);

    const counts = await sweep();

    expect(adapter.discardCandidate).not.toHaveBeenCalled();
    expect(counts.errors).toBe(1);
  });
});

describe('NomadRuntimeAdapter.listCandidateJobs', () => {
  const OTHER_AGENT_ID = '99999999-2222-3333-4444-555555555555';
  const nanos = (date: Date): number => date.getTime() * 1_000_000;

  /** `jobs` maps a job ID to what `GET /v1/job/<id>` returns. A job with no entry has Meta naming its own agent. */
  function adapterWith(
    stubs: Array<{ ID: string; SubmitTime?: number }>,
    jobSubmitTimes: Record<string, number | undefined> = {},
    jobMeta: Record<string, Record<string, string> | undefined> = {},
    failingJobIds: ReadonlySet<string> = new Set(),
  ) {
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const request = vi.fn(async (path: string, options: { method: string }) => {
      const [pathname] = path.split('?');
      if (options.method === 'GET' && pathname === '/v1/jobs') return json(stubs.map((stub) => ({ Name: stub.ID, Status: 'running', Type: 'service', ...stub })));
      const jobId = decodeURIComponent((pathname ?? '').replace('/v1/job/', ''));
      if (failingJobIds.has(jobId)) return json({ error: 'boom' }, 500);
      const meta = jobId in jobMeta ? jobMeta[jobId] : { 'herobids.agentId': jobId.slice('agent-'.length, 'agent-'.length + AGENT_ID.length) };
      return json({ ID: jobId, SubmitTime: jobSubmitTimes[jobId], Meta: meta });
    });
    const adapter = new NomadRuntimeAdapter({
      nomadAddr: 'http://127.0.0.1:4646',
      datacenters: ['dc1'],
      agentImage: 'registry.example/herobids-agent:sha-0123abc',
      candidateReadyTimeoutMs: 10_000,
      candidateReadyPollIntervalMs: 1_000,
      defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
      nomadClient: { request } as unknown as NomadClient,
    });
    return { adapter, request };
  }

  it('lists only candidate-format jobs, never the canonical job or malformed IDs', async () => {
    const { adapter } = adapterWith([
      { ID: `agent-${AGENT_ID}`, SubmitTime: nanos(OLD) },
      { ID: JOB, SubmitTime: nanos(OLD) },
      { ID: `agent-${OTHER_AGENT_ID}-abcdef12`, SubmitTime: nanos(OLD) },
      { ID: `agent-${AGENT_ID}-zzzzzzzz`, SubmitTime: nanos(OLD) },
      { ID: 'agent-abc-abcdef12', SubmitTime: nanos(OLD) },
    ]);

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.data.map((job) => [job.runtimeRef, job.agentId])).toEqual([
        [JOB, AGENT_ID],
        [`agent-${OTHER_AGENT_ID}-abcdef12`, OTHER_AGENT_ID],
      ]);
    }
  });

  it('reads each candidate job once, and prefers the age on the list entry', async () => {
    const { adapter, request } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }], { [JOB]: nanos(YOUNG) });

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]?.submittedAt?.toISOString()).toBe(OLD.toISOString());
    expect(request.mock.calls.map(([path]) => String(path).split('?')[0])).toEqual(['/v1/jobs', `/v1/job/${JOB}`]);
  });

  it('takes the age from the job read when the list entry has none, in the same read that gives the Meta', async () => {
    const { adapter, request } = adapterWith([{ ID: JOB }], { [JOB]: nanos(OLD) });

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]).toMatchObject({ submittedAt: OLD, metaAgentId: AGENT_ID });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reports no age when neither the list nor the job has one', async () => {
    const { adapter } = adapterWith([{ ID: JOB }]);

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]?.submittedAt).toBeNull();
  });

  it('reports the agent ID in the job Meta', async () => {
    const { adapter } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }]);

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]?.metaAgentId).toBe(AGENT_ID);
  });

  it('reports the session ID in the job Meta, and null when the key is absent or the job is unreadable', async () => {
    const other = `agent-${AGENT_ID}-0badc0de`;
    const unreadable = `agent-${AGENT_ID}-0badc0df`;
    const { adapter } = adapterWith(
      [{ ID: JOB, SubmitTime: nanos(OLD) }, { ID: other, SubmitTime: nanos(OLD) }, { ID: unreadable, SubmitTime: nanos(OLD) }],
      {},
      {
        [JOB]: { 'herobids.agentId': AGENT_ID, 'herobids.sessionId': 'sess-abc' },
        [other]: { 'herobids.agentId': AGENT_ID },
      },
      new Set([unreadable]),
    );

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data.map((job) => [job.runtimeRef, job.metaSessionId])).toEqual([
      [JOB, 'sess-abc'],
      [other, null],
      [unreadable, null],
    ]);
  });

  it('reports no Meta agent ID for a job with no Meta', async () => {
    const { adapter } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }], {}, { [JOB]: undefined });

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]).toMatchObject({ runtimeRef: JOB, agentId: AGENT_ID, metaAgentId: null });
  });

  it('reports no Meta agent ID for a job with Meta that lacks the key', async () => {
    const { adapter } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }], {}, { [JOB]: { 'herobids.role': 'agent' } });

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]?.metaAgentId).toBeNull();
  });

  it('reports the Meta agent ID as it is when it names another agent, for the sweep to refuse', async () => {
    const { adapter } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }], {}, { [JOB]: { 'herobids.agentId': OTHER_AGENT_ID } });

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]).toMatchObject({ agentId: AGENT_ID, metaAgentId: OTHER_AGENT_ID });
  });

  it('keeps the list entry age and reports no Meta when the job read fails, so the sweep skips it', async () => {
    const { adapter } = adapterWith([{ ID: JOB, SubmitTime: nanos(OLD) }], {}, {}, new Set([JOB]));

    const listed = await adapter.listCandidateJobs();

    expect(listed.ok && listed.data[0]).toMatchObject({ submittedAt: OLD, metaAgentId: null });
  });
});
