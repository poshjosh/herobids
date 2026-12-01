import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ByteCapExceededError,
  buildNomadExecUrl,
  capByteStream,
  execInAllocation,
} from './nomad-exec.js';

// A loopback stand-in for Nomad's exec endpoint. It runs the requested command for real,
// so these tests exercise the actual frame protocol, stdin, stdout, and exit paths.
let server: WebSocketServer;
let baseUrl: string;
const EXPECTED_TOKEN = 'test-token';

function nodeCommand(script: string): string[] {
  return [process.execPath, '-e', script];
}

beforeEach(async () => {
  server = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    verifyClient: ({ req }) => req.headers['x-nomad-token'] === EXPECTED_TOKEN,
  });
  server.on('connection', (socket: WebSocket, req) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const command = JSON.parse(url.searchParams.get('command') ?? '[]') as string[];
    const child = spawn(command[0]!, command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });

    child.stdout.on('data', (data: Buffer) => {
      socket.send(JSON.stringify({ stdout: { data: data.toString('base64') } }));
    });
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        stdin?: { data?: string; close?: boolean };
      };
      if (frame.stdin?.close) child.stdin.end();
      else if (frame.stdin?.data) child.stdin.write(Buffer.from(frame.stdin.data, 'base64'));
    });
    child.on('close', (code) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ exited: true, result: { exit_code: code ?? -1 } }));
      }
    });
    socket.on('close', () => child.kill());
  });

  await new Promise<void>((resolve) => server.on('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function baseOptions(command: string[]) {
  return {
    baseUrl,
    token: EXPECTED_TOKEN,
    allocId: 'alloc-1',
    task: 'agent',
    command,
    timeoutMs: 10_000,
  };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

describe('buildNomadExecUrl', () => {
  it('builds a ws URL on the allocation exec path with command, task, and tty=false', () => {
    const url = new URL(
      buildNomadExecUrl({ ...baseOptions(['tar', '-cf', '-']), namespace: 'agents' }),
    );
    expect(url.protocol).toBe('ws:');
    expect(url.pathname).toBe('/v1/client/allocation/alloc-1/exec');
    expect(url.searchParams.get('command')).toBe(JSON.stringify(['tar', '-cf', '-']));
    expect(url.searchParams.get('task')).toBe('agent');
    expect(url.searchParams.get('tty')).toBe('false');
    expect(url.searchParams.get('namespace')).toBe('agents');
  });

  it('maps https to wss and omits namespace when not configured', () => {
    const url = new URL(buildNomadExecUrl({ ...baseOptions(['true']), baseUrl: 'https://nomad.example:4646' }));
    expect(url.protocol).toBe('wss:');
    expect(url.searchParams.has('namespace')).toBe(false);
  });
});

describe('execInAllocation', () => {
  it('streams stdout of a large output intact and resolves exit code 0', async () => {
    const session = await execInAllocation(
      baseOptions(nodeCommand("process.stdout.write(Buffer.alloc(3_000_000, 7))")),
    );
    const out = await collect(session.stdout);
    expect(out.length).toBe(3_000_000);
    expect(out.every((byte) => byte === 7)).toBe(true);
    expect(await session.exitCode).toBe(0);
  });

  it('round-trips stdin through the process to stdout', async () => {
    const session = await execInAllocation(baseOptions(nodeCommand('process.stdin.pipe(process.stdout)')));
    const payload = Buffer.alloc(400_000);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

    const reading = collect(session.stdout);
    for (let offset = 0; offset < payload.length; offset += 100_000) {
      await session.write(payload.subarray(offset, offset + 100_000));
    }
    await session.closeStdin();

    expect(Buffer.compare(await reading, payload)).toBe(0);
    expect(await session.exitCode).toBe(0);
  });

  it('reports a non-zero exit code', async () => {
    const session = await execInAllocation(baseOptions(nodeCommand('process.exit(3)')));
    await collect(session.stdout);
    expect(await session.exitCode).toBe(3);
  });

  it('rejects exitCode when the connection closes before the process exits', async () => {
    const session = await execInAllocation(baseOptions(nodeCommand('setTimeout(() => {}, 30000)')));
    session.close();
    await expect(session.exitCode).rejects.toThrow();
  });

  it('discardStdout lets a process finish after the reader stops early', async () => {
    const session = await execInAllocation(
      baseOptions(nodeCommand("process.stdout.write(Buffer.alloc(5_000_000, 1))")),
    );
    const iterator = session.stdout[Symbol.asyncIterator]();
    await iterator.next();
    session.discardStdout();
    expect(await session.exitCode).toBe(0);
  });

  it('fails the connection when the auth token is rejected', async () => {
    await expect(
      execInAllocation({ ...baseOptions(nodeCommand('process.exit(0)')), token: 'wrong' }),
    ).rejects.toThrow(/exec connection failed/);
  });
});

describe('capByteStream', () => {
  async function* chunks(sizes: number[]): AsyncGenerator<Uint8Array> {
    for (const size of sizes) yield new Uint8Array(size);
  }

  it('passes chunks through unchanged when under the cap', async () => {
    const seen: number[] = [];
    for await (const chunk of capByteStream(chunks([10, 20, 30]), 100)) seen.push(chunk.length);
    expect(seen).toEqual([10, 20, 30]);
  });

  it('throws before yielding the chunk that crosses the cap', async () => {
    const seen: number[] = [];
    const run = async () => {
      for await (const chunk of capByteStream(chunks([60, 60, 60]), 100)) seen.push(chunk.length);
    };
    await expect(run()).rejects.toBeInstanceOf(ByteCapExceededError);
    expect(seen).toEqual([60]);
  });
});

// Nomad omits zero-valued fields. A successful exit is sent as `result: {}`, not `exit_code: 0`.
describe('exit frame decoding against Nomad wire format', () => {
  async function exitFor(resultFrame: string): Promise<number> {
    const raw = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    raw.on('connection', (socket: WebSocket) => {
      socket.send(resultFrame);
    });
    await new Promise<void>((resolve) => raw.on('listening', () => resolve()));
    const { port } = raw.address() as AddressInfo;
    try {
      const session = await execInAllocation({
        baseUrl: `http://127.0.0.1:${port}`,
        allocId: 'alloc-1',
        task: 'agent',
        command: ['true'],
        timeoutMs: 5_000,
      });
      for await (const _chunk of session.stdout) {
        // drain
      }
      return await session.exitCode;
    } finally {
      for (const c of raw.clients) c.terminate();
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  }

  it('treats an empty result object as exit code 0', async () => {
    expect(await exitFor(JSON.stringify({ exited: true, result: {} }))).toBe(0);
  });

  it('reports an explicit non-zero exit code', async () => {
    expect(await exitFor(JSON.stringify({ exited: true, result: { exit_code: 2 } }))).toBe(2);
  });

  it('reports a signal-terminated process as a failure', async () => {
    expect(await exitFor(JSON.stringify({ exited: true, result: { signal: 9 } }))).toBe(137);
  });

  it('treats an exit frame without a result as a failure', async () => {
    expect(await exitFor(JSON.stringify({ exited: true }))).toBe(-1);
  });
});
