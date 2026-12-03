import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  RUNTIME_ERROR_CODES,
  type Result,
  type RuntimeCandidateLaunchConfig,
  type RuntimeError,
  type RuntimeLaunchConfig,
} from '@herobids/domain';
import {
  NomadRuntimeAdapter,
  SOURCE_TAR_COMMAND,
  buildNomadJobSpec,
  type NomadRuntimeAdapterConfig,
} from './nomad-runtime-adapter.js';
import { execInAllocation, type NomadExecOptions, type NomadExecSession } from './nomad-exec.js';
import { UPDATE_AGENT_BUSY_CODE, UPDATE_TRANSFER_FAILED_CODE, handoverAgentRuntime, type HandoverDeps } from './handover.js';
import { sweepNomadCandidateJobs } from './nomad-candidate-sweep.js';
import { UPDATE_STALE_AFTER_MS } from './agent-container-sweep.js';
import { manifestsEqual } from './workspace-manifest.js';

/**
 * Opt-in: runs the real NomadRuntimeAdapter update path against a DISPOSABLE local Nomad (docker driver).
 * Run it through `scripts/shell/tests/run-nomad-it.sh`, which starts that Nomad, builds the test image and tears
 * everything down. By hand: HEROBIDS_NOMAD_IT=1 HEROBIDS_NOMAD_IT_ADDR=http://127.0.0.1:14646 (see the script
 * for the other variables).
 *
 * Safety: the suite refuses a non-loopback address and port 4646, so it cannot reach a shared cluster. It only
 * creates jobs for agent IDs it generates, and purges those in afterEach.
 */
const ADDR = (process.env['HEROBIDS_NOMAD_IT_ADDR'] ?? '').replace(/\/+$/, '');
const ENABLED = process.env['HEROBIDS_NOMAD_IT'] === '1' && ADDR !== '';
const IMAGE = process.env['HEROBIDS_NOMAD_IT_IMAGE'] ?? 'hb-nomad-it-agent:1';
/** An untagged and a `:latest` ref of the same repository, which the candidate start must refuse. */
const IMAGE_REPOSITORY = IMAGE.replace(/:[^:/]*$/, '');
/** Optional image whose task exits at once, for the "allocation ended before it was ready" path. */
const EXIT_IMAGE = process.env['HEROBIDS_NOMAD_IT_EXIT_IMAGE'];
/** The disposable Nomad's own datacenter, so a job can only ever be placed on it. */
const DATACENTER = process.env['HEROBIDS_NOMAD_IT_DATACENTER'] ?? 'hb-nomad-it';
/** Label on every container the suite creates, so the runner script can remove strays by run. */
const RUN_ID = process.env['HEROBIDS_NOMAD_IT_RUN_ID'] ?? 'manual';
const MIB = 1024 * 1024;
/**
 * Size of the file a writer shrinks while tar reads it. It must be larger than what the exec pipeline buffers while
 * the consumer is paused (measured: tar of 12 MiB finishes inside the buffers, 48 MiB and up blocks), otherwise tar
 * is done before the writer runs and nothing changes under it.
 */
const SHRINK_FILE_BYTES = 48 * MIB;

/**
 * Runs when the module loads, before any hook or test can send a request: the suite only targets a loopback Nomad
 * on a non-default port, so it cannot reach a shared cluster whatever the environment says.
 */
function assertDisposableNomadAddress(addr: string): void {
  const url = new URL(addr);
  if (url.port === '4646' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error(`refusing to run against ${addr}: the suite only targets a loopback Nomad on a non-default port`);
  }
}
if (ENABLED) assertDisposableNomadAddress(ADDR);

// Nomad enforces MemoryMB as the hard limit when memory oversubscription is off, so the big-file fixtures need room.
const RESOURCES = { memoryLimitMb: 512, memoryReservationMb: 512, cpuShares: 100, maxProcesses: 256, tempStorageMb: 64 };

const ADAPTER_CONFIG: NomadRuntimeAdapterConfig = {
  nomadAddr: ADDR || 'http://127.0.0.1:14646',
  datacenters: [DATACENTER],
  agentImage: IMAGE,
  defaultResources: { memoryLimitMb: 512, cpuShares: 100, tempStorageMb: 64, maxProcesses: 256 },
  candidateReadyTimeoutMs: 90_000,
  candidateReadyPollIntervalMs: 500,
  terminationPollIntervalMs: 3_600_000,
  requestTimeoutMs: 30_000,
};

// ── Nomad HTTP helpers (test-side, independent of the adapter under test) ───────────────────────────────────

interface JobStub { ID: string }
interface AllocStub { ID: string; ClientStatus: string }
interface JobRead { ID: string; Meta?: Record<string, string>; TaskGroups?: Array<{ Tasks?: Array<{ Env?: Record<string, string> }> }> }

async function nomad(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${ADDR}${path}`, init);
}
async function jobIds(): Promise<string[]> {
  return ((await (await nomad('/v1/jobs')).json()) as JobStub[]).map((job) => job.ID);
}
async function readJob(jobId: string): Promise<JobRead | null> {
  const res = await nomad(`/v1/job/${encodeURIComponent(jobId)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET job ${jobId} failed: ${res.status}`);
  return (await res.json()) as JobRead;
}
async function readAllocations(jobId: string): Promise<AllocStub[]> {
  const res = await nomad(`/v1/job/${encodeURIComponent(jobId)}/allocations`);
  return res.ok ? ((await res.json()) as AllocStub[]) : [];
}
async function purgeJob(jobId: string): Promise<void> {
  const res = await nomad(`/v1/job/${encodeURIComponent(jobId)}?purge=true`, { method: 'DELETE' });
  await res.body?.cancel();
  // 404: already gone (a handover or the adapter purged it first).
  if (!res.ok && res.status !== 404) throw new Error(`purge of job ${jobId} failed: ${res.status}`);
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitUntil(description: string, check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${description}`);
    await sleep(300);
  }
}

interface ExecOutcome { code: number; stdout: string }

