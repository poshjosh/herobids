import { createLogger } from '../logger.js';

const logger = createLogger('capability-policy');

/**
 * Capability tiers per docs/tech/agents/tool-access-and-sandboxing.md:
 * - brokered: must go through platform mediation (decisions, secrets, DB writes)
 * - direct: allowed from sandbox with budget enforcement (web research, public APIs)
 * - never: never allowed from agent runtime (venue APIs, raw secrets, host control)
 */
export type CapabilityTier = 'brokered' | 'direct' | 'never';

export interface CapabilityGrant {
  /** Capability identifier (e.g. 'web_fetch', 'execute_code', 'submit_decision') */
  capability: string;
  /** Access tier */
  tier: CapabilityTier;
  /** Whether this capability is currently enabled */
  enabled: boolean;
  /** Per-session budget limits */
  limits?: CapabilityLimits;
}

export interface CapabilityLimits {
  /** Max invocations per session */
  maxInvocations?: number;
  /** Max invocations per minute */
  maxPerMinute?: number;
  /** Max concurrent active calls */
  maxConcurrent?: number;
  /** Max wall-clock time per invocation (ms) */
  timeoutMs?: number;
  /** Max response/output size (bytes) */
  maxResponseBytes?: number;
  /** Max total download size per session (bytes) */
  maxTotalDownloadBytes?: number;
}

/** Returned by checkAccess when a capability invocation is denied. */
export interface CapabilityDenial {
  /** Machine-readable reason code. */
  reason: 'kill_switch_active' | 'unknown_capability' | 'capability_disabled'
    | 'capability_never_allowed' | 'rate_limit_exceeded' | 'max_concurrent_exceeded';
  /** Milliseconds until the denial condition is expected to clear. Undefined for permanent denials. */
  retryAfterMs?: number;
  /** The configured limit that was hit (e.g. maxPerMinute value). */
  limit?: number;
  /** Current usage count against that limit. */
  used?: number;
  /** Human-readable message suitable for inclusion in an LLM tool response. */
  message: string;
}

export interface ToolInvocationRecord {
  capability: string;
  agentId: string;
  sessionId: string;
  timestamp: string;
  durationMs: number;
  inputSummary: string;
  outputSummary: string;
  success: boolean;
  errorCode?: string;
}

export function buildCapabilityGrants(toolPolicy?: Record<string, unknown> | null): CapabilityGrant[] {
  const overrides = toolPolicy && typeof toolPolicy === 'object' ? toolPolicy : {};

  const perAgentGrants = Object.entries(overrides)
    .map(([capability, grant]) => {
      if (grant !== null && typeof grant === 'object') {
        return { capability, ...grant } as CapabilityGrant;
      }
      return null;
    })
    .filter((grant): grant is CapabilityGrant => grant !== null);

  if (perAgentGrants.length === 0) {
    return DEFAULT_CAPABILITY_GRANTS;
  }

  const overrideMap = new Map(perAgentGrants.map((grant) => [grant.capability, grant]));
  const merged = DEFAULT_CAPABILITY_GRANTS.map((defaultGrant) => {
    const override = overrideMap.get(defaultGrant.capability);
    if (!override) return defaultGrant;
    return {
      ...defaultGrant,
      ...override,
      limits: override.limits !== undefined
        ? { ...defaultGrant.limits, ...override.limits }
        : defaultGrant.limits,
    } as CapabilityGrant;
  });

  for (const grant of perAgentGrants) {
    if (!DEFAULT_CAPABILITY_GRANTS.find((defaultGrant) => defaultGrant.capability === grant.capability)) {
      merged.push(grant);
    }
  }

  return merged;
}

/**
 * Default v1 capability policy — conservative defaults.
 * Operator can override per-agent via tool_policy in the agents table.
 */
