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

});

/**
 * Plan section 9 round-trip criteria on a real daemon: every folder the agent can write to, hidden/empty/binary
 * files, empty directories, mode bits, symlinks and ownership. The workspace is built inside the running source
 * container (as the agent would), and source and candidate are compared by the manifest and by a full tar listing.
 */
describe.skipIf(!ENABLED)('DockerAgentManager workspace round trip fidelity (local Docker)', () => {
  const WORKSPACE_SETUP = [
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

  async function listArchive(api: (m: string, p: string) => Promise<Response>, tmp: string, container: string): Promise<string[]> {
    const res = await api('GET', `/containers/${container}/archive?path=${encodeURIComponent('/workspace')}`);
    expect(res.ok).toBe(true);
    const file = join(tmp, `${container}.tar`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    const { stdout } = await execFileAsync('tar', ['--numeric-owner', '-tvf', file]);
    // Keep type+mode, numeric owner and group, size, and name (with any link target); drop link count and mtime.
    return stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.replace(/^(\S+)\s+\d+\s+(\S+)\s+(\S+)\s+(\d+)\s+\w{3}\s+\d+\s+(?:\d{2}:\d{2}|\d{4})\s+/, '$1 $2:$3 $4 '))
      .sort();
  }

  async function harness(prefix: string) {
    const suffix = randomBytes(3).toString('hex');
    const agentId = `${prefix}-${suffix}`;
    const shortId = `u${suffix}`;
    const sourceName = `herobids-agent-${agentId}`;
    const candidateName = `herobids-agent-${agentId}-${shortId}`;
    const bridge = await startUnixSocketBridge(DOCKER_SOCKET);
    const tmp = await mkdtemp(join(tmpdir(), 'herobids-it-'));
    const api = (method: string, path: string, body?: unknown) =>
      fetch(`${bridge.url}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const exec = async (container: string, script: string, detach = false): Promise<number> => {
      const created = await api('POST', `/containers/${container}/exec`, {
        Cmd: ['sh', '-c', script],
        AttachStdout: !detach,
        AttachStderr: !detach,
      });
      expect(created.status).toBe(201);
      const { Id } = (await created.json()) as { Id: string };
      const started = await api('POST', `/exec/${Id}/start`, { Detach: detach });
      expect(started.ok).toBe(true);
      await started.text();
      if (detach) return 0;
      const inspected = (await (await api('GET', `/exec/${Id}/json`)).json()) as { ExitCode: number };
      return inspected.ExitCode;
    };
    const removeContainer = (name: string) =>
      api('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).then((r) => r.body?.cancel()).catch(() => undefined);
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
    const spec = { agentId, sessionId: `sess-${suffix}`, agentConfig: {}, toolPolicy: {} };
    const cleanup = async () => {
      await removeContainer(candidateName);
      await removeContainer(sourceName);
      await rm(tmp, { recursive: true, force: true });
      await bridge.close();
    };
    return { api, exec, manager, spec, shortId, sourceName, candidateName, tmp, cleanup };
  }

  it(
    'keeps every path, hash, mode, symlink, empty directory and ownership, with no folder excluded',
    async () => {
      const h = await harness('fid');
      try {
        expect(await h.exec(h.sourceName, WORKSPACE_SETUP)).toBe(0);

        const sourceManifest = await h.manager.computeWorkspaceManifest(h.sourceName);
        const manifestPaths = sourceManifest.map((entry) => entry.path);
        // Nothing is excluded: sandbox, web-cache, docs and .agents/skills travel with hidden, empty and binary files.
        for (const expected of [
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
        ]) {
          expect(manifestPaths).toContain(expected);
        }
        expect(sourceManifest.find((entry) => entry.path === 'empty-file')?.size).toBe(0);
        expect(sourceManifest.find((entry) => entry.path === 'data/blob.bin')?.size).toBe(65536);

        await h.manager.startCandidate(h.spec, h.shortId, { image: IMAGE, network: 'bridge' });
        const { bytes } = await h.manager.transferWorkspace(h.sourceName, h.candidateName);
        expect(bytes).toBeGreaterThan(65536);

        const candidateManifest = await h.manager.computeWorkspaceManifest(h.candidateName);
        expect(manifestsEqual(sourceManifest, candidateManifest)).toBe(true);

        // The manifest covers regular files only, so compare the full archive listing for the rest.
        const sourceListing = await listArchive(h.api, h.tmp, h.sourceName);
        const candidateListing = await listArchive(h.api, h.tmp, h.candidateName);
        expect(candidateListing).toEqual(sourceListing);
        // Guard against a vacuous equality: the listing really carries directories, links, modes and ownership.
        const joined = sourceListing.join('\n');
        expect(joined).toMatch(/^drwx\S+ \S+ 0 workspace\/empty-dir\/$/m);
        expect(joined).toMatch(/^drwx\S+ \S+ 0 workspace\/deep\/empty\/nested-dir\/$/m);
        expect(joined).toMatch(/^-rwxr-xr-x \S+ \d+ workspace\/run\.sh$/m);
        expect(joined).toMatch(/^-rw------- \S+ \d+ workspace\/private\.txt$/m);
        expect(joined).toMatch(/^-rw-r----- 1234:5678 \d+ workspace\/group\.txt$/m);
        expect(joined).toMatch(/^l\S+ \S+ 0 workspace\/link-to-file -> readme\.txt$/m);
        expect(joined).toMatch(/^l\S+ \S+ 0 workspace\/link-to-dir -> docs$/m);
        expect(joined).toMatch(/^l\S+ \S+ 0 workspace\/dangling-link -> does-not-exist$/m);
      } finally {
        await h.cleanup();
      }
    },
    120_000,
  );

  it(
    'shows a source writer as a manifest difference or a read failure, and a quiet source as equal manifests',
    async () => {
      const h = await harness('busy');
      try {
        expect(await h.exec(h.sourceName, 'mkdir -p /workspace && echo seed > /workspace/seed.txt')).toBe(0);
        const quietBefore = await h.manager.computeWorkspaceManifest(h.sourceName);
        const quietAfter = await h.manager.computeWorkspaceManifest(h.sourceName);
        expect(manifestsEqual(quietBefore, quietAfter)).toBe(true);

        // A writer that keeps appending, like an agent tool writing while the copy runs.
        await h.exec(h.sourceName, 'i=0; while :; do echo $i >> /workspace/busy.log; i=$((i+1)); done', true);
        const before = await h.manager.computeWorkspaceManifest(h.sourceName).catch((cause: unknown) => cause);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const after = await h.manager.computeWorkspaceManifest(h.sourceName).catch((cause: unknown) => cause);
        const detected =
          before instanceof Error || after instanceof Error || !manifestsEqual(before as never, after as never);
        expect(detected).toBe(true);
      } finally {
        await h.cleanup();
      }
    },
    120_000,
  );
});
