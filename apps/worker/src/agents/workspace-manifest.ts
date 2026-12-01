import { createHash } from 'node:crypto';
import type { WorkspaceManifestEntry } from '@herobids/domain';

/**
 * Streaming tar reader that produces a manifest of regular files under `workspace/`.
 *
 * Used to verify a workspace copy: the same reader runs over the source archive and
 * over a read-back of the candidate, so both sides are hashed by identical code.
 * File bodies are hashed as they stream past; nothing is written to disk or buffered whole.
 * Only regular files are covered. Directories, symlinks and devices are skipped.
 */

const BLOCK = 512;
const WORKSPACE_PREFIX = 'workspace/';
const READ_CHUNK = 64 * 1024;
// PAX and GNU long-name records are read into memory, so an attacker-sized header must not be buffered.
const MAX_METADATA_BYTES = 64 * 1024;

class TarStreamReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private buffered: Buffer = Buffer.alloc(0);
  private eof = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  /** Returns up to `n` bytes. Fewer than `n` only at end of stream. */
  async take(n: number): Promise<Buffer> {
    while (this.buffered.length < n && !this.eof) {
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        break;
      }
      this.buffered = Buffer.concat([this.buffered, Buffer.from(next.value)]);
    }
    const out = this.buffered.subarray(0, n);
    this.buffered = this.buffered.subarray(out.length);
    return out;
  }

  async skip(n: number): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      const chunk = await this.take(Math.min(remaining, READ_CHUNK));
      if (chunk.length === 0) throw new Error('workspace archive truncated');
      remaining -= chunk.length;
    }
  }

  /** Read `n` bytes into memory. Only for small metadata records (PAX, GNU long names), so the size is capped. */
  async readSmall(n: number): Promise<Buffer> {
    if (n > MAX_METADATA_BYTES) throw new WorkspaceArchiveMetadataTooLargeError(n);
    const chunk = await this.take(n);
    if (chunk.length !== n) throw new Error('workspace archive truncated');
    return chunk;
  }
}

export class WorkspaceArchiveMetadataTooLargeError extends Error {
  constructor(readonly size: number) {
    super(`workspace archive metadata record of ${size} bytes exceeds the ${MAX_METADATA_BYTES} byte limit`);
    this.name = 'WorkspaceArchiveMetadataTooLargeError';
  }
}

function readString(header: Buffer, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const nul = field.indexOf(0);
  return field.subarray(0, nul === -1 ? field.length : nul).toString('utf8');
}

function readOctal(header: Buffer, start: number, length: number): number {
  const raw = header.subarray(start, start + length);
  if ((raw[0] ?? 0) & 0x80) throw new Error('workspace archive uses unsupported base-256 size');
  const text = readString(header, start, length).replace(/[\s\0]+$/, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('workspace archive header has invalid numeric field');
  return parseInt(text, 8);
}

function verifyChecksum(header: Buffer): void {
  const stored = readOctal(header, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (sum !== stored) throw new Error('workspace archive header checksum mismatch');
}

/** Parses PAX extended records: `<length> <key>=<value>\n`. */
function parsePaxRecords(body: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) break;
    const length = parseInt(body.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isFinite(length) || length <= 0) throw new Error('workspace archive has malformed PAX record');
    const record = body.subarray(space + 1, offset + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

/** Maps an archive member name to a workspace-relative path, or null for entries outside the workspace. */
function toWorkspacePath(name: string): string | null {
  const normalized = name.replace(/^\.\//, '');
  if (normalized === 'workspace' || normalized === 'workspace/') return null;
  if (!normalized.startsWith(WORKSPACE_PREFIX)) return null;
  return normalized.slice(WORKSPACE_PREFIX.length);
}

/**
 * Compute the sorted manifest of regular files in a `/workspace` tar stream.
 * Throws on truncated or malformed archives, and on duplicate paths.
 */
export async function computeTarWorkspaceManifest(
  source: AsyncIterable<Uint8Array>,
): Promise<WorkspaceManifestEntry[]> {
  const reader = new TarStreamReader(source);
  const entries = new Map<string, WorkspaceManifestEntry>();
  let longName: string | null = null;
  let paxRecords: Record<string, string> = {};

  for (;;) {
    const header = await reader.take(BLOCK);
    // EOF before the end-of-archive marker means the stream was cut at a block boundary.
    if (header.length === 0) throw new Error('workspace archive truncated: missing end-of-archive marker');
    if (header.length < BLOCK) throw new Error('workspace archive truncated');
    // Two zero blocks mark end of archive. A single zero block is treated the same way.
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header);

    const typeflag = String.fromCharCode(header[156] ?? 0);
    let size = readOctal(header, 124, 12);
    const magic = readString(header, 257, 6);
    let name = magic.startsWith('ustar')
      ? [readString(header, 345, 155), readString(header, 0, 100)].filter(Boolean).join('/')
      : readString(header, 0, 100);
    name = longName ?? paxRecords['path'] ?? name;
    if (paxRecords['size'] !== undefined) size = parseInt(paxRecords['size'], 10);
    if (!Number.isFinite(size) || size < 0) throw new Error('workspace archive has invalid size');

    const paddedSize = Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === 'x') {
      paxRecords = parsePaxRecords(await reader.readSmall(size));
      await reader.skip(paddedSize - size);
      continue;
    }
    if (typeflag === 'g') {
      await reader.skip(paddedSize);
      continue;
    }
    if (typeflag === 'L') {
      longName = (await reader.readSmall(size)).toString('utf8').replace(/\0+$/, '');
      await reader.skip(paddedSize - size);
      continue;
    }

    longName = null;
    paxRecords = {};

    const isRegular = typeflag === '0' || typeflag === '\0' || typeflag === '7';
    const path = toWorkspacePath(name);
    if (!isRegular || path === null) {
      await reader.skip(paddedSize);
      continue;
    }

    const hash = createHash('sha256');
    let remaining = size;
    while (remaining > 0) {
      const chunk = await reader.take(Math.min(remaining, READ_CHUNK));
      if (chunk.length === 0) throw new Error('workspace archive truncated');
      hash.update(chunk);
      remaining -= chunk.length;
    }
    await reader.skip(paddedSize - size);

    if (entries.has(path)) throw new Error('workspace archive contains a duplicate path');
    entries.set(path, { path, size, sha256: hash.digest('hex') });
  }

  return [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** True when two manifests list the same paths, sizes and digests in the same order. */
export function manifestsEqual(a: WorkspaceManifestEntry[], b: WorkspaceManifestEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, i) => {
    const other = b[i]!;
    return entry.path === other.path && entry.size === other.size && entry.sha256 === other.sha256;
  });
}
