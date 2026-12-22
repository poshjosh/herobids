/**
 * Telegram slash-command handler functions for read/discovery commands.
 *
 * Each handler receives a db handle, userId, and parsed command args,
 * queries the database, and returns a plain-text string suitable for
 * Telegram delivery.
 *
 * All handlers handle the unbound-chat case (userId may be undefined in
 * the caller, but this module's functions require userId to be resolved).
 */

import type { Database } from '@herobids/db';
import type { Redis } from 'ioredis';
import type { AuthConfig, ConversationService, PlansConfig, ModelDefaults } from '@herobids/domain';
import type { ExternalBackendClient, ExternalBackendSubject } from '@herobids/domain/external-backend';
import { createTradertonReadBoundary, loadAgentEvidence } from './exports-traderton.js';
import type { LlmCatalogDeps } from '../llm-model-catalog.js';
import { cloneAgentAsLive } from '../services/agent-go-live-service.js';
import {
  agents,
  connections,
  agentConnections,
  agentSkills,
  skills,
  agentRuntimeSessions,
} from '@herobids/db';
import { eq, and, desc, sql } from 'drizzle-orm';
import {
  listAgentConnections,
  grantConnection,
  revokeConnection,
} from '../services/agent-config-service.js';
import {
  makeSetupLinkUrl,
  createAndStoreSetupLinkToken,
} from '../services/setup-link-token-service.js';
import {
  startAgent,
  pauseAgent,
  resumeAgent,
  shutdownAgent,
  type AgentUpdateTarget,
} from '../services/agent-lifecycle-service.js';
import type { TradingProfileReconciliationSaga } from '../agents/trading-profile-reconciliation-saga.js';
import { loadActiveTradingProfileConnections } from '../agents/trading-profile-reconciliation-adapter.js';
import { selectExecutionBinding } from '../agents/trading-profile-reconciliation.js';

// ── Helpers ──────────────────────────────────────────────────────────────

/** Read the selected trading profile's execution mode + capital for an agent. */
async function readSelectedProfile(
  db: Database,
  userId: string,
  agentId: string,
  saga?: TradingProfileReconciliationSaga,
): Promise<{ mode?: string; capital?: string | null }> {
  if (!saga) return {};
  const conns = await loadActiveTradingProfileConnections(db, agentId);
  const binding = selectExecutionBinding(conns);
  if (binding) {
    const profiles = await saga.readCurrentProfiles(userId, agentId, conns);
    const profile = profiles.get(binding.venueAccountId);
    if (profile) return { mode: profile.executionDefaults?.mode, capital: profile.capital ?? null };
  }
  // Resolution B: unbound trading agent — fall back to the unifiedConfig snapshot.
  const [row] = await db.select({ unifiedConfig: agents.unifiedConfig }).from(agents).where(eq(agents.id, agentId));
  const uc = row?.unifiedConfig as Record<string, unknown> | null;
  const exec = (uc?.['execution'] as Record<string, unknown> | undefined) ?? null;
  return { mode: exec?.['mode'] as string | undefined, capital: (uc?.['capital'] as string | null | undefined) ?? null };
}

function formatTime(date: Date): string {
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 3) + '...';
}

function fmtNullable(value: string | null | undefined, suffix = ''): string {
  if (value == null || value === '') return '-';
  return `${value}${suffix}`;
}

function extractStrategyPreset(unifiedConfig: unknown): string | null {
  const uc = unifiedConfig as Record<string, unknown> | null;
  const meta = uc?.['metadata'] as Record<string, unknown> | undefined;
  const preset = meta?.['strategyPreset'];
  if (typeof preset === 'string' && preset.length > 0) return preset;
  return null;
}

/**
 * Truncate text for Telegram's 4096-character sendMessage limit.
 * Truncates at the last newline before maxChars and appends a count
 * of omitted items.
 */
export function truncateForTelegram(text: string, maxChars = 3800): string {
  if (text.length <= maxChars) return text;

  const truncated = text.slice(0, maxChars);
  const lastNewline = truncated.lastIndexOf('\n');

  if (lastNewline === -1) {
    return text.slice(0, maxChars - 15) + '\n...and more';
  }

  const remaining = text.slice(lastNewline + 1);
  const remainingItems = remaining.split('\n').filter((l) => l.trim().length > 0);
  const count = remainingItems.length;

  return text.slice(0, lastNewline) + `\n...and ${count} more`;
}

/**
 * Map agent message types to human-readable labels for /log output.
 */
