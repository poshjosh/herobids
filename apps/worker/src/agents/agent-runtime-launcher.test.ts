/**
 * Regression tests for bug 2026-06-04-012:
 * "Agent stub launcher never emits heartbeats — agents never reach `active` state"
 *
 * Root cause: AgentRuntimeLauncher stub mode never published heartbeat messages to
 * `agent:inbound:{agentId}`, so AgentSessionManager could not transition sessions
 * from `launching` → `running` → `active`.
 *
 * Fix: When a Redis client is provided, launch() starts a stub heartbeat loop that
 * publishes `agent.runtime.heartbeat` envelopes on the configured interval.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentRuntimeLauncher, answerRuntimeRemoval } from './agent-runtime-launcher.js';
import { StubRuntimeAdapter } from './stub-runtime-adapter.js';
import { DockerAgentManager } from './docker-agent-manager.js';
import { DockerRuntimeAdapter } from './docker-runtime-adapter.js';
import { buildNomadJobSpec } from './nomad-runtime-adapter.js';
import type { NomadRuntimeAdapterConfig } from './nomad-runtime-adapter.js';
import type { AgentEnvConfig } from './runtime-lifecycle.js';
import { BROWSER_PROFILES } from './browser-profiles.fixture.js';
import {
  AGENT_STREAM_MAXLEN,
  RUNTIME_ERROR_CODES,
  selectBrowserProfile,
  toForwardedBrowserProfile,
} from '@herobids/domain';

const { loggerError } = vi.hoisted(() => ({ loggerError: vi.fn() }));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: loggerError }),
}));

function makeRedis() {
  return { xadd: vi.fn().mockResolvedValue('1234-0') } as any;
}

const BASE_LAUNCH = {
  agentId: 'agent-1',
  sessionId: 'sess-1',
} as const;

const ENV_CONFIG: AgentEnvConfig = {
  redisUrl: 'redis://localhost:6379',
  databaseUrl: 'postgres://localhost/test',
  agentRuntimeConfigJson: '{}',
  browserProfiles: BROWSER_PROFILES,
};

describe('AgentRuntimeLauncher — stub mode heartbeats (bug-012 regression)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('publishes an initial heartbeat immediately after launch when Redis is provided', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis });

    await launcher.launch(BASE_LAUNCH);

    // xadd is called synchronously inside startStubHeartbeats before the first await
    expect(redis.xadd).toHaveBeenCalledOnce();

    const [streamKey, maxlenFlag, approxFlag, maxlenValue, idArg, fieldName, rawEnvelope] = redis.xadd.mock.calls[0]!;
    expect(streamKey).toBe('agent:inbound:agent-1');
    expect(maxlenFlag).toBe('MAXLEN');
    expect(approxFlag).toBe('~');
    expect(maxlenValue).toBe(AGENT_STREAM_MAXLEN);
    expect(idArg).toBe('*');
    expect(fieldName).toBe('envelope');

    const envelope = JSON.parse(rawEnvelope as string) as Record<string, unknown>;
    expect(envelope['type']).toBe('agent.runtime.heartbeat');
    expect(envelope['schemaVersion']).toBe('v1');
    expect((envelope['payload'] as Record<string, unknown>)['sessionId']).toBe('sess-1');
    expect((envelope['payload'] as Record<string, unknown>)['status']).toBe('ready');
    expect(envelope['agentId']).toBe('agent-1');
  });

  it('publishes heartbeats on the configured interval', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis, heartbeatIntervalMs: 1000 });

    await launcher.launch(BASE_LAUNCH);
    expect(redis.xadd).toHaveBeenCalledTimes(1); // initial publish

    vi.advanceTimersByTime(1000);
    expect(redis.xadd).toHaveBeenCalledTimes(2); // first interval tick

    vi.advanceTimersByTime(1000);
    expect(redis.xadd).toHaveBeenCalledTimes(3); // second interval tick
  });

  it('uses agent:inbound:{agentId} as the stream key', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis });

    await launcher.launch({ agentId: 'my-agent', sessionId: 'my-sess' });

    expect(redis.xadd.mock.calls[0]?.[0]).toBe('agent:inbound:my-agent');
  });

  it('does not publish heartbeats and registers no timer when no Redis client is provided', async () => {
    // With no Redis, startStubHeartbeats is never called so setInterval is never
    // invoked by the launcher. Advancing time should not produce any publish calls.
    const launcher = new AgentRuntimeLauncher(); // no redis

    const handle = await launcher.launch(BASE_LAUNCH);

    expect(handle.agentId).toBe('agent-1');
    expect(handle.sessionId).toBe('sess-1');
    expect(handle.containerId).toMatch(/^stub-/);

    // Advance time well beyond any heartbeat interval — no errors should occur
    vi.advanceTimersByTime(30_000);
    // No redis mock to check, but the test verifies no errors are thrown
  });

  it('clears the heartbeat timer on stop() so no further heartbeats are published', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis, heartbeatIntervalMs: 1000 });

    await launcher.launch(BASE_LAUNCH);
    expect(redis.xadd).toHaveBeenCalledTimes(1); // initial

    await launcher.stop('sess-1');

    // Advancing time must NOT produce any additional heartbeats
    vi.advanceTimersByTime(10_000);
    expect(redis.xadd).toHaveBeenCalledTimes(1); // unchanged
  });

  it('clears the heartbeat timer on kill() so no further heartbeats are published', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis, heartbeatIntervalMs: 1000 });

    await launcher.launch(BASE_LAUNCH);
    expect(redis.xadd).toHaveBeenCalledTimes(1);

    await launcher.kill('sess-1');

    vi.advanceTimersByTime(10_000);
    expect(redis.xadd).toHaveBeenCalledTimes(1); // unchanged
  });

  it('clears all heartbeat timers on stopAll() for multiple concurrent sessions', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis, heartbeatIntervalMs: 1000 });

    await launcher.launch({ agentId: 'agent-1', sessionId: 'sess-1' });
    await launcher.launch({ agentId: 'agent-2', sessionId: 'sess-2' });
    expect(redis.xadd).toHaveBeenCalledTimes(2); // one initial per session

    await launcher.stopAll();

    vi.advanceTimersByTime(10_000);
    expect(redis.xadd).toHaveBeenCalledTimes(2); // no additional heartbeats
  });

  it('returns the same handle when launching a session that is already tracked', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({ redis });

    const first = await launcher.launch(BASE_LAUNCH);
    const second = await launcher.launch(BASE_LAUNCH); // duplicate

    expect(second).toBe(first);
    // xadd called only once — second launch is a no-op
    expect(redis.xadd).toHaveBeenCalledTimes(1);
  });

  it('uses the custom streamKeyPrefix when configured', async () => {
    const redis = makeRedis();
    const launcher = new AgentRuntimeLauncher({
      redis,
      streamKeyPrefix: 'custom:prefix:',
    });

    await launcher.launch(BASE_LAUNCH);

    expect(redis.xadd.mock.calls[0]?.[0]).toBe('custom:prefix:agent-1');
  });
});

describe('AgentRuntimeLauncher — stop passes sessionId only under the P6 gate', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function makeObservingPort(): StubRuntimeAdapter {
    const port = new StubRuntimeAdapter();
    (port as unknown as { observeStartup: unknown }).observeStartup = vi.fn();
    return port;
  }

  it('gate off: stop() calls the port with the runtime ID only (legacy single-argument call)', async () => {
    const port = new StubRuntimeAdapter();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port });
    await launcher.launch(BASE_LAUNCH);

    await launcher.stop(BASE_LAUNCH.sessionId);

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy.mock.calls[0]).toHaveLength(1);
  });

  it('gate off with an observing port: still no sessionId is passed', async () => {
    const port = makeObservingPort();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port, capacityAwareStartEnabled: false });
    await launcher.launch(BASE_LAUNCH);

    await launcher.stop(BASE_LAUNCH.sessionId);

    expect(stopSpy.mock.calls[0]).toHaveLength(1);
  });

  it('gate on but port without observeStartup: no sessionId is passed', async () => {
    const port = new StubRuntimeAdapter();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port, capacityAwareStartEnabled: true });
    await launcher.launch(BASE_LAUNCH);

    await launcher.stop(BASE_LAUNCH.sessionId);

    expect(stopSpy.mock.calls[0]).toHaveLength(1);
  });

  it('gate on: stop() passes { sessionId } so the adapter can refuse another session\'s job', async () => {
    const port = makeObservingPort();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port, capacityAwareStartEnabled: true });
    await launcher.launch(BASE_LAUNCH);

    await launcher.stop(BASE_LAUNCH.sessionId);

    expect(stopSpy.mock.calls[0]).toEqual([expect.any(String), { sessionId: BASE_LAUNCH.sessionId }]);
  });

  it('gate on, missing handle: stop-by-session-lookup passes { sessionId } to the port', async () => {
    const port = makeObservingPort();
    const stopSpy = vi.spyOn(port, 'stop');
    const agentRepo = { getSession: vi.fn().mockResolvedValue({ agentId: 'agent-1' }) } as any;
    const launcher = new AgentRuntimeLauncher({ port, agentRepo, capacityAwareStartEnabled: true });

    await launcher.stop('sess-unknown');

    expect(stopSpy).toHaveBeenCalledWith('agent-1', { sessionId: 'sess-unknown' });
  });

  it('gate on, recovered handle: stop() targets the agent job by agentId with { sessionId }', async () => {
    const port = makeObservingPort();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port, capacityAwareStartEnabled: true });
    launcher.registerRecoveredRuntime('agent-1', 'sess-recovered');

    await launcher.stop('sess-recovered');

    expect(stopSpy).toHaveBeenCalledWith('agent-1', { sessionId: 'sess-recovered' });
  });

  it('gate off, recovered handle: stop() targets the agent job by agentId only', async () => {
    const port = new StubRuntimeAdapter();
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port });
    launcher.registerRecoveredRuntime('agent-1', 'sess-recovered');

    await launcher.stop('sess-recovered');

    expect(stopSpy).toHaveBeenCalledWith('agent-1');
  });

  it('recovered handle with a stored runtime ref: stop() and kill() target that ref, not the agentId', async () => {
    const port = new StubRuntimeAdapter();
    const stopSpy = vi.spyOn(port, 'stop');
    const killSpy = vi.spyOn(port, 'kill');
    const launcher = new AgentRuntimeLauncher({ port });
    launcher.registerRecoveredRuntime('agent-1', 'sess-stop', 'agent-agent-1-abcdef12');
    launcher.registerRecoveredRuntime('agent-1', 'sess-kill', 'agent-agent-1-abcdef12');
    await launcher.stop('sess-stop');
    await launcher.kill('sess-kill');
    expect(stopSpy).toHaveBeenCalledWith('agent-agent-1-abcdef12');
    expect(killSpy).toHaveBeenCalledWith('agent-agent-1-abcdef12');
  });
  it('missing handle: kill-by-session-lookup targets the stored runtime ref, falling back to the agentId', async () => {
    const port = new StubRuntimeAdapter();
    const killSpy = vi.spyOn(port, 'kill');
    const getSession = vi.fn()
      .mockResolvedValueOnce({ agentId: 'agent-1', runtimeRef: 'agent-agent-1-abcdef12' })
      .mockResolvedValueOnce({ agentId: 'agent-1', runtimeRef: null });
    const launcher = new AgentRuntimeLauncher({ port, agentRepo: { getSession } as any });
    await launcher.kill('sess-promoted');
    await launcher.kill('sess-legacy');
    expect(killSpy).toHaveBeenNthCalledWith(1, 'agent-agent-1-abcdef12');
    expect(killSpy).toHaveBeenNthCalledWith(2, 'agent-1');
  });
  it('gate off, missing handle: stop-by-session-lookup passes only the agentId', async () => {
    const port = new StubRuntimeAdapter();
    const stopSpy = vi.spyOn(port, 'stop');
    const agentRepo = { getSession: vi.fn().mockResolvedValue({ agentId: 'agent-1' }) } as any;
    const launcher = new AgentRuntimeLauncher({ port, agentRepo });

    await launcher.stop('sess-unknown');

    expect(stopSpy.mock.calls[0]).toHaveLength(1);
    expect(stopSpy).toHaveBeenCalledWith('agent-1');
  });
});

describe('AgentRuntimeLauncher — agent key redaction', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('scrubs the raw agent key from the thrown error and the logged port error', async () => {
    const rawKey = 'agk_test-secret-value-123';
    const port = new StubRuntimeAdapter();
    vi.spyOn(port, 'launch').mockResolvedValue({
      ok: false,
      error: {
        code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
        message: `container create echoed ${rawKey}`,
        context: { body: `env AGENT_API_KEY=${rawKey}` },
      },
    });
    const launcher = new AgentRuntimeLauncher({ port });

    await expect(launcher.launch({ ...BASE_LAUNCH, agentApiKey: rawKey }))
      .rejects.toThrow('Runtime launch failed: container create echoed [REDACTED]');

    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).not.toContain(rawKey);
    expect(logged).toContain('[REDACTED]');
  });
});

describe('answerRuntimeRemoval — a removal that throws is answered at once', () => {
  it('writes failed without waiting for a timeout when the runtime removal throws', async () => {
    const writeAnswer = vi.fn(async () => 'OK');
    const onError = vi.fn();

    await answerRuntimeRemoval({
      stopRuntimes: async () => { throw new Error('docker socket gone'); },
      writeAnswer,
      onError,
    });

    expect(writeAnswer).toHaveBeenCalledExactlyOnceWith('failed');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'docker socket gone' }));
  });

  it('writes removed only when every runtime was removed', async () => {
    const writeAnswer = vi.fn(async () => 'OK');

    await answerRuntimeRemoval({ stopRuntimes: async () => true, writeAnswer, onError: vi.fn() });

    expect(writeAnswer).toHaveBeenCalledExactlyOnceWith('removed');
  });
});

describe('AgentRuntimeLauncher — image selection', () => {
  it('launches the configured agent image pin when the launch config names no image', async () => {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({ port, agentImage: 'registry.example/herobids-agent:1.2.3' });

    await launcher.launch(BASE_LAUNCH);

    expect(launchSpy.mock.calls[0]![0].image).toBe('registry.example/herobids-agent:1.2.3');
  });
});

describe('AgentRuntimeLauncher — workspace quota env', () => {
  const profile = (workspaceDiskMb?: number) => ({
    memoryLimitMb: 512,
    cpuShares: 256,
    maxProcesses: 128,
    tempStorageMb: 100,
    ...(workspaceDiskMb !== undefined ? { workspaceDiskMb } : {}),
  });

  async function launchWith(options: {
    profiles: Record<string, ReturnType<typeof profile>>;
    defaults: ReturnType<typeof profile>;
    planTier?: string;
    withEnvConfig?: boolean;
  }) {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({
      port,
      resourceProfiles: options.profiles,
      defaultResources: options.defaults,
      ...(options.withEnvConfig === false
        ? {}
        : { envConfig: ENV_CONFIG }),
    });
    await launcher.launch({ ...BASE_LAUNCH, ...(options.planTier ? { planTier: options.planTier } : {}) });
    return launchSpy.mock.calls[0]![0];
  }

  it('puts the tier workspace quota in the container env and resources', async () => {
    const config = await launchWith({
      profiles: { pro: profile(500), free: profile(100) },
      defaults: profile(100),
      planTier: 'pro',
    });
    expect(config.env['AGENT_WORKSPACE_QUOTA_MB']).toBe('500');
    expect(config.resources.workspaceDiskMb).toBe(500);
  });

  it('falls back to the default workspace quota when the tier profile has none', async () => {
    const config = await launchWith({
      profiles: { free: profile() },
      defaults: profile(80),
      planTier: 'free',
    });
    expect(config.env['AGENT_WORKSPACE_QUOTA_MB']).toBe('80');
  });

  it('leaves the env empty on the legacy path so the adapter builds its own', async () => {
    const config = await launchWith({ profiles: {}, defaults: profile(80), withEnvConfig: false });
    expect(config.env).toEqual({});
  });
});

describe('AgentRuntimeLauncher — update candidate config', () => {
  it('carries the real agent config and tool policy into the candidate env and spec', () => {
    const launcher = new AgentRuntimeLauncher({
      port: new StubRuntimeAdapter(),
      envConfig: ENV_CONFIG,
    });
    const toolPolicy = { allow: ['list_bots'] };

    const candidate = launcher.buildCandidateConfig({
      agentId: 'agent-1',
      sessionId: 'cand-1',
      updateShortId: 'upd1',
      agentConfig: { model: 'model-x' },
      toolPolicy,
      agentApiKey: 'key-1',
    } as any);

    expect(JSON.parse(candidate.env['AGENT_CONFIG']!)).toMatchObject({ model: 'model-x' });
    expect(JSON.parse(candidate.env['TOOL_POLICY']!)).toEqual(toolPolicy);
    expect(candidate.agentConfig).toMatchObject({ model: 'model-x' });
    expect(candidate.toolPolicy).toEqual(toolPolicy);
  });
});

describe('AgentRuntimeLauncher — browser identity (BROWSER_PROFILE_JSON)', () => {
  const CANDIDATE_INPUT = {
    agentId: BASE_LAUNCH.agentId,
    sessionId: 'cand-1',
    updateShortId: 'abcdef12',
    image: 'registry.example/herobids-agent:sha-0123abc',
  };

  /** The value the container must receive: the forwarded form of the agent's profile, from the domain functions. */
  function expectedProfileJson(agentId: string): string {
    return JSON.stringify(toForwardedBrowserProfile(selectBrowserProfile(BROWSER_PROFILES.profiles, agentId)));
  }

  const NOMAD_ADAPTER_CONFIG: NomadRuntimeAdapterConfig = {
    nomadAddr: 'http://127.0.0.1:4646',
    datacenters: ['dc1'],
    agentImage: 'registry.example/herobids-agent:sha-0123abc',
    candidateReadyTimeoutMs: 10_000,
    candidateReadyPollIntervalMs: 1_000,
    defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
  };

  function nomadTaskEnv(config: Parameters<typeof buildNomadJobSpec>[0]): Record<string, string> {
    return buildNomadJobSpec(config, NOMAD_ADAPTER_CONFIG).Job.TaskGroups[0]!.Tasks[0]!.Env ?? {};
  }

  function makeDockerFetch() {
    return vi.fn().mockImplementation((url: string) => {
      if (url.includes('/create')) {
        return Promise.resolve(new Response(JSON.stringify({ Id: 'container-abc' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (url.includes('/container-abc/start')) return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  }

  function makeDockerManager() {
    const agentRepo = { updateAgent: vi.fn(), updateSession: vi.fn(), getAgent: vi.fn().mockResolvedValue(null) };
    // The manager has no browserProfiles of its own, so the profile can only come from the launcher's env.
    const manager = new DockerAgentManager({
      dockerHost: 'http://docker-proxy:2375',
      dockerNetwork: 'herobids_default',
      agentImage: 'herobids-agent:latest',
      redisUrl: 'redis://localhost:6379',
      agentRuntimeConfigJson: '{}',
    }, agentRepo as never);
    return { manager, adapter: new DockerRuntimeAdapter(manager, agentRepo as never) };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('launch() hands the port an env whose BROWSER_PROFILE_JSON is the forwarded profile of the agent', async () => {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({ port, envConfig: ENV_CONFIG });

    await launcher.launch(BASE_LAUNCH);

    expect(launchSpy.mock.calls[0]![0].env['BROWSER_PROFILE_JSON']).toBe(expectedProfileJson('agent-1'));
  });

  it('buildCandidateConfig() gives the update candidate the same BROWSER_PROFILE_JSON as its source agent', async () => {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({ port, envConfig: ENV_CONFIG });
    await launcher.launch(BASE_LAUNCH);

    const candidate = launcher.buildCandidateConfig(CANDIDATE_INPUT);

    const sourceValue = launchSpy.mock.calls[0]![0].env['BROWSER_PROFILE_JSON'];
    expect(candidate.env['BROWSER_PROFILE_JSON']).toBe(expectedProfileJson('agent-1'));
    expect(candidate.env['BROWSER_PROFILE_JSON']).toBe(sourceValue);
  });

  it('forwards each agent its own profile', async () => {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({ port, envConfig: ENV_CONFIG });
    const agentIds = ['agent-001', 'agent-002', 'agent-003', 'agent-004'];

    for (const agentId of agentIds) {
      await launcher.launch({ agentId, sessionId: `sess-${agentId}` });
    }

    const values = launchSpy.mock.calls.map((call) => call[0].env['BROWSER_PROFILE_JSON']);
    expect(values).toEqual(agentIds.map(expectedProfileJson));
    // The ids above are assigned different profiles under the fixture, so one fixed profile for all would fail.
    expect(new Set(values).size).toBeGreaterThanOrEqual(2);
  });

  it('docker launch: the container env carries the profile the launcher built', async () => {
    const fetchMock = makeDockerFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { adapter } = makeDockerManager();
    const launcher = new AgentRuntimeLauncher({ port: adapter, envConfig: ENV_CONFIG });

    await launcher.launch(BASE_LAUNCH);

    const createCall = fetchMock.mock.calls.find((call: unknown[]) => (call[0] as string).includes('/create'))!;
    const { Env } = JSON.parse((createCall[1] as RequestInit).body as string) as { Env: string[] };
    expect(Env).toContain(`BROWSER_PROFILE_JSON=${expectedProfileJson('agent-1')}`);
  });

  it('docker update candidate: the container env carries the same profile as the source agent', async () => {
    const { manager, adapter } = makeDockerManager();
    const startCandidate = vi.spyOn(manager, 'startCandidate').mockResolvedValue({
      containerId: 'container-cand',
      name: 'herobids-agent-agent-1-abcdef12',
    } as Awaited<ReturnType<DockerAgentManager['startCandidate']>>);
    const launcher = new AgentRuntimeLauncher({ port: adapter, envConfig: ENV_CONFIG });

    const result = await adapter.startCandidate(launcher.buildCandidateConfig(CANDIDATE_INPUT));

    expect(result.ok).toBe(true);
    const overrides = startCandidate.mock.calls[0]![2];
    expect(overrides?.envVars).toContain(`BROWSER_PROFILE_JSON=${expectedProfileJson('agent-1')}`);
  });

  it('nomad launch: the job task env carries the profile the launcher built', async () => {
    const port = new StubRuntimeAdapter();
    const launchSpy = vi.spyOn(port, 'launch');
    const launcher = new AgentRuntimeLauncher({ port, envConfig: ENV_CONFIG });

    await launcher.launch(BASE_LAUNCH);

    const taskEnv = nomadTaskEnv(launchSpy.mock.calls[0]![0]);
    expect(taskEnv['BROWSER_PROFILE_JSON']).toBe(expectedProfileJson('agent-1'));
  });

  it('nomad update candidate: the candidate job task env carries the same profile as the source agent', () => {
    const launcher = new AgentRuntimeLauncher({ port: new StubRuntimeAdapter(), envConfig: ENV_CONFIG });

    const taskEnv = nomadTaskEnv(launcher.buildCandidateConfig(CANDIDATE_INPUT));

    expect(taskEnv['BROWSER_PROFILE_JSON']).toBe(expectedProfileJson('agent-1'));
  });
});

describe('AgentRuntimeLauncher — stopByAgentId (agent deletion cleanup)', () => {
  it('delegates to the port removal of every runtime of the agent, not to stop(agentId)', async () => {
    const port = new StubRuntimeAdapter();
    const removeSpy = vi.spyOn(port, 'removeAgentRuntimes');
    const stopSpy = vi.spyOn(port, 'stop');
    const launcher = new AgentRuntimeLauncher({ port });

    await launcher.stopByAgentId('agent-1');

    expect(removeSpy).toHaveBeenCalledExactlyOnceWith('agent-1');
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it('removes the agent runtimes held by the port and leaves another agent’s alone', async () => {
    const port = new StubRuntimeAdapter();
    const launcher = new AgentRuntimeLauncher({ port });
    await port.launch({ ...BASE_LAUNCH_CONFIG, agentId: 'agent-1', sessionId: 'sess-1' });
    await port.launch({ ...BASE_LAUNCH_CONFIG, agentId: 'agent-2', sessionId: 'sess-2' });

    await launcher.stopByAgentId('agent-1');

    const remaining = await port.list();
    expect(remaining.ok && remaining.data.map((runtime) => runtime.agentId)).toEqual(['agent-2']);
  });

  it('reports true when the port removes the agent runtimes', async () => {
    const port = new StubRuntimeAdapter();
    const launcher = new AgentRuntimeLauncher({ port });

    await expect(launcher.stopByAgentId('agent-1')).resolves.toBe(true);
  });

  it('does not throw when the port reports a removal failure', async () => {
    const port = new StubRuntimeAdapter();
    vi.spyOn(port, 'removeAgentRuntimes').mockResolvedValue({
      ok: false,
      error: { code: RUNTIME_ERROR_CODES.STOP_FAILED, message: 'one job failed', context: { failedRuntimeIds: ['x'] } },
    });
    const launcher = new AgentRuntimeLauncher({ port });

    await expect(launcher.stopByAgentId('agent-1')).resolves.toBe(false);
  });
  it('logs a failed removal at error level, with the agent ID and the failed runtime IDs', async () => {
    loggerError.mockClear();
    const port = new StubRuntimeAdapter();
    vi.spyOn(port, 'removeAgentRuntimes').mockResolvedValue({
      ok: false,
      error: { code: RUNTIME_ERROR_CODES.STOP_FAILED, message: 'one job failed', context: { failedRuntimeIds: ['x'] } },
    });
    const launcher = new AgentRuntimeLauncher({ port });
    await launcher.stopByAgentId('agent-1');
    expect(loggerError).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'agent-1', error: expect.objectContaining({ context: { failedRuntimeIds: ['x'] } }) }),
      expect.any(String),
    );
  });
});

const BASE_LAUNCH_CONFIG = {
  image: 'herobids-agent:latest',
  env: {},
  labels: {},
  resources: { memoryLimitMb: 512, cpuShares: 256, maxProcesses: 10, tempStorageMb: 100 },
};