/** Runs a shell script in the job's single running allocation through the real exec websocket. */
async function execJob(jobId: string, script: string, timeoutMs = 120_000): Promise<ExecOutcome> {
  const running = (await readAllocations(jobId)).filter((alloc) => alloc.ClientStatus === 'running');
  if (running.length !== 1) throw new Error(`expected one running allocation for ${jobId}, found ${running.length}`);
  const session = await execInAllocation({ baseUrl: ADDR, allocId: running[0]!.ID, task: 'agent', command: ['sh', '-c', script], timeoutMs });
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of session.stdout) chunks.push(Buffer.from(chunk));
    const code = await session.exitCode;
    return { code, stdout: Buffer.concat(chunks).toString('utf8') };
  } finally {
    session.close();
  }
}
async function awaitExecReady(jobId: string): Promise<void> {
  await waitUntil(`${jobId} accepts exec`, async () => (await execJob(jobId, 'exit 0').catch(() => ({ code: 1 }))).code === 0);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function unwrap<T>(res: Result<T, RuntimeError>): T {
  if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
  return res.data;
}

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────────────────────

const containerLabels = { 'hb-nomad-it.run': RUN_ID };

function sourceConfig(agentId: string, sessionId: string = randomUUID(), image: string = IMAGE): RuntimeLaunchConfig {
  return { agentId, sessionId, image, env: { AGENT_ID: agentId }, labels: { ...containerLabels }, resources: RESOURCES };
}
function candidateConfig(agentId: string, updateShortId: string, sessionId: string = randomUUID(), image: string = IMAGE): RuntimeCandidateLaunchConfig {
  return { ...sourceConfig(agentId, sessionId, image), updateShortId };
}
function shortId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

/** Hidden, empty, binary, exec-bit, odd-named files, empty dirs, symlinks, and the agent's writable folders. */
const FIDELITY_SETUP = [
  'set -e',
  'mkdir -p /workspace/sandbox /workspace/web-cache /workspace/docs /workspace/.agents/skills/demo /workspace/.config',
  'mkdir -p /workspace/empty-dir /workspace/deep/empty/nested-dir /workspace/data',
  'echo hello > /workspace/readme.txt',
  'echo hidden > /workspace/.hidden',
  'echo nested-hidden > /workspace/.config/.nested-hidden',
  ': > /workspace/empty-file',
  ': > /workspace/sandbox/.keep',
  'echo out > /workspace/sandbox/out.txt',
  'echo page > /workspace/web-cache/page.html',
  'echo doc > /workspace/docs/guide.md',
  'echo skill > /workspace/.agents/skills/demo/SKILL.md',
  "echo 'name with spaces' > '/workspace/my file \u00e9.txt'",
  "echo q > \"/workspace/it's \\\"quoted\\\".txt\"",
  'echo d > /workspace/-dash.txt',
  "echo s > '/workspace/short read.txt'",
  "printf data > '/workspace/dollar $HOME `bt` name.txt'",
  'head -c 65536 /dev/urandom > /workspace/data/blob.bin',
  "printf '#!/bin/sh\\necho run\\n' > /workspace/run.sh",
  'chmod 755 /workspace/run.sh',
  'echo secret > /workspace/private.txt',
  'chmod 600 /workspace/private.txt',
  'echo group > /workspace/group.txt',
  'chmod 640 /workspace/group.txt',
  'chown 1234:5678 /workspace/group.txt',
  'ln -s readme.txt /workspace/link-to-file',
  'ln -s docs /workspace/link-to-dir',
  'ln -s does-not-exist /workspace/dangling-link',
].join('\n');

const EXPECTED_MANIFEST_PATHS = [
  'sandbox/out.txt',
  'sandbox/.keep',
  'web-cache/page.html',
  'docs/guide.md',
  '.agents/skills/demo/SKILL.md',
  '.hidden',
  '.config/.nested-hidden',
  'empty-file',
  'data/blob.bin',
  'run.sh',
  'my file \u00e9.txt',
  "it's \"quoted\".txt",
  '-dash.txt',
  'short read.txt',
  'dollar $HOME `bt` name.txt',
];

/** `tar -tv` of /workspace, produced by the image's real busybox tar. Times are dropped, the rest is sorted. */
async function archiveListing(jobId: string): Promise<string[]> {
  const { code, stdout } = await execJob(jobId, 'tar -cf - -C / workspace | tar -tvf - 2>&1');
  expect(code).toBe(0);
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s+/, ''))
    .sort();
}

function expectFidelityListing(listing: string[]): void {
  const joined = listing.join('\n');
  // Guard against a vacuous equality: the listing really carries directories, links, modes and ownership.
  expect(joined).toMatch(/^drwx\S+ \S+\s+0 workspace\/empty-dir\/?$/m);
  expect(joined).toMatch(/^drwx\S+ \S+\s+0 workspace\/deep\/empty\/nested-dir\/?$/m);
  expect(joined).toMatch(/^-rwxr-xr-x \S+\s+\d+ workspace\/run\.sh$/m);
  expect(joined).toMatch(/^-rw-------\s+\S+\s+\d+ workspace\/private\.txt$/m);
  expect(joined).toMatch(/^-rw-r----- 1234\/5678\s+\d+ workspace\/group\.txt$/m);
  expect(joined).toMatch(/^l\S+ \S+\s+0 workspace\/link-to-file -> readme\.txt$/m);
  expect(joined).toMatch(/^l\S+ \S+\s+0 workspace\/link-to-dir -> docs$/m);
  expect(joined).toMatch(/^l\S+ \S+\s+0 workspace\/dangling-link -> does-not-exist$/m);
}

// ── Handover harness: real adapter and real handoverAgentRuntime, fake repository ──────────────────

type SweepRepository = Parameters<typeof sweepNomadCandidateJobs>[0]['repository'];
type AgentRow = NonNullable<Awaited<ReturnType<SweepRepository['getAgent']>>>;
type HandoverRepository = HandoverDeps['repository'];
type SessionRow = NonNullable<Awaited<ReturnType<HandoverRepository['getSession']>>>;
type PromoteInput = Parameters<HandoverRepository['promoteStandbySession']>[0];
/** The part of a session row the handover reads or writes; the fake keeps only this. */
interface FakeSession { id: string; agentId: string; status: string; runtimeRef?: string | null; stoppedAt?: Date | null }