export function formatActivityLabel(type: string): string {
  if (type.startsWith('agent.decision')) return 'DECISION';
  if (type.startsWith('user')) return 'USER';
  if (type.startsWith('system')) return 'SYSTEM';
  if (type.startsWith('agent.message')) return 'AGENT';
  // Extract last segment after the last dot
  const lastDot = type.lastIndexOf('.');
  return lastDot >= 0 ? type.slice(lastDot + 1).toUpperCase() : type.toUpperCase();
}

// ── Agent name resolver ──────────────────────────────────────────────────

/** Result of resolving an agent by name. */
export type AgentNameResolution =
  | { type: 'found'; agent: typeof agents.$inferSelect }
  | { type: 'not_found' }
  | { type: 'ambiguous'; agents: Array<typeof agents.$inferSelect> };

/**
 * Resolve an agent by case-insensitive exact name, scoped to userId.
 * Supports quoted names with spaces (the tokenizer strips quotes before
 * the name reaches this function).
 *
 * Returns a discriminated union so callers can distinguish "not found"
 * from "multiple agents share the same name".
 */
export async function resolveAgentByName(
  db: Database,
  userId: string,
  name: string,
): Promise<AgentNameResolution> {
  const rows = await db.select().from(agents)
    .where(and(
      eq(agents.userId, userId),
      sql`LOWER(${agents.name}) = LOWER(${name})`,
    ))
    .limit(3);

  if (rows.length === 0) return { type: 'not_found' };
  if (rows.length > 1) return { type: 'ambiguous', agents: rows };
  return { type: 'found', agent: rows[0]! };
}

// ── handleAgents ─────────────────────────────────────────────────────────

export async function handleAgents(db: Database, userId: string): Promise<string> {
  try {
    const rows = await db.select({
      name: agents.name,
      status: agents.status,
    }).from(agents)
      .where(eq(agents.userId, userId))
      .orderBy(agents.createdAt);

    if (rows.length === 0) {
      return "You don't have any agents yet. Create one at https://herobids.com/agents";
    }

    return truncateForTelegram(rows.map((r) => `${r.name}: ${r.status}`).join('\n'));
  } catch (error) {
    console.error('handleAgents failed:', error);
    return 'Failed to list agents. Please try again later.';
  }
}

// ── handleInfo ────────────────────────────────────────────────────────────

