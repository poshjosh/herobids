import { pgTable, text, varchar, timestamp, jsonb, integer, boolean, index, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { UnifiedAgentConfig, AgentRuntimePolicyOverrides, WakePreferences, StrategyIdentity } from '@herobids/domain';
import { users } from './users.js';

/**
 * Agents — user-owned autonomous reasoning runtimes.
 * An agent reasons, decides, and manages bots via the broker tool protocol.
 * Skills define what an agent can do; guard rails cap how much it can spend/risk.
 */
export const agents = pgTable('agents', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  name: text('name').notNull(),
  /** UX style hint used to derive defaults (careful, balanced, bold). Informational only. */
  style: varchar('style', { length: 16 }),
  /** Agent permission level: restricted, standard, or full. Controls tool visibility and sandbox config. */
  permissionLevel: varchar('permission_level', { length: 16 }).notNull().default('standard'),
  /** Per-agent runtime policy overrides — sparse JSONB of fields the user explicitly set beyond the style default. */
  runtimePolicyOverrides: jsonb('runtime_policy_overrides').$type<AgentRuntimePolicyOverrides | null>(),
  /** High-level goal injected into every agent prompt tick */
  prompt: text('prompt').notNull(),                          // was: goal
  /** Current status: stopped | starting | active | paused | crashed */
  status: text('status').notNull().default('stopped'),
  /** Pause state detail (reason, requested_by, paused_at) */
  pauseState: jsonb('pause_state').$type<{ reason: string; requestedBy: string; pausedAt: string } | null>(),
  /** When the running Shutdown or Delete began; null when none. Start, Edit, Update and a second Delete are refused with 409 while it is fresh. */
  teardownStartedAt: timestamp('teardown_started_at', { withTimezone: true }),
  /** Set when a Shutdown or Delete attempt fails with a 5xx. Holds the agent until a Delete retry takes it over. */
  teardownFailedAt: timestamp('teardown_failed_at', { withTimezone: true }),
  /** Tool policy grants for this agent (per-capability overrides) */
  toolPolicy: jsonb('tool_policy').$type<Record<string, unknown>>(),
  /** Model/LLM configuration policy */
  modelPolicy: jsonb('model_policy').$type<Record<string, unknown>>(),
  /**
   * Notification delivery policy — controls delivery preferences for agent notifications.
   * Note: email fanout from send_message has been removed (2026-07-17).
   * Agent-initiated email is handled via the dedicated send_email tool.
   * The sendMessage.email.enabled field is retained as legacy but is no longer used at runtime.
   */
  notificationPolicy: jsonb('notification_policy').$type<AgentNotificationPolicy | null>(),
  maxBots: integer('max_bots'),                              // max concurrent bots (agent-level override)
  /** User-configured base cadence in milliseconds. Runtime may still widen this when idle or after failures. */
  tickIntervalMs: integer('tick_interval_ms'),
  /** Optional strategy identity — absent for non-trading agents (capabilityMode: intelligence). */
  strategy: jsonb('strategy').$type<StrategyIdentity | null>(),
  /** Unified agent config — technical + intelligence + execution + risk overrides set by the agent at runtime. */
  unifiedConfig: jsonb('unified_config').$type<UnifiedAgentConfig | null>(),
  /** Per-agent wake source subscription preferences. If absent/empty, agent receives all sources. */
  wakePreferences: jsonb('wake_preferences').$type<WakePreferences | null>(),
  /** Per-agent open position escalation to judge policy: never | uncovered_or_triggered | always */
  openPositionEscalationToJudgePolicy: text('open_position_escalation_to_judge_policy').notNull().default('uncovered_or_triggered'),
  /** Blueprint attribution — both null (not from blueprint) or both non-null (from blueprint revision) */
  blueprintId: text('blueprint_id'),
  blueprintRevisionId: text('blueprint_revision_id'),
  /** Who created this agent. Values: user | agent | system. Typed in code only; no DB enum/CHECK, so the migration stays additive. */
  creatorType: text('creator_type', { enum: ['user', 'agent', 'system'] }).notNull().default('user'),
  /** Creating agent id when creatorType = 'agent'; user id when 'user'; null for 'system'. */
  creatorId: text('creator_id'),
  /** Parent agent for child agents. NO ACTION: the delete transaction re-parents children explicitly before deleting. */
  parentAgentId: text('parent_agent_id').references((): AnyPgColumn => agents.id, { onDelete: 'no action' }),
  /** Generations below a user-created agent: 0 for user-created, parent depth + 1 for children. */
  depth: integer('depth').notNull().default(0),
  /** How many child agents this agent may create. User-set; starts at 0. */
  childAgentLimit: integer('child_agent_limit').notNull().default(0),
  /** User-set. When true, this agent may give children skills it does not hold. Not inherited by children. */
  grantAnySkillToChildren: boolean('grant_any_skill_to_children').notNull().default(false),
  /** User-set. When true, this agent may give children any active connection of the owner. Not inherited by children. */
  grantAnyConnectionToChildren: boolean('grant_any_connection_to_children').notNull().default(false),
  /** Why the last launch was refused (billing). Set by the worker on refusal, cleared on a successful launch. Read by the parent. */
  lastStartRefusal: jsonb('last_start_refusal').$type<AgentStartRefusal | null>(),
  /**
   * Config the agent was started with: active connection ids, notification policy and permission level.
   * Written in the start claim under the row lock. Null until the next start, which makes the agent count as
   * having pending edits. These fields are not in the blueprint payload, so the snapshot is the only baseline for them.
   */
  startedConfigSnapshot: jsonb('started_config_snapshot').$type<AgentStartedConfigSnapshot | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('idx_agents_user_id').on(t.userId),
  index('idx_agents_status').on(t.status),
  index('idx_agents_parent_agent_id').on(t.parentAgentId),
  index('idx_agents_user_creator_type').on(t.userId, t.creatorType),
  index('idx_agents_parent_name_created').on(t.parentAgentId, t.name, t.createdAt),
]);

/** A refused launch: a namespaced code and a fixed message, plus when it happened (ISO 8601). */
export interface AgentStartRefusal {
  code: string;
  message: string;
  at: string;
}

/**
 * Notification delivery policy — controls delivery preferences for agent notifications.
 * Note: email fanout from send_message has been removed (2026-07-17).
 * Agent-initiated email is handled via the dedicated send_email tool.
 * The sendMessage.email.enabled field is retained as legacy but is no longer used at runtime.
 */
export interface AgentNotificationPolicy {
  sendMessage?: {
    email?: {
      enabled: boolean;
      source: 'explicit_prompt' | 'explicit_update';
      enabledAt?: string;
    };
  };
}

/** Instance config captured at start: sorted active connection ids plus the fields the projection omits. */
export interface AgentStartedConfigSnapshot {
  connectionIds: string[];
  notificationPolicy: AgentNotificationPolicy | null;
  permissionLevel: string;
}
