/**
 * Agent deletion cleanup (plan section 8.6): every container labelled for the agent is stopped if live
 * and force-removed, whatever its name. Another agent's containers are never touched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerAgentManager } from './docker-agent-manager.js';
import { DockerRuntimeAdapter } from './docker-runtime-adapter.js';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';

vi.mock('../logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { createLogger: () => logger };
});

const AGENT_ID = 'agent-001';
const OTHER_AGENT_ID = 'agent-002';

const CONFIG = {
  dockerHost: 'http://docker-proxy:2375',
  dockerNetwork: 'herobids_default',
  agentImage: 'herobids-agent:latest',
  redisUrl: 'redis://localhost:6379',
  databaseUrl: 'postgresql://test:test@localhost:5432/test',
  agentRuntimeConfigJson: '{}',
};

interface FakeContainer {
  Id: string;
  Names: string[];
  State: string;
  Labels: Record<string, string>;
}

function container(id: string, name: string, agentId: string, state = 'running'): FakeContainer {
  return {
    Id: id,
    Names: [`/${name}`],
    State: state,
    Labels: { 'herobids.role': 'agent', 'herobids.agentId': agentId },
  };
}

interface FetchCall { method: string; url: string }

/**
 * Fake Docker API. The list endpoint honours the `herobids.agentId=` label filter the way the daemon does.
 * `failRemove` makes the force-remove of those container IDs return HTTP 500, `missing` makes it 404.
 */
