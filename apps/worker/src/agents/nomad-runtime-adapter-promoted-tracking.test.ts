/**
 * Promoted update candidates (`agent-<agentId>-<8 hex>`) are the agent's live job, and standby candidates are not.
 * Nomad cannot tell them apart, so the adapter reports only candidates it was told are promoted, either by
 * `rename` in this process or by `trackRecoveredRuntime` after a restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeTerminationEvent } from '@herobids/domain';
import { NomadRuntimeAdapter } from './nomad-runtime-adapter.js';
import type { NomadClient } from './nomad-client.js';
import { AgentRuntimeLauncher } from './agent-runtime-launcher.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

const AGENT_ID = '11111111-2222-3333-4444-555555555555';
const OTHER_AGENT_ID = '99999999-2222-3333-4444-555555555555';
const CANONICAL_JOB = `agent-${AGENT_ID}`;
const PROMOTED_JOB = `agent-${AGENT_ID}-abcdef12`;
const STANDBY_JOB = `agent-${AGENT_ID}-0badc0de`;
const SESSION_ID = 'sess-promoted';
const POLL_MS = 5_000;

interface FakeJob {
  ID: string;
  running?: number;
  dead?: number;
  meta?: Record<string, string>;
  allocationStatus?: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Fake Nomad that lists `jobs` (with a job summary) and serves each job's Meta and allocation. */
function fakeNomad(jobs: FakeJob[]): NomadClient {
  const request = vi.fn(async (path: string, options: { method: string }) => {
    const [pathname] = path.split('?');
    if (options.method === 'GET' && pathname === '/v1/jobs') {
      return jsonResponse(jobs.map((job) => ({
        ID: job.ID,
        Name: job.ID,
        Type: 'service',
        Status: (job.running ?? 0) > 0 ? 'running' : 'dead',
        JobSummary: { Children: { Running: job.running ?? 0, Dead: job.dead ?? 0, Pending: 0 } },
      })));
    }
    const allocations = /^\/v1\/job\/([^/]+)\/allocations$/.exec(pathname ?? '');
    if (options.method === 'GET' && allocations) {
      const job = jobs.find((candidate) => candidate.ID === decodeURIComponent(allocations[1]!));
      return jsonResponse(job ? [{ ID: `alloc-${job.ID}`, ClientStatus: job.allocationStatus ?? 'running' }] : []);
    }
    const jobPath = /^\/v1\/job\/([^/]+)$/.exec(pathname ?? '');
    if (options.method === 'GET' && jobPath) {
      const job = jobs.find((candidate) => candidate.ID === decodeURIComponent(jobPath[1]!));
      return job ? jsonResponse({ ID: job.ID, Meta: job.meta }) : jsonResponse({}, 404);
    }
    return jsonResponse({});
  });
  return { request } as unknown as NomadClient;
}

function buildAdapter(jobs: FakeJob[]): NomadRuntimeAdapter {
  return new NomadRuntimeAdapter({
    nomadAddr: 'http://127.0.0.1:4646',
    datacenters: ['dc1'],
    agentImage: 'registry.example/herobids-agent:sha-0123abc',
    candidateReadyTimeoutMs: 10_000,
    candidateReadyPollIntervalMs: 1_000,
    terminationPollIntervalMs: POLL_MS,
    defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
    nomadClient: fakeNomad(jobs),
  });
}

const running = (id: string, meta?: Record<string, string>): FakeJob => ({ ID: id, running: 1, meta });
const dead = (id: string, meta?: Record<string, string>): FakeJob => ({ ID: id, dead: 1, allocationStatus: 'failed', meta });

