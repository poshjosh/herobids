// Skill requirements (plan 001): an external skill names what it needs with
// platform-neutral words (`metadata.requires`); the platform decides which of its
// own skills provide each word. This module is pure: the vocabulary, the token
// parser (the skill text is untrusted) and the resolver. It does no I/O.

import { z } from 'zod';
import { BASE_SKILL, isUserOnlySkill } from './skills.js';

// ── Vocabulary ──────────────────────────────────────────────────────────────

/** Shape of a requirement word an author may write: lowercase, hyphenated, 2 to 41 characters. */
export const SKILL_REQUIREMENT_TOKEN_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;

/** One word of the vocabulary and the platform skills that provide it. */
export interface SkillRequirementDefinition {
  /** The word authors write, e.g. `task-continuity`. Platform-neutral: never an internal skill or tool name. */
  id: string;
  /** One line: what the word means for the skill author. */
  description: string;
  /** Skill ids (or `base`) that already provide the word. Any one of them is enough. */
  satisfiedBy: readonly string[];
  /** Skills added together (a bundle) when none of `satisfiedBy` is assigned. Empty: the word never assigns anything. */
  assign: readonly string[];
  /** Tools the word promises. A consistency test checks the providers still own them. */
  promisedTools: readonly string[];
  /** Connection family the provider needs before it works, and the text to report while it is not ready. */
  readiness?: { family: string; notReadyNote: string };
}

/**
 * The v1 vocabulary (plan 001 section 6.2). A new word is a code change here plus a
 * line in the `openaidom-skills` README. Words reuse the capability program's ids where one exists.
 */
export const SKILL_REQUIREMENTS: readonly SkillRequirementDefinition[] = [
  {
    id: 'task-continuity',
    description: 'Wake itself on a schedule and resume from saved state',
    satisfiedBy: ['long-running-task'],
    assign: ['long-running-task'],
    promisedTools: ['finish_run'],
  },
  {
    id: 'filesystem',
    description: 'Read and write files in its workspace',
    satisfiedBy: ['file-management'],
    assign: ['file-management'],
    promisedTools: ['read_file', 'write_file', 'append_file', 'edit_file', 'list_files', 'search_files'],
  },
  {
    id: 'durable-storage',
    description: 'Keep records that survive a restart',
    satisfiedBy: ['base'],
    assign: [],
    promisedTools: ['set_memory', 'get_memory'],
  },
  {
    id: 'messaging',
    description: 'Message the user in the platform',
    satisfiedBy: ['base', 'email'],
    assign: [],
    promisedTools: ['send_message'],
  },
  {
    id: 'email',
    description: "Send email through the user's linked mailbox",
    satisfiedBy: ['email'],
    assign: ['email'],
    promisedTools: ['send_email'],
    readiness: { family: 'email', notReadyNote: 'no linked mailbox yet' },
  },
  {
    id: 'web-research',
    description: 'Search the web, read pages, make HTTP requests and read documents',
    satisfiedBy: ['web-access'],
    assign: ['web-access'],
    promisedTools: ['search_web', 'browse_url', 'read_document', 'make_http_request'],
  },
  {
    id: 'web-automation',
    description: 'Drive a real browser: click, fill forms, read script-rendered pages',
    satisfiedBy: ['browser'],
    assign: ['browser'],
    promisedTools: ['browse_interactive'],
  },
  {
    id: 'code-execution',
    description: 'Run code or shell commands in a sandbox',
    satisfiedBy: ['programming'],
    assign: ['programming'],
    promisedTools: ['execute_code', 'execute_shell'],
  },
  {
    // Recognised so an author can document the need, never assigned: trading skills are
    // operator-approved external refs, not system skills (plan 001 follow-up F3).
    id: 'trading',
    description: 'Trade through an external trading backend',
    satisfiedBy: [],
    assign: [],
    promisedTools: [],
  },
];

/**
 * The words a platform skill provides, read from the registry's `satisfiedBy` so there is one copy of the fact.
 * In registry order. Not filtered by skill class: the skill index (ADR 020 §3) shows them for capability skills only.
 */
export function getProvidedRequirementWords(
  skillId: string,
  registry: readonly SkillRequirementDefinition[] = SKILL_REQUIREMENTS,
): string[] {
  return registry.filter((definition) => definition.satisfiedBy.includes(skillId)).map((definition) => definition.id);
}

// ── Token parsing (untrusted input) ─────────────────────────────────────────

const RequirementTokenSchema = z.string().regex(SKILL_REQUIREMENT_TOKEN_PATTERN);

export type DroppedRequirementReason = 'malformed' | 'over_limit';

export interface ParsedSkillRequirementWords {
  /** Valid, lowercase, de-duplicated words in the order written, at most `maxWords`. */
  words: string[];
  /** Tokens ignored, with the reason, so the caller can log them. */
  dropped: Array<{ token: string; reason: DroppedRequirementReason }>;
}

/**
 * Parse the value of `metadata.requires`: comma-separated words. The value comes from a third-party
 * repository, so each token is validated, the count is bounded and bad tokens are dropped, not guessed at. Reading
 * stops at the first word past the limit, and after `maxWords` bad tokens.
 */
export function parseSkillRequirementWords(raw: string, maxWords: number): ParsedSkillRequirementWords {
  const words: string[] = [];
  const dropped: ParsedSkillRequirementWords['dropped'] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    if (!RequirementTokenSchema.safeParse(token).success) {
      dropped.push({ token: token.slice(0, 64), reason: 'malformed' });
    } else if (words.length >= maxWords) {
      // Report the first word past the limit and stop: the rest of an oversized list is not read.
      dropped.push({ token, reason: 'over_limit' });
      break;
    } else {
      words.push(token);
    }
    // A list of nothing but bad tokens must not turn into an equally long log.
    if (dropped.length >= maxWords) break;
  }
  return { words, dropped };
}