export const DEFAULT_CAPABILITY_GRANTS: CapabilityGrant[] = [
  {
    capability: 'submit_decision',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 10, maxConcurrent: 1, timeoutMs: 30_000 },
  },
  {
    capability: 'search_web',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 30, maxConcurrent: 3, timeoutMs: 20_000, maxResponseBytes: 256 * 1024 },
  },
  {
    capability: 'browse_url',
    tier: 'direct',
    enabled: true,
    // No maxResponseBytes: a grant beats config, so the fetch cap comes from
    // tools.webAccess.browseUrl.maxResponseBytes (a per-agent tool_policy can still set one).
    limits: { maxPerMinute: 30, maxConcurrent: 3, timeoutMs: 20_000 },
  },
  {
    // No timeoutMs/maxResponseBytes: a grant beats config, so the caller's timeoutMs and
    // tools.httpClient.maxResponseBytes apply (a per-agent tool_policy can still set them).
    capability: 'make_http_request',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 30, maxConcurrent: 3 },
  },
  {
    // No timeoutMs/maxResponseBytes: limits come from tools.webAccess.browseUrl config.
    capability: 'read_document',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 30, maxConcurrent: 3 },
  },
  {
    // execute_code runs locally inside the agent container (network-sandboxed by sandbox-exec.sh).
    // It does not go through the broker, so tier is 'direct'.
    capability: 'execute_code',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 10, maxConcurrent: 1, timeoutMs: 60_000, maxResponseBytes: 1024 * 1024 },
  },
  {
    // execute_shell runs locally inside the agent container (network-sandboxed by sandbox-exec.sh).
    // Visibility is controlled by permission level (standard/full only), not by enabled flag.
    capability: 'execute_shell',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 10, maxConcurrent: 2, timeoutMs: 120_000, maxResponseBytes: 1024 * 1024 },
  },
  {
    capability: 'publish_artifact',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 20, maxConcurrent: 3, timeoutMs: 10_000 },
  },
  {
    capability: 'send_message',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 20, maxConcurrent: 5, timeoutMs: 10_000, maxResponseBytes: 4096 },
  },
  {
    // manage_bot is OFF by default — only enabled for agents with the 'trading' skill preset
    capability: 'manage_bot',
    tier: 'brokered',
    enabled: false,
    limits: { maxPerMinute: 10, maxConcurrent: 1, timeoutMs: 30_000 },
  },
  {
    capability: 'bot_query',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 20, maxConcurrent: 2, timeoutMs: 30_000 },
  },
  {
    capability: 'manage_agent_skills',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 20, maxConcurrent: 1, timeoutMs: 30_000 },
  },
  {
    capability: 'request_connection',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 10, maxConcurrent: 1, timeoutMs: 30_000 },
  },
  {
    capability: 'update_my_prompt',
    tier: 'brokered',
    enabled: true,
    limits: { maxPerMinute: 5, maxConcurrent: 1, timeoutMs: 15_000 },
  },
  {
    // No limits: a switch replaces one stored row, and a literal limit here would be a hidden one (plan 003, C6).
    capability: 'set_focus_skill',
    tier: 'brokered',
    enabled: true,
  },
  {
    // The one peer limit is per user, in operator config (agentRuntime.peer.rateLimitPerMinute, DEC-42), so none here.
    capability: 'message_peer_agent',
    tier: 'brokered',
    enabled: true,
    limits: { maxConcurrent: 1, timeoutMs: 15_000 },
  },
  {
    capability: 'search_skills',
    tier: 'direct',
    enabled: true,
    limits: { maxPerMinute: 20, maxConcurrent: 2, timeoutMs: 20_000 },
  },
  {
    capability: 'venue_api',
    tier: 'never',
    enabled: false,
  },
  {
    capability: 'raw_secrets',
    tier: 'never',
    enabled: false,
  },
  {
    capability: 'database_write',
    tier: 'never',
    enabled: false,
  },
  {
    capability: 'host_control',
    tier: 'never',
    enabled: false,
  },
  {
    capability: 'browse_interactive',
    tier: 'direct',
    enabled: true,
    // We increased this from 60 secs to 180 secs because of vision handling
    // We have a plan in the backlog to introduce different timeouts for: llm.timeoutMs, browserPool.actionTimeouts etc
    limits: { maxPerMinute: 25, maxConcurrent: 2, timeoutMs: 180_000, maxResponseBytes: 2 * 1024 * 1024 },
  },  
];

export function buildCapabilityPolicyEngine(toolPolicy?: Record<string, unknown> | null): CapabilityPolicyEngine {
  try {
    return new CapabilityPolicyEngine(buildCapabilityGrants(toolPolicy));
  } catch {
    logger.warn('Failed to parse TOOL_POLICY — using defaults');
    return new CapabilityPolicyEngine();
  }
}

/**
 * CapabilityPolicyEngine — enforces capability grants at the platform level.
 *
 * All tool invocations pass through this gate. Denied requests fail closed and are logged.
 */
export class CapabilityPolicyEngine {
  private readonly grants: Map<string, CapabilityGrant>;
  private readonly usageCounters = new Map<string, { count: number; windowStart: number }>();
  private readonly concurrencyCounters = new Map<string, number>();
  private readonly auditLog: ToolInvocationRecord[] = [];
  private killed = false;

  constructor(grants?: CapabilityGrant[]) {
    const effectiveGrants = grants ?? DEFAULT_CAPABILITY_GRANTS;
    this.grants = new Map(
      effectiveGrants.map((grant) => [grant.capability, grant] as const),
    );
  }

