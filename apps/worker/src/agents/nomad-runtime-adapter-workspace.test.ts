import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';
import { NomadRuntimeAdapter } from './nomad-runtime-adapter.js';
import type { NomadRuntimeAdapterConfig } from './nomad-runtime-adapter.js';
import type { NomadClient } from './nomad-client.js';
import type { NomadExecOptions, NomadExecSession } from './nomad-exec.js';
import { manifestsEqual } from './workspace-manifest.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Candidate IDs need a UUID agent ID, as in production.
const AGENT_ID = '11111111-2222-3333-4444-555555555555';
const SOURCE_JOB = `agent-${AGENT_ID}`;
const CANDIDATE_JOB = `agent-${AGENT_ID}-abcdef12`;
const SOURCE_ALLOC = 'alloc-source';
const CANDIDATE_ALLOC = 'alloc-candidate';

const adapterBase: NomadRuntimeAdapterConfig = {
  nomadAddr: 'http://127.0.0.1:4646',
  datacenters: ['dc1'],
  namespace: 'herobids-agents',
  agentImage: 'registry.example/herobids-agent@sha256:' + 'a'.repeat(64),
  candidateReadyTimeoutMs: 10_000,
  candidateReadyPollIntervalMs: 1_000,
  defaultResources: { memoryLimitMb: 512, cpuShares: 256, tempStorageMb: 100, maxProcesses: 50 },
};

const DIGEST_IMAGE = 'registry.example/herobids-agent@sha256:' + 'b'.repeat(64);
const TAG_IMAGE = 'registry.example/herobids-agent:sha-0123abc';

function candidateConfig(image: string) {
  return {
    agentId: AGENT_ID,
    sessionId: 'session-candidate',
    image,
    env: {},
    labels: {},
    resources: { memoryLimitMb: 512, cpuShares: 256, maxProcesses: 50, tempStorageMb: 100 },
    updateShortId: 'abcdef12',
  };
}

/** Exec session that exits at once with the given code, as an accepted no-op command does. */
function exitingSession(exitCode: number): NomadExecSession {
  return {
    stdout: (async function* (): AsyncGenerator<Uint8Array> {})(),
    exitCode: Promise.resolve(exitCode),
    write: async () => undefined,
    closeStdin: async () => undefined,
    discardStdout: () => undefined,
    close: () => undefined,
  };
}

/** Exec seam that accepts every command, standing in for an allocation that is ready for exec. */
function execProbeSeam(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => exitingSession(0));
}

let tempRoot: string;
let sourceRoot: string;
let candidateRoot: string;
let savedQuota: string | undefined;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nomad-transfer-'));
  sourceRoot = join(tempRoot, 'source');
  candidateRoot = join(tempRoot, 'candidate');
  await mkdir(join(sourceRoot, 'workspace', 'nested', 'deeper'), { recursive: true });
  await mkdir(join(candidateRoot, 'workspace'), { recursive: true });
  await writeFile(join(sourceRoot, 'workspace', 'notes.md'), 'hello workspace\n');
  await writeFile(join(sourceRoot, 'workspace', 'nested', 'data.bin'), Buffer.alloc(200_000, 9));
  await writeFile(join(sourceRoot, 'workspace', 'nested', 'deeper', 'empty.txt'), '');
  savedQuota = process.env['AGENT_WORKSPACE_QUOTA_MB'];
});

