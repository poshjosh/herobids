import { PassThrough } from 'node:stream';
import WebSocket from 'ws';

/** Stdin frames are split so no single websocket message carries a large base64 payload. */
const STDIN_CHUNK_BYTES = 64 * 1024;
const STDOUT_HIGH_WATER_BYTES = 1024 * 1024;

export class NomadExecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NomadExecError';
  }
}

/** Thrown when a byte stream exceeds its cap. Callers map it to a size-limit error code. */
export class ByteCapExceededError extends Error {
  constructor(readonly capBytes: number) {
    super(`stream exceeded ${capBytes} bytes`);
    this.name = 'ByteCapExceededError';
  }
}

export interface NomadExecOptions {
  /** Nomad HTTP API base URL (http:// or https://). */
  baseUrl: string;
  token?: string;
  namespace?: string;
  allocId: string;
  task: string;
  command: string[];
  /** Hard deadline for the whole exec. The connection is closed when it elapses. */
  timeoutMs: number;
}

export interface NomadExecSession {
  /**
   * Process stdout. Consuming it applies backpressure to the websocket. If the consumer
   * stops early, the remaining output is discarded so the process can still reach exit.
   */
  readonly stdout: AsyncIterable<Uint8Array>;
  /** Resolves with the exit code, or rejects if the connection closes before an exit frame. */
  readonly exitCode: Promise<number>;
  /** Write to the process stdin. Resolves once the frame is flushed to the socket. */
  write(chunk: Uint8Array): Promise<void>;
  /** Signal end of stdin. */
  closeStdin(): Promise<void>;
  /** Drop the unread stdout so the process can finish. Used after a parser stops at end-of-archive. */
  discardStdout(): void;
  /** Tear down the connection. Safe to call more than once. */
  close(): void;
}

/** Build the websocket URL for Nomad's allocation exec endpoint. */
export function buildNomadExecUrl(options: NomadExecOptions): string {
  const url = new URL(`/v1/client/allocation/${encodeURIComponent(options.allocId)}/exec`, options.baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('command', JSON.stringify(options.command));
  url.searchParams.set('task', options.task);
  url.searchParams.set('tty', 'false');
  if (options.namespace) url.searchParams.set('namespace', options.namespace);
  return url.toString();
}

/**
 * Run a command inside a running allocation through the Nomad exec websocket.
 * The promise resolves once the socket is open; output and exit are delivered through the session.
 */
export function execInAllocation(options: NomadExecOptions): Promise<NomadExecSession> {
  const headers: Record<string, string> = {};
  if (options.token) headers['X-Nomad-Token'] = options.token;
  const ws = new WebSocket(buildNomadExecUrl(options), { headers, handshakeTimeout: options.timeoutMs });

  const stdout = new PassThrough({ highWaterMark: STDOUT_HIGH_WATER_BYTES });
  // Errors reach stdout consumers through the async iterator. This listener only stops an
  // unobserved error from being thrown as an uncaught exception.
  stdout.on('error', () => undefined);
  let settledExit = false;
  let resolveExit!: (code: number) => void;
  let rejectExit!: (error: Error) => void;
  const exitCode = new Promise<number>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  // Callers may not await exitCode on every path. Mark it handled so a failure cannot crash the process.
  exitCode.catch(() => undefined);

  const finish = (error: Error | null, code?: number): void => {
    if (settledExit) return;
    settledExit = true;
    clearTimeout(deadline);
    if (error) {
      rejectExit(error);
      if (!stdout.destroyed) stdout.destroy(error);
    } else {
      resolveExit(code ?? -1);
      if (!stdout.destroyed) stdout.end();
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  };

  const deadline = setTimeout(
    () => finish(new NomadExecError(`exec timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  );

  // When the consumer stops reading (end, error, or destroy), resume the socket so the
  // process can run to exit and deliver its exit frame instead of stalling. A closed socket
  // has no stream to resume, so skip it.
  const resumeSocket = (): void => {
    if (ws.readyState === WebSocket.OPEN) ws.resume();
  };
  stdout.on('drain', resumeSocket);
  stdout.on('close', resumeSocket);

  ws.on('message', (raw: WebSocket.RawData) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      finish(new NomadExecError('malformed exec frame'));
      return;
    }

    const out = frame['stdout'] as { data?: string } | undefined;
    if (out && typeof out.data === 'string') {
      if (stdout.destroyed) return;
      const bytes = Buffer.from(out.data, 'base64');
      if (bytes.length > 0 && !stdout.write(bytes)) ws.pause();
    }

    if (frame['exited'] === true) {
      // Nomad omits zero-valued fields, so a successful exit arrives as `result: {}`.
      // An exit with no result at all is unknown and treated as a failure.
      const result = frame['result'] as { exit_code?: number; signal?: number } | undefined;
      let code = -1;
      if (result && typeof result.exit_code === 'number') code = result.exit_code;
      else if (result && typeof result.signal === 'number' && result.signal > 0) code = 128 + result.signal;
      else if (result) code = 0;
      finish(null, code);
    }
  });

  ws.on('close', () => {
    finish(new NomadExecError('exec connection closed before the process exited'));
  });

  return new Promise<NomadExecSession>((resolve, reject) => {
    // One persistent error listener. ws can emit a second error while we close a connecting
    // socket, and an unlistened error would crash the process.
    let rejectOpen: ((error: Error) => void) | null = reject;
    const fail = (error: Error): void => {
      const failure = new NomadExecError(`exec connection failed: ${error.message}`);
      if (rejectOpen) {
        const rejectNow = rejectOpen;
        rejectOpen = null;
        rejectNow(failure);
      }
      finish(failure);
    };
    ws.on('error', fail);
    ws.on('unexpected-response', (_req, res) => {
      fail(new Error(`HTTP ${res.statusCode ?? 'unknown'}`));
    });

    ws.once('open', () => {
      rejectOpen = null;
      ws.off('error', fail);
      ws.on('error', (error: Error) => finish(new NomadExecError(`exec connection error: ${error.message}`)));

      const send = (payload: unknown): Promise<void> =>
        new Promise<void>((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) {
            rej(new NomadExecError('exec connection is not open'));
            return;
          }
          ws.send(JSON.stringify(payload), (sendError) => (sendError ? rej(sendError) : res()));
        });

      resolve({
        stdout,
        exitCode,
        async write(chunk: Uint8Array): Promise<void> {
          for (let offset = 0; offset < chunk.length; offset += STDIN_CHUNK_BYTES) {
            const slice = chunk.subarray(offset, offset + STDIN_CHUNK_BYTES);
            await send({ stdin: { data: Buffer.from(slice).toString('base64') } });
          }
        },
        async closeStdin(): Promise<void> {
          await send({ stdin: { close: true } });
        },
        discardStdout(): void {
          if (!stdout.destroyed) stdout.destroy();
        },
        close(): void {
          finish(new NomadExecError('exec closed by caller'));
        },
      });
    });
  });
}

/**
 * Pass chunks through unchanged, failing once the total exceeds `capBytes`.
 * The check runs before a chunk is yielded, so an oversized stream is refused early.
 */
export async function* capByteStream(
  source: AsyncIterable<Uint8Array>,
  capBytes: number,
): AsyncGenerator<Uint8Array> {
  let total = 0;
  for await (const chunk of source) {
    total += chunk.length;
    if (total > capBytes) throw new ByteCapExceededError(capBytes);
    yield chunk;
  }
}
