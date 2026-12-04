// Files in an installed external skill's folder, for `read_skill({ ref, file })` (ADR 020 §4, plan 004). The folder
// comes from a third-party repository, so a file is untrusted: the path must stay inside the folder (traversal,
// absolute paths and symlinks that leave it are refused), and the file must be a regular text file of bounded size.

import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, sep } from 'node:path';
import { getFileToolLimits } from './file-limits.js';
import { resolveWorkspacePath } from './workspace.js';

/** How much of a file is checked for a NUL byte, the sign of a binary file. */
const TEXT_SNIFF_BYTES = 8 * 1024;

export type SkillFileResolution =
  | { ok: true; absolutePath: string }
  | { ok: false; error: string; errorCode: 'skill.file_invalid_path' | 'skill.file_not_found' | 'skill.file_not_text' | 'skill.file_too_large' };

function invalidPath(file: string): SkillFileResolution {
  return {
    ok: false,
    errorCode: 'skill.file_invalid_path',
    error: `"${file}" is not a path inside the skill folder. Pass a relative path such as "references/<name>.md", without "..".`,
  };
}

async function looksLikeText(absolutePath: string): Promise<boolean> {
  const handle = await open(absolutePath, 'r');
  try {
    const buffer = Buffer.alloc(TEXT_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TEXT_SNIFF_BYTES, 0);
    return !buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/**
 * Resolve `file` inside `skillDir` to the real path of a readable text file. The returned path is the real path, so
 * a link swapped in after the check is not followed.
 */
export async function resolveSkillFile(skillDir: string, file: string): Promise<SkillFileResolution> {
  if (file.trim() === '' || file.includes('\0') || isAbsolute(file)) return invalidPath(file);
  const inside = await resolveWorkspacePath(skillDir, file);
  if (!inside.ok) return invalidPath(file);

  let absolutePath: string;
  try {
    absolutePath = await realpath(inside.absolutePath);
  } catch {
    return { ok: false, errorCode: 'skill.file_not_found', error: `The skill has no file "${file}".` };
  }
  // The real path is read, so it is the one that must be inside the folder's real path: a link can point out of it.
  const realDir = await realpath(skillDir).catch(() => skillDir);
  if (!absolutePath.startsWith(realDir + sep)) return invalidPath(file);

  // The file can vanish or change between the checks above and these: report it, never throw.
  try {
    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) {
      return { ok: false, errorCode: 'skill.file_not_found', error: `"${file}" is not a file. Name a file such as "references/<name>.md".` };
    }
    const { maxFileBytes } = getFileToolLimits();
    if (fileStat.size > maxFileBytes) {
      return { ok: false, errorCode: 'skill.file_too_large', error: `"${file}" is ${fileStat.size} bytes, over the limit of ${maxFileBytes} bytes.` };
    }
    if (!(await looksLikeText(absolutePath))) {
      return { ok: false, errorCode: 'skill.file_not_text', error: `"${file}" is not a text file, so read_skill cannot read it.` };
    }
  } catch {
    return { ok: false, errorCode: 'skill.file_not_found', error: `"${file}" could not be read.` };
  }
  return { ok: true, absolutePath };
}