afterEach(async () => {
  if (savedQuota === undefined) delete process.env['AGENT_WORKSPACE_QUOTA_MB'];
  else process.env['AGENT_WORKSPACE_QUOTA_MB'] = savedQuota;
  await rm(tempRoot, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeNomad {
  request: ReturnType<typeof vi.fn>;
  calls: Array<{ path: string; method: string; body?: string }>;
}

/**
 * Fake Nomad HTTP API that returns the given allocations per job and accepts writes. A purged job's allocations
 * report `complete` afterwards, as Nomad does once the allocation has exited.
 */
function fakeNomad(allocationsByJob: Record<string, Array<{ ID: string; ClientStatus: string }>>): FakeNomad {
  const calls: FakeNomad['calls'] = [];
  const purged = new Set<string>();
  const request = vi.fn(async (path: string, options: { method: string; body?: string }) => {
    calls.push({ path, method: options.method, body: options.body });
    if (options.method === 'DELETE') {
      purged.add(decodeURIComponent(path.split('/v1/job/')[1]!.split('?')[0]!));
    }
    if (options.method === 'GET' && path.includes('/allocations')) {
      const jobId = decodeURIComponent(path.split('/v1/job/')[1]!.split('/allocations')[0]!);
      const allocations = allocationsByJob[jobId] ?? [];
      return jsonResponse(purged.has(jobId) ? allocations.map((a) => ({ ...a, ClientStatus: 'complete' })) : allocations, 200);
    }
    return jsonResponse({}, 200);
  });
  return { request, calls };
}

function buildAdapter(
  nomad: FakeNomad,
  execInAllocation: NonNullable<NomadRuntimeAdapterConfig['execInAllocation']>,
): NomadRuntimeAdapter {
  return new NomadRuntimeAdapter({
    ...adapterBase,
    nomadClient: { request: nomad.request } as unknown as NomadClient,
    execInAllocation,
  });
}

function runningAllocations(): Record<string, Array<{ ID: string; ClientStatus: string }>> {
  return {
    [SOURCE_JOB]: [{ ID: SOURCE_ALLOC, ClientStatus: 'running' }],
    [CANDIDATE_JOB]: [{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }],
  };
}

interface LocalExecOptions {
  /** Deliver only the first N bytes of stdout, then end it. The process still exits 0. */
  truncateStdoutAt?: number;
}

/**
 * Runs the exec command as a real local process. `-C /` and `/workspace` are redirected into the
 * temp root, so the real tar and tar -x run against a temp directory.
 */
function spawnLocalExec(options: NomadExecOptions, root: string, local: LocalExecOptions): NomadExecSession {
  const command = options.command.map((arg, index) => {
    if (index > 0 && options.command[index - 1] === '-C' && arg === '/') return root;
    // The transfer's target runs `cd /workspace` inside a shell script, and the source read wraps tar in one.
    if (options.command[0] === 'sh' && index === 2) {
      return arg.replaceAll('/workspace', `${root}/workspace`).replaceAll('-C / ', `-C ${root} `);
    }
    return arg;
  });
  // macOS tar adds AppleDouble ._ files unless told not to. The Linux allocation tar does not.
  const child = spawn(command[0]!, command.slice(1), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  child.stdin.on('error', () => undefined);
  child.stderr.resume();

  const stdout = new PassThrough();
  stdout.on('error', () => undefined);
  let sent = 0;
  let ended = false;
  const endStdout = (): void => {
    if (!ended && !stdout.destroyed) {
      ended = true;
      stdout.end();
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    if (stdout.destroyed || ended) return;
    if (local.truncateStdoutAt === undefined) {
      stdout.write(chunk);
      return;
    }
    const remaining = local.truncateStdoutAt - sent;
    const slice = chunk.subarray(0, Math.max(0, remaining));
    sent += slice.length;
    if (slice.length > 0) stdout.write(slice);
    if (sent >= local.truncateStdoutAt) endStdout();
  });
  child.stdout.on('end', endStdout);

  const exitCode = new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? -1));
  });
  exitCode.catch(() => undefined);

  return {
    stdout,
    exitCode,
    async write(chunk: Uint8Array): Promise<void> {
      if (!child.stdin.write(chunk)) await once(child.stdin, 'drain');
    },
    async closeStdin(): Promise<void> {
      child.stdin.end();
    },
    discardStdout(): void {
      stdout.destroy();
      child.stdout.resume();
    },
    close(): void {
      child.kill();
    },
  };
}

/** Exec seam that serves each allocation from a local directory. */
function localExecSeam(
  roots: Record<string, string>,
  local: Record<string, LocalExecOptions> = {},
): ReturnType<typeof vi.fn> {
  return vi.fn(async (options: NomadExecOptions) => {
    const root = roots[options.allocId];
    if (!root) throw new Error(`no allocation ${options.allocId}`);
    return spawnLocalExec(options, root, local[options.allocId] ?? {});
  });
}

const sourceRef = SOURCE_JOB;
const candidateRef = CANDIDATE_JOB;

