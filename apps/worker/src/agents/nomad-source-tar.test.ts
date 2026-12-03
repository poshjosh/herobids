/**
 * The source read wraps tar so the "file changed while reading" outcome has its own exit code.
 * These tests run the real wrapper script with a stub `tar` that reproduces what GNU tar and busybox tar
 * were observed to print and exit with (checked in `node:22-slim` and `node:22-alpine` containers).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_CHANGED_EXIT_CODE, SOURCE_TAR_COMMAND } from './nomad-runtime-adapter.js';

let stubDir: string;
let scratchDir: string;

beforeEach(async () => {
  stubDir = await mkdtemp(join(tmpdir(), 'source-tar-stub-'));
  scratchDir = await mkdtemp(join(tmpdir(), 'source-tar-scratch-'));
  // Stands in for tar: records its arguments and PID, writes archive bytes to stdout, a message to stderr, and exits as told.
  await writeFile(
    join(stubDir, 'tar'),
    '#!/bin/sh\necho "$@" > "$STUB_SCRATCH/tar-args"\necho "$$" > "$STUB_SCRATCH/tar-pid"\nprintf ARCHIVE\n[ -z "$STUB_STDERR" ] || printf "%s\\n" "$STUB_STDERR" >&2\n[ -z "$STUB_SLEEP" ] || exec sleep "$STUB_SLEEP"\nexit "${STUB_EXIT:-0}"\n',
  );
  await chmod(join(stubDir, 'tar'), 0o755);
  // Stands in for mktemp so the temp file lands in the scratch dir on every platform (macOS mktemp ignores TMPDIR).
  await writeFile(join(stubDir, 'mktemp'), '#!/bin/sh\nf="$STUB_SCRATCH/stderr.$$"\n: > "$f"\nprintf "%s\\n" "$f"\n');
  await chmod(join(stubDir, 'mktemp'), 0o755);
});

afterEach(async () => {
  await rm(stubDir, { recursive: true, force: true });
  await rm(scratchDir, { recursive: true, force: true });
});

interface RunResult {
  code: number | null;
  stdout: string;
}

/** Starts the wrapper with the stub tar first on PATH. `detached` gives it its own process group, so a test can signal the whole group. */
function startWrapper(env: Record<string, string>, detached = false): { child: ChildProcess; result: Promise<RunResult> } {
  const [command, ...args] = SOURCE_TAR_COMMAND;
  const child = spawn(command!, args, {
    env: { PATH: `${stubDir}:/usr/bin:/bin`, STUB_SCRATCH: scratchDir, TMPDIR: scratchDir, ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
    detached,
  });
  const result = new Promise<RunResult>((resolve, reject) => {
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : null), stdout }));
  });
  return { child, result };
}

/** Runs the wrapper to completion. */
function runWrapper(env: Record<string, string>): Promise<RunResult> {
  return startWrapper(env).result;
}

/** Names left in the scratch dir other than the stub's own record of its arguments. */
async function leftoverFiles(): Promise<string[]> {
  return (await readdir(scratchDir)).filter((name) => name !== 'tar-args' && name !== 'tar-pid');
}

/** Resolves once the stub tar has started, which is after the wrapper made its temp file. */
async function waitForStubTar(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await readdir(scratchDir)).includes('tar-args')) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('stub tar never started');
}

