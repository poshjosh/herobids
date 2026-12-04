// Phase 4 T5 — install every assigned external skill into the agent workspace at
// agent start (ADR 017 §1, D23). For each resolved skill carrying a `sourceRef`
// we run the external installer (`npx skills add <ref> --yes` in production),
// then refresh the stored `name`/`description` from the installed SKILL.md
// frontmatter and stamp `last_installed_at`. A failure marks the skill
// UNAVAILABLE for this session (progressive disclosure reports it, T7) and logs a
// warning — it NEVER throws into agent start (EC-7, EC-11).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExternalSkillInstaller, SkillRequirementReadiness, SkillRequirementsConfig } from '@herobids/domain';
import type { Database } from '@herobids/db';
import { getRequirementsResolvedFor, upsertExternalSkill } from '@herobids/db';
import { createLogger } from './logger.js';
import { resolveAndApplySkillRequirements, type SkillRequirementsReport } from './skill-requirements.js';
import { sendSkillMutation, type SkillBrokerChannel } from './tools/skill-broker.js';
import {
  activateExternalSkill,
  deriveSkillDirName,
  installedSkillMdPath,
  normalizeExternalRef,
} from './tools/skills.js';

const logger = createLogger('external-skill-startup');

/** Per-session availability of one external skill after the start-time install. */
export interface SessionExternalSkillState {
  /** Canonical `owner/repo/skill` ref. */
  sourceRef: string;
  available: boolean;
  /** Refreshed display name (from frontmatter on success). */
  name: string;
  description: string;
  /** Short reason when unavailable (install failed / source unreachable). */
  unavailableReason?: string;
}

/** The resolved-skill shape this loop needs (a subset of SkillDefinition). */
export interface InstallableExternalSkill {
  id: string;
  name: string;
  description: string;
  sourceRef: string;
}

/**
 * Install each external skill into `workspaceRoot/.agents/skills/<name>/` and
 * refresh its metadata. Returns a map keyed by the canonical ref. Never throws.
 */
export async function installExternalSkillsAtStart(input: {
  externalSkills: InstallableExternalSkill[];
  workspaceRoot: string;
  installer: ExternalSkillInstaller;
  db?: Database | undefined;
}): Promise<Map<string, SessionExternalSkillState>> {
  const { externalSkills, workspaceRoot, installer, db } = input;
  const result = new Map<string, SessionExternalSkillState>();

  // Sequential — the skills CLI is not safe to run in parallel in one workspace.
  for (const skill of externalSkills) {
    const sourceRef = skill.sourceRef;
    let state: SessionExternalSkillState = {
      sourceRef,
      available: false,
      name: skill.name,
      description: skill.description,
    };

    const activation = await activateExternalSkill({
      ref: sourceRef,
      workspaceRoot,
      installer,
      fallback: { name: skill.name, description: skill.description },
    });
    if (activation.status === 'ready') {
      // Refresh name/description from the installed SKILL.md frontmatter.
      state = { sourceRef, available: true, name: activation.name, description: activation.description };
    } else {
      state = { ...state, available: false, unavailableReason: activation.reason };
      logger.warn({ sourceRef, error: activation.reason }, 'External skill install failed — skill unavailable this session');
    }

    result.set(sourceRef, state);

    // Best-effort DB refresh (never blocks agent start on a DB hiccup).
    if (db) {
      try {
        await upsertExternalSkill(db, {
          sourceRef,
          name: state.name,
          description: state.description,
          lastInstalledAt: state.available ? new Date() : null,
        });
      } catch (err) {
        logger.warn({ sourceRef, err }, 'Failed to refresh external skill metadata row after install');
      }
    }
  }

  return result;
}



/**
 * Read an installed skill's SKILL.md body (frontmatter stripped) from the
 * workspace. Returns `null` when the file is absent (install failed / not yet
 * installed) — the caller reports "temporarily unavailable". No network.
 */