function makeHandover(adapter: NomadRuntimeAdapter, agentId: string, candidateImage: string = IMAGE) {
  const sessions = new Map<string, FakeSession>();
  const promotions: PromoteInput[] = [];
  const calls = { startCandidate: 0, transfer: 0, discard: [] as string[], retire: [] as string[] };

  const sourceSessionId = randomUUID();
  sessions.set(sourceSessionId, { id: sourceSessionId, agentId, status: 'running', runtimeRef: `agent-${agentId}` });

  // Typed against the repository the handover really uses. Only the full session row is narrowed by a cast.
  const repository: HandoverRepository = {
    createSession: async (input) => {
      const id = randomUUID();
      sessions.set(id, { id, agentId: input.agentId, status: input.status ?? 'starting' });
      return id;
    },
    updateSession: async (id, patch) => {
      Object.assign(sessions.get(id) ?? {}, patch);
    },
    getSession: async (id) => (sessions.get(id) as SessionRow | undefined) ?? null,
    promoteStandbySession: async (input) => {
      const from = sessions.get(input.fromSessionId);
      const to = sessions.get(input.toSessionId);
      if (!from || !to || to.status !== 'standby') return { ok: false, reason: 'candidate_not_standby' };
      from.status = 'stopped';
      to.status = 'starting';
      to.runtimeRef = input.runtimeRef;
      promotions.push(input);
      return { ok: true };
    },
  };
  const runtime: HandoverDeps['runtime'] = {
    startCandidate: async (config) => { calls.startCandidate += 1; return adapter.startCandidate(config); },
    transferWorkspace: async (source, candidate) => { calls.transfer += 1; return adapter.transferWorkspace(source, candidate); },
    computeWorkspaceManifest: (ref) => adapter.computeWorkspaceManifest(ref),
    retire: async (ref) => { calls.retire.push(ref); return adapter.retire(ref); },
    stop: (ref, options) => adapter.stop(ref, options),
    // The Nomad adapter keeps the candidate's job id, so rename ignores the canonical name handover passes.
    rename: (ref) => adapter.rename(ref),
    discardCandidate: async (ref) => { calls.discard.push(ref); return adapter.discardCandidate(ref); },
  };
  const deps: HandoverDeps = {
    runtime,
    repository,
    buildCandidateConfig: (candidateSessionId, updateShortId) =>
      candidateConfig(agentId, updateShortId, candidateSessionId, candidateImage),
  };
  const run = (updateShortId: string) =>
    handoverAgentRuntime(deps, { agentId, sourceSessionId, sourceRuntimeRef: `agent-${agentId}`, updateShortId });
  return { sessions, promotions, calls, sourceSessionId, run };
}

// ── Pausing exec: holds the source tar's stdout after its first chunk so a writer can change the file ─────────