export async function handleInfo(
  db: Database,
  userId: string,
  args: string[],
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
): Promise<string> {
  try {
    if (args.length === 0) {
      return 'Usage: /info <agent name>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents.map((a) => `${a.name} (${a.id.slice(0, 8)}...)`).join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    // Fetch skills, session, and connection count in parallel
    const [skillRows, [session], [connCount]] = await Promise.all([
      db.select({ name: skills.name })
        .from(agentSkills)
        .innerJoin(skills, eq(agentSkills.skillId, skills.id))
        .where(eq(agentSkills.agentId, agent.id))
        .orderBy(agentSkills.orderIndex),

      db.select({
        status: agentRuntimeSessions.status,
        startedAt: agentRuntimeSessions.startedAt,
      }).from(agentRuntimeSessions)
        .where(eq(agentRuntimeSessions.agentId, agent.id))
        .orderBy(desc(agentRuntimeSessions.startedAt))
        .limit(1),

      db.select({
        count: sql<number>`COUNT(*)::int`,
      }).from(agentConnections)
        .where(and(
          eq(agentConnections.agentId, agent.id),
          eq(agentConnections.status, 'active'),
        )),
    ]);

    const strategyPreset = extractStrategyPreset(agent.unifiedConfig);

    // Read the selected trading profile (mode + capital) when a saga is wired.
    const profile = await readSelectedProfile(db, userId, agent.id, profileReconciliationSaga);
    const agentExecMode = profile.mode;
    const capitalDisplay = profile.capital != null ? `$${profile.capital}` : 'n/a';

    const lines: string[] = [
      `${agent.name}:`,
      `Status: ${agent.status}`,
      `Execution mode: ${agentExecMode ?? 'n/a'}`,
      `Capital: ${capitalDisplay}`,
      'Daily loss limit: n/a',
      'Max drawdown: n/a',
      'Max position size: n/a',
      'Stop loss: n/a',
      `Style: ${fmtNullable(agent.style)}`,
      `Strategy preset: ${fmtNullable(strategyPreset)}`,
      `Skills: ${skillRows.length > 0 ? skillRows.map((s) => s.name).join(', ') : '-'}`,
      `Last session: ${session?.startedAt ? session.startedAt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '-'}${session ? ` (${session.status})` : ''}`,
      `Pause reason: ${agent.pauseState?.reason ?? '-'}`,
      `Connections: ${connCount?.count ?? 0} active`,
    ];

    return lines.join('\n');
  } catch (error) {
    console.error('handleInfo failed:', error);
    return 'Failed to get agent info. Please try again later.';
  }
}

// ── handleLog ─────────────────────────────────────────────────────────────

export async function handleLog(
  db: Database,
  conversations: Pick<ConversationService, 'listThread'>,
  userId: string,
  args: string[],
  tradertonReadClient?: ExternalBackendClient,
  tradertonReadTimeoutMs?: number,
): Promise<string> {
  try {
    if (args.length === 0) {
      return 'Usage: /log <agent name>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents.map((a) => `${a.name} (${a.id.slice(0, 8)}...)`).join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    type LogRow = {
      source: 'msg' | 'thread' | 'failure';
      raw_type: string;
      subject: string | null;
      body_text: string | null;
      failure_msg: string | null;
      created_at: Date;
    };

    // Platform legs stay LOCAL (agent_messages + the agent's conversation). The decision-failures leg moved behind
    // the Traderton boundary — it is fetched separately and merged in-app.
    const protocolRows = await db.execute(sql`
      SELECT 'msg' AS source, type AS raw_type, NULL::text AS subject, NULL::text AS body_text, NULL::text AS failure_msg, created_at
      FROM agent_messages WHERE agent_id = ${agent.id}
        AND type NOT IN ('agent.runtime.heartbeat', 'agent.heartbeat')
      ORDER BY created_at DESC
      LIMIT 10
    `) as unknown as LogRow[];
    const thread = await conversations.listThread({ ownerUserId: userId, agentId: agent.id, limit: 10 });
    if (!thread.ok) {
      console.error('handleLog thread read failed:', thread.error.code);
      return 'Failed to get activity log. Please try again later.';
    }
    const threadRows: LogRow[] = thread.data.map((message) => ({
      source: 'thread',
      raw_type: message.senderType,
      subject: message.subject,
      body_text: message.body,
      failure_msg: null,
      created_at: message.createdAt,
    }));

    const logRows: LogRow[] = [...protocolRows, ...threadRows];

    // Decision-failures leg over the Traderton read boundary (agent-actor scoped).
    // /log is a best-effort chat summary — if the boundary is absent or fails we
    // DEGRADE to the platform legs only rather than surfacing an error (never
    // 503 a telegram command).
    if (tradertonReadClient) {
      const subject: ExternalBackendSubject = { ownerId: userId, actor: { type: 'agent', id: agent.id } };
      const boundary = createTradertonReadBoundary(tradertonReadClient, subject, tradertonReadTimeoutMs ?? 10_000);
      const failuresLoaded = await loadAgentEvidence<{ failureCode?: string; failureMessage?: string; failedAt?: string }>(
        boundary,
        'get_agent_decision_failures',
        { limit: 10 },
        'failures',
        (r) => r as { failureCode?: string; failureMessage?: string; failedAt?: string },
      );
      if (failuresLoaded.ok) {
        for (const f of failuresLoaded.rows) {
          logRows.push({
            source: 'failure',
            raw_type: f.failureCode ?? '',
            subject: null,
            body_text: null,
            failure_msg: f.failureMessage ?? null,
            created_at: new Date(f.failedAt ?? 0),
          });
        }
      }
    }

    if (logRows.length === 0) {
      return `${agent.name} has no recent activity.`;
    }

    // Re-sort the merged rows (platform + boundary failures) newest-first, take 10.
    logRows.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    logRows.splice(10);

    // Map to display entries with human-readable labels (newest first)
    const entries = logRows.map((row) => {
      const time = formatTime(new Date(row.created_at));
      if (row.source === 'msg') {
        const label = formatActivityLabel(row.raw_type);
        return `[${time}] ${label}`;
      }
      if (row.source === 'thread') {
        const desc = row.subject ?? truncate(row.body_text ?? '', 80);
        const prefix = row.raw_type === 'platform' ? 'ALERT' : row.raw_type === 'user' ? 'YOU' : 'AGENT';
        return `[${time}] ${prefix}: ${desc}`;
      }
      // failure
      return `[${time}] ERR: ${row.raw_type} — ${truncate(row.failure_msg ?? '', 60)}`;
    });

    // Take 5 most recent, then reverse for chronological order (oldest first)
    const recent = entries.slice(0, 5).reverse();

    return [`${agent.name} — recent activity:`, ...recent].join('\n');
  } catch (error) {
    console.error('handleLog failed:', error);
    return 'Failed to get activity log. Please try again later.';
  }
}

// ── handleConnections ─────────────────────────────────────────────────────

export async function handleConnections(
  db: Database,
  userId: string,
  args: string[],
): Promise<string> {
  try {
    // With agent name → list connections assigned to that agent
    if (args.length > 0) {
      const resolved = await resolveAgentByName(db, userId, args[0]!);
      if (resolved.type === 'not_found') {
        return `Agent "${args[0]}" not found.`;
      }
      if (resolved.type === 'ambiguous') {
        const names = resolved.agents.map((a) => `${a.name} (${a.id.slice(0, 8)}...)`).join(', ');
        return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
      }
      const agent = resolved.agent;

      const result = await listAgentConnections(db, agent.id, userId);
      if (!result.ok) {
        return `Failed to list connections: ${result.error.message}`;
      }

      if (result.data.length === 0) {
        return `${agent.name} has no connections assigned.`;
      }

      return result.data.map((c) =>
        `${c.provider}: ${c.label} (${c.connectionId.slice(0, 8)}...)`,
      ).join('\n');
    }

    // No args → list user's active connections
    const rows = await db.select({
      id: connections.id,
      label: connections.label,
      provider: connections.provider,
    }).from(connections)
      .where(and(
        eq(connections.userId, userId),
        eq(connections.status, 'active'),
      ))
      .orderBy(connections.provider, connections.label);

    if (rows.length === 0) {
      return 'You have no active connections.';
    }

    return truncateForTelegram(rows.map((c) =>
      `${c.provider}: ${c.label} (${c.id.slice(0, 8)}...)`,
    ).join('\n'));
  } catch (error) {
    console.error('handleConnections failed:', error);
    return 'Failed to list connections. Please try again later.';
  }
}

// ── handleConnectSetup ────────────────────────────────────────────────────

/**
 * Handle `/connect <agent>` with no connection ID argument.
 *
 * This is the action entrypoint for the connection flow. It always helps the
 * user take a next step: list assignable active connections, and when setup
 * links are available, include a one-time auto-login link for creating a new
 * one. The target agent must be stopped.
 */
export async function handleConnectSetup(
  db: Database,
  redis: Redis,
  authConfig: AuthConfig | undefined,
  userId: string,
  args: string[],
): Promise<string> {
  try {
    if (args.length === 0) {
      return 'Usage: /connect <agent name>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents.map((a) => `${a.name} (${a.id.slice(0, 8)}...)`).join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    // Target agent must be stopped
    if (agent.status !== 'stopped') {
      return `Cannot change connections: ${agent.name} is ${agent.status}. Stop the agent first.`;
    }

    const cooldownSecs = authConfig?.loginLinkResendCooldownSecs ?? 60;
    const cooldownKey = `auth:setup-link:cooldown:${userId}`;

    async function getSetupLinkLines(agentName: string, intro: string): Promise<string[]> {
      if (!authConfig) {
        return [
          'Need a new connection instead? Open the web app to create one.',
        ];
      }

      const cooldownTtl = await redis.ttl(cooldownKey);
      if (cooldownTtl > 0) {
        return [
          `Need a new connection instead? Please wait ${cooldownTtl}s before requesting another setup link, or open the web app.`,
        ];
      }

      const token = await createAndStoreSetupLinkToken(
        redis,
        userId,
        authConfig.loginLinkTtlSecs,
      );

      await redis.set(cooldownKey, '1', 'EX', cooldownSecs);

      const setupUrl = makeSetupLinkUrl(token, authConfig.publicBaseUrl);
      const ttlMinutes = Math.round(authConfig.loginLinkTtlSecs / 60);

      return [
        intro,
        setupUrl.toString(),
        '',
        'This link logs you in automatically and opens the connection form.',
        `Expires in ${ttlMinutes} minutes — do not share this link.`,
        '',
        `After creating the connection, use /connect ${agentName} <id> to assign it to ${agentName}.`,
      ];
    }

    // Query user's active connections
    const userConnections = await db.select({
      id: connections.id,
      label: connections.label,
      provider: connections.provider,
      status: connections.status,
    }).from(connections)
      .where(and(
        eq(connections.userId, userId),
        eq(connections.status, 'active'),
      ))
      .orderBy(connections.provider, connections.label);

    // If user has active connections, list them and offer setup for a new one.
    if (userConnections.length > 0) {
      const setupLinkLines = await getSetupLinkLines(agent.name, 'Need a new connection instead? Open this setup link:');
      const lines = [
        `Choose a connection for ${agent.name}:`,
        ...userConnections.map((c) => `  ${c.id.slice(0, 8)}... — ${c.provider}: ${c.label}`),
        '',
        `Use /connect ${agent.name} <id> or /connect ${agent.name} "label" to pick one.`,
        '',
        ...setupLinkLines,
      ];
      return lines.join('\n');
    }

    // Check whether the user has any connections at all (inactive)
    const [anyConnection] = await db.select({ id: connections.id }).from(connections)
      .where(eq(connections.userId, userId))
      .limit(1);
    const setupLinkLines = await getSetupLinkLines(agent.name, `🔗 Open this link to connect a platform for ${agent.name}:`);

    const lines = anyConnection
      ? ['You have connections but none are active. Visit the web app to manage them, or create a new one below.', '', ...setupLinkLines]
      : setupLinkLines;
    return lines.join('\n');
  } catch (error) {
    console.error('handleConnectSetup failed:', error);
    return 'Failed to generate setup link. Please try again later.';
  }
}

// ── Lifecycle multi-agent helper ──────────────────────────────────────────

/**
 * Resolve one or more agents by name for lifecycle commands.
 * Per the plan, lifecycle commands operate on ALL caller-owned agents
 * that share the same case-insensitive exact name when duplicates exist.
 */
type LifecycleAgentList = { agents: Array<typeof agents.$inferSelect>; name: string };

async function resolveAgentsForLifecycle(
  db: Database,
  userId: string,
  name: string,
): Promise<{ type: 'not_found' } | ({ type: 'found' } & LifecycleAgentList)> {
  const rows = await db.select().from(agents)
    .where(and(
      eq(agents.userId, userId),
      sql`LOWER(${agents.name}) = LOWER(${name})`,
    ));

  if (rows.length === 0) return { type: 'not_found' };
  return { type: 'found', agents: rows, name };
}

// ── handleStart ───────────────────────────────────────────────────────────

export async function handleStart(
  db: Database,
  userId: string,
  args: string[],
  operatorModelDefaults?: ModelDefaults,
): Promise<string> {
  try {
    if (!userId) return 'Please bind your Telegram account first.';
    if (args.length === 0) return 'Usage: /start <agent name>';

    const resolved = await resolveAgentsForLifecycle(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }

    const results: string[] = [];
    for (const agent of resolved.agents) {
      const result = await startAgent(db, agent.id, userId, undefined, undefined, operatorModelDefaults);

      if (result.ok) {
        results.push(`Started ${agent.name}.`);
      } else {
        const err_ = result.error;
        if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
          results.push(`${agent.name}: not found.`);
        } else if (err_.code === 'agent.invalid_status') {
          results.push(`${agent.name}: cannot start (${err_.currentStatus}).`);
        } else if (err_.code === 'agent.model_selection_incomplete') {
          results.push(`${agent.name}: model selection incomplete.`);
        } else {
          results.push(`${agent.name}: failed to start.`);
        }
      }
    }
    return results.join('\n');
  } catch (error) {
    console.error('handleStart failed:', error);
    return 'Failed to start agent. Please try again later.';
  }
}

// ── handlePause ───────────────────────────────────────────────────────────

export async function handlePause(
  db: Database,
  userId: string,
  args: string[],
): Promise<string> {
  try {
    if (!userId) return 'Please bind your Telegram account first.';
    if (args.length === 0) return 'Usage: /pause <agent name>';

    const resolved = await resolveAgentsForLifecycle(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }

    const results: string[] = [];
    for (const agent of resolved.agents) {
      const result = await pauseAgent(db, agent.id, userId);

      if (result.ok) {
        results.push(`Paused ${agent.name}.`);
      } else {
        const err_ = result.error;
        if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
          results.push(`${agent.name}: not found.`);
        } else if (err_.code === 'agent.invalid_status') {
          results.push(`${agent.name}: cannot pause (${err_.currentStatus}).`);
        } else {
          results.push(`${agent.name}: failed to pause.`);
        }
      }
    }
    return results.join('\n');
  } catch (error) {
    console.error('handlePause failed:', error);
    return 'Failed to pause agent. Please try again later.';
  }
}

