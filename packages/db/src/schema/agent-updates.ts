import { pgTable, text, timestamp, integer, index, uniqueIndex, jsonb } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { agents } from './agents.js';

export const AGENT_UPDATE_STATES = [
  'requested', 'quiescing', 'starting_candidate', 'transferring', 'verifying', 'promoting',
  'retiring', 'resuming', 'done', 'failed', 'cancelled', 'update_failed',
] as const;
export type AgentUpdateState = typeof AGENT_UPDATE_STATES[number];

/**
 * In-place runtime update record. One row per update attempt.
 * The partial unique index on agent_id over non-terminal states is the single-flight lock:
 * at most one update per agent can be in flight at a time.
 */
export const agentUpdates = pgTable('agent_updates', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  /** requested | quiescing | starting_candidate | transferring | verifying | promoting | retiring | resuming | done | failed | cancelled | update_failed */
  state: text('state').$type<AgentUpdateState>().notNull().default('requested'),
  /** Session that was current when the update started. */
  sourceSessionId: text('source_session_id'),
  /** Candidate session created by the update. Null until the candidate exists. */
  candidateSessionId: text('candidate_session_id'),
  /** Session the update promoted to. Null until promotion commits. */
  promotedSessionId: text('promoted_session_id'),
  /** Reverse-handover session created when a post-promotion check fails. */
  rollbackSessionId: text('rollback_session_id'),
  /** Image ref the update moved to (operator pin). */
  targetImageRef: text('target_image_ref'),
  /** Image identity the update moved to, when known. */
  targetImageDigest: text('target_image_digest'),
  /** Bounded failure enum. Never a free-form message, so no workspace data reaches the row. */
  failureReason: text('failure_reason'),
  /** Bytes copied during transfer, for operational visibility. */
  transferredBytes: integer('transferred_bytes'),
  /** Set when the promotion commits. The rollback window runs from here. */
  promotedAt: timestamp('promoted_at', { withTimezone: true }),
  /** Earliest time the old runtime may be removed. */
  rollbackUntil: timestamp('rollback_until', { withTimezone: true }),
  /** Stage timestamps and the requesting caller, kept for audit. */
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => [
  index('idx_agent_updates_agent_id').on(t.agentId),
  // Single-flight lock: at most one non-terminal update per agent.
  uniqueIndex('uq_agent_updates_active_agent')
    .on(t.agentId)
    .where(sql`${t.state} NOT IN ('done', 'failed', 'cancelled', 'update_failed')`),
]);
