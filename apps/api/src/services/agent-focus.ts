import { asc, inArray } from 'drizzle-orm';
import type { Database } from '@herobids/db';
import { agentSkills, normalizeSourceRefToSlug, resolveSkillIdsBySlugOrId } from '@herobids/db';
import {
  STORED_FOCUS_SOURCES,
  checkFocusChoice,
  describeFocusChoiceError,
  lookupSkillClass,
  resolveFocus,
  type FocusCandidate,
  type FocusSource,
} from '@herobids/domain';

/** What an agent response says about the focus skill (ADR 020 §2). `focusSource` `default` means nobody chose it. */
export interface AgentFocusFields {
  focusSkillId: string | null;
  focusSource: FocusSource | null;
}

export type FocusRefResolution =
  | { ok: true; skillId: string }
  | { ok: false; body: { error: 'validation_error'; details: Array<{ code: 'custom'; path: string[]; message: string }> } };

function refused(message: string): FocusRefResolution {
  return { ok: false, body: { error: 'validation_error', details: [{ code: 'custom', path: ['focusSkillId'], message }] } };
}

/**
 * Resolves a creator's focus choice (a slug, a skills.sh ref or an id) to a skill id and checks that it is one of the
 * skills being granted and not a harness skill. `grantedSkillIds` are canonical ids, already resolved (and, for a
 * skills.sh ref, already catalogued by the caller). The choice is looked up as it stands: a choice outside the granted
 * set is refused without creating a catalog row for it.
 */
export async function resolveFocusChoice(
  db: Database,
  ref: string,
  grantedSkillIds: readonly string[],
): Promise<FocusRefResolution> {
  const candidates = [...new Set([ref, normalizeSourceRefToSlug(ref)])];
  const resolved = await resolveSkillIdsBySlugOrId(db, candidates);
  const skillId = candidates.map((candidate) => resolved.get(candidate)).find((id): id is string => id !== undefined);
  if (!skillId) return refused(`Unknown focus skill: ${ref}`);
  const check = checkFocusChoice(skillId, grantedSkillIds.map((id) => ({ id, skillClass: lookupSkillClass(id) })));
  return check.ok ? { ok: true, skillId } : refused(describeFocusChoiceError(check.code));
}
/** The focus of each agent, by the same rule the runtime uses (stored choice, else the default). */
export async function readAgentFocus(db: Database, agentIds: string[]): Promise<Map<string, AgentFocusFields>> {
  const result = new Map<string, AgentFocusFields>();
  if (agentIds.length === 0) return result;
  const rows = await db.select({
    agentId: agentSkills.agentId,
    skillId: agentSkills.skillId,
    orderIndex: agentSkills.orderIndex,
    assignmentSource: agentSkills.assignmentSource,
    focusSource: agentSkills.focusSource,
  })
    .from(agentSkills)
    .where(inArray(agentSkills.agentId, agentIds))
    .orderBy(asc(agentSkills.agentId), asc(agentSkills.orderIndex), asc(agentSkills.skillId));

  const candidatesByAgent = new Map<string, FocusCandidate[]>();
  for (const row of rows) {
    const candidates = candidatesByAgent.get(row.agentId) ?? [];
    candidates.push({
      skillId: row.skillId,
      orderIndex: row.orderIndex,
      assignmentSource: row.assignmentSource,
      storedFocus: STORED_FOCUS_SOURCES.find((source) => source === row.focusSource) ?? null,
      skillClass: lookupSkillClass(row.skillId),
    });
    candidatesByAgent.set(row.agentId, candidates);
  }
  for (const agentId of agentIds) {
    const focus = resolveFocus(candidatesByAgent.get(agentId) ?? []);
    result.set(agentId, { focusSkillId: focus?.skillId ?? null, focusSource: focus?.source ?? null });
  }
  return result;
}

export async function readOneAgentFocus(db: Database, agentId: string): Promise<AgentFocusFields> {
  return (await readAgentFocus(db, [agentId])).get(agentId) ?? { focusSkillId: null, focusSource: null };
}
