/**
 * Agent deletion cleanup (plan section 8.6): the adapter finds the deleted agent's jobs by listing,
 * with an exact match on the job ID, and purges each one without any session check.
 */
import { describe, expect, it, vi } from 'vitest';
import { NomadRuntimeAdapter } from './nomad-runtime-adapter.js';
import type { NomadClient } from './nomad-client.js';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

const AGENT_ID = '11111111-2222-3333-4444-555555555555';
const OTHER_AGENT_ID = '99999999-2222-3333-4444-555555555555';
const OWN_META = { 'herobids.agentId': AGENT_ID };

interface Call { method: string; path: string }

interface FakeJob {
  ID: string;
  /** Meta returned by GET /v1/job/<id>. Omit for a job with no Meta. */
  Meta?: Record<string, string>;
}

/** Fake Nomad HTTP API: lists `jobs`, serves each job's Meta, records every call, and fails purges for `failPurge`. */
function fakeNomad(jobs: FakeJob[], options: { failPurge?: string[]; failList?: boolean } = {}) {
  const calls: Call[] = [];
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const request = vi.fn(async (path: string, init: { method: string }) => {
    calls.push({ method: init.method, path });
    const [pathname] = path.split('?');
    if (init.method === 'GET' && pathname === '/v1/jobs') {
      if (options.failList) return json({}, 500);
      return json(jobs.map((job) => ({ ID: job.ID, Name: job.ID, Status: 'running', Type: 'service' })));
    }
    const jobId = decodeURIComponent((pathname ?? '').replace('/v1/job/', ''));
    const job = jobs.find((candidate) => candidate.ID === jobId);
    if (init.method === 'GET') return job ? json({ ID: job.ID, Meta: job.Meta }) : json({}, 404);
    if (init.method === 'DELETE') return options.failPurge?.includes(jobId) ? json({}, 500) : json({});
    return json({});
  });
  const purged = (): string[] =>
    calls
      .filter((call) => call.method === 'DELETE' && call.path.includes('purge=true'))
      .map((call) => decodeURIComponent(call.path.split('?')[0]!.replace('/v1/job/', '')));
  return { client: { request } as unknown as NomadClient, purged };
}

function buildAdapter(client: NomadClient): NomadRuntimeAdapter {
  return new NomadRuntimeAdapter({
    nomadAddr: 'http://127.0.0.1:4646',
    datacenters: ['dc1'],
    agentImage: 'registry.example/herobids-agent:sha-0123abc',
    candidateReadyTimeoutMs: 10_000,
    candidateReadyPollIntervalMs: 1_000,
    defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
    nomadClient: client,
  });
}

