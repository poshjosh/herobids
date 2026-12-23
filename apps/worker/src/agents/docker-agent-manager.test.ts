import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CandidateIdentityUnknownError, DockerAgentManager } from './docker-agent-manager.js';
import { DockerRuntimeAdapter } from './docker-runtime-adapter.js';
import { selectBrowserProfile, toForwardedBrowserProfile } from '@herobids/domain';
import type { BrowserProfilesYaml } from '@herobids/domain';
import { BROWSER_PROFILES } from './browser-profiles.fixture.js';

// Records every log call so the putArchive tests can assert what reaches the log sink.
const logOutput = vi.hoisted(() => ({ lines: [] as string[], warns: [] as string[], errors: [] as string[] }));
vi.mock('../logger.js', () => {
  const write = (...args: unknown[]) => {
    logOutput.lines.push(JSON.stringify(args));
  };
  const warn = (...args: unknown[]) => {
    logOutput.warns.push(JSON.stringify(args));
    write(...args);
  };
  const error = (...args: unknown[]) => {
    logOutput.errors.push(JSON.stringify(args));
    write(...args);
  };
  const logger = { debug: write, info: write, warn, error, child: () => logger };
  return { createLogger: () => logger };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAgentRepo() {
  return {
    updateAgent: vi.fn().mockResolvedValue(undefined),
    updateSession: vi.fn().mockResolvedValue(undefined),
    retireActiveSessionsWithStatus: vi.fn().mockResolvedValue(undefined),
    listActiveAgents: vi.fn().mockResolvedValue([]),
    getSessionsByStatuses: vi.fn().mockResolvedValue([]),
    getCurrentSession: vi.fn().mockResolvedValue(null),
    getAgent: vi.fn().mockResolvedValue(null),
    listNonTerminalAgentUpdates: vi.fn().mockResolvedValue([]),
  };
}

const BASE_CONFIG = {
  dockerHost: 'http://docker-proxy:2375',
  dockerNetwork: 'herobids_default',
  agentImage: 'herobids-agent:latest',
  redisUrl: 'redis://localhost:6379',
  databaseUrl: 'postgresql://test:test@localhost:5432/test',
  agentRuntimeConfigJson: '{}',
};

const SPEC = {
  agentId: 'agent-001',
  sessionId: 'sess-001',
  agentConfig: { goal: 'test' },
  toolPolicy: {},
};

/** Produce a fetch mock that handles the three Docker API calls start() issues. */
function makeFetchForStart(containerId = 'container-abc') {
  return vi.fn().mockImplementation((url: string, _init: RequestInit) => {
    // GET /containers/<name>/json — 404 so no stopped-container removal needed
    if (url.includes('/json') && !url.includes('events') && typeof url === 'string') {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    // POST /containers/create
    if (url.includes('/create')) {
      return Promise.resolve(
        new Response(JSON.stringify({ Id: containerId }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    // POST /containers/<id>/start
    if (url.includes(`/${containerId}/start`)) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
}

// ---------------------------------------------------------------------------
// Bug #19 — DockerAgentManager: TCP URL normalization
//
// DOCKER_HOST=tcp://docker-proxy:2375 was converted to http://tcp://docker-proxy:2375
// by the original startsWith('http') guard, causing DNS lookup for hostname "tcp".
// ---------------------------------------------------------------------------
describe('DockerAgentManager — TCP URL normalization (bug #19)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('stops an existing running container before create', async () => {
    const containerId = 'container-abc';
    const fetchMock = vi.fn().mockImplementation((url: string, _init: RequestInit) => {
      if (url.includes('/json') && !url.includes('events')) {
        return Promise.resolve(new Response(JSON.stringify({ State: { Running: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (url.includes('/stop')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.includes('/containers/') && !url.includes('/json') && !url.includes('/create') && !url.includes('/start') && !url.includes('/stop')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.includes('/create')) {
        return Promise.resolve(
          new Response(JSON.stringify({ Id: containerId }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes(`/${containerId}/start`)) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'tcp://docker-proxy:2375' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const urls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    const stopIndex = urls.findIndex((u) => u.includes('/stop'));
    const deleteIndex = urls.findIndex((u) => u.includes('/containers/') && !u.includes('/json') && !u.includes('/create') && !u.includes('/start') && !u.includes('/stop'));
    const createIndex = urls.findIndex((u) => u.includes('/create'));

    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(stopIndex).toBeLessThan(deleteIndex);
    expect(deleteIndex).toBeLessThan(createIndex);
  });

  it('converts tcp:// scheme to http://', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'tcp://docker-proxy:2375' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const calledUrls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    for (const url of calledUrls) {
      expect(url).toMatch(/^http:\/\/docker-proxy:2375/);
      expect(url).not.toMatch(/^http:\/\/tcp:/);
    }
  });

  it('does not double-prefix an http:// host', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'http://docker-proxy:2375' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const calledUrls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    for (const url of calledUrls) {
      expect(url).toMatch(/^http:\/\/docker-proxy:2375/);
    }
  });

  it('prefixes http:// to a bare host:port', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'docker-proxy:2375' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const calledUrls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    for (const url of calledUrls) {
      expect(url).toMatch(/^http:\/\/docker-proxy:2375/);
    }
  });

  it('preserves https:// scheme unchanged', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'https://docker-tls-proxy:2376' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const calledUrls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    for (const url of calledUrls) {
      expect(url).toMatch(/^https:\/\/docker-tls-proxy:2376/);
    }
  });

  it('tcp:// URL does NOT produce the broken http://tcp://... form', async () => {
    // This is the exact broken URL that caused getaddrinfo ENOTFOUND tcp.
    // We verify the manager never constructs it.
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, dockerHost: 'tcp://docker-proxy:2375' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const calledUrls = fetchMock.mock.calls.map((c: unknown[]) => c[0] as string);
    for (const url of calledUrls) {
      expect(url).not.toContain('http://tcp://');
    }
  });
});

describe('DockerAgentManager — stop failure recovery', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reverts the agent status when Docker stop throws', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('socket closed'));
    vi.stubGlobal('fetch', fetchMock);

    const agentRepo = makeAgentRepo();
    const manager = new DockerAgentManager(BASE_CONFIG, agentRepo as any);

    await expect(manager.stop('agent-001')).rejects.toThrow('socket closed');

    expect(agentRepo.updateAgent).toHaveBeenNthCalledWith(1, 'agent-001', { status: 'stopped' });
    expect(agentRepo.updateAgent).toHaveBeenNthCalledWith(2, 'agent-001', { status: 'crashed' });
  });

  it('preserves crashed status when agent is already crashed', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'crashed' });

    const manager = new DockerAgentManager(BASE_CONFIG, agentRepo as any);
    await manager.stop('agent-001');

    expect(agentRepo.updateAgent).not.toHaveBeenCalledWith('agent-001', { status: 'stopped' });
  });
});

describe('DockerAgentManager — sandbox capabilities (bug #10)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('grants only NET_ADMIN to agent containers (egress rules, no namespace)', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    await manager.start(SPEC);

    const createCall = fetchMock.mock.calls.find((call: unknown[]) =>
      typeof call[0] === 'string' && (call[0] as string).includes('/create'),
    );
    expect(createCall).toBeDefined();

    const init = createCall?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as {
      HostConfig?: { CapAdd?: string[] };
    };

    expect(body.HostConfig?.CapAdd).toEqual(['NET_ADMIN']);
  });
});

// ---------------------------------------------------------------------------
// Bug #22 — LLM vars forwarded to agent container
//
// LLM_PROVIDER (from config) and LLM_API_KEY_* (from process.env) were absent
// from the container env, causing the agent to start with no LLM credentials.
// ---------------------------------------------------------------------------
describe('DockerAgentManager — LLM env forwarding (bug #22)', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    // Snapshot vars we will mutate
    for (const key of ['LLM_API_KEY', 'LLM_API_KEY_OPENROUTER', 'LLM_API_KEY_ANTHROPIC', 'LLM_API_KEY_OPENAI']) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  function getContainerEnv(fetchMock: ReturnType<typeof vi.fn>): string[] {
    // The POST /containers/create call carries the body with Env array
    const createCall = fetchMock.mock.calls.find((c: unknown[]) =>
      typeof c[0] === 'string' && (c[0] as string).includes('/create'),
    );
    if (!createCall) return [];
    const init = createCall[1] as RequestInit;
    const body = JSON.parse(init.body as string) as { Env: string[] };
    return body.Env;
  }

  it('includes LLM_PROVIDER in container env when configured', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmProvider: 'openrouter' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_PROVIDER=openrouter');
  });

  it('omits LLM_PROVIDER from container env when not configured', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      BASE_CONFIG, // no llmProvider
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env.some((e: string) => e.startsWith('LLM_PROVIDER='))).toBe(false);
  });

  it('forwards LLM_API_KEY_OPENROUTER from process.env', async () => {
    process.env['LLM_API_KEY_OPENROUTER'] = 'sk-or-test-key';
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmProvider: 'openrouter' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_API_KEY_OPENROUTER=sk-or-test-key');
  });

  it('forwards LLM_API_KEY_ANTHROPIC from process.env', async () => {
    process.env['LLM_API_KEY_ANTHROPIC'] = 'sk-ant-test-key';
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmProvider: 'anthropic' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_API_KEY_ANTHROPIC=sk-ant-test-key');
  });

  it('forwards LLM_API_KEY_OPENAI from process.env', async () => {
    process.env['LLM_API_KEY_OPENAI'] = 'sk-openai-test-key';
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_API_KEY_OPENAI=sk-openai-test-key');
  });

  it('forwards generic LLM_API_KEY from process.env', async () => {
    process.env['LLM_API_KEY'] = 'sk-generic-key';
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_API_KEY=sk-generic-key');
  });

  it('omits API key env vars when not present in process.env', async () => {
    // All API key env vars were deleted in beforeEach
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env.some((e: string) => e.startsWith('LLM_API_KEY'))).toBe(false);
  });

  it('includes LLM_MODEL in container env when configured', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmModel: 'claude-sonnet-4-5', llmProvider: 'openrouter' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_MODEL=claude-sonnet-4-5');
    // Model name starting with 'claude' must NOT cause provider to change — provider
    // comes from config, not from model inference (the removed bug #22 behaviour).
    expect(env).toContain('LLM_PROVIDER=openrouter');
  });

  it('includes LLM_BASE_URL in container env when configured', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmBaseUrl: 'https://openrouter.ai/api/v1', llmProvider: 'openrouter' },
      makeAgentRepo() as any,
    );
    await manager.start(SPEC);

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_BASE_URL=https://openrouter.ai/api/v1');
  });

  it('scales LLM_TIMEOUT_MS to the largest output limit and sends the configured timeout as LLM_BASE_TIMEOUT_MS', async () => {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, llmTimeoutMs: 60_000, llmTimeoutMsPerOutputToken: 6, llmMaxCallTimeoutMs: 600_000 },
      makeAgentRepo() as any,
    );
    await manager.start({
      ...SPEC,
      agentConfig: { goal: 'test', resolvedRuntimePolicy: { judgeMaxTokens: 49_152, scoutMaxTokens: 24_576 } },
    });

    const env = getContainerEnv(fetchMock);
    expect(env).toContain('LLM_TIMEOUT_MS=294912');
    expect(env).toContain('LLM_BASE_TIMEOUT_MS=60000');
  });
});

