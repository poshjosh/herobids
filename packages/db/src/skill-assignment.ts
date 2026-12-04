import crypto from 'node:crypto';
import { and, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import type { Database } from './index.js';
import type { DatabaseTransaction } from './trading-profile-reconciliation-outbox-repository.js';
import type { StoredFocusSource } from '@herobids/domain';
import { agentSkills, skillEntitlements, skillRevisions, skillUsageEvents, skills } from './schema/index.js';

export type SkillAssignmentResolution = {
  skillId: string;
  skillRevisionId: string;
};

/** How an assignment was first created. `dependency`: added by the platform for a skill's `metadata.requires`. */
export type SkillAssignmentSource = 'user_select' | 'guided_setup' | 'blueprint_instantiate' | 'agent_self' | 'dependency';

export function isSkillSelectableForUser(input: {
  skill: typeof skills.$inferSelect;
  userId: string;
  entitledSkillIds: Set<string>;
  preservedSkillIds?: Set<string>;
  canViewMarketplaceSkills: boolean;
}): boolean {
  if (input.skill.authorId === null) return true;
  if (input.skill.authorId === input.userId) return true;
  if (input.preservedSkillIds?.has(input.skill.id)) return true;
  if (input.entitledSkillIds.has(input.skill.id)) return true;
  return input.canViewMarketplaceSkills && input.skill.publicationStatus === 'published' && input.skill.priceCents === 0;
}

/**
 * Resolve skill references (slugs or legacy IDs) to skill IDs in a single query.
 *
 * The returned map keys each input ref to its resolved skill ID.
 * - For slug matches the key is the slug string.
 * - For ID matches the key is the ID string.
 * - If a ref matches both slug and ID (different rows), the slug match wins.
 * - Refs that match nothing are omitted from the map.
 */
export async function resolveSkillIdsBySlugOrId(
  db: Database,
  refs: string[],
): Promise<Map<string, string>> {
  if (refs.length === 0) return new Map();

  const unique = [...new Set(refs)];
  const uniqueSet = new Set(unique);

  const rows = await db
    .select({ id: skills.id, slug: skills.slug })
    .from(skills)
    .where(or(inArray(skills.slug, unique), inArray(skills.id, unique)));

  const result = new Map<string, string>();

  // First pass: ID matches (lower priority).
  for (const row of rows) {
    if (uniqueSet.has(row.id)) {
      result.set(row.id, row.id);
    }
  }

  // Second pass: slug matches (higher priority — overwrites if a ref matched
  // both as an ID on one row and a slug on another).
  for (const row of rows) {
    if (row.slug !== null && uniqueSet.has(row.slug)) {
      result.set(row.slug, row.id);
    }
  }

  return result;
}

export async function resolveSkillAssignmentsForUser(
  db: Database,
  userId: string,
  skillIds: string[],
  preservedSkillIds: Set<string> = new Set(),
  canViewMarketplaceSkills = true,
): Promise<{ assignments?: SkillAssignmentResolution[]; error?: { code: string; message: string; details?: unknown } }> {
  if (skillIds.length === 0) {
    return { assignments: [] };
  }

  const uniqueSkillIds = [...new Set(skillIds)];
  const [skillRows, entitlementRows] = await Promise.all([
    db.select().from(skills).where(inArray(skills.id, uniqueSkillIds)),
    db.select({ skillId: skillEntitlements.skillId })
      .from(skillEntitlements)
      .where(and(eq(skillEntitlements.userId, userId), sql`${skillEntitlements.revokedAt} IS NULL`)),
  ]);

  const skillById = new Map(skillRows.map((row) => [row.id, row] as const));
  const missingSkillIds = uniqueSkillIds.filter((skillId) => !skillById.has(skillId));
  if (missingSkillIds.length > 0) {
    return {
      error: {
        code: 'validation_error',
        message: 'Some selected skills do not exist',
        details: [{ code: 'custom', path: ['skillIds'], message: `Unknown skillIds: ${missingSkillIds.join(', ')}` }],
      },
    };
  }

  const entitledSkillIds = new Set(entitlementRows.map((row) => row.skillId));
  const nonSelectable = uniqueSkillIds.filter((skillId) => {
    const skill = skillById.get(skillId)!;
    return !isSkillSelectableForUser({ skill, userId, entitledSkillIds, preservedSkillIds, canViewMarketplaceSkills });
  });

  if (nonSelectable.length > 0) {
    return {
      error: {
        code: 'validation_error',
        message: 'Some selected skills are not selectable for this user',
        details: [{ code: 'custom', path: ['skillIds'], message: `Non-selectable skillIds: ${nonSelectable.join(', ')}` }],
      },
    };
  }

  const revisionRows = await db.select({
    skillId: skillRevisions.skillId,
    revisionId: skillRevisions.id,
    version: skillRevisions.version,
  }).from(skillRevisions).where(inArray(skillRevisions.skillId, uniqueSkillIds));

  const latestRevisionBySkillId = new Map<string, { revisionId: string; version: number }>();
  for (const row of revisionRows) {
    const current = latestRevisionBySkillId.get(row.skillId);
    if (!current || row.version > current.version) {
      latestRevisionBySkillId.set(row.skillId, { revisionId: row.revisionId, version: row.version });
    }
  }

  const assignments: SkillAssignmentResolution[] = [];
  const missingRevisionSkills: string[] = [];
  for (const skillId of uniqueSkillIds) {
    const skill = skillById.get(skillId)!;
    const resolvedRevisionId = skill.currentRevisionId ?? latestRevisionBySkillId.get(skillId)?.revisionId ?? null;
    if (!resolvedRevisionId) {
      missingRevisionSkills.push(skillId);
      continue;
    }
    assignments.push({ skillId, skillRevisionId: resolvedRevisionId });
  }

  if (missingRevisionSkills.length > 0) {
    return {
      error: {
        code: 'invalid_state',
        message: 'Some selected skills do not have revisions',
        details: [{ code: 'custom', path: ['skillIds'], message: `Skills missing revisions: ${missingRevisionSkills.join(', ')}` }],
      },
    };
  }

  return { assignments };
}

export async function syncAgentSkillAssignments(
  db: Database,
  agentId: string,
  userId: string,
  assignments: SkillAssignmentResolution[],
  assignmentSource: SkillAssignmentSource = 'user_select',
  options: SyncAssignmentOptions & { requirementsMarker?: { skillId: string; resolvedFor: string } } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    await syncAgentSkillAssignmentsInTx(tx, agentId, userId, assignments, assignmentSource, options);
    if (options.requirementsMarker) {
      await setRequirementsResolvedForInTx(tx, agentId, options.requirementsMarker.skillId, options.requirementsMarker.resolvedFor);
    }
  });
}