/** The set of words as one stable string (sorted, de-duplicated), the input of the "resolved for" hash. */
export function normaliseRequirementWords(words: readonly string[]): string {
  return [...new Set(words)].sort().join(',');
}

// ── Resolution ──────────────────────────────────────────────────────────────

/** Connection readiness as far as the resolver needs it (a subset of `CapabilityReadiness`). */
export interface SkillRequirementReadiness {
  state: string;
  effectiveReady: boolean;
}

export interface SkillRequirementSkillInput {
  skillId: string;
  /** Words this skill declared (already parsed). */
  requires: readonly string[];
}

export interface ResolveSkillRequirementsInput {
  /** Ids of the skills assigned now. `base` is always counted as assigned. */
  assignedSkillIds: Iterable<string>;
  skills: readonly SkillRequirementSkillInput[];
  /** Safety cap on skills added in one resolution. A bundle that would exceed it is not added. */
  maxAutoAssigned: number;
  /** Connection readiness by family, for the readiness note. */
  readiness?: Readonly<Record<string, SkillRequirementReadiness | undefined>>;
  /** Extra caller policy for a skill to assign (for example plan entitlements). User-only and `base` are always refused. */
  canAssign?: (skillId: string) => boolean;
  registry?: readonly SkillRequirementDefinition[];
}

export type SkillRequirementStatus = 'met' | 'added' | 'unmet' | 'unrecognised' | 'not_assignable';
export type SkillRequirementUnmetReason = 'user_only' | 'not_allowed' | 'cap';

export interface SkillRequirementEntry {
  skillId: string;
  requirement: string;
  status: SkillRequirementStatus;
  /** For `met`: the assigned skills that provide it. For `added`: the skills to add. */
  providers: string[];
  reason?: SkillRequirementUnmetReason;
  /** For example `no linked mailbox yet`. */
  note?: string;
}

export interface SkillRequirementAddition {
  requirement: string;
  requiredBy: string;
  /** The bundle: all of these are added together or none. */
  skillIds: string[];
}

export interface SkillRequirementResolution {
  /** One entry per (skill, word), sorted by skill id then word. */
  entries: SkillRequirementEntry[];
  additions: SkillRequirementAddition[];
}

/** The note to show while the connection a word's provider needs is not ready, or undefined. */
export function skillRequirementReadinessNote(
  definition: SkillRequirementDefinition,
  readiness: ResolveSkillRequirementsInput['readiness'],
): string | undefined {
  if (!definition.readiness) return undefined;
  return readiness?.[definition.readiness.family]?.effectiveReady === true
    ? undefined
    : definition.readiness.notReadyNote;
}

function refusalReason(skillId: string, canAssign: ResolveSkillRequirementsInput['canAssign']): SkillRequirementUnmetReason | undefined {
  if (isUserOnlySkill(skillId)) return 'user_only';
  if (skillId === BASE_SKILL.id) return 'not_allowed';
  if (canAssign && !canAssign(skillId)) return 'not_allowed';
  return undefined;
}

/**
 * Work out which skills to add so every declared word has a provider.
 *
 * Deterministic (sorted by skill id then word) and idempotent: resolving again with the additions
 * assigned adds nothing. A bundle is added whole or not at all.
 */
export function resolveSkillRequirements(input: ResolveSkillRequirementsInput): SkillRequirementResolution {
  const registry = new Map((input.registry ?? SKILL_REQUIREMENTS).map((definition) => [definition.id, definition] as const));
  const assigned = new Set<string>([BASE_SKILL.id, ...input.assignedSkillIds]);
  const entries: SkillRequirementEntry[] = [];
  const additions: SkillRequirementAddition[] = [];
  let addedCount = 0;

  const pairs = input.skills
    .flatMap((skill) => [...new Set(skill.requires)].map((requirement) => ({ skillId: skill.skillId, requirement })))
    .sort((a, b) => a.skillId.localeCompare(b.skillId) || a.requirement.localeCompare(b.requirement));

  for (const { skillId, requirement } of pairs) {
    const definition = registry.get(requirement);
    if (!definition) {
      entries.push({ skillId, requirement, status: 'unrecognised', providers: [] });
      continue;
    }

    const present = definition.satisfiedBy.filter((provider) => assigned.has(provider));
    if (present.length > 0) {
      const note = skillRequirementReadinessNote(definition, input.readiness);
      entries.push({ skillId, requirement, status: 'met', providers: present, ...(note ? { note } : {}) });
      continue;
    }

    if (definition.assign.length === 0) {
      entries.push({ skillId, requirement, status: 'not_assignable', providers: [] });
      continue;
    }

    const refused = definition.assign
      .map((candidate) => refusalReason(candidate, input.canAssign))
      .find((reason) => reason !== undefined);
    if (refused) {
      entries.push({ skillId, requirement, status: 'unmet', providers: [], reason: refused });
      continue;
    }
    const toAdd = definition.assign.filter((candidate) => !assigned.has(candidate));
    if (addedCount + toAdd.length > input.maxAutoAssigned) {
      entries.push({ skillId, requirement, status: 'unmet', providers: [], reason: 'cap' });
      continue;
    }

    for (const candidate of toAdd) assigned.add(candidate);
    addedCount += toAdd.length;
    additions.push({ requirement, requiredBy: skillId, skillIds: toAdd });
    entries.push({ skillId, requirement, status: 'added', providers: [...definition.assign] });
  }

  return { entries, additions };
}