describe('DockerAgentManager — browser identity forwarding', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  async function startAndReadEnv(config: typeof BASE_CONFIG & { browserProfiles?: BrowserProfilesYaml }, agentId: string): Promise<string[]> {
    const fetchMock = makeFetchForStart();
    vi.stubGlobal('fetch', fetchMock);
    const manager = new DockerAgentManager(config, makeAgentRepo() as any);
    await manager.start({ ...SPEC, agentId });
    const createCall = fetchMock.mock.calls.find((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('/create'));
    return (JSON.parse((createCall![1] as RequestInit).body as string) as { Env: string[] }).Env;
  }

  function readBrowserProfileJson(env: string[]): string | undefined {
    return env.find((entry) => entry.startsWith('BROWSER_PROFILE_JSON='))?.slice('BROWSER_PROFILE_JSON='.length);
  }

  // The golden assignments for these ids differ under the fixture (two profiles appear), so a
  // manager that sent one fixed profile to every agent would fail.
  const AGENT_IDS = ['agent-001', 'agent-002', 'agent-003', 'agent-004'];

  it('sets BROWSER_PROFILE_JSON to the forwarded profile selected for each agent', async () => {
    const seenProfileIds = new Set<string>();
    for (const agentId of AGENT_IDS) {
      const env = await startAndReadEnv({ ...BASE_CONFIG, browserProfiles: BROWSER_PROFILES }, agentId);

      const forwarded = JSON.parse(readBrowserProfileJson(env)!) as { id: string };
      expect(forwarded).toEqual(toForwardedBrowserProfile(selectBrowserProfile(BROWSER_PROFILES.profiles, agentId)));
      seenProfileIds.add(forwarded.id);
    }
    expect(seenProfileIds.size).toBeGreaterThanOrEqual(2);
  });

  it('omits BROWSER_PROFILE_JSON when no browser profiles are configured', async () => {
    const env = await startAndReadEnv(BASE_CONFIG, 'agent-001');
    expect(env.some((entry) => entry.startsWith('BROWSER_PROFILE_JSON='))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Reconcile — orphan container detection
//
// A container may be running while the agents table has no matching active row.
// This happens when the DB is truncated/re-seeded while containers keep running,
// or when a container is launched outside the API provisioning flow.
// The reconcile loop should stop such orphan containers and log a warning.
// ---------------------------------------------------------------------------
describe('DockerAgentManager — reconcile orphan detection', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function makeReconcileFetch(options: {
    runningAgentIds: string[];
    stopStatus?: number;
  }) {
    const { runningAgentIds, stopStatus = 204 } = options;
    return vi.fn().mockImplementation((url: string, _init: RequestInit) => {
      if (url.includes('/containers/json')) {
        const containers = runningAgentIds.map((id) => ({
          Names: [`/herobids-agent-${id}`],
          State: 'running',
          Labels: { 'herobids.role': 'agent', 'herobids.agentId': id },
        }));
        return Promise.resolve(new Response(JSON.stringify(containers), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (url.includes('/stop')) {
        return Promise.resolve(new Response(null, { status: stopStatus }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  }

  it('stops a container running with no active agent row in DB', async () => {
    const agentRepo = makeAgentRepo(); // listActiveAgents returns [] — no known active agents
    const fetchMock = makeReconcileFetch({ runningAgentIds: ['orphan-001'] });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);
    await manager.reconcile();

    const stopCall = fetchMock.mock.calls.find((c: unknown[]) =>
      typeof c[0] === 'string' && (c[0] as string).includes('/stop'),
    );
    expect(stopCall).toBeDefined();
    expect(stopCall![0] as string).toContain('herobids-agent-orphan-001');
  });

  it('does not stop a container that has a matching active agent row', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.listActiveAgents as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'agent-001', status: 'active' }]);
    const fetchMock = makeReconcileFetch({ runningAgentIds: ['agent-001'] });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);
    await manager.reconcile();

    const stopCall = fetchMock.mock.calls.find((c: unknown[]) =>
      typeof c[0] === 'string' && (c[0] as string).includes('/stop'),
    );
    expect(stopCall).toBeUndefined();
  });

  it('does not stop a container whose runtime session is still starting', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getSessionsByStatuses as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'sess-1', agentId: 'agent-starting', status: 'starting' },
    ]);
    const fetchMock = makeReconcileFetch({ runningAgentIds: ['agent-starting'] });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);
    await manager.reconcile();

    const stopCall = fetchMock.mock.calls.find((c: unknown[]) =>
      typeof c[0] === 'string' && (c[0] as string).includes('/stop'),
    );
    expect(stopCall).toBeUndefined();
  });

  it('stops only orphan containers when some have active rows and some do not', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.listActiveAgents as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'agent-known', status: 'active' }]);
    const fetchMock = makeReconcileFetch({ runningAgentIds: ['agent-known', 'agent-orphan'] });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);
    await manager.reconcile();

    const stopCalls = fetchMock.mock.calls.filter((c: unknown[]) =>
      typeof c[0] === 'string' && (c[0] as string).includes('/stop'),
    );
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]![0] as string).toContain('agent-orphan');
  });

  it('continues reconciliation when stopping an orphan fails', async () => {
    const agentRepo = makeAgentRepo();
    const fetchMock = makeReconcileFetch({ runningAgentIds: ['orphan-fail'], stopStatus: 500 });
    vi.stubGlobal('fetch', fetchMock);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);
    // Should not throw even if the Docker stop call fails
    await expect(manager.reconcile()).resolves.not.toThrow();
  });
});

