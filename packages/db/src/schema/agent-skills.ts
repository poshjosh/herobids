import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, index, integer, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { agents } from './agents.js';
import { skills } from './skills.js';
import { skillRevisions } from './skill-revisions.js';
import { users } from './users.js';

/**
 * Pinned skill assignments per agent.
 * This links an agent to an explicit skill revision for deterministic runtime behavior.
 */
export const agentSkills = pgTable('agent_skills', {
  agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'restrict' }),
  skillRevisionId: text('skill_revision_id').notNull().references(() => skillRevisions.id, { onDelete: 'restrict' }),
  orderIndex: integer('order_index').notNull().default(0),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  assignedByUserId: text('assigned_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  assignmentSource: text('assignment_source').notNull().default('user_select'),
  /**
   * Set on an external skill's own row: a hash of the normalised `metadata.requires` set that was last resolved
   * cleanly for it (skill requirements plan 001). While it equals the current hash the requirements are not
   * re-resolved, which is what keeps a provider the user removed from coming back.
   */
  requirementsResolvedFor: text('requirements_resolved_for'),
  /**
   * Set on the agent's focus skill (ADR 020 §2), at most one per agent. `creator`: chosen by the user or the parent
   * agent; the agent can switch it for one run only. `agent`: set by the agent with `set_focus_skill`; lasting. Null
   * on every other row. The default focus is computed from the rows and never stored. Removing the skill removes the
   * row, so the focus goes with it.
   */
  focusSource: text('focus_source'),
}, (t) => [
  check('ck_agent_skills_focus_source', sql`${t.focusSource} IS NULL OR ${t.focusSource} IN ('creator', 'agent')`),
  uniqueIndex('uq_agent_skills_one_focus').on(t.agentId).where(sql`${t.focusSource} IS NOT NULL`),
  uniqueIndex('uq_agent_skills_agent_skill').on(t.agentId, t.skillId),
  index('idx_agent_skills_skill_revision_id').on(t.skillRevisionId),
  index('idx_agent_skills_agent_id').on(t.agentId),
  index('idx_agent_skills_agent_order').on(t.agentId, t.orderIndex),
]);
