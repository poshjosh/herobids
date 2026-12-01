import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { computeTarWorkspaceManifest, manifestsEqual, WorkspaceArchiveMetadataTooLargeError } from './workspace-manifest.js';

const BLOCK = 512;

function writeString(buf: Uint8Array, offset: number, value: string): void {
  buf.set(Buffer.from(value, 'utf8').subarray(0, 100), offset);
}

function tarEntry(name: string, data: Buffer, typeflag = '0'): Buffer {
  const header = Buffer.alloc(BLOCK);
  writeString(header, 0, name);
  writeString(header, 100, '0000644\0');
  writeString(header, 108, '0000000\0');
  writeString(header, 116, '0000000\0');
  writeString(header, 124, `${data.length.toString(8).padStart(11, '0')}\0`);
  writeString(header, 136, '00000000000\0');
  writeString(header, 148, '        ');
  writeString(header, 156, typeflag);
  writeString(header, 257, 'ustar\0');
  writeString(header, 263, '00');
  let sum = 0;
  for (const byte of header) sum += byte;
  writeString(header, 148, `${sum.toString(8).padStart(6, '0')}\0 `);
  const padded = Buffer.alloc(Math.ceil(data.length / BLOCK) * BLOCK);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

function tarOf(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]);
}

async function* inChunks(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

function sha(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('computeTarWorkspaceManifest', () => {
  it('lists nested regular files with relative paths, sizes and sha256, sorted by path', async () => {
    const notes = Buffer.from('plan body\n'.repeat(400));
    const config = Buffer.from('{"k":1}');
    const archive = tarOf(
      tarEntry('workspace/', Buffer.alloc(0), '5'),
      tarEntry('workspace/notes/', Buffer.alloc(0), '5'),
      tarEntry('workspace/notes/plan.md', notes),
      tarEntry('workspace/config.json', config),
    );

    const manifest = await computeTarWorkspaceManifest(inChunks(archive, 300));

    expect(manifest).toEqual([
      { path: 'config.json', size: config.length, sha256: sha(config) },
      { path: 'notes/plan.md', size: notes.length, sha256: sha(notes) },
    ]);
  });

  it('returns an empty manifest for an empty workspace', async () => {
    const archive = tarOf(tarEntry('workspace/', Buffer.alloc(0), '5'));

    expect(await computeTarWorkspaceManifest(inChunks(archive, 512))).toEqual([]);
  });

  it('throws when the archive is truncated mid-file', async () => {
    const archive = tarOf(tarEntry('workspace/a.txt', Buffer.alloc(2000, 7)));
    const truncated = archive.subarray(0, 1024);

    await expect(computeTarWorkspaceManifest(inChunks(truncated, 256))).rejects.toThrow(/truncated/);
  });

  it('throws when the archive is cut at a block boundary with no end-of-archive marker', async () => {
    const archive = tarOf(tarEntry('workspace/a.txt', Buffer.from('hello')));
    // Drop the two zero blocks. A clean-looking EOF here is still a truncated stream.
    const truncated = archive.subarray(0, archive.length - BLOCK * 2);

    await expect(computeTarWorkspaceManifest(inChunks(truncated, 512))).rejects.toThrow(/truncated/);
  });

  it('throws a typed error for an oversized PAX header instead of buffering it', async () => {
    const oversizedPax = tarEntry('PaxHeader/x', Buffer.alloc(70 * 1024, 0x20), 'x');
    const archive = tarOf(oversizedPax, tarEntry('workspace/a.txt', Buffer.from('hi')));

    await expect(computeTarWorkspaceManifest(inChunks(archive, 4096))).rejects.toBeInstanceOf(
      WorkspaceArchiveMetadataTooLargeError,
    );
  });

  it('throws when a header checksum does not match', async () => {
    const archive = tarOf(tarEntry('workspace/a.txt', Buffer.from('hi')));
    archive[0] = archive[0]! ^ 0xff;

    await expect(computeTarWorkspaceManifest(inChunks(archive, 512))).rejects.toThrow(/checksum/);
  });

  it('round-trips a synthetic archive with a PAX long path and detects a one-byte change', async () => {
    const longName = `notes/${'deep-'.repeat(30)}file.md`;
    const body = Buffer.from('synthetic workspace file\n'.repeat(50));
    const paxValue = `workspace/${longName}`;
    const paxLine = (() => {
      const rest = ` path=${paxValue}\n`;
      let len = rest.length + 1;
      while (`${len}`.length + rest.length !== len) len = `${len}`.length + rest.length;
      return `${len}${rest}`;
    })();
    const source = tarOf(
      tarEntry('PaxHeader/path', Buffer.from(paxLine), 'x'),
      tarEntry('workspace/placeholder', body),
      tarEntry('workspace/config.json', Buffer.from('{"k":1}')),
    );
    const sourceManifest = await computeTarWorkspaceManifest(inChunks(source, 777));

    expect(sourceManifest.map((e) => e.path)).toEqual(['config.json', longName]);
    expect(sourceManifest[1]!.sha256).toBe(sha(body));

    const copy = Buffer.from(source);
    const tamperAt = copy.indexOf(body) + 10;
    copy[tamperAt] = copy[tamperAt]! ^ 0x01;
    const candidateManifest = await computeTarWorkspaceManifest(inChunks(copy, 1000));

    expect(manifestsEqual(sourceManifest, candidateManifest)).toBe(false);
    expect(manifestsEqual(sourceManifest, await computeTarWorkspaceManifest(inChunks(source, 64)))).toBe(true);
  });
});

describe('manifestsEqual', () => {
  it('detects a changed digest even when paths and sizes match', () => {
    const a = [{ path: 'a.txt', size: 2, sha256: 'x'.repeat(64) }];
    const b = [{ path: 'a.txt', size: 2, sha256: 'y'.repeat(64) }];

    expect(manifestsEqual(a, b)).toBe(false);
    expect(manifestsEqual(a, [...a])).toBe(true);
  });
});