describe('DockerAgentManager — reconcile stopped containers', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function makeStateFetch(containers: Array<{ name: string; state: string; agentId: string }>) {
    return vi.fn().mockImplementation((url: string, _init: RequestInit) => {
      if (url.includes('/containers/json')) {
        const body = containers.map((c) => ({
          Names: [`/${c.name}`],
          State: c.state,
          Labels: { 'herobids.role': 'agent', 'herobids.agentId': c.agentId },
        }));
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
  }

  function deleteCalls(fetchMock: ReturnType<typeof vi.fn>): string[] {
    return fetchMock.mock.calls
      .filter((c: unknown[]) => (c[1] as RequestInit | undefined)?.method === 'DELETE')
      .map((c: unknown[]) => c[0] as string);
  }

  it('deletes an exited canonical container when no update is in flight', async () => {
    const agentRepo = makeAgentRepo();
    const fetchMock = makeStateFetch([{ name: 'herobids-agent-a1', state: 'exited', agentId: 'a1' }]);
    vi.stubGlobal('fetch', fetchMock);
    await new DockerAgentManager(BASE_CONFIG as any, agentRepo as any).reconcile();
    expect(deleteCalls(fetchMock)).toEqual([expect.stringContaining('/containers/herobids-agent-a1')]);
  });

  it('keeps a paused (frozen update source) canonical container', async () => {
    const agentRepo = makeAgentRepo();
    const fetchMock = makeStateFetch([{ name: 'herobids-agent-a1', state: 'paused', agentId: 'a1' }]);
    vi.stubGlobal('fetch', fetchMock);
    await new DockerAgentManager(BASE_CONFIG as any, agentRepo as any).reconcile();
    expect(deleteCalls(fetchMock)).toEqual([]);
  });

  it('keeps an exited canonical container while its agent has an update in flight', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.listNonTerminalAgentUpdates as ReturnType<typeof vi.fn>).mockResolvedValue([{ agentId: 'a1', state: 'transferring' }]);
    const fetchMock = makeStateFetch([{ name: 'herobids-agent-a1', state: 'exited', agentId: 'a1' }]);
    vi.stubGlobal('fetch', fetchMock);
    await new DockerAgentManager(BASE_CONFIG as any, agentRepo as any).reconcile();
    expect(deleteCalls(fetchMock)).toEqual([]);
  });

  it('keeps exited non-canonical (candidate or retired) and created containers', async () => {
    const agentRepo = makeAgentRepo();
    const fetchMock = makeStateFetch([
      { name: 'herobids-agent-a1-cand1', state: 'exited', agentId: 'a1' },
      { name: 'herobids-agent-a1', state: 'created', agentId: 'a1' },
    ]);
    vi.stubGlobal('fetch', fetchMock);
    await new DockerAgentManager(BASE_CONFIG as any, agentRepo as any).reconcile();
    expect(deleteCalls(fetchMock)).toEqual([]);
  });
});

