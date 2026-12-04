import type { CapabilityReadiness } from './platform.js';
import type { SkillDefinition } from './skills.js';
import type { ResolvedFocus } from './skill-focus.js';

export interface RuntimeFamilyBindingDescriptor {
  family: string;
  connectionId: string;
  provider: string;
  label: string;
  readiness: CapabilityReadiness;
  isDefault: boolean;
  providerRef?: string | null;
  profile?: Record<string, unknown> | null;
  /**
   * The venue account this connection resolves to (`connections.resolvedVenueAccountId`),
   * a KEEP platform value. Threaded through the descriptor so the approval
   * venue-account resolver can read it off the chosen binding instead of a
   * separate trading-table read (c4.9i). Null when the connection has no
   * resolved venue account.
   */
  resolvedVenueAccountId?: string | null;
}

export interface RuntimeBudgetPolicy {
  maxHistoryMessages: number;
  maxHistoryTokens: number;
  maxRecentToolMessages: number;
  /**
   * Caps the copy of a tool result kept in cross-tick history. It does not cap the result the
   * model sees in the current loop (per-tool read limits do that).
   */
  maxToolResultChars: number;
  maxVisibleToolSchemas: number;
  maxContextBlockChars: number;
  toolResultFullRetentionTurns?: number;
  toolResultMaxStaleChars?: number;
}

export interface RuntimeGuardrailDescriptor {
  dailyTokenBudget?: string | null;
  /** @deprecated Removed — use dailyMaxLossPct (percent of equity) instead. Always null. */
  dailyLossLimit?: string | null;
  /** Daily realized-loss cap as percent of equity (0–100). Canonical replacement for dailyLossLimit. */
  dailyMaxLossPct?: string | null;
  maxDrawdownPct?: number | null;
  maxBots?: number | null;
  maxOpenPositions?: number | null;
  maxPositionSizePct?: number | null;
  /** Not surfaced to agents — enforced by engine backstop only. */
  stopLossPct?: number | null;
  capital?: string | null;
}

export interface RuntimeDescriptor {
  schemaVersion: 'v1';
  agentId: string;
  name?: string;
  /** Product preset identifier used to derive the agent's identity/role in the prompt. e.g. 'personal-assistant' | 'trading' | 'direct-trading' | 'trading-assistant' | 'custom'. Optional; missing => neutral default. */
  skillPresetId?: string;
  goal: string;
  executionMode: string;
  /** Authorization mode for agent-direct trade decisions: 'direct' (execute immediately) or 'approval_required' (require user approval). */
  authorizationMode: string;
  resolvedSkills: SkillDefinition[];
  /**
   * The focus skill: the one capability skill inlined in the system prompt (ADR 020 §2). Absent or null means no focus,
   * which is also how a descriptor built before this field existed reads.
   */
  focus?: ResolvedFocus | null;
  grantedConnectionsByFamily: Record<string, RuntimeFamilyBindingDescriptor[]>;
  defaultConnectionByFamily: Record<string, string | null>;
  readinessByFamily: Record<string, CapabilityReadiness>;
  toolPolicy: Record<string, unknown>;
  guardrails: RuntimeGuardrailDescriptor;
  budgets: RuntimeBudgetPolicy;
}

export interface RuntimeDescriptorUpdatePayload {
  runtimeDescriptor: RuntimeDescriptor;
  reason: 'grant_changed' | 'binding_changed' | 'readiness_changed' | 'session_start';
}

/** Normalize a guardrail value that may be a number or numeric string to a finite number, or null. */
export function toGuardrailNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}