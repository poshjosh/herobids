import { z } from 'zod';
import type { AgentTool, ToolResult, ToolContext, ExternalSkillInstaller, ExternalSkillInstallResult } from '@herobids/domain';
import { SYSTEM_SKILL_SLUGS, isUserOnlySkill } from '@herobids/domain';
import { resolveSkillIdsBySlugOrId, upsertExternalSkill, normalizeSourceRefToSlug, findExternalSourceRefs, getRequirementsResolvedFor, type Database } from '@herobids/db';
import { convertZodToJsonSchema } from './registry.js';
import { sendSkillMutation, type SkillBrokerChannel, type SkillMutationOutcome } from './skill-broker.js';
import { formatRequirementLines, getSkillRequirementsConfig, resolveAndApplySkillRequirements, type SkillRequirementsReport } from '../skill-requirements.js';
import { createLogger } from '../logger.js';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const logger = createLogger('tools:skills');

const EXTERNAL_INSTALL_TIMEOUT_MS = 30_000;
const EXTERNAL_LIST_TIMEOUT_MS = 15_000;
const EXTERNAL_REMOVE_TIMEOUT_MS = 15_000;

// ── External skill subprocess helpers ───────────────────────────────────────

type ExternalSubprocessResult = ExternalSkillInstallResult;