export interface SyncAssignmentOptions {
  /**
   * The creator's choice of focus skill (ADR 020 §2). `undefined`: leave the stored focus as it is, which is what a
   * full-replace PATCH without a focus does. `null`: clear it. An id: store it as the creator's focus, replacing any
   * other. The id must be one of the assignments.
   */
  focusSkillId?: string | null;
  /**
   * Refuse, with {@link CreatorFocusRemovalError}, a replace that drops the creator-set focus skill. The check runs on
   * the agent's rows read with a lock (in `orderIndex` order, as `set_focus_skill` locks them), so a creator focus that
   * a concurrent write stored is seen, not missed. For a write by the agent: a user's own removal leaves this off.
   */
  protectCreatorFocus?: boolean;
}

/** A replace would drop the skill the creator chose as focus (see {@link SyncAssignmentOptions.protectCreatorFocus}). */
export class CreatorFocusRemovalError extends Error {
  constructor(readonly skillId: string) {
    super(`Skill ${skillId} is the creator's focus and cannot be removed`);
    this.name = 'CreatorFocusRemovalError';
  }
}

/**
 * {@link syncAgentSkillAssignments} inside the caller's transaction, so a write can commit with its own row changes.
 *
 * `assignmentSource` (and `assignedAt` / `assignedByUserId`) describe how an assignment was first created, so they
 * apply only to newly inserted assignments. Assignments that already exist keep their provenance; only
 * `skillRevisionId` and `orderIndex` are updated. The stored focus is not touched by the upsert, so it survives a full
 * replace; it goes only with its row.
 */