describe('DockerAgentManager — session-aware container death', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('ignores stale container exits from a superseded session', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'active' });
    (agentRepo.getCurrentSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'sess-new', agentId: 'agent-001', status: 'running' });

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-old');

    expect(agentRepo.updateSession).not.toHaveBeenCalled();
    expect(agentRepo.updateAgent).not.toHaveBeenCalled();
  });

  it('crashes only the current session when its container dies', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'active' });
    (agentRepo.getCurrentSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'sess-001', agentId: 'agent-001', status: 'running' });

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-001');

    expect(agentRepo.retireActiveSessionsWithStatus).toHaveBeenCalledWith('agent-001', 'crashed', expect.any(Date));
    expect(agentRepo.updateAgent).toHaveBeenCalledWith('agent-001', { status: 'crashed' });
  });

  it('skips duplicate crash handling after a crashed runtime already retired its session', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'crashed' });
    (agentRepo.getCurrentSession as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-001');

    expect(agentRepo.retireActiveSessionsWithStatus).not.toHaveBeenCalled();
    expect(agentRepo.updateAgent).not.toHaveBeenCalled();
  });

  it('preserves stopped status when Docker die arrives after a graceful session_ended (ordering regression)', async () => {
    // Regression guard for the mismatch bug: the agent runtime sends session_ended (status='stopped')
    // before its container exits. Docker then fires a die event. The die handler must not
    // reclassify the graceful stop as a crash.
    //
    // After session_ended: agent.status = 'stopped', getCurrentSession = null (terminal session).
    // Die event must be a no-op — crash handling is skipped, status stays 'stopped'.
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'stopped' });
    (agentRepo.getCurrentSession as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const manager = new DockerAgentManager(BASE_CONFIG as any, agentRepo as any);

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-001');

    // Neither crash retirement nor agent status update should run
    expect(agentRepo.retireActiveSessionsWithStatus).not.toHaveBeenCalled();
    expect(agentRepo.updateAgent).not.toHaveBeenCalled();
  });
});