describe('NomadRuntimeAdapter.removeAgentRuntimes', () => {
  it('purges the canonical job and every candidate job of the agent', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}` },
      { ID: `agent-${AGENT_ID}-abcdef12`, Meta: OWN_META },
      { ID: `agent-${AGENT_ID}-0A1B2C3D`, Meta: OWN_META },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 3 } });
    expect(nomad.purged().sort()).toEqual([
      `agent-${AGENT_ID}`,
      `agent-${AGENT_ID}-0A1B2C3D`,
      `agent-${AGENT_ID}-abcdef12`,
    ]);
  });

  it('never purges another agent’s jobs', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}-abcdef12`, Meta: OWN_META },
      { ID: `agent-${OTHER_AGENT_ID}` },
      { ID: `agent-${OTHER_AGENT_ID}-abcdef12` },
    ]);

    await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(nomad.purged()).toEqual([`agent-${AGENT_ID}-abcdef12`]);
  });

  it('does not let agent abc match the jobs of agent abcd', async () => {
    const nomad = fakeNomad([
      { ID: 'agent-abc' },
      { ID: 'agent-abc-abcdef12', Meta: { 'herobids.agentId': 'abc' } },
      { ID: 'agent-abcd' },
      { ID: 'agent-abcd-abcdef12', Meta: { 'herobids.agentId': 'abcd' } },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes('abc');

    expect(result).toEqual({ ok: true, data: { removed: 2 } });
    expect(nomad.purged().sort()).toEqual(['agent-abc', 'agent-abc-abcdef12']);
  });

  it('leaves jobs whose suffix is not an 8-hex update id', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}-zzzzzzzz` }, // non-hex, right length
      { ID: `agent-${AGENT_ID}-abcdef1` }, // too short
      { ID: `agent-${AGENT_ID}-abcdef123` }, // too long
      { ID: `agent-${AGENT_ID}-` }, // empty suffix
      { ID: `agent-${AGENT_ID}-abcdef12-extra` }, // extra segment
      { ID: `agent-${AGENT_ID}x` },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 0 } });
    expect(nomad.purged()).toEqual([]);
  });

  it('leaves a job whose Meta names a different agent', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}-abcdef12`, Meta: { 'herobids.agentId': OTHER_AGENT_ID } },
      { ID: `agent-${AGENT_ID}`, Meta: { 'herobids.agentId': AGENT_ID } },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 1 } });
    expect(nomad.purged()).toEqual([`agent-${AGENT_ID}`]);
  });

  it('leaves a suffixed job that has no Meta, but purges the exact agent-<id> job without Meta', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}-abcdef12` },
      { ID: `agent-${AGENT_ID}` },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 1 } });
    expect(nomad.purged()).toEqual([`agent-${AGENT_ID}`]);
  });

  it('purges a job whatever session its Meta carries', async () => {
    const nomad = fakeNomad([
      { ID: `agent-${AGENT_ID}-abcdef12`, Meta: { 'herobids.agentId': AGENT_ID, 'herobids.sessionId': 'gone-session' } },
    ]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result.ok).toBe(true);
    expect(nomad.purged()).toEqual([`agent-${AGENT_ID}-abcdef12`]);
  });

  it('keeps purging the other jobs when one purge fails, and reports the failure', async () => {
    const failing = `agent-${AGENT_ID}`;
    const nomad = fakeNomad(
      [{ ID: failing }, { ID: `agent-${AGENT_ID}-abcdef12`, Meta: OWN_META }],
      { failPurge: [failing] },
    );

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(nomad.purged().sort()).toEqual([failing, `agent-${AGENT_ID}-abcdef12`].sort());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_FAILED);
    expect(result.error.context).toMatchObject({ agentId: AGENT_ID, failedRuntimeIds: [failing], removed: 1 });
  });

  it('reports a failed job listing without purging anything', async () => {
    const nomad = fakeNomad([{ ID: `agent-${AGENT_ID}` }], { failList: true });

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LIST_FAILED);
    expect(nomad.purged()).toEqual([]);
  });

  it('succeeds with nothing removed when the agent has no jobs', async () => {
    const nomad = fakeNomad([{ ID: `agent-${OTHER_AGENT_ID}` }]);

    const result = await buildAdapter(nomad.client).removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 0 } });
  });

  it('stops tracking a purged promoted candidate', async () => {
    const candidate = `agent-${AGENT_ID}-abcdef12`;
    const nomad = fakeNomad([{ ID: candidate, Meta: OWN_META }]);
    const adapter = buildAdapter(nomad.client);
    await adapter.rename(candidate); // promotion tracks the candidate as the live job

    await adapter.removeAgentRuntimes(AGENT_ID);

    const tracked = (adapter as unknown as { knownAllocations: Map<string, unknown> }).knownAllocations;
    expect(tracked.has(candidate)).toBe(false);
  });
});

describe('NomadRuntimeAdapter.removeAgentRuntimes waits for the purged allocations', () => {
  /** Fake Nomad: a purged job leaves the listing and answers 404, but its allocations stay running until `state.allocationsExited`. */
  function fakeNomadWithStoppingAllocations(jobs: FakeJob[]) {
    const purged = new Set<string>();
    const state = { allocationsExited: false };
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const request = vi.fn(async (path: string, init: { method: string }) => {
      const [pathname = ''] = path.split('?');
      if (init.method === 'GET' && pathname === '/v1/jobs') {
        return json(jobs.filter((job) => !purged.has(job.ID)).map((job) => ({ ID: job.ID, Name: job.ID, Status: 'running', Type: 'service' })));
      }
      const allocations = /^\/v1\/job\/([^/]+)\/allocations$/.exec(pathname);
      if (init.method === 'GET' && allocations) {
        const jobId = decodeURIComponent(allocations[1]!);
        if (!jobs.some((job) => job.ID === jobId)) return json([]);
        return json([{ ID: `${jobId}-alloc`, ClientStatus: state.allocationsExited ? 'complete' : 'running' }]);
      }
      const jobId = decodeURIComponent(pathname.replace('/v1/job/', ''));
      const job = jobs.find((candidate) => candidate.ID === jobId);
      if (init.method === 'GET') return job && !purged.has(jobId) ? json({ ID: job.ID, Meta: job.Meta }) : json({}, 404);
      if (init.method === 'DELETE') purged.add(jobId);
      return json({});
    });
    return { client: { request } as unknown as NomadClient, state };
  }

  it('keeps awaiting a purged job by ID after it leaves the listing, so a retry does not report it removed early', async () => {
    vi.useFakeTimers();
    try {
      const nomad = fakeNomadWithStoppingAllocations([
        { ID: `agent-${AGENT_ID}` },
        { ID: `agent-${AGENT_ID}-abcdef12`, Meta: OWN_META },
      ]);
      const adapter = buildAdapter(nomad.client);

      // Both jobs are purged and their waits share one 30s deadline, so the attempt gives up within 31s.
      const first = adapter.removeAgentRuntimes(AGENT_ID);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await first).toMatchObject({ ok: false });

      // Neither job is listed any more. The retry must still wait on both by ID.
      const retry = adapter.removeAgentRuntimes(AGENT_ID);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await retry).toMatchObject({ ok: false });

      nomad.state.allocationsExited = true;
      expect(await adapter.removeAgentRuntimes(AGENT_ID)).toEqual({ ok: true, data: { removed: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });
});
