import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { DockerAgentManager } from './docker-agent-manager.js';
import { manifestsEqual } from './workspace-manifest.js';

// Opt-in: runs against the local Docker daemon only. Uses the alpine:3 image, which must already exist locally.
const ENABLED = process.env.HEROBIDS_DOCKER_IT === '1';
const DOCKER_SOCKET = process.env.HEROBIDS_DOCKER_SOCKET ?? '/var/run/docker.sock';
const IMAGE = 'alpine:3';

const execFileAsync = promisify(execFile);

/**
 * The manager speaks HTTP to `dockerHost`. Local Docker only exposes a unix socket,
 * so this test-only bridge forwards HTTP requests to that socket.
 */
function startUnixSocketBridge(socketPath: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const upstream = http.request(
      { socketPath, path: req.url, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe.skipIf(!ENABLED)('DockerAgentManager update candidate round trip (local Docker)', () => {
  it(
    'copies /workspace into a standby candidate and verifies identical manifests',
    async () => {
      const suffix = randomBytes(3).toString('hex');
      const agentId = `it-${suffix}`;
      const shortId = `u${suffix}`;
      const sourceName = `herobids-agent-${agentId}`;
      const candidateName = `herobids-agent-${agentId}-${shortId}`;

      const bridge = await startUnixSocketBridge(DOCKER_SOCKET);
      const api = (method: string, path: string, body?: unknown, contentType?: string, payload?: Buffer) =>
        fetch(`${bridge.url}${path}`, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : contentType ? { 'Content-Type': contentType } : undefined,
          body: body !== undefined ? JSON.stringify(body) : payload,
        });

      const tmp = await mkdtemp(join(tmpdir(), 'herobids-it-'));
      const removeContainer = (name: string) =>
        api('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).then((r) => r.body?.cancel()).catch(() => undefined);

      try {
        // Source: a running container whose /workspace has nested files of a few KB and an empty directory.
        const createSource = await api('POST', `/containers/create?name=${encodeURIComponent(sourceName)}`, {
          Image: IMAGE,
          Cmd: ['sleep', '600'],
          HostConfig: { NetworkMode: 'bridge' },
        });
        expect(createSource.status).toBe(201);
        await api('POST', `/containers/${sourceName}/start`, {}).then((r) => r.body?.cancel());

        const ws = join(tmp, 'workspace');
        await mkdir(join(ws, 'src'), { recursive: true });
        await mkdir(join(ws, 'data', 'nested', 'deep'), { recursive: true });
        await mkdir(join(ws, 'empty-dir'));
        await writeFile(join(ws, 'readme.txt'), 'hello workspace\n');
        await writeFile(join(ws, 'src', 'index.ts'), 'export const x = 1;\n'.repeat(150));
        const blob = randomBytes(4096);
        await writeFile(join(ws, 'data', 'nested', 'deep', 'blob.bin'), blob);

        // macOS tar writes xattrs that the Linux daemon cannot extract, so strip them from the fixture archive.
        await execFileAsync(
          'tar',
          ['--no-xattrs', '--no-mac-metadata', '-cf', join(tmp, 'ws.tar'), '-C', tmp, 'workspace'],
          { env: { ...process.env, COPYFILE_DISABLE: '1' } },
        );
        const tarBytes = await readFile(join(tmp, 'ws.tar'));
        const put = await api('PUT', `/containers/${sourceName}/archive?path=${encodeURIComponent('/')}`, undefined, 'application/x-tar', tarBytes);
        expect(put.ok).toBe(true);
        await put.body?.cancel();

        const manager = new DockerAgentManager(
          {
            dockerHost: bridge.url,
            dockerNetwork: 'bridge',
            agentImage: IMAGE,
            redisUrl: 'redis://localhost:6379',
            databaseUrl: 'postgresql://unused',
            agentRuntimeConfigJson: '{}',
          },
          {} as never,
        );
        const spec = { agentId, sessionId: `sess-${suffix}`, agentConfig: {}, toolPolicy: {} };

        const sourceManifest = await manager.computeWorkspaceManifest(sourceName);
        expect(sourceManifest.length).toBe(3);

        const candidate = await manager.startCandidate(spec, shortId, { image: IMAGE, network: 'bridge' });
        expect(candidate.name).toBe(candidateName);

        const { bytes } = await manager.transferWorkspace(sourceName, candidateName);
        // The 4 KB blob alone guarantees the archive body was streamed, not just headers.
        expect(bytes).toBeGreaterThan(4096);

        const candidateManifest = await manager.computeWorkspaceManifest(candidateName);
        expect(manifestsEqual(sourceManifest, candidateManifest)).toBe(true);
      } finally {
        await removeContainer(candidateName);
        await removeContainer(sourceName);
        await rm(tmp, { recursive: true, force: true });
        await bridge.close();
      }
    },
    120_000,
  );

  it(
    'refuses a write into a frozen source and allows it again after thaw',
    async () => {
      const suffix = randomBytes(3).toString('hex');
      const agentId = `it-freeze-${suffix}`;
      const sourceName = `herobids-agent-${agentId}`;

      const bridge = await startUnixSocketBridge(DOCKER_SOCKET);
      const api = (method: string, path: string, body?: unknown) =>
        fetch(`${bridge.url}${path}`, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      const removeContainer = (name: string) =>
        api('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).then((r) => r.body?.cancel()).catch(() => undefined);

      try {
        const createSource = await api('POST', `/containers/create?name=${encodeURIComponent(sourceName)}`, {
          Image: IMAGE,
          Cmd: ['sleep', '600'],
          HostConfig: { NetworkMode: 'bridge' },
        });
        expect(createSource.status).toBe(201);
        await api('POST', `/containers/${sourceName}/start`, {}).then((r) => r.body?.cancel());

        const manager = new DockerAgentManager(
          {
            dockerHost: bridge.url,
            dockerNetwork: 'bridge',
            agentImage: IMAGE,
            redisUrl: 'redis://localhost:6379',
            databaseUrl: 'postgresql://unused',
            agentRuntimeConfigJson: '{}',
          },
          {} as never,
        );

        // Runs a write inside the container. Docker refuses exec on a paused container, so the write cannot land.
        const writeInside = async () => {
          const created = await api('POST', `/containers/${sourceName}/exec`, {
            AttachStdout: false,
            AttachStderr: false,
            Cmd: ['sh', '-c', 'echo late > /workspace/late-write.txt'],
          });
          const { Id } = (await created.json()) as { Id: string };
          const started = await api('POST', `/exec/${Id}/start`, { Detach: false, Tty: false });
          await started.body?.cancel();
          return started.status;
        };

        await manager.freezeContainer(sourceName);
        const inspectPaused = await api('GET', `/containers/${sourceName}/json`);
        const pausedState = ((await inspectPaused.json()) as { State: { Paused: boolean } }).State;
        expect(pausedState.Paused).toBe(true);
        expect(await writeInside()).not.toBe(200);

        await manager.thawContainer(sourceName);
        const inspectThawed = await api('GET', `/containers/${sourceName}/json`);
        expect(((await inspectThawed.json()) as { State: { Paused: boolean } }).State.Paused).toBe(false);
        expect(await writeInside()).toBe(200);
      } finally {
        await removeContainer(sourceName);
        await bridge.close();
      }
    },
    60_000,
  );
});