describe('DockerAgentManager — onAgentCrashed callback', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('calls onAgentCrashed with the correct agentId after a runtime crash', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'active' });
    (agentRepo.getCurrentSession as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'sess-001', agentId: 'agent-001', status: 'running' });

    const onAgentCrashed = vi.fn().mockResolvedValue(undefined);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, onAgentCrashed },
      agentRepo as any,
    );

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-001');

    expect(agentRepo.retireActiveSessionsWithStatus).toHaveBeenCalledWith('agent-001', 'crashed', expect.any(Date));
    expect(agentRepo.updateAgent).toHaveBeenCalledWith('agent-001', { status: 'crashed' });
    expect(onAgentCrashed).toHaveBeenCalledWith('agent-001', 'sess-001');
  });

  it('does not call onAgentCrashed when agent was already stopped (voluntary exit)', async () => {
    const agentRepo = makeAgentRepo();
    (agentRepo.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'agent-001', status: 'stopped' });

    const onAgentCrashed = vi.fn().mockResolvedValue(undefined);

    const manager = new DockerAgentManager(
      { ...BASE_CONFIG, onAgentCrashed },
      agentRepo as any,
    );

    await manager.onContainerDie('agent-001', 'docker_event', 'sess-001');

    expect(onAgentCrashed).not.toHaveBeenCalled();
    expect(agentRepo.retireActiveSessionsWithStatus).not.toHaveBeenCalled();
    expect(agentRepo.updateAgent).not.toHaveBeenCalled();
  });
});

describe('DockerAgentManager — image digest lookup failure', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const containerId = 'container-abc';

  function makeFetchWithImageInspect(imageInspect: () => Promise<Response>) {
    return vi.fn().mockImplementation((url: string, _init: RequestInit) => {
      if (url.includes('/images/')) return imageInspect();
      if (url.includes('/create')) {
        return Promise.resolve(new Response(JSON.stringify({ Id: containerId }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (url.includes(`/${containerId}/start`)) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  }

  it('resolves start() with imageDigest null when the image inspect returns 500', async () => {
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.resolve(new Response('boom', { status: 500 })),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC);

    expect(result.containerId).toBe(containerId);
    expect(result.imageDigest).toBeNull();
  });

  it('resolves start() with imageDigest null when the image inspect throws', async () => {
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.reject(new Error('socket hang up')),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC);

    expect(result.containerId).toBe(containerId);
    expect(result.imageDigest).toBeNull();
  });

  it('returns the local image ID from the image inspect as imageDigest', async () => {
    const imageId = `sha256:${'a'.repeat(64)}`;
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.resolve(new Response(JSON.stringify({ Id: imageId }), { status: 200 })),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC);

    expect(result.imageDigest).toBe(imageId);
  });

  it('resolves imageDigest null when the image inspect Id lacks the sha256 prefix', async () => {
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.resolve(new Response(JSON.stringify({ Id: 'a'.repeat(64) }), { status: 200 })),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC);

    expect(result.imageDigest).toBeNull();
  });

  it('returns the created container name and the configured image as imageRef', async () => {
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.resolve(new Response(JSON.stringify({ Id: `sha256:${'b'.repeat(64)}` }), { status: 200 })),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC);

    expect(result).toMatchObject({
      containerId,
      name: `herobids-agent-${SPEC.agentId}`,
      imageRef: BASE_CONFIG.agentImage,
    });
  });

  it('returns the override image as imageRef when one is supplied', async () => {
    vi.stubGlobal('fetch', makeFetchWithImageInspect(() =>
      Promise.resolve(new Response(JSON.stringify({ Id: `sha256:${'c'.repeat(64)}` }), { status: 200 })),
    ));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);
    const result = await manager.start(SPEC, { image: 'herobids-agent:1.2.3' });

    expect(result.imageRef).toBe('herobids-agent:1.2.3');
  });
});