describe('standby candidates are not the agent’s live job', () => {
  it('list and reconcile ignore a candidate nobody promoted, even after a restart', async () => {
    const adapter = buildAdapter([running(CANONICAL_JOB), running(STANDBY_JOB)]);

    expect(await adapter.list()).toEqual({ ok: true, data: [{ runtimeId: CANONICAL_JOB, agentId: AGENT_ID, status: 'running' }] });
    const reconciled = await adapter.reconcile();
    expect(reconciled).toEqual({ ok: true, data: { orphans: [CANONICAL_JOB], missing: [], runningCount: 1 } });
  });

  it('list reports nothing for a standby candidate when no canonical job exists', async () => {
    const adapter = buildAdapter([running(STANDBY_JOB)]);

    expect(await adapter.list()).toEqual({ ok: true, data: [] });
    expect(await adapter.reconcile()).toEqual({ ok: true, data: { orphans: [], missing: [], runningCount: 0 } });
  });

  describe('crash polling', () => {
    let events: RuntimeTerminationEvent[];

    beforeEach(() => {
      vi.useFakeTimers();
      events = [];
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function pollOnce(adapter: NomadRuntimeAdapter): Promise<void> {
      adapter.onTermination((event) => { events.push(event); });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await adapter.shutdown();
    }

    it('a standby candidate that dies does not mark the agent crashed', async () => {
      const adapter = buildAdapter([running(CANONICAL_JOB), dead(STANDBY_JOB, { 'herobids.sessionId': 'sess-standby' })]);

      await pollOnce(adapter);

      expect(events).toEqual([]);
    });

    it('a promoted candidate that dies reports a crash for the agent with the session from the job Meta', async () => {
      const adapter = buildAdapter([dead(PROMOTED_JOB, { 'herobids.sessionId': SESSION_ID })]);
      adapter.trackRecoveredRuntime(AGENT_ID, '', PROMOTED_JOB);

      await pollOnce(adapter);

      expect(events).toEqual([{ runtimeId: PROMOTED_JOB, agentId: AGENT_ID, sessionId: SESSION_ID, reason: 'scheduler_event' }]);
    });

    it('a promoted candidate that dies reports the session it was seeded with', async () => {
      const adapter = buildAdapter([dead(PROMOTED_JOB)]);
      adapter.trackRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

      await pollOnce(adapter);

      expect(events).toEqual([{ runtimeId: PROMOTED_JOB, agentId: AGENT_ID, sessionId: SESSION_ID, reason: 'scheduler_event' }]);
    });
  });
});

describe('promoted candidates after a worker restart', () => {
  it('list and reconcile report a candidate once the recovered runtime is tracked', async () => {
    const adapter = buildAdapter([running(PROMOTED_JOB)]);

    adapter.trackRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    expect(await adapter.list()).toEqual({ ok: true, data: [{ runtimeId: PROMOTED_JOB, agentId: AGENT_ID, status: 'running' }] });
    expect(await adapter.reconcile()).toEqual({ ok: true, data: { orphans: [], missing: [], runningCount: 1 } });
  });

  it('reconcile lists a tracked candidate as missing once its job is gone', async () => {
    const adapter = buildAdapter([]);
    adapter.trackRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    expect(await adapter.reconcile()).toEqual({ ok: true, data: { orphans: [], missing: [AGENT_ID], runningCount: 0 } });
  });

  it('counts a lingering replaced job and the promoted candidate as two jobs of one agent', async () => {
    const adapter = buildAdapter([running(CANONICAL_JOB), running(PROMOTED_JOB)]);
    adapter.trackRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    const reconciled = await adapter.reconcile();

    expect(reconciled).toEqual({ ok: true, data: { orphans: [CANONICAL_JOB], missing: [], runningCount: 2 } });
  });

  it.each([
    ['the canonical job', CANONICAL_JOB, AGENT_ID],
    ['a candidate of another agent', `agent-${OTHER_AGENT_ID}-abcdef12`, AGENT_ID],
    ['a ref that is not a candidate', 'agent-abc-abcdef12', 'abc'],
  ])('does not track %s', async (_name, ref, agentId) => {
    const adapter = buildAdapter([running(ref)]);

    adapter.trackRecoveredRuntime(agentId, SESSION_ID, ref);

    const tracked = (adapter as unknown as { knownAllocations: Map<string, unknown> }).knownAllocations;
    expect(tracked.has(ref)).toBe(false);
  });

  it('rename tracks the promoted candidate with the session from the job Meta', async () => {
    const adapter = buildAdapter([running(PROMOTED_JOB, { 'herobids.sessionId': SESSION_ID })]);

    await adapter.rename(PROMOTED_JOB);

    const tracked = (adapter as unknown as { knownAllocations: Map<string, { agentId: string; sessionId: string }> }).knownAllocations;
    expect(tracked.get(PROMOTED_JOB)).toMatchObject({ agentId: AGENT_ID, sessionId: SESSION_ID });
  });

  it('rename still succeeds, with an empty session, when the job cannot be read', async () => {
    const adapter = buildAdapter([]);

    const renamed = await adapter.rename(PROMOTED_JOB);

    expect(renamed).toEqual({ ok: true, data: PROMOTED_JOB });
    const tracked = (adapter as unknown as { knownAllocations: Map<string, { sessionId: string }> }).knownAllocations;
    expect(tracked.get(PROMOTED_JOB)?.sessionId).toBe('');
  });

  it('inspect names the agent of a candidate job', async () => {
    const adapter = buildAdapter([running(PROMOTED_JOB)]);

    const inspected = await adapter.inspect(PROMOTED_JOB);

    expect(inspected.ok).toBe(true);
    if (inspected.ok) expect(inspected.data).toMatchObject({ runtimeId: PROMOTED_JOB, agentId: AGENT_ID, status: 'running' });
  });

  it('the launcher seeds the adapter when a surviving session is registered with its stored runtime ref', async () => {
    const adapter = buildAdapter([running(PROMOTED_JOB)]);
    const launcher = new AgentRuntimeLauncher({ port: adapter });

    launcher.registerRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    expect(await adapter.list()).toEqual({ ok: true, data: [{ runtimeId: PROMOTED_JOB, agentId: AGENT_ID, status: 'running' }] });
  });

  it('the launcher does not seed the adapter for a session with no stored runtime ref', async () => {
    const adapter = buildAdapter([running(STANDBY_JOB)]);
    const spy = vi.spyOn(adapter, 'trackRecoveredRuntime');
    const launcher = new AgentRuntimeLauncher({ port: adapter });

    launcher.registerRecoveredRuntime(AGENT_ID, SESSION_ID, null);

    expect(spy).not.toHaveBeenCalled();
  });
});