describe('NomadRuntimeAdapter workspace transfer (T2)', () => {
  it('transfers the workspace and the candidate manifest matches the source', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = localExecSeam({ [SOURCE_ALLOC]: sourceRoot, [CANDIDATE_ALLOC]: candidateRoot });
    const adapter = buildAdapter(nomad, exec);

    const transfer = await adapter.transferWorkspace(sourceRef, candidateRef);
    expect(transfer.ok).toBe(true);
    if (transfer.ok) expect(transfer.data.bytes).toBeGreaterThan(200_000);

    expect(await readFile(join(candidateRoot, 'workspace', 'notes.md'), 'utf8')).toBe('hello workspace\n');

    const sourceManifest = await adapter.computeWorkspaceManifest(sourceRef);
    const candidateManifest = await adapter.computeWorkspaceManifest(candidateRef);
    expect(sourceManifest.ok && candidateManifest.ok).toBe(true);
    if (!sourceManifest.ok || !candidateManifest.ok) return;
    expect(sourceManifest.data.map((e) => e.path)).toEqual(['nested/data.bin', 'nested/deeper/empty.txt', 'notes.md']);
    expect(manifestsEqual(sourceManifest.data, candidateManifest.data)).toBe(true);
  });

  it('fails the update when the stream is truncated, because the manifests differ', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = localExecSeam(
      { [SOURCE_ALLOC]: sourceRoot, [CANDIDATE_ALLOC]: candidateRoot },
      // Cut the archive mid-file. The source tar still exits 0, so only the manifest can catch it.
      { [SOURCE_ALLOC]: { truncateStdoutAt: 1024 + 512 } },
    );
    const adapter = buildAdapter(nomad, exec);

    const transfer = await adapter.transferWorkspace(sourceRef, candidateRef);
    let safe = transfer.ok;
    if (transfer.ok) {
      const sourceManifest = await adapter.computeWorkspaceManifest(sourceRef);
      const candidateManifest = await adapter.computeWorkspaceManifest(candidateRef);
      safe =
        sourceManifest.ok &&
        candidateManifest.ok &&
        manifestsEqual(sourceManifest.data, candidateManifest.data);
    }
    expect(safe).toBe(false);
  });

  it('manifest check fails on any mismatch after transfer', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = localExecSeam({ [SOURCE_ALLOC]: sourceRoot, [CANDIDATE_ALLOC]: candidateRoot });
    const adapter = buildAdapter(nomad, exec);

    expect((await adapter.transferWorkspace(sourceRef, candidateRef)).ok).toBe(true);
    await writeFile(join(candidateRoot, 'workspace', 'notes.md'), 'tampered\n');

    const sourceManifest = await adapter.computeWorkspaceManifest(sourceRef);
    const candidateManifest = await adapter.computeWorkspaceManifest(candidateRef);
    expect(sourceManifest.ok && candidateManifest.ok).toBe(true);
    if (!sourceManifest.ok || !candidateManifest.ok) return;
    expect(manifestsEqual(sourceManifest.data, candidateManifest.data)).toBe(false);
  });

  it('fails with WORKSPACE_TRANSFER_FAILED and discards the candidate when exec fails', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = vi.fn(async () => {
      throw new Error('exec connection refused');
    });
    const adapter = buildAdapter(nomad, exec);

    const result = await adapter.transferWorkspace(sourceRef, candidateRef);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED);

    const purge = nomad.calls.find((call) => call.method === 'DELETE');
    expect(purge?.path).toContain(`/v1/job/${encodeURIComponent(CANDIDATE_JOB)}`);
    expect(purge?.path).toContain('purge=true');
  });

  it('fails when the candidate tar exits non-zero', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = vi.fn(async (options: NomadExecOptions) => {
      const session = spawnLocalExec(options, candidateRoot, {});
      if (options.allocId === CANDIDATE_ALLOC) {
        // Replace the extract with a command that exits non-zero after reading stdin.
        session.close();
        return spawnLocalExec({ ...options, command: ['sh', '-c', 'cat >/dev/null; exit 2'] }, candidateRoot, {});
      }
      return spawnLocalExec(options, sourceRoot, {});
    });
    const adapter = buildAdapter(nomad, exec);

    const result = await adapter.transferWorkspace(sourceRef, candidateRef);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED);
  });

  it('refuses an over-limit workspace before copying, with WORKSPACE_TOO_LARGE', async () => {
    // A 1 MB quota gives a cap of about 65 MiB. The file is non-zero so tar cannot store it as a
    // sparse map, which would shrink the stream and skip the cap.
    process.env['AGENT_WORKSPACE_QUOTA_MB'] = '1';
    await writeFile(join(sourceRoot, 'workspace', 'big.img'), Buffer.alloc(70 * 1024 * 1024, 1));
    const nomad = fakeNomad(runningAllocations());
    const exec = localExecSeam({ [SOURCE_ALLOC]: sourceRoot });
    const adapter = buildAdapter(nomad, exec);

    const result = await adapter.computeWorkspaceManifest(sourceRef);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE);
  });

  it('computeWorkspaceManifest reports a non-zero tar exit as a manifest failure', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = vi.fn(async (options: NomadExecOptions) =>
      spawnLocalExec({ ...options, command: ['sh', '-c', 'exit 3'] }, sourceRoot, {}),
    );
    const adapter = buildAdapter(nomad, exec);

    const result = await adapter.computeWorkspaceManifest(sourceRef);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED);
  });
});