/** Polls until the PID no longer exists. */
async function expectProcessGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`process ${pid} is still running`);
}
describe('source tar changed-file wrapper', () => {
  it.each([
    ['busybox: a file shrank while it was read', 'tar: short read', '1'],
    ['GNU: a file changed as we read it', 'tar: workspace/big: file changed as we read it', '1'],
    ['GNU: a file shrank', 'tar: workspace/big: File shrank by 314502144 bytes; padding with zeros', '1'],
    ['GNU: a file was removed before it was read', 'tar: workspace/x: File removed before we read it', '1'],
  ])('maps %s to the changed-file exit code', async (_name, stderr, exit) => {
    const result = await runWrapper({ STUB_STDERR: stderr, STUB_EXIT: exit });

    expect(result.code).toBe(SOURCE_CHANGED_EXIT_CODE);
    expect(result.stdout).toBe('ARCHIVE');
  });

  it('keeps tar exit code 2 for a fatal error', async () => {
    const result = await runWrapper({ STUB_STDERR: 'tar: workspace/nope: Cannot stat: No such file or directory', STUB_EXIT: '2' });

    expect(result.code).toBe(2);
  });

  it('keeps exit code 1 for an unrelated busybox failure, so it stays a transfer error', async () => {
    const result = await runWrapper({ STUB_STDERR: "tar: can't open 'workspace/secret': Permission denied", STUB_EXIT: '1' });

    expect(result.code).toBe(1);
  });

  it.each([
    ['busybox: a file named after the busybox message', "tar: can't open 'workspace/short read.txt': Permission denied"],
    ['busybox: a file named after a GNU message', "tar: can't open 'workspace/a: file changed as we read it': Permission denied"],
    ['busybox: a file name that ends with the busybox message', "tar: can't open 'workspace/tar: short read': Permission denied"],
    ['busybox: a missing file named after the busybox message', 'tar: workspace/short read: No such file or directory'],
    ['GNU: a file named after a GNU message that fails for another reason', 'tar: workspace/x: file changed as we read it: Cannot open: Permission denied'],
    ['GNU: a file named after the shrank message', 'tar: workspace/File shrank by 5 bytes; padding with zeros.txt: Cannot open: Permission denied'],
    ['GNU: a message that only starts like a changed-file one', 'tar: workspace/x: File removed before we read it, ignoring'],
    ['busybox: the phrase with text before it on the line', 'tar: error: short read'],
    ['busybox: the phrase with text after it on the line', 'tar: short read of header'],
  ])('keeps exit code 1 for %s, so it stays a transfer error', async (_name, stderr) => {
    const result = await runWrapper({ STUB_STDERR: stderr, STUB_EXIT: '1' });

    expect(result.code).toBe(1);
  });

  it('maps a changed-file line that comes after unrelated tar messages', async () => {
    const result = await runWrapper({
      STUB_STDERR: "tar: can't open 'workspace/short read.txt': Permission denied\ntar: short read",
      STUB_EXIT: '1',
    });

    expect(result.code).toBe(SOURCE_CHANGED_EXIT_CODE);
  });

  it.each([
    ['one byte (singular)', 'tar: workspace/big: File shrank by 1 byte; padding with zeros'],
    ['many bytes', 'tar: workspace/big: File shrank by 2147483648 bytes; padding with zeros'],
    ['a path with spaces and a colon', 'tar: workspace/a b: c/big: file changed as we read it'],
  ])('maps a GNU message for %s', async (_name, stderr) => {
    const result = await runWrapper({ STUB_STDERR: stderr, STUB_EXIT: '1' });

    expect(result.code).toBe(SOURCE_CHANGED_EXIT_CODE);
  });

  it('passes a clean run through with exit 0 and the archive on stdout', async () => {
    const result = await runWrapper({});

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('ARCHIVE');
  });

  it('does not remap a warning when tar still exits 0', async () => {
    const result = await runWrapper({ STUB_STDERR: 'tar: short read', STUB_EXIT: '0' });

    expect(result.code).toBe(0);
  });

  it('runs tar on /workspace from the root', async () => {
    await runWrapper({});

    expect((await readFile(join(scratchDir, 'tar-args'), 'utf8')).trim()).toBe('-cf - -C / workspace');
  });

  it('removes its temp file on every path', async () => {
    await runWrapper({ STUB_STDERR: 'tar: short read', STUB_EXIT: '1' });
    await runWrapper({});

    expect(await leftoverFiles()).toEqual([]);
  });

  it.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)('removes its temp file when %s ends the run early', async (signal) => {
    const { child, result } = startWrapper({ STUB_STDERR: 'tar: short read', STUB_EXIT: '1', STUB_SLEEP: '30' }, true);
    await waitForStubTar();
    expect(await leftoverFiles()).toHaveLength(1);

    // The group gets the signal, as when the exec session closes: the stub tar dies and the shell then runs its trap.
    process.kill(-child.pid!, signal);
    const { code } = await result;

    expect(code).not.toBe(0);
    expect(await leftoverFiles()).toEqual([]);
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGINT', 130],
  ] as const)('exits with %s code %i and removes its temp file when only the shell is signalled, and stops tar', async (signal, expectedCode) => {
    const { child, result } = startWrapper({ STUB_STDERR: 'tar: short read', STUB_EXIT: '1', STUB_SLEEP: '30' });
    await waitForStubTar();
    const tarPid = Number((await readFile(join(scratchDir, 'tar-pid'), 'utf8')).trim());
    expect(await leftoverFiles()).toHaveLength(1);
    // Signal the shell PID only, not the group: the shell must react on its own instead of waiting for tar.
    child.kill(signal);
    const { code } = await result;
    expect(code).toBe(expectedCode);
    expect(await leftoverFiles()).toEqual([]);
    await expectProcessGone(tarPid);
  });
  it('removes its temp file when tar fails with an unrelated error', async () => {
    await runWrapper({ STUB_STDERR: "tar: can't open 'workspace/x': Permission denied", STUB_EXIT: '1' });

    expect(await leftoverFiles()).toEqual([]);
  });

  describe('after a clean tar, the exit waits for stdin to close', () => {
    /** Starts the wrapper with a real stdin pipe, so the caller decides when it closes. */
    function startWithStdin(env: Record<string, string>): { child: ChildProcess; closed: () => boolean; result: Promise<RunResult> } {
      const [command, ...args] = SOURCE_TAR_COMMAND;
      const child = spawn(command!, args, {
        env: { PATH: `${stubDir}:/usr/bin:/bin`, STUB_SCRATCH: scratchDir, TMPDIR: scratchDir, ...env },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let done = false;
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      const result = new Promise<RunResult>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => { done = true; resolve({ code: code ?? (signal ? 128 : null), stdout }); });
      });
      return { child, closed: () => done, result };
    }

    it('keeps running after the archive is written, and exits with tar’s code once stdin closes', async () => {
      const run = startWithStdin({});
      await waitForStubTar();
      await new Promise((resolve) => setTimeout(resolve, 300)); // far longer than a clean exit takes

      expect(run.closed()).toBe(false);

      run.child.stdin?.end();
      const result = await run.result;
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('ARCHIVE');
      expect(await leftoverFiles()).toEqual([]);
    });

    it('exits at once when tar failed, without waiting for stdin, and keeps the changed-file code', async () => {
      const run = startWithStdin({ STUB_STDERR: 'tar: short read', STUB_EXIT: '1' });

      const result = await run.result; // stdin is never closed here

      expect(result.code).toBe(SOURCE_CHANGED_EXIT_CODE);
      expect(await leftoverFiles()).toEqual([]);
    });

    it('exits with the signal code and leaves nothing behind when the shell is signalled while it waits', async () => {
      const run = startWithStdin({});
      await waitForStubTar();
      await new Promise((resolve) => setTimeout(resolve, 300));

      run.child.kill('SIGTERM');
      const result = await run.result;

      expect(result.code).toBe(143);
      expect(await leftoverFiles()).toEqual([]);
    });
  });

  it('falls back to plain tar when mktemp is unavailable, keeping tar’s own exit code', async () => {
    await writeFile(join(stubDir, 'mktemp'), '#!/bin/sh\nexit 1\n');
    await chmod(join(stubDir, 'mktemp'), 0o755);

    const result = await runWrapper({ STUB_STDERR: 'tar: short read', STUB_EXIT: '1' });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('ARCHIVE');
  });
});
