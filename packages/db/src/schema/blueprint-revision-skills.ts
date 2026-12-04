import { sql } from 'drizzle-orm';
import { pgTable, text, integer, boolean, uniqueIndex } from 'drizzle-orm/pg-core';
import { blueprintRevisions } from './blueprint-revisions.js';

/**
 * Links blueprint revisions to their associated skill revisions.
 * Prerequisite: uniqueIndex on skill_revisions(skill_id, id) must exist
 * before the composite FK (fk_bprs_skill_revision) can be created.
 * Composite FK to skill_revisions(skill_id, id) is added in migration SQL.
 */
export const blueprintRevisionSkills = pgTable('blueprint_revision_skills', {
  blueprintRevisionId: text('blueprint_revision_id').notNull().references(() => blueprintRevisions.id, { onDelete: 'restrict' }),
  skillId: text('skill_id').notNull(),
  skillRevisionId: text('skill_revision_id').notNull(),
  orderIndex: integer('order_index').notNull().default(0),
  /** The revision's focus skill (ADR 020 §2), at most one per revision. An agent instantiated from it gets it as its creator-set focus. */
  isFocus: boolean('is_focus').notNull().default(false),
}, (t) => [
  uniqueIndex('uq_bprs_revision_one_focus').on(t.blueprintRevisionId).where(sql`${t.isFocus}`),
  uniqueIndex('uq_bprs_revision_skill').on(t.blueprintRevisionId, t.skillId),
  uniqueIndex('uq_bprs_revision_order').on(t.blueprintRevisionId, t.orderIndex),
]);