interface PauseState {
  /** 1-based index of the source-tar exec to pause (the 1st is the M1 manifest, the 2nd the transfer). */
  targetCall: number;
  /** Runs just before the paused exec starts, e.g. to create a file only that exec (and not an earlier one) reads. */
  prepare: (() => Promise<void>) | undefined;
  firstChunk: Promise<void>;
  markFirstChunk: () => void;
  released: Promise<void>;
  release: () => void;
}
function createPauseState(targetCall: number, prepare?: () => Promise<void>): PauseState {
  let markFirstChunk!: () => void;
  let release!: () => void;
  const firstChunk = new Promise<void>((resolve) => { markFirstChunk = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { targetCall, prepare, firstChunk, markFirstChunk, released, release };
}
async function* pauseAfterFirstChunk(source: AsyncIterable<Uint8Array>, state: PauseState): AsyncGenerator<Uint8Array> {
  let first = true;
  for await (const chunk of source) {
    yield chunk;
    if (first) {
      first = false;
      state.markFirstChunk();
      await state.released;
    }
  }
}

// ── Truncating exec: drops the tail of a source tar stream while the session still reports its real exit code ──

interface TruncateState {
  /** 1-based indexes of the source-tar execs whose stdout loses its tail (same counter as the pause). */
  calls: ReadonlySet<number>;
  /** Bytes let through before the rest is dropped. Keep it off a 512-byte tar block boundary. */
  keepBytes: number;
  /** How many streams were really cut, so a test can prove the fault was injected. */
  applied: number;
}
/**
 * Passes `keepBytes`, then ends the stream early, like the tail of a stdout stream going missing. It stops reading
 * at the cut: the source script now waits for stdin to close, so its stdout does not end by itself.
 */
async function* dropTail(source: AsyncIterable<Uint8Array>, state: TruncateState): AsyncGenerator<Uint8Array> {
  let kept = 0;
  for await (const chunk of source) {
    if (kept + chunk.length <= state.keepBytes) {
      kept += chunk.length;
      yield chunk;
      continue;
    }
    state.applied += 1;
    yield chunk.subarray(0, state.keepBytes - kept);
    return;
  }
}

let pause: PauseState | null = null;
let truncation: TruncateState | null = null;
let sourceTarCalls = 0;
const faultInjectingExec = async (options: NomadExecOptions): Promise<NomadExecSession> => {
  if (options.command[2] !== SOURCE_TAR_COMMAND[2]) return execInAllocation(options);
  sourceTarCalls += 1;
  const pausing = pause?.targetCall === sourceTarCalls ? pause : null;
  await pausing?.prepare?.();
  const session = await execInAllocation(options);
  if (truncation?.calls.has(sourceTarCalls)) return { ...session, stdout: dropTail(session.stdout, truncation) };
  return pausing ? { ...session, stdout: pauseAfterFirstChunk(session.stdout, pausing) } : session;
};

async function withQuotaMb<T>(quotaMb: number, body: () => Promise<T>): Promise<T> {
  const previous = process.env['AGENT_WORKSPACE_QUOTA_MB'];
  process.env['AGENT_WORKSPACE_QUOTA_MB'] = String(quotaMb);
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env['AGENT_WORKSPACE_QUOTA_MB'];
    else process.env['AGENT_WORKSPACE_QUOTA_MB'] = previous;
  }
}

// ── Suite ───────────────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!ENABLED)('NomadRuntimeAdapter update path (disposable local Nomad)', () => {
  const touchedAgents = new Set<string>();
  let adapter: NomadRuntimeAdapter;

  function newAgent(): string {
    const agentId = randomUUID();
    touchedAgents.add(agentId);
    return agentId;
  }
  async function launchSource(agentId: string): Promise<string> {
    const handle = unwrap(await adapter.launch(sourceConfig(agentId)));
    await awaitExecReady(handle.runtimeRef!);
    return handle.runtimeRef!;
  }
  async function purgeTouchedJobs(): Promise<void> {
    if (touchedAgents.size === 0) return; // nothing was created, so do not even talk to Nomad
    for (const jobId of await jobIds()) {
      for (const agentId of touchedAgents) {
        if (jobId === `agent-${agentId}` || jobId.startsWith(`agent-${agentId}-`)) await purgeJob(jobId);
      }
    }
  }

  beforeAll(async () => {
    adapter = new NomadRuntimeAdapter({ ...ADAPTER_CONFIG, execInAllocation: faultInjectingExec });
    const leader = await nomad('/v1/status/leader');
    expect(leader.ok).toBe(true);
    // The disposable Nomad has its own datacenter. Anything else here is not the Nomad the runner script started.
    const self = (await (await nomad('/v1/agent/self')).json()) as { config?: { Datacenter?: string } };
    expect(self.config?.Datacenter).toBe(DATACENTER);
    // The workspace tests need exec to work against a real allocation, so a driver problem fails here, loudly.
    const nodes = (await (await nomad('/v1/nodes')).json()) as Array<{ Status: string; Datacenter: string; Drivers: { docker?: { Healthy: boolean } } }>;
    expect(nodes.some((node) => node.Status === 'ready' && node.Datacenter === DATACENTER && node.Drivers.docker?.Healthy)).toBe(true);
  });

  afterEach(async () => {
    pause?.release();
    pause = null;
    truncation = null;
    sourceTarCalls = 0;
    await purgeTouchedJobs();
  });

  afterAll(async () => {
    await purgeTouchedJobs();
    await adapter?.shutdown();
  });

  it('rejects a floating image and a bad short id before submitting any job', async () => {
    const agentId = newAgent();
    // The code and message pin the validation itself, so a connection failure cannot satisfy these.
    const expectRefused = (res: Result<unknown, RuntimeError>, message: string): void => {
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(res.error.message).toContain(message);
    };
    const floating = await adapter.startCandidate(candidateConfig(agentId, shortId(), randomUUID(), `${IMAGE_REPOSITORY}:latest`));
    expectRefused(floating, 'requires a tagged or digest-pinned image');
    const untagged = await adapter.startCandidate(candidateConfig(agentId, shortId(), randomUUID(), IMAGE_REPOSITORY));
    expectRefused(untagged, 'requires a tagged or digest-pinned image');
    const badShort = await adapter.startCandidate(candidateConfig(agentId, 'not-hex!', randomUUID()));
    expectRefused(badShort, 'short id must be 8 hex characters');
    expect((await jobIds()).filter((id) => id.startsWith(`agent-${agentId}`))).toEqual([]);
  }, 60_000);

  it('starts a candidate on a tag pin, waits for exec, transfers the workspace and keeps every path, hash, mode, link and owner', async () => {
    const agentId = newAgent();
    const source = await launchSource(agentId);
    expect((await execJob(source, FIDELITY_SETUP)).code).toBe(0);
    expect((await execJob(source, 'printenv AGENT_RUNTIME_MODE')).stdout.trim()).toBe('');

    const sourceManifest = unwrap(await adapter.computeWorkspaceManifest(source));
    const paths = sourceManifest.map((entry) => entry.path);
    for (const expected of EXPECTED_MANIFEST_PATHS) expect(paths).toContain(expected);
    expect(sourceManifest.find((entry) => entry.path === 'empty-file')?.size).toBe(0);
    expect(sourceManifest.find((entry) => entry.path === 'data/blob.bin')?.size).toBe(65536);
    // Nothing is excluded: sandbox, web-cache, docs and .agents/skills travel too.
    expect(paths.some((p) => p.startsWith('sandbox/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('web-cache/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('docs/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('.agents/skills/'))).toBe(true);

    const short = shortId();
    const handle = unwrap(await adapter.startCandidate(candidateConfig(agentId, short)));
    const candidate = `agent-${agentId}-${short}`;
    expect(handle.runtimeRef).toBe(candidate);
    expect(handle.imageRef).toBe(IMAGE);
    expect(handle.imageDigest).toBeNull();

    // startCandidate resolved only after the allocation was running and exec worked, so exec works right away.
    expect((await execJob(candidate, 'exit 0')).code).toBe(0);
    // The candidate gets no runtime mode env: the update pauses the agent instead of gating the runtime.
    const job = await readJob(candidate);
    expect(job?.TaskGroups?.[0]?.Tasks?.[0]?.Env?.['AGENT_RUNTIME_MODE']).toBeUndefined();
    expect(job?.Meta?.['herobids.agentId']).toBe(agentId);
    expect((await execJob(candidate, 'printenv AGENT_RUNTIME_MODE')).stdout.trim()).toBe('');
    // The candidate starts with an empty workspace.
    expect((await execJob(candidate, 'ls -A /workspace | wc -l')).stdout.trim()).toBe('1'); // only sandbox/ from the image

    const { bytes } = unwrap(await adapter.transferWorkspace(source, candidate));
    expect(bytes).toBeGreaterThan(65536);

    const candidateManifest = unwrap(await adapter.computeWorkspaceManifest(candidate));
    expect(manifestsEqual(sourceManifest, candidateManifest)).toBe(true);

    const sourceListing = await archiveListing(source);
    const candidateListing = await archiveListing(candidate);
    expectFidelityListing(sourceListing);
    expect(candidateListing).toEqual(sourceListing);

    // Executable bit and content are usable, not just listed.
    expect((await execJob(candidate, '/workspace/run.sh')).stdout.trim()).toBe('run');
  }, 240_000);

  /**
   * Regression for the staging failure of 2026-12-03: Nomad 1.9.7 exec can send its exit frame before the last
   * stdout frames, so a read of a few MiB came back short (agent.update_source_unreadable, ~7 reads in 8). The
   * source script now stays alive until the caller closes stdin. Many small files plus MiB-sized ones, read
   * repeatedly: every read must be complete and identical, and the copy must match the source.
   */
  it('reads and copies a multi-MiB workspace completely every time', async () => {
    const READS = 12;
    // Size of the large file in MiB. Raise it (HEROBIDS_NOMAD_IT_LARGE_MIB=64) to run the 50 MB+ case on a Linux host.
    const largeMib = Number(process.env['HEROBIDS_NOMAD_IT_LARGE_MIB'] ?? '20');
    const agentId = newAgent();
    const source = await launchSource(agentId);
    const setup = [
      'set -e',
      'mkdir -p /workspace/data',
      'i=0; while [ $i -lt 300 ]; do head -c 8192 /dev/urandom > /workspace/data/small-$i.bin; i=$((i+1)); done',
      'head -c 6291456 /dev/urandom > /workspace/data/medium.bin',
      `head -c ${largeMib * MIB} /dev/urandom > /workspace/data/large.bin`,
    ].join('\n');
    expect((await execJob(source, setup)).code).toBe(0);

    const first = unwrap(await adapter.computeWorkspaceManifest(source));
    expect(first.reduce((sum, entry) => sum + entry.size, 0)).toBeGreaterThan((largeMib + 8) * MIB);
    for (let read = 2; read <= READS; read++) {
      const again = await adapter.computeWorkspaceManifest(source);
      expect(again.ok, `read ${read} failed: ${again.ok ? '' : again.error.message}`).toBe(true);
      if (again.ok) expect(manifestsEqual(first, again.data)).toBe(true);
    }

    const short = shortId();
    unwrap(await adapter.startCandidate(candidateConfig(agentId, short)));
    const candidate = `agent-${agentId}-${short}`;
    unwrap(await adapter.transferWorkspace(source, candidate));
    expect(manifestsEqual(first, unwrap(await adapter.computeWorkspaceManifest(candidate)))).toBe(true);
  }, 300_000);

  it('keeps long names and hard links through the busybox tar round trip', async () => {
    const agentId = newAgent();
    const source = await launchSource(agentId);
    const script = [
      'set -e',
      "LONG=$(head -c 130 /dev/zero | tr '\\0' 'n')",
      'mkdir -p /workspace/deeply-nested-directory-number-one/deeply-nested-directory-number-two/deeply-nested-directory-number-three',
      'echo long > "/workspace/$LONG.txt"',
      'echo deep > /workspace/deeply-nested-directory-number-one/deeply-nested-directory-number-two/deeply-nested-directory-number-three/file-with-a-fairly-long-name-to-pass-one-hundred-chars.txt',
      'echo base > /workspace/base.txt',
      'ln /workspace/base.txt /workspace/hard-link.txt',
    ].join('\n');
    expect((await execJob(source, script)).code).toBe(0);
    const sourceManifest = unwrap(await adapter.computeWorkspaceManifest(source));
    expect(sourceManifest.some((entry) => entry.path.length > 130)).toBe(true);
    expect(sourceManifest.some((entry) => entry.path.length > 100 && entry.path.includes('/'))).toBe(true);

    const short = shortId();
    unwrap(await adapter.startCandidate(candidateConfig(agentId, short)));
    const candidate = `agent-${agentId}-${short}`;
    unwrap(await adapter.transferWorkspace(source, candidate));
    expect(manifestsEqual(sourceManifest, unwrap(await adapter.computeWorkspaceManifest(candidate)))).toBe(true);
    expect(await archiveListing(candidate)).toEqual(await archiveListing(source));
  }, 240_000);

  it('hands over end to end: verified copy, promotion, source job purged, old allocations exited, candidate keeps its job id', async () => {
    const agentId = newAgent();
    const source = await launchSource(agentId);
    expect((await execJob(source, FIDELITY_SETUP)).code).toBe(0);
    const sourceManifest = unwrap(await adapter.computeWorkspaceManifest(source));
    const sourceListing = await archiveListing(source);

    const harness = makeHandover(adapter, agentId);
    const short = shortId();
    const candidate = `agent-${agentId}-${short}`;
    const result = await harness.run(short);
    if (!result.ok) throw new Error(`handover failed: ${JSON.stringify(result.error)}`);

    expect(result.data.runtimeRef).toBe(candidate);
    expect(result.data.imageRef).toBe(IMAGE);
    expect(result.data.imageDigest).toBeNull();
    expect(result.data.sourceRetired).toBe(true);
    expect(result.data.sourceStillRunning).toBe(false);
    expect(harness.calls.startCandidate).toBe(1);
    expect(harness.calls.retire).toEqual([source]);

    // Retire purged the old job. The candidate keeps its ID and is running.
    expect(await readJob(source)).toBeNull();
    // Retire waits for the old allocation to exit, so none can still run (an empty list means it was already collected).
    expect((await readAllocations(source)).filter((alloc) => !['complete', 'failed', 'lost'].includes(alloc.ClientStatus))).toEqual([]);
    expect(await readJob(candidate)).not.toBeNull();
    expect((await readAllocations(candidate)).some((alloc) => alloc.ClientStatus === 'running')).toBe(true);
    expect((await jobIds()).filter((id) => id.startsWith(`agent-${agentId}`))).toEqual([candidate]);

    // The repository saw the candidate's own job id and the tag pin.
    expect(harness.promotions).toHaveLength(1);
    expect(harness.promotions[0]).toMatchObject({ runtimeRef: candidate, imageRef: IMAGE, imageDigest: null });
    expect(harness.sessions.get(result.data.candidateSessionId)?.runtimeRef).toBe(candidate);

    // Workspace is intact in the promoted job.
    expect(manifestsEqual(sourceManifest, unwrap(await adapter.computeWorkspaceManifest(candidate)))).toBe(true);
    expect(await archiveListing(candidate)).toEqual(sourceListing);

    // rename() tracked the promoted job as the agent's live runtime.
    const inspected = unwrap(await adapter.inspect(candidate));
    expect(inspected).toMatchObject({ agentId, status: 'running' });
    expect(unwrap(await adapter.list()).some((entry) => entry.runtimeId === candidate && entry.agentId === agentId)).toBe(true);
    expect(unwrap(await adapter.reconcile()).orphans).not.toContain(candidate);
  }, 300_000);

  it('removeAgentRuntimes after promotion purges the live candidate job and nothing of another agent', async () => {
    const agentId = newAgent();
    const otherAgent = newAgent();
    const source = await launchSource(agentId);
    expect((await execJob(source, 'echo keep > /workspace/keep.txt')).code).toBe(0);

    const short = shortId();
    const promoted = `agent-${agentId}-${short}`;
    const result = await makeHandover(adapter, agentId).run(short);
    expect(result.ok).toBe(true);
    expect(await readJob(promoted)).not.toBeNull();

    // Another agent: a live job and a standby candidate.
    const otherLive = await launchSource(otherAgent);
    const otherShort = shortId();
    unwrap(await adapter.startCandidate(candidateConfig(otherAgent, otherShort)));
    const otherCandidate = `agent-${otherAgent}-${otherShort}`;

    // Look-alikes of agent A that must survive: a suffix that is not 8 hex, and a candidate-format job whose Meta names another agent.
    const spec = (jobId: string, metaAgentId: string) => {
      const built = buildNomadJobSpec(sourceConfig(agentId), ADAPTER_CONFIG);
      built.Job.ID = jobId;
      built.Job.Name = jobId;
      built.Job.Meta['herobids.agentId'] = metaAgentId;
      return built;
    };
    const badSuffix = `agent-${agentId}-zzzzzzzz`;
    const metaOther = `agent-${agentId}-0badc0de`;
    for (const [jobId, metaAgent] of [[badSuffix, agentId], [metaOther, otherAgent]] as const) {
      const res = await nomad(`/v1/job/${jobId}`, { method: 'PUT', body: JSON.stringify(spec(jobId, metaAgent)) });
      expect(res.ok).toBe(true);
      await res.body?.cancel();
    }

    const removed = unwrap(await adapter.removeAgentRuntimes(agentId));
    expect(removed.removed).toBe(1);
    expect(await readJob(promoted)).toBeNull();
    for (const survivor of [otherLive, otherCandidate, badSuffix, metaOther]) {
      expect(await readJob(survivor), `${survivor} must survive`).not.toBeNull();
    }
  }, 300_000);

  it('does not purge a promoted job in the Nomad candidate sweep, and purges an abandoned standby candidate', async () => {
    const promotedAgent = newAgent();
    const abandonedAgent = newAgent();
    const liveAgent = newAgent();

    const promotedSession = randomUUID();
    const promotedShort = shortId();
    unwrap(await adapter.startCandidate(candidateConfig(promotedAgent, promotedShort, promotedSession)));
    const promoted = `agent-${promotedAgent}-${promotedShort}`;

    const abandonedSession = randomUUID();
    const abandonedShort = shortId();
    unwrap(await adapter.startCandidate(candidateConfig(abandonedAgent, abandonedShort, abandonedSession)));
    const abandoned = `agent-${abandonedAgent}-${abandonedShort}`;

    const live = await launchSource(liveAgent);

    // The rows carry only what the sweep reads; each is narrowed to the real row type by a cast, the methods are typed.
    const known = new Map<string, SessionRow>([
      [promotedSession, { id: promotedSession, agentId: promotedAgent, status: 'running', runtimeRef: promoted } as SessionRow],
      [abandonedSession, { id: abandonedSession, agentId: abandonedAgent, status: 'standby', runtimeRef: null } as SessionRow],
    ]);
    const currentRef: Record<string, string> = { [promotedAgent]: promoted, [abandonedAgent]: `agent-${abandonedAgent}` };
    const repository: SweepRepository = {
      getAgent: async (id) => (id === promotedAgent || id === abandonedAgent ? ({ id } as AgentRow) : null),
      getSession: async (id) => known.get(id) ?? null,
      getActiveAgentUpdate: async () => null,
      getCurrentSession: async (id) => (currentRef[id] ? ({ id: 'current', runtimeRef: currentRef[id] } as SessionRow) : null),
      getSessionsByRuntimeRef: async (ref) => [...known.values()].filter((row) => row.runtimeRef === ref),
      isSessionRetainedByUpdate: async () => false,
    };
    const sweep = (now?: Date) => sweepNomadCandidateJobs({
      repository, adapter, purgeOrphans: false, maxOrphanPurgesPerRun: 5, ...(now ? { now } : {}),
    });

    // Fresh jobs are younger than the stale threshold, so nothing goes.
    const young = await sweep();
    expect(young.purged).toBe(0);
    expect(young.skippedYoung).toBeGreaterThanOrEqual(2);
    expect(await readJob(promoted)).not.toBeNull();
    expect(await readJob(abandoned)).not.toBeNull();

    // Past the threshold: the promoted job is kept, the abandoned standby candidate is purged, the live canonical job is untouched.
    const aged = await sweep(new Date(Date.now() + UPDATE_STALE_AFTER_MS + 60_000));
    expect(aged.errors).toBe(0);
    expect(aged.kept).toBe(1);
    expect(aged.purged).toBe(1);
    expect(await readJob(promoted)).not.toBeNull();
    expect(await readJob(abandoned)).toBeNull();
    expect(await readJob(live)).not.toBeNull();
  }, 240_000);

  describe('busy source', () => {
    it('fails a handover with agent.update_agent_busy when a writer appends during the copy, without retrying', async () => {
      const agentId = newAgent();
      const source = await launchSource(agentId);
      expect((await execJob(source, 'echo seed > /workspace/seed.txt')).code).toBe(0);
      // A background writer, like an agent tool that keeps writing while the copy runs.
      expect((await execJob(source, "nohup sh -c 'while :; do echo x >> /workspace/busy.log; sleep 0.01; done' >/dev/null 2>&1 &")).code).toBe(0);

      const harness = makeHandover(adapter, agentId);
      const short = shortId();
      const result = await harness.run(short);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(UPDATE_AGENT_BUSY_CODE);
      expect(result.error.promoted).toBe(false);
      expect(harness.calls.startCandidate).toBe(1); // busy is never retried
      expect(harness.promotions).toHaveLength(0);
      // The candidate was discarded, the source keeps running and was never retired.
      expect(await readJob(`agent-${agentId}-${short}`)).toBeNull();
      expect(harness.calls.retire).toEqual([]);
      expect((await readAllocations(source)).some((alloc) => alloc.ClientStatus === 'running')).toBe(true);
      expect([...harness.sessions.values()].find((row) => row.status === 'crashed')).toBeDefined();
    }, 240_000);

    it('maps a file that shrinks under the real busybox tar to WORKSPACE_CHANGED (computeWorkspaceManifest)', async () => {
      await withQuotaMb(256, async () => {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        expect((await execJob(source, `head -c ${SHRINK_FILE_BYTES} /dev/zero > /workspace/big.bin && echo x > /workspace/small.txt`)).code).toBe(0);

        pause = createPauseState(1);
        const pending = adapter.computeWorkspaceManifest(source);
        await withTimeout(pause.firstChunk, 60_000, 'the first chunk of the paused source tar');
        await sleep(2_000); // let tar fill the pipeline and block mid-file
        expect((await execJob(source, ': > /workspace/big.bin')).code).toBe(0);
        pause.release();

        const res = await pending;
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code, res.error.message).toBe(RUNTIME_ERROR_CODES.WORKSPACE_CHANGED);
      });
    }, 240_000);

    it('fails transferWorkspace with WORKSPACE_CHANGED when the source shrinks during the copy, and discards the candidate', async () => {
      await withQuotaMb(256, async () => {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        expect((await execJob(source, `head -c ${SHRINK_FILE_BYTES} /dev/zero > /workspace/big.bin`)).code).toBe(0);
        const short = shortId();
        const candidate = `agent-${agentId}-${short}`;
        unwrap(await adapter.startCandidate(candidateConfig(agentId, short)));

        pause = createPauseState(1); // the only source tar here is the transfer
        const pending = adapter.transferWorkspace(source, candidate);
        await withTimeout(pause.firstChunk, 60_000, 'the first chunk of the paused source tar');
        await sleep(2_000);
        expect((await execJob(source, ': > /workspace/big.bin')).code).toBe(0);
        pause.release();

        const res = await pending;
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code, res.error.message).toBe(RUNTIME_ERROR_CODES.WORKSPACE_CHANGED);
        expect(await readJob(candidate)).toBeNull();
        expect(await readJob(source)).not.toBeNull();
      });
    }, 300_000);

    /**
     * Same shrink, through the handover. The big file is created only when the transfer's tar is about to start
     * (`prepare`), so the M1 manifest before it reads a small workspace. A 48 MiB M1 stream loses its tail to the
     * Nomad exec issue described in the byte cap section almost every time, which would fail the handover at
     * source_manifest before the transfer is reached. The transfer needs no intact stream here: it ends on tar's
     * exit code. If M1 still fails with that truncation, only that failure is retried (5 attempts at most); any
     * other early failure, or an early success, is a real problem and fails the test at once.
     */
    it('fails a handover with agent.update_agent_busy when the source shrinks during the transfer, without retrying', async () => {
      const MAX_ATTEMPTS = 5;
      await withQuotaMb(256, async () => {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        let outcome: Awaited<ReturnType<ReturnType<typeof makeHandover>['run']>> | null = null;
        let harness: ReturnType<typeof makeHandover> | null = null;
        let short = '';
        let lastEarlyError = 'none';
        for (let attempt = 1; attempt <= MAX_ATTEMPTS && !outcome; attempt++) {
          expect((await execJob(source, 'rm -f /workspace/big.bin')).code).toBe(0);
          harness = makeHandover(adapter, agentId);
          short = shortId();
          sourceTarCalls = 0;
          // The 1st source tar is the M1 manifest (small workspace), the 2nd is the transfer, which finds the big file.
          pause = createPauseState(2, async () => {
            expect((await execJob(source, `head -c ${SHRINK_FILE_BYTES} /dev/zero > /workspace/big.bin`)).code).toBe(0);
          });
          const pending = harness.run(short);
          const reached = await Promise.race([
            pause.firstChunk.then(() => 'transfer' as const),
            pending.then(() => 'finished' as const),
          ]);
          if (reached === 'finished') { // the handover ended before the transfer started
            pause.release();
            const early = await pending;
            if (early.ok) throw new Error(`attempt ${attempt}: the handover succeeded without the transfer pausing`);
            lastEarlyError = `${early.error.stage} ${early.error.code} ${early.error.message}`;
            console.info(`[nomad-it] shrink attempt ${attempt}: handover ended before the transfer: ${lastEarlyError}`);
            const knownTruncation = early.error.stage === 'source_manifest'
              && early.error.code === RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED
              && early.error.message.includes('workspace archive truncated');
            if (!knownTruncation) throw new Error(`attempt ${attempt}: unexpected early failure: ${lastEarlyError}`);
            continue;
          }
          await sleep(2_000);
          expect((await execJob(source, ': > /workspace/big.bin')).code).toBe(0);
          pause.release();
          outcome = await pending;
        }
        expect(outcome, `no attempt got past the M1 manifest in ${MAX_ATTEMPTS} attempts; last early error: ${lastEarlyError}`).not.toBeNull();
        if (!outcome || !harness) throw new Error('unreachable: the outcome was asserted above');
        expect(outcome.ok, 'a shrunk source must not hand over').toBe(false);
        if (outcome.ok) return;
        expect(outcome.error.code, outcome.error.message).toBe(UPDATE_AGENT_BUSY_CODE);
        expect(outcome.error.promoted).toBe(false);
        expect(harness.calls.startCandidate).toBe(1); // busy is never retried
        expect(harness.calls.retire).toEqual([]);
        expect(await readJob(`agent-${agentId}-${short}`)).toBeNull();
        expect(await readJob(source)).not.toBeNull();
      });
    }, 600_000);
  });

  describe('byte cap', () => {
    it('refuses an over-cap workspace with WORKSPACE_TOO_LARGE in the manifest, the transfer and the handover', async () => {
      const agentId = newAgent();
      const source = await launchSource(agentId);
      // 96 MiB. With a 1 MiB quota the cap is 1 MiB + the 64 MiB tar overhead = 65 MiB, so the stream is really over the cap.
      // The margin also covers the tail Nomad 1.9.7 exec can drop from a large stream (see the next test).
      expect((await execJob(source, 'head -c 100663296 /dev/zero > /workspace/big.bin && echo x > /workspace/small.txt')).code).toBe(0);

      await withQuotaMb(1, async () => {
        const manifest = await adapter.computeWorkspaceManifest(source);
        expect(manifest.ok).toBe(false);
        if (!manifest.ok) expect(manifest.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE);

        const short = shortId();
        const candidate = `agent-${agentId}-${short}`;
        unwrap(await adapter.startCandidate(candidateConfig(agentId, short)));
        const transfer = await adapter.transferWorkspace(source, candidate);
        expect(transfer.ok).toBe(false);
        if (!transfer.ok) expect(transfer.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE);
        expect(await readJob(candidate)).toBeNull(); // transferWorkspace discards the candidate on any failure

        const harness = makeHandover(adapter, agentId);
        const handoverShort = shortId();
        const handover = await harness.run(handoverShort);
        expect(handover.ok).toBe(false);
        if (!handover.ok) {
          expect(handover.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE);
          expect(handover.error.promoted).toBe(false);
        }
        expect(harness.calls.startCandidate).toBe(1); // too large is not retried
        expect(harness.calls.retire).toEqual([]);
        expect(await readJob(`agent-${agentId}-${handoverShort}`)).toBeNull();
        expect(await readJob(source)).not.toBeNull();
      });
    }, 360_000);

    /**
     * Nomad 1.9.7 exec, on Docker Desktop, can send its exit frame before all of stdout, dropping the tail of a
     * large stream while still reporting exit 0 (reproduced with `nomad alloc exec ... cat` from about 32 MiB, and
     * not with `docker exec`). This test does not need the loss to happen, so it is a probe, not a deterministic
     * proof (the fault-injection tests below are). It pins the invariant herobids controls: every outcome is either
     * a copy whose bytes match the source, or a failure before promotion.
     */
    it('never promotes a copy that differs from the source', async () => {
      const outcomes: string[] = [];
      for (let attempt = 1; attempt <= 2; attempt++) {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        expect((await execJob(source, 'head -c 33554432 /dev/urandom > /workspace/big.bin && echo x > /workspace/small.txt')).code).toBe(0);
        const expectedHash = (await execJob(source, 'sha256sum /workspace/big.bin')).stdout.split(' ')[0];

        const harness = makeHandover(adapter, agentId);
        const short = shortId();
        const result = await harness.run(short);
        if (result.ok) {
          // A promoted copy must be byte-identical.
          expect((await execJob(`agent-${agentId}-${short}`, 'sha256sum /workspace/big.bin')).stdout.split(' ')[0]).toBe(expectedHash);
          outcomes.push(`attempt ${attempt}: promoted, ${harness.calls.startCandidate} candidate start(s)`);
        } else {
          expect(result.error.promoted).toBe(false);
          expect(harness.promotions).toHaveLength(0);
          expect(harness.calls.retire).toEqual([]);
          expect(await readJob(source)).not.toBeNull();
          expect(await readJob(`agent-${agentId}-${short}`)).toBeNull();
          outcomes.push(`attempt ${attempt}: refused (${result.error.code}) at ${result.error.stage}`);
        }
        await purgeTouchedJobs();
      }
      console.info(`[nomad-it] truncated-stream outcomes\n${outcomes.join('\n')}`);
    }, 360_000);

    describe('a source stream that loses its tail while the session reports exit 0', () => {
      // 200 KiB of incompressible data, so the archive is far larger than the cut. 100_003 is not a multiple of 512,
      // so the cut always lands inside a tar block and no clean end-of-archive can be mistaken for the real one.
      const SMALL_FILE_SETUP = 'head -c 204800 /dev/urandom > /workspace/data.bin && echo x > /workspace/small.txt';
      const KEEP_BYTES = 100_003;

      async function expectRefusedBeforePromotion(
        agentId: string,
        source: string,
        short: string,
        harness: ReturnType<typeof makeHandover>,
      ): Promise<void> {
        expect(harness.promotions).toHaveLength(0);
        expect(harness.calls.retire).toEqual([]);
        expect(await readJob(`agent-${agentId}-${short}`)).toBeNull(); // the candidate is discarded
        expect(await readJob(source)).not.toBeNull(); // the source was never retired
        expect((await readAllocations(source)).some((alloc) => alloc.ClientStatus === 'running')).toBe(true);
        const candidateRows = [...harness.sessions.values()].filter((row) => row.id !== harness.sourceSessionId);
        expect(candidateRows.map((row) => row.status)).toEqual(['crashed']); // marked ended, never started
      }

      it('refuses the handover at source_manifest when the M1 manifest stream is truncated', async () => {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        expect((await execJob(source, SMALL_FILE_SETUP)).code).toBe(0);

        truncation = { calls: new Set([1]), keepBytes: KEEP_BYTES, applied: 0 }; // the 1st source tar is the M1 manifest
        const harness = makeHandover(adapter, agentId);
        const short = shortId();
        const result = await harness.run(short);

        expect(truncation.applied, 'the fault was not injected').toBe(1);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.stage).toBe('source_manifest');
        expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED);
        expect(result.error.message).toContain('workspace archive truncated');
        expect(result.error.promoted).toBe(false);
        expect(harness.calls.startCandidate).toBe(1); // a failed read is not retried
        await expectRefusedBeforePromotion(agentId, source, short, harness);
      }, 240_000);

      it('refuses the handover at transfer when the copy stream is truncated, on the retry too', async () => {
        const agentId = newAgent();
        const source = await launchSource(agentId);
        expect((await execJob(source, SMALL_FILE_SETUP)).code).toBe(0);

        // Source tar calls: 1 M1 manifest, 2 transfer (cut), then the retry: 3 M1 manifest, 4 transfer (cut).
        truncation = { calls: new Set([2, 4]), keepBytes: KEEP_BYTES, applied: 0 };
        const harness = makeHandover(adapter, agentId);
        const short = shortId();
        const result = await harness.run(short);

        expect(truncation.applied, 'the fault was not injected on both transfer attempts').toBe(2);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.stage).toBe('transfer');
        expect(result.error.code).toBe(UPDATE_TRANSFER_FAILED_CODE);
        expect(result.error.promoted).toBe(false);
        expect(harness.calls.startCandidate).toBe(2); // one automatic retry with a clean candidate, then the refusal
        await expectRefusedBeforePromotion(agentId, source, short, harness);
      }, 300_000);
    });
  });

  describe('candidate readiness', () => {
    it('purges a candidate that cannot be placed once the readiness timeout passes', async () => {
      const agentId = newAgent();
      const impatient = new NomadRuntimeAdapter({ ...ADAPTER_CONFIG, candidateReadyTimeoutMs: 4_000, candidateReadyPollIntervalMs: 500 });
      try {
        const short = shortId();
        const config = candidateConfig(agentId, short);
        // More memory than the node has, so the job registers but is never placed.
        const unplaceable = { ...config, resources: { ...RESOURCES, memoryLimitMb: 900_000, memoryReservationMb: 900_000 } };
        const res = await impatient.startCandidate(unplaceable);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
          expect(res.error.message).toContain('not ready within');
          expect(res.error.context?.['runtimeRef']).toBeUndefined(); // purged, nothing left for the caller
        }
        expect(await readJob(`agent-${agentId}-${short}`)).toBeNull();
      } finally {
        await impatient.shutdown();
      }
    }, 120_000);

    it.skipIf(!EXIT_IMAGE)('fails fast and purges a candidate whose allocation ends before it ran', async () => {
      const agentId = newAgent();
      const short = shortId();
      const started = Date.now();
      const res = await adapter.startCandidate(candidateConfig(agentId, short, randomUUID(), EXIT_IMAGE!));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
        expect(res.error.message).toContain('ended before it was ready');
      }
      expect(Date.now() - started).toBeLessThan(60_000); // far below the 90 s timeout
      expect(await readJob(`agent-${agentId}-${short}`)).toBeNull();
    }, 120_000);
  });
});