function fakeDocker(
  containers: FakeContainer[],
  options: { failRemove?: string[]; missing?: string[]; failList?: boolean } = {},
) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    if (method === 'GET' && url.includes('/containers/json')) {
      if (options.failList) return new Response(null, { status: 500 });
      const filters = JSON.parse(decodeURIComponent(new URL(url).searchParams.get('filters') ?? '{}')) as { label?: string[] };
      const matching = containers.filter((c) =>
        (filters.label ?? []).every((label) => {
          const [key, value] = label.split('=');
          return c.Labels[key!] === value;
        }),
      );
      return new Response(JSON.stringify(matching), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const id = decodeURIComponent(url.split('/containers/')[1]!.split(/[/?]/)[0]!);
    if (method === 'POST' && url.includes('/stop')) return new Response(null, { status: 204 });
    if (method === 'DELETE') {
      if (options.missing?.includes(id)) return new Response(null, { status: 404 });
      if (options.failRemove?.includes(id)) return new Response(null, { status: 500 });
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  const ids = (method: string, suffix?: string): string[] =>
    calls
      .filter((call) => call.method === method && (suffix === undefined || call.url.includes(suffix)))
      .map((call) => decodeURIComponent(call.url.split('/containers/')[1]!.split(/[/?]/)[0]!));
  return { fetchMock, calls, removed: () => ids('DELETE'), stopped: () => ids('POST', '/stop') };
}

function buildAdapter() {
  const agentRepo = {
    updateAgent: vi.fn().mockResolvedValue(undefined),
    getAgent: vi.fn().mockResolvedValue(null),
  };
  const manager = new DockerAgentManager(CONFIG, agentRepo as never);
  return { adapter: new DockerRuntimeAdapter(manager, agentRepo as never), agentRepo };
}

describe('DockerRuntimeAdapter.removeAgentRuntimes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes the canonical, candidate and held containers of the agent and none of another agent', async () => {
    const docker = fakeDocker([
      container('c-canonical', `herobids-agent-${AGENT_ID}`, AGENT_ID),
      container('c-candidate', `herobids-agent-${AGENT_ID}-abcdef12`, AGENT_ID),
      container('c-held', `herobids-agent-${AGENT_ID}-held`, AGENT_ID, 'exited'),
      container('c-other', `herobids-agent-${OTHER_AGENT_ID}`, OTHER_AGENT_ID),
      container('c-other-candidate', `herobids-agent-${OTHER_AGENT_ID}-abcdef12`, OTHER_AGENT_ID),
    ]);
    vi.stubGlobal('fetch', docker.fetchMock);

    const result = await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 3 } });
    expect(docker.removed().sort()).toEqual(['c-candidate', 'c-canonical', 'c-held']);
  });

  it('force-removes each container, stopping first only those that are live', async () => {
    const docker = fakeDocker([
      container('c-live', `herobids-agent-${AGENT_ID}`, AGENT_ID, 'running'),
      container('c-exited', `herobids-agent-${AGENT_ID}-abcdef12`, AGENT_ID, 'exited'),
    ]);
    vi.stubGlobal('fetch', docker.fetchMock);

    await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(docker.stopped()).toEqual(['c-live']);
    expect(docker.calls.filter((call) => call.method === 'DELETE').every((call) => call.url.includes('force=true'))).toBe(true);
    expect(docker.removed().sort()).toEqual(['c-exited', 'c-live']);
  });

  it('scopes the listing to the agent and the agent role by label', async () => {
    const docker = fakeDocker([]);
    vi.stubGlobal('fetch', docker.fetchMock);

    await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    const list = docker.calls.find((call) => call.url.includes('/containers/json'))!;
    const filters = JSON.parse(decodeURIComponent(new URL(list.url).searchParams.get('filters')!)) as { label: string[] };
    expect(filters.label).toEqual(['herobids.role=agent', `herobids.agentId=${AGENT_ID}`]);
    expect(list.url).toContain('all=true');
  });

  it('does not touch the agent row, which no longer exists', async () => {
    const docker = fakeDocker([container('c-canonical', `herobids-agent-${AGENT_ID}`, AGENT_ID)]);
    vi.stubGlobal('fetch', docker.fetchMock);
    const { adapter, agentRepo } = buildAdapter();

    await adapter.removeAgentRuntimes(AGENT_ID);

    expect(agentRepo.updateAgent).not.toHaveBeenCalled();
    expect(agentRepo.getAgent).not.toHaveBeenCalled();
  });

  it('counts a container that is already gone (404) as removed', async () => {
    const docker = fakeDocker([container('c-gone', `herobids-agent-${AGENT_ID}`, AGENT_ID)], { missing: ['c-gone'] });
    vi.stubGlobal('fetch', docker.fetchMock);

    const result = await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(result.ok).toBe(true);
  });

  it('keeps removing the other containers when one removal fails, and reports the failure', async () => {
    const docker = fakeDocker(
      [
        container('c-stuck', `herobids-agent-${AGENT_ID}`, AGENT_ID),
        container('c-candidate', `herobids-agent-${AGENT_ID}-abcdef12`, AGENT_ID),
      ],
      { failRemove: ['c-stuck'] },
    );
    vi.stubGlobal('fetch', docker.fetchMock);

    const result = await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(docker.removed().sort()).toEqual(['c-candidate', 'c-stuck']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_FAILED);
    expect(result.error.context).toMatchObject({ agentId: AGENT_ID, failedRuntimeIds: ['c-stuck'], removed: 1 });
  });

  it('reports a failed listing without removing anything', async () => {
    const docker = fakeDocker([container('c-canonical', `herobids-agent-${AGENT_ID}`, AGENT_ID)], { failList: true });
    vi.stubGlobal('fetch', docker.fetchMock);

    const result = await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LIST_FAILED);
    expect(docker.removed()).toEqual([]);
  });

  it('succeeds with nothing removed when the agent has no containers', async () => {
    const docker = fakeDocker([container('c-other', `herobids-agent-${OTHER_AGENT_ID}`, OTHER_AGENT_ID)]);
    vi.stubGlobal('fetch', docker.fetchMock);

    const result = await buildAdapter().adapter.removeAgentRuntimes(AGENT_ID);

    expect(result).toEqual({ ok: true, data: { removed: 0 } });
    expect(docker.removed()).toEqual([]);
  });
});