export async function readInstalledSkillBody(
  workspaceRoot: string,
  sourceRef: string,
): Promise<string | null> {
  const dirName = deriveSkillDirName(normalizeExternalRef(sourceRef).ref);
  const skillMdPath = join(workspaceRoot, '.agents', 'skills', dirName, 'SKILL.md');
  try {
    const content = await readFile(skillMdPath, 'utf-8');
    return stripFrontmatter(content);
  } catch {
    return null;
  }
}

/** The raw SKILL.md of an installed skill (frontmatter included), or `null` when it is not on disk. */
export async function readInstalledSkillContent(workspaceRoot: string, sourceRef: string): Promise<string | null> {
  try {
    return await readFile(installedSkillMdPath(workspaceRoot, sourceRef), 'utf-8');
  } catch {
    return null;
  }
}

/** The capability data of the descriptor that skill requirement resolution reads and refreshes at start. */
export interface StartupCapabilityDescriptor {
  resolvedSkills: ReadonlyArray<{ id: string }>;
  readinessByFamily: Readonly<Record<string, SkillRequirementReadiness | undefined>>;
}

/**
 * Resolve the `metadata.requires` of the external skills that installed at start, adding the platform skills
 * they need before tool visibility is baselined (so the added tools are visible from tick 1).
 *
 * Never throws and never waits longer than `config.brokerTimeoutSeconds` per broker round trip: if the broker
 * is unreachable the agent still starts, and the skill is resolved again at the next start.
 */
export async function applySkillRequirementsAtStart<Capability extends StartupCapabilityDescriptor>(input: {
  agentId: string;
  config: SkillRequirementsConfig;
  workspaceRoot: string;
  /** The external skills to resolve: only those whose install succeeded. */
  skills: ReadonlyArray<{ skillId: string; ref: string }>;
  db: Database;
  channel: SkillBrokerChannel;
  getCapabilityDescriptor: () => Promise<Capability>;
  /** Make the runtime use a freshly read descriptor. */
  applyCapabilityDescriptor: (descriptor: Capability) => void;
  setRequirementLines: (ref: string, lines: string[]) => void;
  /**
   * Keeps the session alive while this runs: the runtime's own heartbeat timer starts only after start-up, and a
   * broker wait can last `brokerTimeoutSeconds` (more than one wait is possible when several skills need a request).
   */
  heartbeat?: { beat: () => Promise<void>; intervalMs: number };
}): Promise<SkillRequirementsReport | undefined> {
  const { agentId, config, workspaceRoot, db, channel } = input;
  if (input.skills.length === 0) return undefined;

  const timer = input.heartbeat
    ? setInterval(() => {
      input.heartbeat?.beat().catch((err: unknown) => logger.warn({ err, agentId }, 'Heartbeat during skill requirement resolution failed'));
    }, input.heartbeat.intervalMs)
    : undefined;
  try {
    const report = await resolveAndApplySkillRequirements({
      agentId,
      config,
      readSkillContent: (ref) => readInstalledSkillContent(workspaceRoot, ref),
      readMarkers: (skillIds) => getRequirementsResolvedFor(db, agentId, skillIds),
      loadState: async () => {
        const descriptor = await input.getCapabilityDescriptor();
        return {
          assignedSkillIds: descriptor.resolvedSkills.map((skill) => skill.id),
          readiness: descriptor.readinessByFamily,
        };
      },
      requestAdd: (request, timeoutSeconds) => sendSkillMutation(channel, request, agentId, timeoutSeconds),
      reload: async () => input.applyCapabilityDescriptor(await input.getCapabilityDescriptor()),
    }, input.skills);
    for (const [ref, lines] of report.linesByRef) input.setRequirementLines(ref, lines);
    if (report.addedSkillIds.length > 0) {
      logger.info({ agentId, added: report.addedSkillIds, reloaded: report.reloaded }, 'Skills added at start for external skill requirements');
    }
    return report;
  } catch (err) {
    logger.warn({ err, agentId }, 'Skill requirement resolution failed at start — continuing without it');
    return undefined;
  } finally {
    clearInterval(timer);
  }
}

/** Remove a leading `--- ... ---` YAML frontmatter block, returning the body. */
export function stripFrontmatter(content: string): string {
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return match ? content.slice(match[0].length).trimStart() : content;
}
