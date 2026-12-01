/**
 * After a Nomad update the live runtime is the promoted candidate job `agent-<agentId>-<hex>`. The job
 * `agent-<agentId>` was purged at retirement, so stop and kill must follow the session's stored runtime ref.
 */
import { describe, it, expect, vi } from 'vitest';
import { AgentRuntimeLauncher } from './agent-runtime-launcher.js';
import { NomadRuntimeAdapter } from './nomad-runtime-adapter.js';
import type { NomadClient } from './nomad-client.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

const AGENT_ID = '11111111-2222-3333-4444-555555555555';
const SESSION_ID = 'sess-promoted';
const RETIRED_JOB = `agent-${AGENT_ID}`;
const PROMOTED_JOB = `agent-${AGENT_ID}-abcdef12`;

interface Call { method: string; path: string }

/** Fake Nomad HTTP client. Only the promoted job exists. Every other job ID is a 404. */
function fakeNomadClient(calls: Call[]): NomadClient {
  const request = vi.fn(async (path: string, options: { method: string }) => {
    calls.push({ method: options.method, path });
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const isPromoted = path.startsWith(`/v1/job/${encodeURIComponent(PROMOTED_JOB)}`);
    if (options.method === 'GET' && path.includes('/allocations')) {
      return json(isPromoted ? [{ ID: 'alloc-1', ClientStatus: 'running' }] : []);
    }
    if (options.method === 'GET') {
      return isPromoted ? json({ ID: PROMOTED_JOB, Meta: { 'herobids.sessionId': SESSION_ID } }) : json({}, 404);
    }
    return json({});
  });
  return { request } as unknown as NomadClient;
}

function buildLauncher(options: { gate: boolean; session?: { agentId: string; runtimeRef: string | null } }) {
  const calls: Call[] = [];
  const port = new NomadRuntimeAdapter({
    nomadAddr: 'http://127.0.0.1:4646',
    datacenters: ['dc1'],
    agentImage: 'registry.example/herobids-agent:sha-0123abc',
    candidateReadyTimeoutMs: 10_000,
    candidateReadyPollIntervalMs: 1_000,
    defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
    nomadClient: fakeNomadClient(calls),
  });
  const agentRepo = { getSession: vi.fn(async () => options.session ?? null) } as never;
  const launcher = new AgentRuntimeLauncher({ port, agentRepo, capacityAwareStartEnabled: options.gate });
  return { launcher, calls };
}

const purges = (calls: Call[]): string[] =>
  calls.filter((call) => call.method === 'DELETE' && call.path.includes('purge=true')).map((call) => decodeURIComponent(call.path.split('?')[0]!));

describe.each([
  ['capacity-aware start off', false],
  ['capacity-aware start on', true],
])('promoted Nomad session (%s)', (_label, gate) => {
  const promotedSession = { agentId: AGENT_ID, runtimeRef: PROMOTED_JOB };

  it('stop() purges the promoted job when the handle was recovered with the stored runtime ref', async () => {
    const { launcher, calls } = buildLauncher({ gate });
    launcher.registerRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    await launcher.stop(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${PROMOTED_JOB}`]);
  });

  it('stop() purges the promoted job when no in-memory handle exists', async () => {
    const { launcher, calls } = buildLauncher({ gate, session: promotedSession });

    await launcher.stop(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${PROMOTED_JOB}`]);
  });

  it('kill() purges the promoted job when the handle was recovered with the stored runtime ref', async () => {
    const { launcher, calls } = buildLauncher({ gate });
    launcher.registerRecoveredRuntime(AGENT_ID, SESSION_ID, PROMOTED_JOB);

    await launcher.kill(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${PROMOTED_JOB}`]);
  });

  it('kill() purges the promoted job when no in-memory handle exists', async () => {
    const { launcher, calls } = buildLauncher({ gate, session: promotedSession });

    await launcher.kill(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${PROMOTED_JOB}`]);
  });
});

describe('sessions without a stored runtime ref', () => {
  it('registerRecoveredRuntime falls back to the agent job', async () => {
    const { launcher, calls } = buildLauncher({ gate: false });
    launcher.registerRecoveredRuntime(AGENT_ID, SESSION_ID, null);

    await launcher.stop(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${RETIRED_JOB}`]);
  });

  it('kill() with no handle falls back to the agent job', async () => {
    const { launcher, calls } = buildLauncher({ gate: false, session: { agentId: AGENT_ID, runtimeRef: null } });

    await launcher.kill(SESSION_ID);

    expect(purges(calls)).toEqual([`/v1/job/${RETIRED_JOB}`]);
  });
});