// ── handleResume ──────────────────────────────────────────────────────────

export async function handleResume(
  db: Database,
  userId: string,
  args: string[],
  target: AgentUpdateTarget,
): Promise<string> {
  try {
    if (!userId) return 'Please bind your Telegram account first.';
    if (args.length === 0) return 'Usage: /resume <agent name>';

    const resolved = await resolveAgentsForLifecycle(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }

    const results: string[] = [];
    for (const agent of resolved.agents) {
      const result = await resumeAgent(db, agent.id, userId, target);

      if (result.ok) {
        results.push(result.data.kind === 'applying_edits'
          ? `${agent.name} is applying its edits. It resumes when the update finishes.`
          : `Resumed ${agent.name}.`);
      } else {
        const err_ = result.error;
        if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
          results.push(`${agent.name}: not found.`);
        } else if (err_.code === 'agent.invalid_status') {
          results.push(`${agent.name}: cannot resume (${err_.currentStatus}).`);
        } else if (err_.code === 'agent.update_not_running') {
          results.push(`${agent.name}: cannot apply edits in its current state.`);
        } else if (err_.code === 'agent.update_no_target') {
          results.push(`${agent.name}: cannot apply edits, no image is available to rebuild on.`);
        } else {
          results.push(`${agent.name}: failed to resume.`);
        }
      }
    }
    return results.join('\n');
  } catch (error) {
    console.error('handleResume failed:', error);
    return 'Failed to resume agent. Please try again later.';
  }
}