export async function syncAgentSkillAssignmentsInTx(
  tx: DatabaseTransaction,
  agentId: string,
  userId: string,
  assignments: SkillAssignmentResolution[],
  assignmentSource: SkillAssignmentSource = 'user_select',
  options: SyncAssignmentOptions = {},
): Promise<void> {
  const now = new Date();
  const existingQuery = tx.select({
    skillId: agentSkills.skillId,
    skillRevisionId: agentSkills.skillRevisionId,
    focusSource: agentSkills.focusSource,
  }).from(agentSkills).where(eq(agentSkills.agentId, agentId)).orderBy(agentSkills.orderIndex);
  const existingRows = options.protectCreatorFocus ? await existingQuery.for('update') : await existingQuery;

  const existingBySkillId = new Map(existingRows.map((row) => [row.skillId, row.skillRevisionId] as const));
  const nextSkillIds = assignments.map((assignment) => assignment.skillId);

  if (options.protectCreatorFocus) {
    const dropped = existingRows.find((row) => row.focusSource === 'creator' && !nextSkillIds.includes(row.skillId));
    if (dropped) throw new CreatorFocusRemovalError(dropped.skillId);
  }

  if (nextSkillIds.length === 0) {
    await tx.delete(agentSkills).where(eq(agentSkills.agentId, agentId));
  } else {
    await tx.delete(agentSkills).where(and(
      eq(agentSkills.agentId, agentId),
      notInArray(agentSkills.skillId, nextSkillIds),
    ));
  }

  for (const [orderIndex, assignment] of assignments.entries()) {
    const previousRevisionId = existingBySkillId.get(assignment.skillId);
    await tx.insert(agentSkills).values({
      agentId,
      skillId: assignment.skillId,
      skillRevisionId: assignment.skillRevisionId,
      orderIndex,
      assignedAt: now,
      assignedByUserId: userId,
      assignmentSource,
    }).onConflictDoUpdate({
      target: [agentSkills.agentId, agentSkills.skillId],
      set: {
        skillRevisionId: assignment.skillRevisionId,
        orderIndex,
      },
    });

    if (previousRevisionId !== assignment.skillRevisionId) {
      await tx.insert(skillUsageEvents).values({
        id: crypto.randomUUID(),
        skillId: assignment.skillId,
        skillRevisionId: assignment.skillRevisionId,
        userId,
        agentId,
        sessionId: null,
        eventType: 'agent_assigned',
        occurredAt: now,
        metadata: { source: 'agent_update' },
        createdAt: now,
      });
    }
  }

  if (options.focusSkillId !== undefined) {
    if (options.focusSkillId !== null && !nextSkillIds.includes(options.focusSkillId)) {
      throw new Error(`Focus skill ${options.focusSkillId} is not one of the agent's assignments`);
    }
    await setStoredFocusInTx(tx, agentId, options.focusSkillId, 'creator');
  }
}

/**
 * Store, replace or clear the agent's focus skill (at most one per agent, enforced by a partial unique index), in the
 * caller's transaction. Returns false, with nothing changed, when the skill is not assigned: the old focus is cleared
 * only once the new one is known to exist, so a refused write never leaves the agent without its focus.
 */
export async function setStoredFocusInTx(
  tx: DatabaseTransaction,
  agentId: string,
  skillId: string | null,
  source: StoredFocusSource,
): Promise<boolean> {
  if (skillId !== null) {
    const [assigned] = await tx.select({ skillId: agentSkills.skillId })
      .from(agentSkills)
      .where(and(eq(agentSkills.agentId, agentId), eq(agentSkills.skillId, skillId)))
      .limit(1);
    if (!assigned) return false;
  }
  await tx.update(agentSkills).set({ focusSource: null }).where(and(eq(agentSkills.agentId, agentId), sql`${agentSkills.focusSource} IS NOT NULL`));
  if (skillId === null) return true;
  const updated = await tx.update(agentSkills)
    .set({ focusSource: source })
    .where(and(eq(agentSkills.agentId, agentId), eq(agentSkills.skillId, skillId)))
    .returning({ skillId: agentSkills.skillId });
  return updated.length > 0;
}
/** The stored focus of an agent, or null when none is stored (the default focus is computed, not stored). */
export async function getStoredFocus(
  db: Database | DatabaseTransaction,
  agentId: string,
): Promise<{ skillId: string; source: StoredFocusSource } | null> {
  const [row] = await db.select({ skillId: agentSkills.skillId, focusSource: agentSkills.focusSource })
    .from(agentSkills)
    .where(and(eq(agentSkills.agentId, agentId), sql`${agentSkills.focusSource} IS NOT NULL`))
    .limit(1);
  if (!row || (row.focusSource !== 'creator' && row.focusSource !== 'agent')) return null;
  return { skillId: row.skillId, source: row.focusSource };
}

/**
 * The `requirements_resolved_for` marker of each assignment of an agent, keyed by skill id (null: never resolved).
 * Read by the runtime to decide whether a skill's `metadata.requires` still needs resolving.
 */
export async function getRequirementsResolvedFor(
  db: Database | DatabaseTransaction,
  agentId: string,
  skillIds: string[],
): Promise<Map<string, string | null>> {
  if (skillIds.length === 0) return new Map();
  const rows = await db.select({
    skillId: agentSkills.skillId,
    resolvedFor: agentSkills.requirementsResolvedFor,
  }).from(agentSkills).where(and(eq(agentSkills.agentId, agentId), inArray(agentSkills.skillId, skillIds)));
  return new Map(rows.map((row) => [row.skillId, row.resolvedFor] as const));
}

/**
 * Record, on one assignment's own row, the requirements hash that was resolved cleanly for it. Runs in the caller's
 * transaction so the marker commits with the assignments it describes. Updates nothing when the skill is not assigned.
 */
export async function setRequirementsResolvedForInTx(
  tx: DatabaseTransaction,
  agentId: string,
  skillId: string,
  resolvedFor: string,
): Promise<void> {
  await tx.update(agentSkills)
    .set({ requirementsResolvedFor: resolvedFor })
    .where(and(eq(agentSkills.agentId, agentId), eq(agentSkills.skillId, skillId)));
}