function runExternalSubprocess(
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<ExternalSubprocessResult> {
  const maxBytes = 8192;
  return new Promise((resolve) => {
    const child = spawn('npx', ['skills', ...args], {
      cwd,
      env: { ...process.env, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < maxBytes) {
        stdout += chunk.toString('utf-8').slice(0, maxBytes - stdout.length);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBytes) {
        stderr += chunk.toString('utf-8').slice(0, maxBytes - stderr.length);
      }
    });

    child.on('error', (err) => {
      resolve({ ok: false, error: `skills.sh CLI unavailable: ${err.message}` });
    });

    child.on('close', (code) => {
      if (code === 0 && stdout.trim().length > 0) {
        resolve({ ok: true, output: stdout.trim() });
      } else if (code === 0) {
        resolve({ ok: true, output: '' });
      } else if (stderr.trim().length > 0) {
        resolve({ ok: false, error: `skills.sh exited with code ${code}: ${stderr.trim().slice(0, 500)}` });
      } else if (stdout.trim().length > 0) {
        resolve({ ok: false, error: `skills.sh exited with code ${code}: ${stdout.trim().slice(0, 500)}` });
      } else {
        resolve({ ok: false, error: `skills.sh exited with code ${code} (no output)` });
      }
    });
  });
}

/**
 * Normalize an external skill ref: if the ref has exactly 3 slash-separated
 * segments (owner/repo/skill), rewrite to owner/repo@skill which is the
 * format the skills CLI expects. The UI-layer `ext:` prefix is stripped first
 * (via the shared normalizer), so `ext:o/r/s` installs as `o/r@s`.
 */
export function normalizeExternalRef(ref: string): { ref: string; wasNormalized: boolean } {
  const slug = normalizeSourceRefToSlug(ref);
  const parts = slug.split('/');
  if (parts.length === 3 && !slug.includes('@')) {
    const cliRef = `${parts[0]}/${parts[1]}@${parts[2]}`;
    return { ref: cliRef, wasNormalized: cliRef !== ref };
  }
  return { ref, wasNormalized: false };
}

/** Default installer: `npx skills add <owner/repo@skill> --yes` in the workspace root. */
export const npxSkillsCliInstaller: ExternalSkillInstaller = {
  install: (ref, cwd) => runExternalSubprocess(['add', ref, '--yes'], cwd, EXTERNAL_INSTALL_TIMEOUT_MS),
};

export async function runExternalSkillInstall(
  ref: string,
  cwd: string,
  installer: ExternalSkillInstaller,
): Promise<ExternalSubprocessResult> {
  const normalized = normalizeExternalRef(ref);
  return installer.install(normalized.ref, cwd);
}

async function runExternalSkillRemove(name: string, cwd: string): Promise<ExternalSubprocessResult> {
  return runExternalSubprocess(['remove', name, '--yes'], cwd, EXTERNAL_REMOVE_TIMEOUT_MS);
}

async function runExternalSkillList(cwd: string): Promise<ExternalSubprocessResult> {
  return runExternalSubprocess(['list', '--json'], cwd, EXTERNAL_LIST_TIMEOUT_MS);
}

/**
 * Where the skills CLI must write an external ref's SKILL.md. `read_skill` and
 * the start-up install both read this exact path, so a CLI exit 0 without this
 * file is a silent install failure, not a success.
 */
export function installedSkillMdPath(workspaceRoot: string, ref: string): string {
  return join(workspaceRoot, '.agents', 'skills', deriveSkillDirName(normalizeExternalRef(ref).ref), 'SKILL.md');
}

/** Outcome of installing one external skill and checking its SKILL.md is on disk. */
export type ExternalSkillActivation =
  | { status: 'ready'; content: string; name: string; description: string; output?: string }
  | { status: 'install_failed'; reason: string };

/**
 * Install one external skill and confirm its SKILL.md is on disk. This is the single
 * install-and-verify path for agent start, add_skills and read_skill, so every entry
 * point reports the same outcome. Never throws.
 */
export async function activateExternalSkill(input: {
  ref: string;
  workspaceRoot: string;
  installer: ExternalSkillInstaller;
  fallback?: { name: string; description: string };
}): Promise<ExternalSkillActivation> {
  const { ref, workspaceRoot, installer, fallback } = input;
  let install: ExternalSkillInstallResult;
  try {
    install = await runExternalSkillInstall(ref, workspaceRoot, installer);
  } catch (err) {
    return {
      status: 'install_failed',
      reason: `External install unavailable: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
  if (!install.ok) return { status: 'install_failed', reason: install.error };

  const skillMdPath = installedSkillMdPath(workspaceRoot, ref);
  let content: string | null = null;
  try {
    content = await readFile(skillMdPath, 'utf-8');
  } catch {
    content = null;
  }
  if (typeof content !== 'string') {
    // The CLI exited 0 but wrote nothing read_skill can load. Report it as a
    // failure with the CLI output so the cause is visible.
    const cliOutput = (install.output ?? '').slice(0, 300);
    return {
      status: 'install_failed',
      reason: `install reported success but ${skillMdPath} was not written.${cliOutput ? ` CLI output: ${cliOutput}` : ''}`,
    };
  }

  const frontmatter = parseSkillFrontmatter(content);
  return {
    status: 'ready',
    content,
    name: frontmatter['name'] ?? fallback?.name ?? deriveSkillDirName(normalizeExternalRef(ref).ref),
    description: frontmatter['description'] ?? fallback?.description ?? '',
    ...(install.output ? { output: install.output } : {}),
  };
}

// ── External skill frontmatter helpers ──────────────────────────────────────

/**
 * Parse simple YAML frontmatter (key: value pairs between `---` delimiters).
 * Supports single-line values and YAML block scalars (`>`, `>-`, `>+` folded;
 * `|`, `|-`, `|+` literal). Does not handle nested structures — sufficient for
 * SKILL.md metadata.
 */
export function parseSkillFrontmatter(content: string): Record<string, string> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const result: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (/^[>|][+-]?$/.test(value)) {
      const body: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.trim() === '' || /^\s/.test(lines[i + 1]!))) {
        i++;
        body.push(lines[i]!.trim());
      }
      result[key] = value.startsWith('>') ? foldBlockScalar(body) : body.join('\n').trim();
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** Folded block scalar: consecutive lines join with a space; blank lines become newlines. */
function foldBlockScalar(lines: string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line === '') {
      if (current.length > 0) paragraphs.push(current.join(' '));
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) paragraphs.push(current.join(' '));
  return paragraphs.join('\n');
}

/**
 * Derive the skill directory name from an external ref.
 *
 * - `owner/repo@skill` → `skill`
 * - `owner/repo/skill` (pre-normalization) → `skill`
 */
export function deriveSkillDirName(ref: string): string {
  if (ref.includes('@')) {
    return ref.split('@').pop()!;
  }
  return ref.split('/').pop()!;
}

// ── Slug resolution helpers ─────────────────────────────────────────────────

/** Build a reverse map from skill ID → slug, using skillOps assigned list. */
async function buildIdToSlugMap(
  ctx: ToolContext,
  prefetchedAssigned?: Array<{ id: string; slug: string }>,
  prefetchedAvailable?: Array<{ id: string; slug: string }>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  // Seed with system skill slugs
  for (const [slug, id] of SYSTEM_SKILL_SLUGS) {
    map.set(id, slug);
  }
  // Augment with assigned skills (may include user-authored skills)
  const assigned = prefetchedAssigned ?? (ctx.skillOps ? await ctx.skillOps.listAssigned().catch(() => []) : []);
  for (const s of assigned) {
    if (s.slug) map.set(s.id, s.slug);
  }
  // Augment with available skills (covers user-authored deps not yet assigned)
  if (prefetchedAvailable) {
    for (const s of prefetchedAvailable) {
      if (s.slug && !map.has(s.id)) map.set(s.id, s.slug);
    }
  }
  return map;
}

// ── list_skills ─────────────────────────────────────────────────────────────

const ListSkillsParamsSchema = z.object({});

const listSkillsTool: AgentTool = {
  name: 'list_skills',
  description:
    'List skills currently assigned to this agent. Use search_skills to discover new skills to add.',
  parametersSchema: ListSkillsParamsSchema,
  parameters: convertZodToJsonSchema(ListSkillsParamsSchema),
  category: 'read-database',
  async execute(_params: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.skillOps) {
      return {
        success: false,
        error: 'Skill operations not available in this context',
        errorCode: 'skill.ops_unavailable',
      };
    }

    try {
      const assigned = await ctx.skillOps.listAssigned();

      // Map to response format with `skill` (slug) as primary identifier
      const assignedResponse = assigned.map(s => ({
        id: s.id,
        skill: s.slug,
        name: s.name,
        description: s.description,
        dependsOn: s.dependsOn,
      }));

      // External installed skills (best-effort)
      let installedExternal: { results: string } | { note: string };
      try {
        const { getWorkspacePaths } = await import('./workspace.js');
        const cwd = getWorkspacePaths(ctx.agentId).root;
        const extResult = await runExternalSkillList(cwd);
        if (extResult.ok) {
          installedExternal = extResult.output.length > 0
            ? { results: extResult.output }
            : { note: 'No external skills installed.' };
        } else {
          installedExternal = { note: extResult.error };
        }
      } catch (err) {
        installedExternal = { note: `External skill listing unavailable: ${err instanceof Error ? err.message : 'unknown error'}` };
      }

      const hint = assignedResponse.length === 0
        ? 'You have no skills. Use search_skills with keywords from your goal to find and add relevant skills.'
        : 'Use search_skills to discover and add more skills.';

      return {
        success: true,
        data: {
          assigned: assignedResponse,
          installedExternal,
          hint,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      logger.error({ err, agentId: ctx.agentId }, 'list_skills failed');
      return {
        success: false,
        error: `Failed to list skills: ${message}`,
        errorCode: 'skill.list_failed',
      };
    }
  },
};

// ── Shared broker-mediated skill mutation logic ─────────────────────────────

const AddSkillsParamsSchema = z.object({
  skillIds: z.array(z.string().min(1)).min(1).max(10),
  includeDependencies: z.boolean().optional().default(true),
});

/** The broker channel of a tool context. Call it only after checking `publishToInbound` and `redis.blpop` exist. */
function brokerChannelOf(ctx: ToolContext): SkillBrokerChannel {
  return {
    publishToInbound: (type, payload) => ctx.publishToInbound!(type, payload),
    blpop: (key, timeoutSeconds) => ctx.redis.blpop(key, timeoutSeconds),
  };
}

/** Send a skill mutation (add/remove) to the broker and await the reply. */
async function sendBrokerSkillMutation(
  action: 'add' | 'remove',
  skillIds: string[],
  ctx: ToolContext,
): Promise<SkillMutationOutcome> {
  return sendSkillMutation(
    brokerChannelOf(ctx),
    { action, skillIds },
    ctx.agentId,
  );
}

// ── add_skills ──────────────────────────────────────────────────────────────

export const addSkillsTool: AgentTool = {
  name: 'add_skills',
  description:
    'Add skills to this agent by slug (e.g. system/programming) or ID. Dependencies are added automatically by default; set includeDependencies to false to skip them. External skills use owner/repo@skill format (e.g. tychohq/agent-skills@flights) or owner/repo/skill (e.g. traderton/skills/crypto-trading). The @ separates the repo from the skill name. External skills are installed into your workspace and listed in your skill index.',
  parametersSchema: AddSkillsParamsSchema,
  parameters: convertZodToJsonSchema(AddSkillsParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = AddSkillsParamsSchema.safeParse(params);
    if (!parsed.success) {
      return {
        success: false,
        error: 'Invalid parameters: skillIds must be an array of 1–10 non-empty strings',
        errorCode: 'validation.invalid_params',
      };
    }
    const { skillIds: parsedRefs, includeDependencies } = parsed.data;

    // WP7 (D8) fail-soft: the `task-management` skill was removed and its tools
    // folded into the base skill. Treat any reference to it as a no-op success
    // ("already included"), writing nothing. If it was the only reference, return
    // immediately; otherwise strip it and process the remaining refs.
    const legacyTaskManagementRefs = parsedRefs.filter(
      (ref) => ref === 'task-management' || ref === 'system/task-management',
    );
    const inputRefs = parsedRefs.filter(
      (ref) => ref !== 'task-management' && ref !== 'system/task-management',
    );
    const legacyTaskManagementNote = legacyTaskManagementRefs.length > 0
      ? `Task and reminder tools are already included in the base skill, so ${legacyTaskManagementRefs.join(', ')} was not added.`
      : undefined;

    if (inputRefs.length === 0) {
      return {
        success: true,
        data: {
          added: [],
          ...(legacyTaskManagementNote ? { note: legacyTaskManagementNote } : {}),
        },
      };
    }

    // Only the user may assign a user-only skill. Refused for the whole call, so nothing else is added.
    if (inputRefs.some(isUserOnlySkill)) {
      return { success: false, error: 'This skill can only be added by the user.', errorCode: 'skill.user_only', retryable: false };
    }

    if (!ctx.publishToInbound || typeof ctx.redis.blpop !== 'function') {
      return {
        success: false,
        error: 'Broker communication not available in this context',
        errorCode: 'skill.broker_unavailable',
      };
    }

    try {
      // 1. Resolve refs: partition into platform (slug/id) and external
      const db = ctx.db as Parameters<typeof resolveSkillIdsBySlugOrId>[0] | undefined;
      let resolved: Map<string, string>;
      if (db) {
        resolved = await resolveSkillIdsBySlugOrId(db, inputRefs);
      } else {
        // Fallback: use SYSTEM_SKILL_SLUGS for slug resolution without DB
        resolved = new Map<string, string>();
        for (const ref of inputRefs) {
          const systemId = SYSTEM_SKILL_SLUGS.get(ref);
          if (systemId) {
            resolved.set(ref, systemId);
          } else if (!ref.includes('/')) {
            // Legacy ID — pass through as-is
            resolved.set(ref, ref);
          }
        }
      }

      // A ref already catalogued as an external skill (non-null source_ref) must take
      // the install path. Its catalogue row carries metadata only, so assigning it as a
      // platform skill would leave SKILL.md uninstalled.
      const catalogedExternal = db ? await findExternalSourceRefs(db, inputRefs) : new Set<string>();

      const platformIds: string[] = [];
      const externalRefs: string[] = [];
      const rejectedRefs: Array<{ ref: string; reason: string }> = [];

      for (const ref of inputRefs) {
        if (catalogedExternal.has(normalizeSourceRefToSlug(ref))) {
          externalRefs.push(ref);
          continue;
        }
        const id = resolved.get(ref);
        if (id) {
          platformIds.push(id);
        } else if (ref.startsWith('system/')) {
          // Unresolved system/ slug — don't route to external CLI
          rejectedRefs.push({ ref, reason: `${ref} is not a recognized platform skill. Use search_skills to find available skills.` });
        } else if (ref.includes('/')) {
          externalRefs.push(ref);
        } else {
          // No-slash ref with no DB match — still send to broker (it validates)
          platformIds.push(ref);
        }
      }

      // Pre-fetch skill lists once for reuse (slug map, dependency resolution)
      let cachedAssigned: Array<{ id: string; slug: string; name: string; description: string; dependsOn: string[] }> = [];
      let cachedAvailable: Array<{ id: string; slug: string; name: string; description: string; dependsOn: string[] }> = [];
      if (ctx.skillOps) {
        try {
          [cachedAssigned, cachedAvailable] = await Promise.all([
            ctx.skillOps.listAssigned(),
            ctx.skillOps.listAvailable(),
          ]);
        } catch (err) {
          logger.warn({ err, agentId: ctx.agentId }, 'Failed to fetch skill lists for add_skills');
        }
      }

      // Build slug lookup for response formatting
      const idToSlug = await buildIdToSlugMap(ctx, cachedAssigned, cachedAvailable);

      // 2. Dependency auto-resolution for platform skills
      const autoResolved: Array<{ skill: string; requiredBy: string; requirement?: string }> = [];
      const missingDependencies: Array<{ skill: string; requiredBy: string }> = [];
      let allPlatformIds = [...new Set(platformIds)];

      // skillOps reports `dependsOn` as slugs, but assignment and the broker work
      // on ids. Normalise each dependency to an id (ids pass through unchanged).
      const slugToId = new Map<string, string>();
      for (const [skillId, slug] of idToSlug) slugToId.set(slug, skillId);
      const toDependencyId = (dependency: string): string => slugToId.get(dependency) ?? dependency;

      if (includeDependencies && allPlatformIds.length > 0 && cachedAssigned.length + cachedAvailable.length > 0) {
        const assignedSet = new Set(cachedAssigned.map(s => s.id));

        // Compute deps for each platform skill being added
        const depIdsToAdd = new Set<string>();
        for (const id of allPlatformIds) {
          const skill = [...cachedAssigned, ...cachedAvailable].find(s => s.id === id);
          if (skill) {
            for (const dependency of skill.dependsOn) {
              const depId = toDependencyId(dependency);
              if (!assignedSet.has(depId) && !allPlatformIds.includes(depId)) {
                depIdsToAdd.add(depId);
                const depSlug = idToSlug.get(depId) ?? depId;
                const reqSlug = idToSlug.get(id) ?? id;
                autoResolved.push({ skill: depSlug, requiredBy: reqSlug });
              }
            }
          }
        }

        if (depIdsToAdd.size > 0) {
          allPlatformIds = [...new Set([...allPlatformIds, ...depIdsToAdd])];
        }
      } else if (!includeDependencies && allPlatformIds.length > 0 && cachedAssigned.length + cachedAvailable.length > 0) {
        // Report which dependencies are missing without auto-adding them
        const assignedSet = new Set(cachedAssigned.map(s => s.id));
        for (const id of allPlatformIds) {
          const skill = [...cachedAssigned, ...cachedAvailable].find(s => s.id === id);
          if (skill) {
            for (const dependency of skill.dependsOn) {
              const depId = toDependencyId(dependency);
              if (!assignedSet.has(depId) && !allPlatformIds.includes(depId)) {
                const depSlug = idToSlug.get(depId) ?? depId;
                const reqSlug = idToSlug.get(id) ?? id;
                missingDependencies.push({ skill: depSlug, requiredBy: reqSlug });
              }
            }
          }
        }
      }

      // 3. (Phase 4 T6) No longer auto-add system/file-management for external
      // skills — read_skill now loads the installed SKILL.md body, so an external
      // skill does not need the file tools. file-management stays available for
      // agents that explicitly want to browse bundled references/.

      // Name and description from each successful external install, for the metadata upsert.
      const activatedMeta = new Map<string, { name: string; description: string; content: string }>();

      // 4. Execute platform add + external installs in parallel
      const brokerPromise = allPlatformIds.length > 0
        ? sendBrokerSkillMutation('add', allPlatformIds, ctx)
        : Promise.resolve(undefined);

      const externalPromise = (async (): Promise<Array<{ ref: string; ok: boolean; output?: string; error?: string }>> => {
        if (externalRefs.length === 0) return [];
        try {
          const { getWorkspacePaths } = await import('./workspace.js');
          const cwd = getWorkspacePaths(ctx.agentId).root;
          const installer = ctx.externalSkillInstaller ?? npxSkillsCliInstaller;
          // Run external installs sequentially — the skills CLI is not
          // safe to run in parallel within the same workspace directory.
          const results: Array<{ ref: string; ok: boolean; output?: string; error?: string }> = [];
          for (const ref of externalRefs) {
            const activation = await activateExternalSkill({ ref, workspaceRoot: cwd, installer });
            if (activation.status === 'ready') {
              activatedMeta.set(ref, { name: activation.name, description: activation.description, content: activation.content });
              results.push({ ref, ok: true as const, output: activation.output });
            } else {
              results.push({ ref, ok: false as const, error: activation.reason });
            }
          }
          return results;
        } catch (err) {
          return externalRefs.map(ref => ({
            ref,
            ok: false as const,
            error: `External install unavailable: ${err instanceof Error ? err.message : 'unknown error'}`,
          }));
        }
      })();

      const [brokerSettled, externalSettled] = await Promise.allSettled([brokerPromise, externalPromise]);

      let platformResult: { added: string[]; warnings: string[] } | undefined;
      if (brokerSettled.status === 'fulfilled' && brokerSettled.value !== undefined) {
        const brokerResult = brokerSettled.value;
        if (!brokerResult.success) {
          if (externalRefs.length === 0) return brokerResult;
          platformResult = { added: [], warnings: [`Platform skill add failed: ${brokerResult.error}`] };
        } else if (brokerResult._brokerResult) {
          platformResult = { added: brokerResult._brokerResult.skillIds, warnings: brokerResult._brokerResult.warnings };
        }
      } else if (brokerSettled.status === 'rejected') {
        const errMsg = brokerSettled.reason instanceof Error ? brokerSettled.reason.message : 'unknown error';
        if (externalRefs.length === 0) {
          return { success: false, error: `Broker communication failed: ${errMsg}`, errorCode: 'broker.communication_error' };
        }
        platformResult = { added: [], warnings: [`Platform skill add failed: ${errMsg}`] };
      }

      const externalResults: Array<{ ref: string; ok: boolean; output?: string; error?: string }> =
        externalSettled.status === 'fulfilled' ? externalSettled.value : externalRefs.map(ref => ({
          ref, ok: false, error: `External install failed: ${externalSettled.reason instanceof Error ? externalSettled.reason.message : 'unknown error'}`,
        }));

      // 5c. (Phase 4 T6) Record each successfully-installed external skill as a
      // metadata-only DB row and ASSIGN it via the broker, so it appears in
      // resolvedSkills (prompt listing + read_skill + hot-reload). Metadata comes
      // from the just-installed SKILL.md frontmatter.
      let externalAssignResult: { added: string[]; warnings: string[] } | undefined;
      // Install succeeded and assignment is confirmed (just added, or already assigned): only these resolve requirements.
      const assignedExternalSkills: Array<{ skillId: string; ref: string }> = [];
      const installedExternalSkills: Array<{ skillId: string; ref: string }> = [];
      const successfulExternal = externalResults.filter(r => r.ok).map(r => r.ref);
      if (successfulExternal.length > 0 && ctx.db) {
        const externalSkillIds: string[] = [];
        try {
          for (const ref of successfulExternal) {
            const meta = activatedMeta.get(ref);
            const name = meta?.name ?? deriveSkillDirName(normalizeExternalRef(ref).ref);
            const description = meta?.description ?? '';
            const row = await upsertExternalSkill(ctx.db as Database, { sourceRef: ref, name, description, lastInstalledAt: new Date() });
            externalSkillIds.push(row.skillId);
            installedExternalSkills.push({ skillId: row.skillId, ref: normalizeSourceRefToSlug(ref) });
          }
        } catch (err) {
          logger.warn({ err, agentId: ctx.agentId }, 'Failed to upsert external skill metadata rows');
        }
        if (externalSkillIds.length > 0) {
          try {
            const assignResult = await sendBrokerSkillMutation('add', externalSkillIds, ctx);
            if (assignResult.success && assignResult._brokerResult) {
              externalAssignResult = { added: assignResult._brokerResult.skillIds, warnings: assignResult._brokerResult.warnings };
              // A successful add means every id in it is assigned now.
              assignedExternalSkills.push(...installedExternalSkills);
            } else {
              const alreadyAssigned = new Set(cachedAssigned.map((skill) => skill.id));
              assignedExternalSkills.push(...installedExternalSkills.filter((skill) => alreadyAssigned.has(skill.skillId)));
            }
          } catch (err) {
            logger.warn({ err, agentId: ctx.agentId }, 'Failed to assign external skills via broker');
          }
        }
      }

      // 5d. (Skill requirements, plan 001) Add the platform skills the new external skills ask for in
      // `metadata.requires`, and record what the agent is told about them. Never fails the add.
      let activeSkills: string[] | undefined;
      let requirementsReport: SkillRequirementsReport | undefined;
      if (includeDependencies && ctx.db && ctx.skillOps && assignedExternalSkills.length > 0) {
        const skillOps = ctx.skillOps;
        const contentByRef = new Map(
          successfulExternal.map((ref) => [normalizeSourceRefToSlug(ref), activatedMeta.get(ref)?.content ?? null] as const),
        );
        requirementsReport = await resolveAndApplySkillRequirements({
          agentId: ctx.agentId,
          config: getSkillRequirementsConfig(),
          readSkillContent: async (ref) => contentByRef.get(ref) ?? null,
          readMarkers: (skillIds) => getRequirementsResolvedFor(ctx.db as Database, ctx.agentId, skillIds),
          loadState: async () => ({
            assignedSkillIds: (await skillOps.listAssigned()).map((skill) => skill.id),
            readiness: ctx.externalSkillSession?.familyReadiness?.() ?? {},
          }),
          requestAdd: (request, timeoutSeconds) => sendSkillMutation(brokerChannelOf(ctx), request, ctx.agentId, timeoutSeconds),
          reload: async () => {
            if (!ctx.onSkillsChanged) throw new Error('no runtime reload hook in this context');
            activeSkills = await ctx.onSkillsChanged();
          },
        }, assignedExternalSkills);
        for (const [ref, lines] of requirementsReport.linesByRef) ctx.externalSkillSession?.setRequirementLines?.(ref, lines);
        autoResolved.push(...requirementsReport.autoResolved);
      }

      // 6. Hot-reload after platform changes (once: the requirements step above reloads when it adds skills)
      const hadPlatformAdds = (platformResult && platformResult.added.length > 0)
        || (requirementsReport && requirementsReport.addedSkillIds.length > 0)
        || (externalAssignResult && externalAssignResult.added.length > 0);
      if (hadPlatformAdds && ctx.onSkillsChanged && !requirementsReport?.reloaded) {
        try {
          activeSkills = await ctx.onSkillsChanged();
          logger.debug({ agentId: ctx.agentId, activeSkills }, 'Skill hot-reload succeeded after add_skills');
        } catch (reloadErr) {
          logger.warn({ err: reloadErr, agentId: ctx.agentId }, 'onSkillsChanged failed after add_skills');
        }
      }

      // 7. Build response using slugs
      const addedSlugs = [
        ...(platformResult?.added ?? []).map(id => idToSlug.get(id) ?? id),
        ...(requirementsReport?.addedSkillIds ?? []).map(id => idToSlug.get(id) ?? id),
      ];
      const refOfExternalSkill = new Map(installedExternalSkills.map(skill => [skill.skillId, skill.ref] as const));
      const unmetRequirementLines = [...refOfExternalSkill].flatMap(([skillId, ref]) =>
        formatRequirementLines(
          (requirementsReport?.outcomes ?? []).filter(outcome => outcome.skillId === skillId && (outcome.status === 'unmet' || outcome.status === 'unrecognised')),
        ).map(line => `Requirement of ${ref}: ${line.replace(/^- /, '')}`));
      const allWarnings = [
        ...(platformResult?.warnings ?? []),
        ...unmetRequirementLines,
        ...(legacyTaskManagementNote ? [legacyTaskManagementNote] : []),
        ...rejectedRefs.map(r => r.reason),
        ...externalResults.filter(r => !r.ok).map(r => {
          const formatHint = !r.ref.includes('@') && r.ref.split('/').length >= 3
            ? ` (hint: external skills use owner/repo@skill format, e.g. tychohq/agent-skills@flights)`
            : '';
          return `External add ${r.ref}: ${r.error}${formatHint}`;
        }),
      ];
      const externalAdded = externalResults.filter(r => r.ok).map(r => r.ref);

      const responseData: Record<string, unknown> = {
        added: [...addedSlugs, ...externalAdded],
        ...(autoResolved.length > 0 ? { autoResolved } : {}),
        ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
        ...(activeSkills ? { activeSkills } : {}),
        ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
        ...(!activeSkills && hadPlatformAdds ? { note: 'Skill change saved. Hot-reload failed — changes take effect next tick.' } : {}),
        ...(externalResults.length > 0 ? { external: externalResults.map(r => ({ ref: r.ref, ok: r.ok, ...(r.output ? { output: r.output } : {}), ...(r.error ? { error: r.error } : {}) })) } : {}),
      };

      return { success: true, data: responseData };
    } catch (err) {
      logger.error({ err, agentId: ctx.agentId }, 'add_skills failed');
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Broker communication failed',
        errorCode: 'broker.communication_error',
      };
    }
  },
};

// ── remove_skills ───────────────────────────────────────────────────────────

const RemoveSkillsParamsSchema = z.object({
  skillIds: z.array(z.string().min(1)).min(1).max(10),
});

const removeSkillsTool: AgentTool = {
  name: 'remove_skills',
  description:
    'Remove skills from this agent by slug (e.g. system/programming) or ID. External skills are removed via skills.sh.',
  parametersSchema: RemoveSkillsParamsSchema,
  parameters: convertZodToJsonSchema(RemoveSkillsParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = RemoveSkillsParamsSchema.safeParse(params);
    if (!parsed.success) {
      return {
        success: false,
        error: 'Invalid parameters: skillIds must be an array of 1–10 non-empty strings',
        errorCode: 'validation.invalid_params',
      };
    }
    const { skillIds: inputRefs } = parsed.data;

    if (!ctx.publishToInbound || typeof ctx.redis.blpop !== 'function') {
      return {
        success: false,
        error: 'Broker communication not available in this context',
        errorCode: 'skill.broker_unavailable',
      };
    }

    try {
      // Resolve refs: partition into platform and external
      const db = ctx.db as Parameters<typeof resolveSkillIdsBySlugOrId>[0] | undefined;
      let resolved: Map<string, string>;
      if (db) {
        resolved = await resolveSkillIdsBySlugOrId(db, inputRefs);
      } else {
        resolved = new Map<string, string>();
        for (const ref of inputRefs) {
          const systemId = SYSTEM_SKILL_SLUGS.get(ref);
          if (systemId) {
            resolved.set(ref, systemId);
          } else if (!ref.includes('/')) {
            resolved.set(ref, ref);
          }
        }
      }

      const platformIds: string[] = [];
      const externalRefs: string[] = [];

      for (const ref of inputRefs) {
        const id = resolved.get(ref);
        if (id) {
          platformIds.push(id);
        } else if (ref.includes('/')) {
          externalRefs.push(ref);
        } else {
          platformIds.push(ref);
        }
      }

      // Build slug lookup for response formatting
      const idToSlug = await buildIdToSlugMap(ctx);

      // Platform remove + external removes in parallel
      const brokerPromise = platformIds.length > 0
        ? sendBrokerSkillMutation('remove', platformIds, ctx)
        : Promise.resolve(undefined);

      const externalPromise = (async (): Promise<Array<{ ref: string; ok: boolean; output?: string; error?: string }>> => {
        if (externalRefs.length === 0) return [];
        try {
          const { getWorkspacePaths } = await import('./workspace.js');
          const cwd = getWorkspacePaths(ctx.agentId).root;
          // Run external removes sequentially — the skills CLI is not
          // safe to run in parallel within the same workspace directory.
          const results: Array<{ ref: string; ok: boolean; output?: string; error?: string }> = [];
          for (const ref of externalRefs) {
            const name = ref.split('/').pop()!;
            const result = await runExternalSkillRemove(name, cwd);
            if (result.ok) {
              results.push({ ref, ok: true as const, output: result.output });
            } else {
              results.push({ ref, ok: false as const, error: result.error });
            }
          }
          return results;
        } catch (err) {
          return externalRefs.map(ref => ({
            ref,
            ok: false as const,
            error: `External remove unavailable: ${err instanceof Error ? err.message : 'unknown error'}`,
          }));
        }
      })();

      const [brokerSettled, externalSettled] = await Promise.allSettled([brokerPromise, externalPromise]);

      let platformResult: { removed: string[]; warnings: string[] } | undefined;
      if (brokerSettled.status === 'fulfilled' && brokerSettled.value !== undefined) {
        const brokerResult = brokerSettled.value;
        if (!brokerResult.success) {
          if (externalRefs.length === 0) return brokerResult;
          platformResult = { removed: [], warnings: [`Platform skill remove failed: ${brokerResult.error}`] };
        } else if (brokerResult._brokerResult) {
          platformResult = { removed: brokerResult._brokerResult.skillIds, warnings: brokerResult._brokerResult.warnings };
        }
      } else if (brokerSettled.status === 'rejected') {
        const errMsg = brokerSettled.reason instanceof Error ? brokerSettled.reason.message : 'unknown error';
        if (externalRefs.length === 0) {
          return { success: false, error: `Broker communication failed: ${errMsg}`, errorCode: 'broker.communication_error' };
        }
        platformResult = { removed: [], warnings: [`Platform skill remove failed: ${errMsg}`] };
      }

      const externalResults: Array<{ ref: string; ok: boolean; output?: string; error?: string }> =
        externalSettled.status === 'fulfilled' ? externalSettled.value : externalRefs.map(ref => ({
          ref, ok: false, error: `External remove failed: ${externalSettled.reason instanceof Error ? externalSettled.reason.message : 'unknown error'}`,
        }));

      // Hot-reload after platform changes
      let activeSkills: string[] | undefined;
      if (platformResult && platformResult.removed.length > 0 && ctx.onSkillsChanged) {
        try {
          activeSkills = await ctx.onSkillsChanged();
          logger.debug({ agentId: ctx.agentId, activeSkills }, 'Skill hot-reload succeeded after remove_skills');
        } catch (reloadErr) {
          logger.warn({ err: reloadErr, agentId: ctx.agentId }, 'onSkillsChanged failed after remove_skills');
        }
      }

      // Build response using slugs
      const removedSlugs = (platformResult?.removed ?? []).map(id => idToSlug.get(id) ?? id);
      const allWarnings = [
        ...(platformResult?.warnings ?? []),
        ...externalResults.filter(r => !r.ok).map(r => `External remove ${r.ref}: ${r.error}`),
      ];
      const externalRemoved = externalResults.filter(r => r.ok).map(r => r.ref);

      const responseData: Record<string, unknown> = {
        removed: [...removedSlugs, ...externalRemoved],
        ...(activeSkills ? { activeSkills } : {}),
        ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
        ...(!activeSkills && platformResult && platformResult.removed.length > 0 ? { note: 'Skill change saved. Hot-reload failed — changes take effect next tick.' } : {}),
        ...(externalResults.length > 0 ? { external: externalResults.map(r => ({ ref: r.ref, ok: r.ok, ...(r.output ? { output: r.output } : {}), ...(r.error ? { error: r.error } : {}) })) } : {}),
      };

      return { success: true, data: responseData };
    } catch (err) {
      logger.error({ err, agentId: ctx.agentId }, 'remove_skills failed');
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Broker communication failed',
        errorCode: 'broker.communication_error',
      };
    }
  },
};

// ── search_skills ───────────────────────────────────────────────────────────

const SearchSkillsParamsSchema = z.object({
  query: z.string().min(1).max(200),
});



const searchSkillsTool: AgentTool = {
  name: 'search_skills',
  description:
    'Search for skills by keyword across the system skills/platform catalog and the external skill registry. Each local result has an id and a skill slug; each external result has a ref. Any of these can be passed to add_skills or to create_child_agent skillIds.',
  parametersSchema: SearchSkillsParamsSchema,
  parameters: convertZodToJsonSchema(SearchSkillsParamsSchema),
  category: 'read-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = SearchSkillsParamsSchema.safeParse(params);
    if (!parsed.success) {
      return {
        success: false,
        error: 'Invalid parameters: query must be a non-empty string (max 200 chars)',
        errorCode: 'validation.invalid_params',
      };
    }
    const { query } = parsed.data;

    // Local platform search
    let localResults: Array<{
      id: string;
      slug: string;
      name: string;
      description: string;
      isAssigned: boolean;
      dependsOn: string[];
    }> = [];
    if (ctx.skillOps) {
      try {
        localResults = await ctx.skillOps.search(query);
      } catch (err) {
        logger.warn({ err, agentId: ctx.agentId }, 'search_skills local search failed');
      }
    }

    // External search via HTTP provider (best-effort)
    let external: {
      results: Array<{
        ref: string;
        name: string;
        description: string;
        installs: number;
      }>;
      totalCount: number;
    } | { note: string };

    if (ctx.externalSkillProvider) {
      try {
        const page = await ctx.externalSkillProvider.search(query, { page: 1, pageSize: 10 });
        external = {
          results: page.results.map(s => ({
            ref: s.ref,
            name: s.name,
            description: s.description,
            installs: s.installs,
          })),
          totalCount: page.totalCount,
        };
      } catch (err) {
        external = { note: `External search failed: ${err instanceof Error ? err.message : 'unknown error'}` };
      }
    } else {
      external = { note: 'External skill search not configured' };
    }

    return {
      success: true,
      data: {
        local: {
          results: localResults.map(s => ({
            id: s.id,
            skill: s.slug,
            name: s.name,
            description: s.description,
            isAssigned: s.isAssigned,
            dependsOn: s.dependsOn,
          })),
        },
        external,
      },
    };
  },
};

export const skillTools: AgentTool[] = [listSkillsTool, addSkillsTool, removeSkillsTool, searchSkillsTool];