describe('NomadRuntimeAdapter source tar "file changed" mapping', () => {
  /** Exec session whose process wrote `output` to stdout and then exited with `exitCode`. */
  function sessionWith(exitCode: number, output: Uint8Array = new Uint8Array()): NomadExecSession {
    return {
      stdout: (async function* (): AsyncGenerator<Uint8Array> {
        if (output.length > 0) yield output;
      })(),
      exitCode: Promise.resolve(exitCode),
      write: async () => undefined,
      closeStdin: async () => undefined,
      discardStdout: () => undefined,
      close: () => undefined,
    };
  }

  /** Source allocation exits with `sourceExit`. The candidate extract accepts everything and exits 0. */
  function execWithSourceExit(sourceExit: number, sourceOutput?: Uint8Array): ReturnType<typeof vi.fn> {
    return vi.fn(async (options: NomadExecOptions) =>
      options.allocId === SOURCE_ALLOC ? sessionWith(sourceExit, sourceOutput) : sessionWith(0),
    );
  }

  it('reports WORKSPACE_CHANGED when the source tar exits with the changed-file status during the transfer', async () => {
    const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithSourceExit(75, new Uint8Array(1024)));

    const result = await adapter.transferWorkspace(sourceRef, candidateRef);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_CHANGED);
  });

  it('keeps an ordinary source tar failure a transfer error', async () => {
    const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithSourceExit(1));

    const result = await adapter.transferWorkspace(sourceRef, candidateRef);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED);
  });

  it('reports WORKSPACE_CHANGED when the changed-file status ends a manifest read cleanly', async () => {
    const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithSourceExit(75, new Uint8Array(1024)));

    const result = await adapter.computeWorkspaceManifest(sourceRef);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_CHANGED);
  });

  it('reports WORKSPACE_CHANGED when tar aborts mid-archive, so the archive is cut short before the exit code', async () => {
    // busybox tar dies on a shrunk file after writing only part of the entry. 512 bytes of non-zero data is a bad header.
    const cutShort = new Uint8Array(700).fill(7);
    const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithSourceExit(75, cutShort));

    const result = await adapter.computeWorkspaceManifest(sourceRef);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_CHANGED);
  });

  it('keeps a cut-short archive with any other exit code a manifest failure', async () => {
    const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithSourceExit(1, new Uint8Array(700).fill(7)));

    const result = await adapter.computeWorkspaceManifest(sourceRef);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED);
  });

  describe('a source tar that exited before the stdin close', () => {
    /** Complete empty archive, then exit 2, with the socket already gone when the caller closes stdin. */
    function exitedSession(): NomadExecSession {
      return { ...sessionWith(2, new Uint8Array(1024)), closeStdin: async () => { throw new Error('exec connection is not open'); } };
    }
    function execWithExitedSource(): ReturnType<typeof vi.fn> {
      return vi.fn(async (options: NomadExecOptions) =>
        options.allocId === SOURCE_ALLOC ? exitedSession() : sessionWith(0),
      );
    }

    it('reports tar’s exit code in the manifest failure, not the failed stdin close', async () => {
      const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithExitedSource());

      const result = await adapter.computeWorkspaceManifest(sourceRef);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED);
        expect(result.error.message).toContain('tar exited with 2');
      }
    });

    it('reports the source exit code in the transfer failure, not the failed stdin close', async () => {
      const adapter = buildAdapter(fakeNomad(runningAllocations()), execWithExitedSource());

      const result = await adapter.transferWorkspace(sourceRef, candidateRef);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED);
        expect(result.error.message).toContain('source=2');
      }
    });
  });

  it('reads the source through the changed-file wrapper, with plain tar semantics for a quiet workspace', async () => {
    const nomad = fakeNomad(runningAllocations());
    const exec = localExecSeam({ [SOURCE_ALLOC]: sourceRoot, [CANDIDATE_ALLOC]: candidateRoot });
    const adapter = buildAdapter(nomad, exec);

    const manifest = await adapter.computeWorkspaceManifest(sourceRef);

    expect(manifest.ok).toBe(true);
    const sourceCall = exec.mock.calls.map((call) => call[0] as NomadExecOptions).find((o) => o.allocId === SOURCE_ALLOC);
    expect(sourceCall?.command.slice(0, 2)).toEqual(['sh', '-c']);
  });
});

