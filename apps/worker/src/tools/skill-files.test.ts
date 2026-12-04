// Files in an installed skill's folder (ADR 020 §4, plan 004): the path stays inside the folder, the file is text.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSkillFile } from './skill-files.js';

let root: string;
let skillDir: string;
let outside: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'skill-files-')));
  skillDir = join(root, 'skills', 'demo');
  outside = join(root, 'secret.txt');
  await mkdir(join(skillDir, 'references'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '# Demo\n', 'utf-8');
  await writeFile(join(skillDir, 'references', 'a.md'), '# A\nbody\n', 'utf-8');
  await writeFile(outside, 'TOP SECRET\n', 'utf-8');
});

afterEach(async () => {
  delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
  await rm(root, { recursive: true, force: true });
});

describe('resolveSkillFile', () => {
  it('resolves a file inside the folder to its real path', async () => {
    const result = await resolveSkillFile(skillDir, 'references/a.md');
    expect(result).toEqual({ ok: true, absolutePath: join(skillDir, 'references', 'a.md') });
  });

  it('accepts a path that goes up and comes back inside the folder', async () => {
    const result = await resolveSkillFile(skillDir, 'references/../references/a.md');
    expect(result.ok).toBe(true);
  });

  it.each(['../secret.txt', 'references/../../secret.txt', '../../../etc/passwd'])('refuses traversal: %s', async (file) => {
    const result = await resolveSkillFile(skillDir, file);
    expect(result).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
  });

  it('refuses an absolute path, even one that points inside the folder', async () => {
    expect(await resolveSkillFile(skillDir, outside)).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
    expect(await resolveSkillFile(skillDir, join(skillDir, 'SKILL.md'))).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
  });

  it('refuses an empty path and a path with a NUL byte', async () => {
    expect(await resolveSkillFile(skillDir, '  ')).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
    expect(await resolveSkillFile(skillDir, 'references/a.md\0.png')).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
  });

  it('refuses a symlinked file that points outside the folder', async () => {
    await symlink(outside, join(skillDir, 'references', 'leak.md'));
    expect(await resolveSkillFile(skillDir, 'references/leak.md')).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
  });

  it('refuses a file under a symlinked directory that points outside the folder', async () => {
    await symlink(root, join(skillDir, 'linked'));
    expect(await resolveSkillFile(skillDir, 'linked/secret.txt')).toMatchObject({ ok: false, errorCode: 'skill.file_invalid_path' });
  });

  it('allows a symlink that stays inside the folder', async () => {
    await symlink(join(skillDir, 'references', 'a.md'), join(skillDir, 'alias.md'));
    expect(await resolveSkillFile(skillDir, 'alias.md')).toEqual({ ok: true, absolutePath: join(skillDir, 'references', 'a.md') });
  });

  it('works when the skill folder is itself a symlink to the real folder', async () => {
    const link = join(root, 'skills', 'demo-link');
    await symlink(skillDir, link);
    expect(await resolveSkillFile(link, 'references/a.md')).toMatchObject({ ok: true });
  });

  it('says a missing file is missing, and a directory is not a file', async () => {
    expect(await resolveSkillFile(skillDir, 'references/none.md')).toMatchObject({ ok: false, errorCode: 'skill.file_not_found' });
    expect(await resolveSkillFile(skillDir, 'references')).toMatchObject({ ok: false, errorCode: 'skill.file_not_found' });
  });

  it('refuses a binary file', async () => {
    await writeFile(join(skillDir, 'references', 'pic.png'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    expect(await resolveSkillFile(skillDir, 'references/pic.png')).toMatchObject({ ok: false, errorCode: 'skill.file_not_text' });
  });

  it.skipIf(process.getuid?.() === 0)('reports a file it cannot open instead of throwing', async () => {
    const locked = join(skillDir, 'references', 'locked.md');
    await writeFile(locked, '# Locked\n', 'utf-8');
    await chmod(locked, 0o000);
    expect(await resolveSkillFile(skillDir, 'references/locked.md')).toMatchObject({ ok: false, errorCode: 'skill.file_not_found' });
  });

  it('refuses a file over the operator size limit', async () => {
    process.env['AGENT_RUNTIME_CONFIG_JSON'] = JSON.stringify({ tools: { files: { maxFileBytes: 1024 } } });
    await writeFile(join(skillDir, 'references', 'big.md'), 'x'.repeat(2048), 'utf-8');
    expect(await resolveSkillFile(skillDir, 'references/big.md')).toMatchObject({ ok: false, errorCode: 'skill.file_too_large' });
  });
});