describe('DockerAgentManager — start failure after create', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('removes the created container and rethrows when start fails after create', async () => {
    const containerId = 'orphan-container-id';
    const calls: Array<{ method: string; url: string }> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url });
      if (url.includes('/containers/create')) {
        return new Response(JSON.stringify({ Id: containerId }), { status: 201 });
      }
      if (url.includes(`/${containerId}/start`)) {
        return new Response('no such runtime', { status: 500 });
      }
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    }));

    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    await expect(manager.start(SPEC)).rejects.toThrow(/start failed: 500/);
    expect(calls).toContainEqual({ method: 'DELETE', url: expect.stringContaining(`/containers/${containerId}?force=true`) });
  });
});

describe('DockerAgentManager — update candidate', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const containerId = 'candidate-container-id';
  const imageId = `sha256:${'d'.repeat(64)}`;
  const candidateName = 'herobids-agent-agent-001-upd1234';

  function bytesStream(chunks: Uint8Array[], failAfter = false): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (failAfter) controller.error(new Error('source archive stream reset'));
        else controller.close();
      },
    });
  }

  async function drain(body: ReadableStream<Uint8Array>): Promise<number> {
    const reader = body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
    }
  }

  function makeCandidateFetch(opts: {
    sourceChunks: Uint8Array[];
    sourceFails?: boolean;
    putFails?: boolean;
    imageInspectRefused?: boolean;
    containerInspectRefused?: boolean;
    containerInspectThrows?: boolean;
    containerImage?: string;
    discardStatus?: number;
  }) {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, body: init.body });
      if (url.includes('/images/')) {
        if (opts.imageInspectRefused) return new Response('forbidden', { status: 403 });
        return new Response(JSON.stringify({ Id: imageId }), { status: 200 });
      }
      if (url.includes(`/containers/${containerId}/json`)) {
        if (opts.containerInspectThrows) throw new Error('socket hang up');
        if (opts.containerInspectRefused) return new Response('forbidden', { status: 403 });
        return new Response(JSON.stringify({ Image: opts.containerImage ?? imageId }), { status: 200 });
      }
      if (url.includes('/containers/create')) {
        return new Response(JSON.stringify({ Id: containerId }), { status: 201 });
      }
      if (url.includes(`/${containerId}/start`)) {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/archive') && method === 'GET') {
        return new Response(bytesStream(opts.sourceChunks, opts.sourceFails), { status: 200 });
      }
      if (url.includes('/archive') && method === 'PUT') {
        if (opts.putFails) throw new Error('socket closed');
        const total = await drain(init.body as ReadableStream<Uint8Array>);
        calls.push({ method: 'PUT_DRAINED', url, body: total });
        return new Response(null, { status: 200 });
      }
      if (method === 'DELETE' && opts.discardStatus) return new Response('daemon detail that must not be logged', { status: opts.discardStatus });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return calls;
  }

  it('creates the candidate under a non-canonical name in standby with the image digest label', async () => {
    const calls = makeCandidateFetch({ sourceChunks: [] });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const result = await manager.startCandidate(SPEC, 'upd1234');

    expect(result.name).toBe(candidateName);
    expect(result.name).not.toBe(`herobids-agent-${SPEC.agentId}`);
    expect(result.imageDigest).toBe(imageId);

    const create = calls.find((c) => c.url.includes('/containers/create'));
    expect(create?.url).toContain(`name=${candidateName}`);
    const body = JSON.parse(create?.body as string) as { Labels: Record<string, string>; Env: string[] };
    expect(body.Labels['herobids.imageDigest']).toBe(imageId);
    // The candidate is paused by the update, not gated: no runtime mode env is injected.
    expect(body.Env.some((entry) => entry.startsWith('AGENT_RUNTIME_MODE='))).toBe(false);
  });

  it('records the created container image ID as the digest when the pre-create image inspect is refused', async () => {
    const containerImage = `sha256:${'f'.repeat(64)}`;
    const calls = makeCandidateFetch({ sourceChunks: [], imageInspectRefused: true, containerImage });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const result = await manager.startCandidate(SPEC, 'upd1234');

    expect(result.name).toBe(candidateName);
    expect(result.imageDigest).toBe(containerImage);
    expect(result.imageRef).toBe(BASE_CONFIG.agentImage);
    expect(calls.some((c) => c.method === 'GET' && c.url.includes(`/containers/${containerId}/json`))).toBe(true);
    const create = calls.find((c) => c.url.includes('/containers/create'));
    const body = JSON.parse(create?.body as string) as { Labels: Record<string, string> };
    // The label is written at create, before the container exists to read, so it stays unset on this path.
    expect(body.Labels['herobids.imageDigest']).toBeUndefined();
  });

  it('discards the candidate and fails closed when the container read throws, even with a pre-create digest', async () => {
    logOutput.warns.length = 0;
    const calls = makeCandidateFetch({ sourceChunks: [], containerInspectThrows: true });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const failure = await manager.startCandidate(SPEC, 'upd1234').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(CandidateIdentityUnknownError);
    expect((failure as Error).message).toMatch(/candidate image identity unknown; candidate discarded/);
    expect(calls).toContainEqual({ method: 'DELETE', url: expect.stringContaining(`/containers/${containerId}?force=true`) });
    expect(logOutput.warns.some((line) => line.includes('Update candidate container image ID unavailable'))).toBe(true);
  });

  it('discards the candidate and fails closed when the pre-create digest and the container read are both unavailable', async () => {
    logOutput.warns.length = 0;
    const calls = makeCandidateFetch({ sourceChunks: [], imageInspectRefused: true, containerInspectRefused: true });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const failure = await manager.startCandidate(SPEC, 'upd1234').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(CandidateIdentityUnknownError);
    expect((failure as Error).message).toMatch(/candidate image identity unknown; candidate discarded/);
    expect(calls.some((c) => c.url.includes('/containers/create'))).toBe(true);
    expect(calls).toContainEqual({ method: 'DELETE', url: expect.stringContaining(`/containers/${containerId}?force=true`) });
    expect(logOutput.warns.some((line) => line.includes('Update candidate container image ID unavailable'))).toBe(true);
  });

  it('logs an error with the container ID and HTTP status, not the body, when the discard fails after an identity failure', async () => {
    logOutput.errors.length = 0;
    makeCandidateFetch({ sourceChunks: [], containerInspectThrows: true, discardStatus: 500 });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const failure = await manager.startCandidate(SPEC, 'upd1234').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(CandidateIdentityUnknownError);
    expect(logOutput.errors).toHaveLength(1);
    const [fields] = JSON.parse(logOutput.errors[0]!) as [Record<string, unknown>, string];
    expect(fields).toEqual({ containerId, status: 500 });
    expect(logOutput.errors[0]).not.toContain('daemon detail that must not be logged');
  });

  it('records the created container image ID over the pre-create digest when both are available', async () => {
    const containerImage = `sha256:${'e'.repeat(64)}`;
    makeCandidateFetch({ sourceChunks: [], containerImage });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const result = await manager.startCandidate(SPEC, 'upd1234');

    expect(imageId).not.toBe(containerImage);
    expect(result.imageDigest).toBe(containerImage);
  });

  it('streams the source archive into the candidate and reports the byte count', async () => {
    const calls = makeCandidateFetch({
      sourceChunks: [new Uint8Array(4096), new Uint8Array(2048)],
    });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    const result = await manager.transferWorkspace('herobids-agent-agent-001', candidateName);

    expect(result).toEqual({ bytes: 6144 });
    const put = calls.find((c) => c.method === 'PUT_DRAINED');
    expect(put?.body).toBe(6144);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('returns an error and force-removes the candidate when the source stream fails mid-copy', async () => {
    const calls = makeCandidateFetch({
      sourceChunks: [new Uint8Array(1024)],
      sourceFails: true,
    });
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    await expect(manager.transferWorkspace('herobids-agent-agent-001', candidateName))
      .rejects.toThrow(/Workspace transfer failed/);

    const del = calls.find((c) => c.method === 'DELETE');
    expect(del?.url).toContain(`/containers/${candidateName}?force=true`);
  });
});

