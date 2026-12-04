// Shared by `read_skill`, `load_skill` and `set_focus_skill` (plan 003): find one of the agent's skills by the ref it
// shows in the prompt, and read its instructions whatever its kind (system, user, external).

import type { AssignedSkillView, ToolContext } from '@herobids/domain';
import { normalizeSourceRefToSlug } from '@herobids/db';
import { dirname } from 'node:path';
import { getWorkspacePaths } from './workspace.js';
import { readInstalledSkillBody, stripFrontmatter } from '../external-skill-startup.js';
import { activateExternalSkill, installedSkillMdPath, npxSkillsCliInstaller } from './skills.js';
import { resolveSkillFile, type SkillFileResolution } from './skill-files.js';

/**
 * The ref the prompt shows for a skill and `read_skill` takes: an external skill's source ref, else its slug (system
 * and user skills), else its id.
 */
export function skillRefOf(skill: Pick<AssignedSkillView, 'id' | 'slug' | 'sourceRef'>): string {
  return skill.sourceRef ?? skill.slug ?? skill.id;
}

/**
 * Finds one of the agent's skills by a ref the agent typed: the ref shown in the prompt, a skill id, or a spelling of
 * an external ref (`ext:owner/repo/skill`, `owner/repo@skill`). Returns undefined when the agent does not hold it.
 */
export function findAssignedSkill(
  skills: readonly AssignedSkillView[],
  rawRef: string,
): AssignedSkillView | undefined {
  const ref = rawRef.trim();
  if (ref === '') return undefined;
  const canonical = normalizeSourceRefToSlug(ref);
  return skills.find((skill) => (
    skill.id === ref
    || skill.slug === ref
    || (skill.sourceRef !== undefined && normalizeSourceRefToSlug(skill.sourceRef) === canonical)
  ));
}

export type SkillBody =
  | { available: true; body: string }
  | { available: false; reason: string };

/** Install an assigned external skill whose SKILL.md is missing from the workspace, then return its body. */
async function installMissingSkill(
  ref: string,
  ctx: ToolContext,
  workspaceRoot: string,
): Promise<{ body: string } | { error: string }> {
  const installer = ctx.externalSkillInstaller ?? npxSkillsCliInstaller;
  const activation = await activateExternalSkill({ ref, workspaceRoot, installer });
  if (activation.status === 'install_failed') return { error: activation.reason };
  return { body: stripFrontmatter(activation.content) };
}

/**
 * The instructions of a skill the agent holds. A system or user skill carries them in its definition. An external
 * skill's body is read from its installed `SKILL.md` (installed now if it is missing); a failed install is reported,
 * never hidden.
 */
export async function readSkillBody(skill: AssignedSkillView, ctx: ToolContext): Promise<SkillBody> {
  if (skill.sourceRef === undefined) return { available: true, body: skill.instructions };

  const ref = normalizeSourceRefToSlug(skill.sourceRef);
  const availability = ctx.externalSkillSession?.availabilityFor(ref);
  if (availability && !availability.available) {
    return {
      available: false,
      reason: `Skill "${ref}" is temporarily unavailable this session — its install failed${availability.unavailableReason ? ` (${availability.unavailableReason})` : ''}. Try again later or proceed without its guidance.`,
    };
  }

  const workspaceRoot = getWorkspacePaths(ctx.agentId).root;
  const installed = await readInstalledSkillBody(workspaceRoot, ref);
  if (installed !== null) return { available: true, body: installed };

  // Assigned but not installed in this workspace: install it now and read it again.
  const result = await installMissingSkill(ref, ctx, workspaceRoot);
  if ('error' in result) {
    return {
      available: false,
      reason: `Skill "${ref}" is not installed in this workspace and the install failed: ${result.error}. Its guidance cannot be read right now.`,
    };
  }
  return { available: true, body: result.body };
}

export type SkillFileRead =
  | { status: 'ready'; absolutePath: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'refused'; error: string; errorCode: string };

/**
 * A file in an external skill's folder (`references/x.md`), resolved to a readable real path. The skill is made
 * available first (installed if missing). A system or user skill has no folder, so any file is refused.
 */
export async function readSkillFile(skill: AssignedSkillView, ctx: ToolContext, file: string): Promise<SkillFileRead> {
  if (skill.sourceRef === undefined) {
    return {
      status: 'refused',
      errorCode: 'skill.no_files',
      error: `"${skillRefOf(skill)}" is a ${skill.slug?.startsWith('system/') ? 'system' : 'user'} skill: it has only its instructions and no files. Read it without "file".`,
    };
  }
  const body = await readSkillBody(skill, ctx);
  if (!body.available) return { status: 'unavailable', reason: body.reason };
  const ref = normalizeSourceRefToSlug(skill.sourceRef);
  const folder = dirname(installedSkillMdPath(getWorkspacePaths(ctx.agentId).root, ref));
  const resolved: SkillFileResolution = await resolveSkillFile(folder, file);
  if (!resolved.ok) return { status: 'refused', error: resolved.error, errorCode: resolved.errorCode };
  return { status: 'ready', absolutePath: resolved.absolutePath };
}