describe('NomadRuntimeAdapter candidate lifecycle', () => {
  it('startCandidate submits agent-<agentId>-<shortId> with Attempts 0 and no runtime mode env', async () => {
    const nomad = fakeNomad({ [CANDIDATE_JOB]: [{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }] });
    const adapter = buildAdapter(nomad, execProbeSeam());

    const result = await adapter.startCandidate({ ...candidateConfig(DIGEST_IMAGE), env: { FOO: 'bar' } });

    expect(result.ok).toBe(true);
    const put = nomad.calls.find((call) => call.method === 'PUT');
    expect(put?.path).toContain(`/v1/job/${encodeURIComponent(CANDIDATE_JOB)}`);
    const body = JSON.parse(put!.body!) as {
      Job: {
        ID: string;
        TaskGroups: Array<{ RestartPolicy: { Attempts: number }; Tasks: Array<{ Env: Record<string, string> }> }>;
      };
    };
    expect(body.Job.ID).toBe(CANDIDATE_JOB);
    expect(body.Job.TaskGroups[0]!.RestartPolicy.Attempts).toBe(0);
    expect(body.Job.TaskGroups[0]!.Tasks[0]!.Env).toMatchObject({ FOO: 'bar' });
    expect(body.Job.TaskGroups[0]!.Tasks[0]!.Env).not.toHaveProperty('AGENT_RUNTIME_MODE');
  });

  it('startCandidate records the digest of a digest-pinned ref as the image identity', async () => {
    const nomad = fakeNomad({ [CANDIDATE_JOB]: [{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }] });
    const adapter = buildAdapter(nomad, execProbeSeam());

    const result = await adapter.startCandidate(candidateConfig(DIGEST_IMAGE));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toMatchObject({ imageRef: DIGEST_IMAGE, imageDigest: 'sha256:' + 'b'.repeat(64), runtimeRef: CANDIDATE_JOB });
    }
  });

  it('startCandidate accepts the operator tag pin and uses the ref as identity, with no digest', async () => {
    const nomad = fakeNomad({ [CANDIDATE_JOB]: [{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }] });
    const adapter = buildAdapter(nomad, execProbeSeam());

    const result = await adapter.startCandidate(candidateConfig(TAG_IMAGE));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toMatchObject({ imageRef: TAG_IMAGE, imageDigest: null, runtimeRef: CANDIDATE_JOB });
    }
    const put = nomad.calls.find((call) => call.method === 'PUT');
    const body = JSON.parse(put!.body!) as { Job: { TaskGroups: Array<{ Tasks: Array<{ Config: { image: string } }> }> } };
    expect(body.Job.TaskGroups[0]!.Tasks[0]!.Config.image).toBe(TAG_IMAGE);
  });

  it.each([
    ['a latest tag', 'registry.example/herobids-agent:latest'],
    ['an untagged ref', 'registry.example/herobids-agent'],
  ])('startCandidate refuses %s without submitting a job', async (_name, image) => {
    const nomad = fakeNomad({});
    const adapter = buildAdapter(nomad, execProbeSeam());

    const result = await adapter.startCandidate(candidateConfig(image));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
    expect(nomad.calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('startCandidate names the job in the error when the submit fails, so the handover can discard a job the request may have registered', async () => {
    const nomad = fakeNomad({});
    nomad.request.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
    const adapter = buildAdapter(nomad, execProbeSeam());
    const result = await adapter.startCandidate(candidateConfig(TAG_IMAGE));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(result.error.context).toMatchObject({ runtimeRef: CANDIDATE_JOB });
    }
  });
  it('discardCandidate refuses a non-candidate job so the live agent cannot be purged', async () => {
    const nomad = fakeNomad({});
    const adapter = buildAdapter(nomad, localExecSeam({}));

    const result = await adapter.discardCandidate(SOURCE_JOB);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_FAILED);
    expect(nomad.calls.some((call) => call.method === 'DELETE')).toBe(false);
  });

  it('discardCandidate purges a candidate job and treats 404 as already discarded', async () => {
    const nomad = fakeNomad({});
    nomad.request.mockImplementationOnce(async () => new Response(null, { status: 404 }));
    const adapter = buildAdapter(nomad, localExecSeam({}));

    const result = await adapter.discardCandidate(CANDIDATE_JOB);
    expect(result.ok).toBe(true);
  });

  it('purges the replaced job on retire and lists the promoted candidate only after rename', async () => {
    const nomad = fakeNomad(runningAllocations());
    const jobs = [{ ID: CANDIDATE_JOB, Status: 'running', JobSummary: { Children: { Running: 1, Pending: 0, Dead: 0 } } }];
    const request = vi.fn(async (path: string, options: { method: string; body?: string }) => {
      if (options.method === 'GET' && path.startsWith('/v1/jobs')) return jsonResponse(jobs, 200);
      return nomad.request(path, options);
    });
    const adapter = new NomadRuntimeAdapter({
      ...adapterBase,
      nomadClient: { request } as unknown as NomadClient,
      execInAllocation: localExecSeam({}),
    });

    // A standby candidate is not the agent's live job.
    expect(await adapter.list()).toEqual({ ok: true, data: [] });

    const retired = await adapter.retire(SOURCE_JOB);
    expect(retired.ok).toBe(true);
    expect(nomad.calls.some((c) => c.method === 'DELETE' && c.path.startsWith(`/v1/job/${SOURCE_JOB}`) && c.path.includes('purge=true'))).toBe(true);

    // Nomad jobs cannot be renamed, so the ref the row stores stays the candidate job ID.
    const renamed = await adapter.rename(CANDIDATE_JOB, 'herobids-agent-agent-1');
    expect(renamed).toEqual({ ok: true, data: CANDIDATE_JOB });
    expect(await adapter.list()).toEqual({
      ok: true,
      data: [{ runtimeId: CANDIDATE_JOB, agentId: AGENT_ID, status: 'running' }],
    });
  });
});