describe('DockerAgentManager — putArchive log redaction (M2)', () => {
  const SECRET_BODY = 'SECRET-WORKSPACE-CONTENT';
  const PRIVATE_PATH = '/home/agent/private-marker-dir';

  beforeEach(() => {
    logOutput.lines.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('logs only status, byte count and container name when Docker rejects the archive', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`${SECRET_BODY} at ${PRIVATE_PATH}`, { status: 500 })));
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    await expect(manager.putArchive(SPEC.agentId, PRIVATE_PATH, Buffer.from('tar-bytes')))
      .rejects.toThrow('Docker putArchive failed for herobids-agent-agent-001: HTTP 500');

    const logged = logOutput.lines.join('\n');
    expect(logged).toContain('putArchive failed');
    expect(logged).toContain('"status":500');
    expect(logged).toContain('"bytes":9');
    expect(logged).toContain('herobids-agent-agent-001');
    expect(logged).not.toContain(SECRET_BODY);
    expect(logged).not.toContain('private-marker');
    expect(logged).not.toContain('path=');
  });

  it('does not log the request URL or its path query when the network call fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => {
      throw new TypeError(`fetch failed for ${url}`);
    }));
    const manager = new DockerAgentManager(BASE_CONFIG, makeAgentRepo() as any);

    await expect(manager.putArchive(SPEC.agentId, PRIVATE_PATH, Buffer.from('tar-bytes')))
      .rejects.toThrow('Docker putArchive network error for herobids-agent-agent-001');

    const logged = logOutput.lines.join('\n');
    expect(logged).toContain('putArchive network error');
    expect(logged).not.toContain('private-marker');
    expect(logged).not.toContain('path=');
    expect(logged).not.toContain('/archive');
  });
});
/** Minimal Docker daemon: tracks container names, refuses a rename onto a taken name, and 404s unknown ones. */
function makeNamedContainerDaemon(initial: string[], options: { failDeleteOf?: string } = {}) {
  const names = new Set(initial);
  const calls: string[] = [];
  const fetchMock = vi.fn().mockImplementation(async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const match = /^\/containers\/([^/]+)(?:\/(stop|rename|json))?$/.exec(parsed.pathname);
    if (!match) return new Response(null, { status: 404 });
    const name = decodeURIComponent(match[1]!);
    const action = match[2];
    calls.push(`${method} ${action ?? 'container'} ${name}`);
    if (!names.has(name)) return new Response(null, { status: 404 });
    if (method === 'POST' && action === 'stop') return new Response(null, { status: 204 });
    if (method === 'DELETE' && !action) {
      if (options.failDeleteOf === name) return new Response(null, { status: 500 });
      names.delete(name);
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && action === 'rename') {
      const target = parsed.searchParams.get('name')!;
      if (names.has(target)) return new Response('name in use', { status: 409 });
      names.delete(name);
      names.add(target);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  return { names, calls, fetchMock };
}
describe('DockerAgentManager — retire', () => {
  const CANONICAL = 'herobids-agent-agent-001';
  const CANDIDATE = 'herobids-agent-agent-001-upd1234';
  afterEach(() => { vi.unstubAllGlobals(); });
  it('stops and removes the old container so the candidate can take the canonical name', async () => {
    const daemon = makeNamedContainerDaemon([CANONICAL, CANDIDATE]);
    vi.stubGlobal('fetch', daemon.fetchMock);
    const manager = new DockerAgentManager(BASE_CONFIG as any, makeAgentRepo() as any);
    await manager.retire(CANONICAL);
    expect(daemon.names.has(CANONICAL)).toBe(false);
    expect(daemon.calls.indexOf(`POST stop ${CANONICAL}`)).toBeLessThan(daemon.calls.indexOf(`DELETE container ${CANONICAL}`));
    await manager.rename(CANDIDATE, CANONICAL);
    expect([...daemon.names]).toEqual([CANONICAL]);
  });
  it('leaves the candidate rename blocked when the old container still holds the canonical name', async () => {
    const daemon = makeNamedContainerDaemon([CANONICAL, CANDIDATE], { failDeleteOf: CANONICAL });
    vi.stubGlobal('fetch', daemon.fetchMock);
    const manager = new DockerAgentManager(BASE_CONFIG as any, makeAgentRepo() as any);
    await expect(manager.retire(CANONICAL)).rejects.toThrow('Docker candidate discard failed: HTTP 500');
    await expect(manager.rename(CANDIDATE, CANONICAL)).rejects.toThrow('HTTP 409');
  });
  it('treats an already-removed container as retired', async () => {
    const daemon = makeNamedContainerDaemon([CANDIDATE]);
    vi.stubGlobal('fetch', daemon.fetchMock);
    const manager = new DockerAgentManager(BASE_CONFIG as any, makeAgentRepo() as any);
    await expect(manager.retire(CANONICAL)).resolves.toBeUndefined();
  });
});
describe('DockerRuntimeAdapter — retire', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('retires through the manager with only the runtime ref', async () => {
    const manager = { addTerminationListener: vi.fn(), retire: vi.fn().mockResolvedValue(undefined) };
    const adapter = new DockerRuntimeAdapter(manager as any, makeAgentRepo() as any);
    const result = await adapter.retire('herobids-agent-agent-001');
    expect(result).toEqual({ ok: true, data: undefined });
    expect(manager.retire).toHaveBeenCalledWith('herobids-agent-agent-001');
  });
  it('reports stop_failed with the runtime ref when the manager cannot remove the container', async () => {
    const manager = { addTerminationListener: vi.fn(), retire: vi.fn().mockRejectedValue(new Error('daemon down')) };
    const adapter = new DockerRuntimeAdapter(manager as any, makeAgentRepo() as any);
    const result = await adapter.retire('herobids-agent-agent-001');
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'runtime.stop_failed', message: 'daemon down', context: { runtimeRef: 'herobids-agent-agent-001' } },
    });
  });
});