  /** Replace the active grant set without resetting session-scoped enforcement state. */
  replaceGrants(grants?: CapabilityGrant[]): void {
    const effectiveGrants = grants ?? DEFAULT_CAPABILITY_GRANTS;
    this.grants.clear();
    for (const grant of effectiveGrants) {
      this.grants.set(grant.capability, grant);
    }
  }

  /**
   * Check whether a capability invocation is allowed.
   * Returns a {@link CapabilityDenial} if denied, undefined if allowed.
   */
  checkAccess(capability: string, _agentId: string, sessionId: string): CapabilityDenial | undefined {
    if (this.killed) {
      return { reason: 'kill_switch_active', message: 'All tool invocations are temporarily suspended.' };
    }

    const grant = this.grants.get(capability);
    if (!grant) {
      return { reason: 'unknown_capability', message: `Unknown capability: ${capability}.` };
    }

    if (!grant.enabled) {
      return { reason: 'capability_disabled', message: `Capability ${capability} is disabled for this agent.` };
    }

    if (grant.tier === 'never') {
      return { reason: 'capability_never_allowed', message: `Capability ${capability} is not available on this platform.` };
    }

    if (grant.limits?.maxPerMinute) {
      const key = `${sessionId}:${capability}`;
      const now = Date.now();
      const counter = this.usageCounters.get(key);

      if (counter && now - counter.windowStart < 60_000) {
        if (counter.count >= grant.limits.maxPerMinute) {
          const retryAfterMs = Math.max(0, counter.windowStart + 60_000 - now);
          const retryAfterSec = Math.ceil(retryAfterMs / 1000);
          const limit = grant.limits.maxPerMinute;
          const used = counter.count;
          return {
            reason: 'rate_limit_exceeded',
            retryAfterMs,
            limit,
            used,
            message: `Rate limited: ${capability} used ${used}/${limit} times this minute. Try again in ${retryAfterSec}s.`,
          };
        }
      }
    }

    if (grant.limits?.maxConcurrent) {
      const key = `${sessionId}:${capability}`;
      const used = this.concurrencyCounters.get(key) ?? 0;
      if (used >= grant.limits.maxConcurrent) {
        const limit = grant.limits.maxConcurrent;
        return {
          reason: 'max_concurrent_exceeded',
          limit,
          used,
          message: `Concurrency limited: ${capability} has ${used}/${limit} concurrent calls active. Wait for a running call to complete.`,
        };
      }
    }

    return undefined;
  }

  /** Record the start of a capability invocation (increment concurrency) */
  recordStart(capability: string, sessionId: string): void {
    const concKey = `${sessionId}:${capability}`;
    this.concurrencyCounters.set(concKey, (this.concurrencyCounters.get(concKey) ?? 0) + 1);

    const rateKey = `${sessionId}:${capability}`;
    const now = Date.now();
    const counter = this.usageCounters.get(rateKey);
    if (!counter || now - counter.windowStart >= 60_000) {
      this.usageCounters.set(rateKey, { count: 1, windowStart: now });
    } else {
      counter.count++;
    }
  }

  /** Record the end of a capability invocation */
  recordEnd(capability: string, sessionId: string, record: ToolInvocationRecord): void {
    const concKey = `${sessionId}:${capability}`;
    const current = this.concurrencyCounters.get(concKey) ?? 0;
    this.concurrencyCounters.set(concKey, Math.max(0, current - 1));

    this.auditLog.push(record);
  }

  /** Activate the kill switch — all subsequent invocations are denied */
  activateKillSwitch(): void {
    this.killed = true;
    logger.warn('Capability kill switch activated — all agent tool invocations denied');
  }

  /** Deactivate the kill switch */
  deactivateKillSwitch(): void {
    this.killed = false;
    logger.info('Capability kill switch deactivated');
  }

  /** Get the capability grant for a given capability (for inspection) */
  getGrant(capability: string): CapabilityGrant | undefined {
    return this.grants.get(capability);
  }

  /** Get recent audit records */
  getAuditLog(limit = 100): ToolInvocationRecord[] {
    return this.auditLog.slice(-limit);
  }

  /** Reset session-scoped counters (call on session end) */
  resetSession(sessionId: string): void {
    for (const key of [...this.usageCounters.keys()]) {
      if (key.startsWith(`${sessionId}:`)) {
        this.usageCounters.delete(key);
      }
    }
    for (const key of [...this.concurrencyCounters.keys()]) {
      if (key.startsWith(`${sessionId}:`)) {
        this.concurrencyCounters.delete(key);
      }
    }
  }
}