describe('NomadRuntimeAdapter candidate readiness', () => {
  const TIMEOUT_MS = adapterBase.candidateReadyTimeoutMs;
  const POLL_MS = adapterBase.candidateReadyPollIntervalMs;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Fake Nomad whose candidate allocation reports the given client statuses, one per poll, then repeats the last. */
  function nomadWithCandidateStatuses(statuses: string[]): FakeNomad & { allocationPolls: () => number } {
    let polls = 0;
    let purged = false;
    const calls: FakeNomad['calls'] = [];
    const request = vi.fn(async (path: string, options: { method: string; body?: string }) => {
      calls.push({ path, method: options.method, body: options.body });
      if (options.method === 'DELETE') purged = true;
      if (options.method === 'GET' && path.includes('/allocations')) {
        // Once purged, the allocation ends; the next start-up goes back to the scripted statuses.
        const status = purged ? 'complete' : statuses[Math.min(polls, statuses.length - 1)]!;
        if (!purged) polls += 1;
        else purged = false;
        return jsonResponse([{ ID: CANDIDATE_ALLOC, ClientStatus: status }], 200);
      }
      return jsonResponse({}, 200);
    });
    return { request, calls, allocationPolls: () => polls };
  }

  it('waits through a pending allocation and resolves once it is running', async () => {
    const nomad = nomadWithCandidateStatuses(['pending', 'pending', 'running']);
    const adapter = buildAdapter(nomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    let settled = false;
    void started.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const result = await started;

    expect(result.ok).toBe(true);
    expect(nomad.allocationPolls()).toBe(3);
  });

  it('retries exec on a running allocation that does not accept it yet', async () => {
    const nomad = nomadWithCandidateStatuses(['running']);
    const exec = vi.fn()
      .mockRejectedValueOnce(new Error('websocket closed before open'))
      .mockImplementation(async () => exitingSession(0));
    const adapter = buildAdapter(nomad, exec);

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const result = await started;

    expect(result.ok).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('fails with LAUNCH_FAILED and purges the candidate job when it is not ready in time', async () => {
    const nomad = nomadWithCandidateStatuses(['pending']);
    const adapter = buildAdapter(nomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + POLL_MS);
    const result = await started;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(result.error.message).toContain(`${TIMEOUT_MS}ms`);
    }
    // Bounded: the wait does not poll past the deadline.
    expect(nomad.allocationPolls()).toBeLessThanOrEqual(TIMEOUT_MS / POLL_MS + 1);
    const purge = nomad.calls.find((call) => call.method === 'DELETE');
    expect(purge?.path).toContain(`/v1/job/${encodeURIComponent(CANDIDATE_JOB)}`);
    expect(purge?.path).toContain('purge=true');
  });

  it('fails when exec never becomes available on a running allocation', async () => {
    const nomad = nomadWithCandidateStatuses(['running']);
    const exec = vi.fn(async () => {
      throw new Error('exec refused');
    });
    const adapter = buildAdapter(nomad, exec);

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + POLL_MS);
    const result = await started;

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(result.error.message).toContain('exec refused');
    }
  });

  it('waits again when the retry path discards the candidate and starts it afresh', async () => {
    const nomad = nomadWithCandidateStatuses(['pending', 'running', 'pending', 'running']);
    const adapter = buildAdapter(nomad, execProbeSeam());

    const first = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await first).ok).toBe(true);

    expect((await adapter.discardCandidate(CANDIDATE_JOB)).ok).toBe(true);

    const second = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect((await second).ok).toBe(true);

    expect(nomad.calls.filter((call) => call.method === 'PUT')).toHaveLength(2);
    expect(nomad.allocationPolls()).toBe(4);
  });
});