// ── handleStop ────────────────────────────────────────────────────────────

export async function handleStop(
  db: Database,
  userId: string,
  args: string[],
): Promise<string> {
  try {
    if (!userId) return 'Please bind your Telegram account first.';
    if (args.length === 0) return 'Usage: /stop <agent name>';

    const resolved = await resolveAgentsForLifecycle(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }

    const results: string[] = [];
    for (const agent of resolved.agents) {
      const result = await shutdownAgent(db, agent.id, userId);

      if (result.ok) {
        results.push(`Stopped ${agent.name}.`);
      } else {
        const err_ = result.error;
        if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
          results.push(`${agent.name}: not found.`);
        } else {
          results.push(`${agent.name}: failed to stop.`);
        }
      }
    }
    return results.join('\n');
  } catch (error) {
    console.error('handleStop failed:', error);
    return 'Failed to stop agent. Please try again later.';
  }
}

// ── handleRestart ─────────────────────────────────────────────────────────

export async function handleRestart(
  db: Database,
  userId: string,
  args: string[],
  operatorModelDefaults?: ModelDefaults,
): Promise<string> {
  try {
    if (!userId) return 'Please bind your Telegram account first.';
    if (args.length === 0) return 'Usage: /restart <agent name>';

    const resolved = await resolveAgentsForLifecycle(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }

    const results: string[] = [];
    for (const agent of resolved.agents) {
      // Step 1: Stop
      const stopResult = await shutdownAgent(db, agent.id, userId);
      if (!stopResult.ok) {
        const err_ = stopResult.error;
        if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
          results.push(`${agent.name}: not found.`);
        } else {
          results.push(`${agent.name}: failed to stop.`);
        }
        continue;
      }

      // Step 2: Poll for stopped status
      let settled = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((r) => setTimeout(r, 2000));
        const [row] = await db
          .select({ status: agents.status })
          .from(agents)
          .where(eq(agents.id, agent.id));
        if (row?.status === 'stopped') {
          settled = true;
          break;
        }
      }

      if (!settled) {
        results.push(`${agent.name}: still stopping. Check /status and try /start when ready.`);
        continue;
      }

      // Step 3: Start
      const startResult = await startAgent(db, agent.id, userId, undefined, undefined, operatorModelDefaults);
      if (startResult.ok) {
        results.push(`Restarted ${agent.name}.`);
      } else {
        const startErr = startResult.error;
        if (startErr.code === 'agent.model_selection_incomplete') {
          results.push(`${agent.name}: stopped but model selection incomplete.`);
        } else if (startErr.code === 'agent.invalid_status') {
          results.push(`${agent.name}: stopped but cannot start (${startErr.currentStatus}).`);
        } else {
          results.push(`${agent.name}: stopped but failed to start.`);
        }
      }
    }
    return results.join('\n');
  } catch (error) {
    console.error('handleRestart failed:', error);
    return 'Failed to restart agent. Please try again later.';
  }
}