describe('NomadRuntimeAdapter candidate readiness failures', () => {
  const TIMEOUT_MS = adapterBase.candidateReadyTimeoutMs;
  const POLL_MS = adapterBase.candidateReadyPollIntervalMs;
  const REQUEST_TIMEOUT_MS = 30_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Fake Nomad with a fixed allocation list for the candidate. A failing purge returns 500 for the first `failPurges` DELETEs. */
  function nomadWith(allocations: Array<{ ID: string; ClientStatus: string }>, failPurges = 0) {
    const calls: FakeNomad['calls'] = [];
    let purgesSeen = 0;
    let purged = false;
    const request = vi.fn(async (path: string, options: { method: string; body?: string }) => {
      calls.push({ path, method: options.method, body: options.body });
      // A purged job's allocation ends, so the exit wait after a successful purge sees it terminal.
      if (options.method === 'GET' && path.includes('/allocations')) {
        return jsonResponse(purged ? allocations.map((a) => ({ ...a, ClientStatus: 'complete' })) : allocations, 200);
      }
      if (options.method === 'DELETE') {
        purgesSeen += 1;
        if (purgesSeen <= failPurges) return jsonResponse({}, 500);
        purged = true;
      }
      return jsonResponse({}, 200);
    });
    return { request, calls, purgeCalls: () => calls.filter((call) => call.method === 'DELETE').length };
  }

  function buildWithRequestTimeout(
    nomad: { request: FakeNomad['request'] },
    exec: NonNullable<NomadRuntimeAdapterConfig['execInAllocation']>,
  ): NomadRuntimeAdapter {
    return new NomadRuntimeAdapter({
      ...adapterBase,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      nomadClient: { request: nomad.request } as unknown as NomadClient,
      execInAllocation: exec,
    });
  }

  it('retries the purge once after a readiness timeout and succeeds without a leftover ref', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'pending' }], 1);
    const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + POLL_MS);
    const result = await started;

    expect(nomad.purgeCalls()).toBe(2);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.context).not.toHaveProperty('runtimeRef');
  });

  it('returns the job as runtimeRef in the error context when the purge fails twice', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'pending' }], 5);
    const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + POLL_MS);
    const result = await started;

    expect(nomad.purgeCalls()).toBe(2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(result.error.context).toMatchObject({ runtimeRef: CANDIDATE_JOB });
    }
  });

  it.each(['failed', 'complete', 'lost'])('fails at once, without waiting out the timeout, when the allocation is %s', async (status) => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: status }]);
    const exec = execProbeSeam();
    const adapter = buildAdapter(nomad as unknown as FakeNomad, exec);

    // No timer advance: the call settles on the first poll, because nothing waits.
    const result = await adapter.startCandidate(candidateConfig(TAG_IMAGE));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
      expect(result.error.message).toContain(status);
    }
    expect(exec).not.toHaveBeenCalled();
    expect(nomad.purgeCalls()).toBe(1);
  });

  it('waits one poll interval before retrying a failed purge, not retrying at once', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'failed' }], 1);
    const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(0);
    expect(nomad.purgeCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(nomad.purgeCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(nomad.purgeCalls()).toBe(2);
    const result = await started;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.context).not.toHaveProperty('runtimeRef');
  });

  it('does not wait after the last purge attempt fails', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'failed' }], 5);
    const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const result = await started;

    expect(nomad.purgeCalls()).toBe(2);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.context).toMatchObject({ runtimeRef: CANDIDATE_JOB });
  });

  it('keeps waiting while a failed allocation has a pending replacement', async () => {
    const nomad = nomadWith([
      { ID: 'alloc-old', ClientStatus: 'failed' },
      { ID: CANDIDATE_ALLOC, ClientStatus: 'pending' },
    ]);
    const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    let settled = false;
    void started.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);

    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect((await started).ok).toBe(false);
  });

  it('caps the first exec probe at the readiness deadline when the request timeout is longer', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }]);
    const exec = vi.fn(async () => exitingSession(0));
    const adapter = buildWithRequestTimeout(nomad, exec);

    const result = await adapter.startCandidate(candidateConfig(TAG_IMAGE));

    expect(result.ok).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
    expect((exec.mock.calls[0] as unknown as [NomadExecOptions])[0].timeoutMs).toBe(TIMEOUT_MS);
  });

  it('shrinks each later exec probe to the time left before the deadline', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }]);
    const exec = vi.fn()
      .mockRejectedValueOnce(new Error('exec refused'))
      .mockRejectedValueOnce(new Error('exec refused'))
      .mockImplementation(async () => exitingSession(0));
    const adapter = buildWithRequestTimeout(nomad, exec);

    const started = adapter.startCandidate(candidateConfig(TAG_IMAGE));
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    const result = await started;

    expect(result.ok).toBe(true);
    const timeouts = exec.mock.calls.map((call) => (call[0] as NomadExecOptions).timeoutMs);
    expect(timeouts).toEqual([TIMEOUT_MS, TIMEOUT_MS - POLL_MS, TIMEOUT_MS - 2 * POLL_MS]);
  });

  it('uses the request timeout when it is shorter than the time left', async () => {
    const nomad = nomadWith([{ ID: CANDIDATE_ALLOC, ClientStatus: 'running' }]);
    const exec = vi.fn(async () => exitingSession(0));
    const adapter = new NomadRuntimeAdapter({
      ...adapterBase,
      requestTimeoutMs: 2_000,
      nomadClient: { request: nomad.request } as unknown as NomadClient,
      execInAllocation: exec,
    });

    await adapter.startCandidate(candidateConfig(TAG_IMAGE));

    expect((exec.mock.calls[0] as unknown as [NomadExecOptions])[0].timeoutMs).toBe(2_000);
  });
});

describe('NomadRuntimeAdapter waits for a purged job to exit', () => {
  const POLL_MS = adapterBase.candidateReadyPollIntervalMs;
  // The adapter's bound is 30 s. The tests advance past it by a margin rather than import an internal constant.
  const PAST_WAIT_BOUND_MS = 31_000;
  const purgeAndWait = [
    ['retire', SOURCE_JOB, (adapter: NomadRuntimeAdapter) => adapter.retire(SOURCE_JOB)],
    ['discardCandidate', CANDIDATE_JOB, (adapter: NomadRuntimeAdapter) => adapter.discardCandidate(CANDIDATE_JOB)],
  ] as const;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Fake Nomad. `afterPurge` is what the allocations lookup answers once the purge has been accepted, one entry per
   * poll with the last one repeating: a list of client statuses, `'none'` for an empty list, or `'404'`.
   * A failing purge answers 500 and the allocation stays running.
   */
  function nomadAfterPurge(afterPurge: Array<string | 'none' | '404'>, options: { purgeStatus?: number } = {}) {
    const calls: FakeNomad['calls'] = [];
    let purged = false;
    let polls = 0;
    const request = vi.fn(async (path: string, requestOptions: { method: string; body?: string }) => {
      calls.push({ path, method: requestOptions.method, body: requestOptions.body });
      if (requestOptions.method === 'DELETE') {
        const status = options.purgeStatus ?? 200;
        if (status === 200) purged = true;
        return jsonResponse({}, status);
      }
      if (requestOptions.method === 'GET' && path.includes('/allocations')) {
        if (!purged) return jsonResponse([{ ID: 'alloc-old', ClientStatus: 'running' }], 200);
        const step = afterPurge[Math.min(polls, afterPurge.length - 1)]!;
        polls += 1;
        if (step === '404') return new Response(null, { status: 404 });
        if (step === 'none') return jsonResponse([], 200);
        return jsonResponse([{ ID: 'alloc-old', ClientStatus: step }], 200);
      }
      return jsonResponse({}, 200);
    });
    return {
      request,
      calls,
      allocationLookups: () => calls.filter((c) => c.method === 'GET' && c.path.includes('/allocations')).length,
    };
  }

  describe.each(purgeAndWait)('%s', (_name, job, run) => {
    it('waits while the allocation is running and returns ok once it is terminal', async () => {
      const nomad = nomadAfterPurge(['running', 'running', 'complete']);
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

      const pending = run(adapter);
      let settled = false;
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const result = await pending;

      expect(result.ok).toBe(true);
      expect(nomad.allocationLookups()).toBe(3);
    });

    it.each(['failed', 'lost'])('treats a %s allocation as exited', async (status) => {
      const nomad = nomadAfterPurge([status]);
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());
      expect((await run(adapter)).ok).toBe(true);
    });

    it.each([['an empty allocation list', 'none'], ['a 404 on the allocation lookup', '404']] as const)(
      'treats %s after a successful purge as gone',
      async (_label, answer) => {
        const nomad = nomadAfterPurge([answer]);
        const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());
        expect((await run(adapter)).ok).toBe(true);
      },
    );

    it.each(['pending', 'unknown'])('counts a %s allocation as alive and returns STOP_TIMEOUT at the deadline', async (status) => {
      const nomad = nomadAfterPurge([status]);
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

      const pending = run(adapter);
      await vi.advanceTimersByTimeAsync(PAST_WAIT_BOUND_MS);
      const result = await pending;

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_TIMEOUT);
    });

    it('returns STOP_TIMEOUT with the job ID only when the allocation is still running at the timeout', async () => {
      const nomad = nomadAfterPurge(['running']);
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

      const pending = run(adapter);
      await vi.advanceTimersByTimeAsync(PAST_WAIT_BOUND_MS);
      const result = await pending;

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_TIMEOUT);
        expect(result.error.message).toContain(job);
      }
      // Bounded: polling stops at the deadline instead of continuing.
      const lookupsAtTimeout = nomad.allocationLookups();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(nomad.allocationLookups()).toBe(lookupsAtTimeout);
    });

    it('keeps waiting through a failing allocation lookup and succeeds once it recovers', async () => {
      const nomad = nomadAfterPurge(['complete']);
      let failures = 1;
      const inner = nomad.request.getMockImplementation()!;
      nomad.request.mockImplementation(async (path: string, options: { method: string; body?: string }) => {
        if (options.method === 'GET' && path.includes('/allocations') && nomad.calls.some((c) => c.method === 'DELETE') && failures-- > 0) {
          return jsonResponse({}, 500);
        }
        return inner(path, options);
      });
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

      const pending = run(adapter);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect((await pending).ok).toBe(true);
    });

    it('does not treat an empty allocation list as gone when the purge itself failed', async () => {
      const nomad = nomadAfterPurge(['none'], { purgeStatus: 500 });
      const adapter = buildAdapter(nomad as unknown as FakeNomad, execProbeSeam());

      const result = await run(adapter);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(RUNTIME_ERROR_CODES.STOP_FAILED);
      // The allocations were never consulted, so a failed purge cannot be mistaken for a finished one.
      expect(nomad.allocationLookups()).toBe(0);
    });
  });
});