// ── Connection resolution utility ────────────────────────────────────────

/**
 * Resolve a connection by ID or label for a given user.
 *
 * Resolution order:
 * 1. Exact UUID match on connections.id
 * 2. Case-insensitive exact match on connections.label
 * 3. Unique case-insensitive prefix match on connections.label (only if idOrLabel is >= 3 chars)
 */

type ConnectionRow = typeof connections.$inferSelect;

export async function resolveConnectionByIdOrLabel(
  db: Database,
  userId: string,
  idOrLabel: string,
): Promise<
  | { type: 'found'; connection: ConnectionRow }
  | { type: 'not_found' }
  | { type: 'ambiguous'; matches: ConnectionRow[] }
> {
  // 1. Try exact ID match
  const [byId] = await db
    .select()
    .from(connections)
    .where(and(eq(connections.id, idOrLabel), eq(connections.userId, userId)))
    .limit(1);

  if (byId) {
    return { type: 'found', connection: byId };
  }

  // 2. Try case-insensitive label match
  const byLabel = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.userId, userId),
        sql`LOWER(${connections.label}) = LOWER(${idOrLabel})`,
      ),
    )
    .orderBy(connections.label);

  if (byLabel.length === 1) {
    return { type: 'found', connection: byLabel[0]! };
  }

  if (byLabel.length > 1) {
    return { type: 'ambiguous', matches: byLabel };
  }

  // 3. Try unique prefix match (only if idOrLabel >= 3 chars to avoid false positives)
  if (idOrLabel.length >= 3) {
    const escapedInput = idOrLabel.replace(/%/g, '\\%').replace(/_/g, '\\_');
    const byPrefix = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.userId, userId),
          sql`LOWER(${connections.label}) LIKE LOWER(${`${escapedInput}%`})`,
        ),
      )
      .orderBy(connections.label);

    if (byPrefix.length === 1) {
      return { type: 'found', connection: byPrefix[0]! };
    }

    if (byPrefix.length > 1) {
      return { type: 'ambiguous', matches: byPrefix };
    }
  }

  return { type: 'not_found' };
}

// ── handleMode ────────────────────────────────────────────────────────────

export async function handleMode(
  db: Database,
  userId: string,
  args: string[],
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
): Promise<string> {
  try {
    if (args.length === 0) {
      return 'Usage: /mode <agent name>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents
        .map((a) => `${a.name} (${a.id.slice(0, 8)}...)`)
        .join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    // Reject mode-change attempts — mode is immutable after creation
    if (args.length >= 2) {
      return 'Execution mode cannot be changed after creation. Use /golive <agent> to create a live copy of this agent\'s configuration.';
    }

    // Read-only: show current execution mode from the selected trading profile
    const mode = (await readSelectedProfile(db, userId, agent.id, profileReconciliationSaga)).mode;
    if (mode === 'shadow') {
      return `${agent.name} execution mode: shadow (venue-backed simulation)`;
    }
    if (mode === 'paper') {
      return `${agent.name} execution mode: paper (simulated)`;
    }
    if (mode === 'live') {
      return `${agent.name} execution mode: live`;
    }
    return `${agent.name} execution mode: not applicable`;
  } catch (error) {
    console.error('handleMode failed:', error);
    return 'Failed to retrieve execution mode. Please try again later.';
  }
}

// ── handleConnect (with ID/label) ─────────────────────────────────────────

export async function handleConnect(
  db: Database,
  userId: string,
  args: string[],
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
): Promise<string> {
  try {
    if (args.length < 2) {
      return 'Usage: /connect <agent name> <connection ID or label>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents
        .map((a) => `${a.name} (${a.id.slice(0, 8)}...)`)
        .join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    // Agent must be stopped before modifying connections
    if (agent.status !== 'stopped') {
      return `Cannot change connections: ${agent.name} is ${agent.status}. Stop the agent first.`;
    }

    const idOrLabel = args[1]!;

    const connResolved = await resolveConnectionByIdOrLabel(db, userId, idOrLabel);

    if (connResolved.type === 'not_found') {
      return `Connection "${idOrLabel}" not found.`;
    }

    if (connResolved.type === 'ambiguous') {
      const lines = [
        `Multiple connections match "${idOrLabel}":`,
        ...connResolved.matches.map(
          (c) => `  ${c.id.slice(0, 8)}... — ${c.label}`,
        ),
        `Use the connection ID instead: /connect ${agent.name} ${connResolved.matches[0]!.id}`,
      ];
      return lines.join('\n');
    }

    if (!profileReconciliationSaga) return 'Failed to grant connection. Please try again later.';
    const result = await grantConnection(db, agent.id, connResolved.connection.id, userId, profileReconciliationSaga);

    if (result.ok) {
      return `Connection granted to ${agent.name}.`;
    }

    const err_ = result.error;
    if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
      return `Agent "${args[0]}" not found.`;
    }
    if (err_.code === 'agent.not_stopped') {
      return `Cannot change connections: ${agent.name} is ${err_.currentStatus}. Stop the agent first.`;
    }
    if (err_.code === 'connection.not_found') {
      return `Connection "${idOrLabel}" not found.`;
    }
    if (err_.code === 'connection.not_owned') {
      return `Connection "${idOrLabel}" does not belong to you.`;
    }
    if (err_.code === 'connection.not_active') {
      return `Connection "${idOrLabel}" is not active. Activate it first in the web app.`;
    }
    return `Failed to grant connection to ${agent.name}. Please try again.`;
  } catch (error) {
    console.error('handleConnect failed:', error);
    return 'Failed to grant connection. Please try again later.';
  }
}

// ── handleDisconnect ──────────────────────────────────────────────────────

export async function handleDisconnect(
  db: Database,
  userId: string,
  args: string[],
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
): Promise<string> {
  try {
    if (args.length < 2) {
      return 'Usage: /disconnect <agent name> <connection ID or label>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents
        .map((a) => `${a.name} (${a.id.slice(0, 8)}...)`)
        .join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    // Agent must be stopped before modifying connections
    if (agent.status !== 'stopped') {
      return `Cannot change connections: ${agent.name} is ${agent.status}. Stop the agent first.`;
    }

    const idOrLabel = args[1]!;

    const connResolved = await resolveConnectionByIdOrLabel(db, userId, idOrLabel);

    if (connResolved.type === 'not_found') {
      return `Connection "${idOrLabel}" not found.`;
    }

    if (connResolved.type === 'ambiguous') {
      const lines = [
        `Multiple connections match "${idOrLabel}":`,
        ...connResolved.matches.map(
          (c) => `  ${c.id.slice(0, 8)}... — ${c.label}`,
        ),
        `Use the connection ID instead: /disconnect ${agent.name} ${connResolved.matches[0]!.id}`,
      ];
      return lines.join('\n');
    }

    if (!profileReconciliationSaga) return 'Failed to revoke connection. Please try again later.';
    const result = await revokeConnection(db, agent.id, connResolved.connection.id, userId, profileReconciliationSaga);

    if (result.ok) {
      return `Connection revoked from ${agent.name}.`;
    }

    const err_ = result.error;
    if (err_.code === 'agent.not_found' || err_.code === 'agent.not_owned') {
      return `Agent "${args[0]}" not found.`;
    }
    if (err_.code === 'agent.not_stopped') {
      return `Cannot change connections: ${agent.name} is ${err_.currentStatus}. Stop the agent first.`;
    }
    if (err_.code === 'connection.not_found') {
      return `Connection "${idOrLabel}" not found.`;
    }
    if (err_.code === 'connection.not_owned') {
      return `Connection "${idOrLabel}" does not belong to you.`;
    }
    return `Failed to revoke connection from ${agent.name}. Please try again.`;
  } catch (error) {
    console.error('handleDisconnect failed:', error);
    return 'Failed to revoke connection. Please try again later.';
  }
}

// ── handleGoLive ──────────────────────────────────────────────────────────

export interface HandleGoLiveOpts {
  db: Database;
  userId: string;
  args: string[];
  plansConfig?: PlansConfig;
  userPlanId?: string;
  isAdmin?: boolean;
  llmCatalogDeps?: LlmCatalogDeps;
  operatorModelDefaults?: ModelDefaults;
  profileReconciliationSaga?: TradingProfileReconciliationSaga;
}

export async function handleGoLive(opts: HandleGoLiveOpts): Promise<string> {
  const {
    db,
    userId,
    args,
    plansConfig,
    userPlanId = 'free',
    isAdmin = false,
    llmCatalogDeps,
    operatorModelDefaults,
    profileReconciliationSaga,
  } = opts;

  try {
    if (args.length === 0) {
      return 'Usage: /golive <agent name>';
    }

    const resolved = await resolveAgentByName(db, userId, args[0]!);
    if (resolved.type === 'not_found') {
      return `Agent "${args[0]}" not found.`;
    }
    if (resolved.type === 'ambiguous') {
      const names = resolved.agents
        .map((a) => `${a.name} (${a.id.slice(0, 8)}...)`)
        .join(', ');
      return `Multiple agents named "${args[0]}". Use a unique name or check the web app.\nMatches: ${names}`;
    }
    const agent = resolved.agent;

    const result = await cloneAgentAsLive({
      sourceAgentId: agent.id,
      userId,
      db,
      plansConfig,
      userPlanId,
      isAdmin,
      llmCatalogDeps,
      operatorModelDefaults,
      profileReconciliationSaga,
    });

    if (!result.ok) {
      const name = agent.name;
      if (result.error === 'validation_error' && result.message === 'Agent is already in live mode') {
        return `${name} is already in live mode.`;
      }
      if (result.error === 'validation_error' && result.message.includes('active connection')) {
        return `${name} has no active connections. Grant a connection first.`;
      }
      if (result.error === 'plan.live_not_enabled') {
        return 'Live mode is not available on your plan.';
      }
      if (result.error === 'plan.agent_limit_exceeded') {
        return 'Cannot create live agent — agent limit reached.';
      }
      return `Go Live failed: ${result.message}`;
    }

    const liveName = `${agent.name} (Live)`;
    return `Created live agent '${liveName}' — ready to start with /start ${liveName}`;
  } catch (error) {
    console.error('handleGoLive failed:', error);
    return 'Failed to create live agent. Please try again later.';
  }
}
