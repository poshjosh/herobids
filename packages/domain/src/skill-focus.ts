import { BASE_SKILL, SYSTEM_SKILLS, getSkillClass, isHarnessSkill, type SkillClass } from './skills.js';

/**
 * The focus skill of an agent (ADR 020 §2): the one capability skill whose full body is in the system prompt.
 *
 * - `creator`: chosen by the creator (the user, or the parent agent). The agent can switch it for one run only.
 * - `agent`: set by the agent with `set_focus_skill` while no creator focus existed. Lasting.
 * - `default`: nobody chose one; the platform picks the first capability skill the creator assigned. Computed, never stored.
 */
export type FocusSource = 'creator' | 'agent' | 'default';

/** The sources that are stored with an assignment. The default is computed. */
export type StoredFocusSource = Exclude<FocusSource, 'default'>;

export const STORED_FOCUS_SOURCES: readonly StoredFocusSource[] = ['creator', 'agent'];

export interface ResolvedFocus {
  skillId: string;
  source: FocusSource;
}

/** What the focus rule needs to know about one assigned skill. */
export interface FocusCandidate {
  skillId: string;
  orderIndex: number;
  /** `agent_skills.assignment_source`. */
  assignmentSource: string;
  storedFocus: StoredFocusSource | null;
  skillClass?: SkillClass;
}

/**
 * Assignments the default rule skips: the platform added them for a requirement, or the agent added them itself.
 * Only skills the creator assigned can be the default focus.
 */
export const DEFAULT_FOCUS_EXCLUDED_SOURCES: ReadonlySet<string> = new Set(['dependency', 'agent_self']);

/**
 * The focus of an agent: a stored focus on a capability skill, else the first capability skill the creator assigned
 * (by order, then id), else none. A stored focus on a harness skill is ignored, so a later change of class cannot
 * break an agent.
 */
export function resolveFocus(candidates: readonly FocusCandidate[]): ResolvedFocus | null {
  const capabilities = candidates
    .filter((candidate) => !isHarnessSkill(candidate))
    .slice()
    .sort((a, b) => a.orderIndex - b.orderIndex || (a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0));

  const stored = capabilities.find((candidate) => candidate.storedFocus !== null);
  if (stored?.storedFocus) return { skillId: stored.skillId, source: stored.storedFocus };

  const firstByCreator = capabilities.find((candidate) => !DEFAULT_FOCUS_EXCLUDED_SOURCES.has(candidate.assignmentSource));
  return firstByCreator ? { skillId: firstByCreator.skillId, source: 'default' } : null;
}

export type FocusChoiceError = 'focus.not_assigned' | 'focus.harness';

/**
 * Whether a skill can be the focus of an agent that holds `assigned`: it must be one of them, and not a harness skill
 * (a harness skill is always inlined already). Used by every writer before it stores a choice.
 */
export function checkFocusChoice(
  skillId: string,
  assigned: ReadonlyArray<{ id: string; skillClass?: SkillClass }>,
): { ok: true } | { ok: false; code: FocusChoiceError } {
  const skill = assigned.find((candidate) => candidate.id === skillId);
  if (!skill) return { ok: false, code: 'focus.not_assigned' };
  if (getSkillClass(skill) === 'harness') return { ok: false, code: 'focus.harness' };
  return { ok: true };
}

/** The message a refused choice carries, for the API and the tools. */
export function describeFocusChoiceError(code: FocusChoiceError): string {
  return code === 'focus.not_assigned'
    ? 'The focus skill must be one of the agent\'s skills.'
    : 'A harness skill is always in the prompt and cannot be the focus skill.';
}

const SYSTEM_SKILL_CLASS_BY_ID: ReadonlyMap<string, SkillClass> = new Map(
  [BASE_SKILL, ...SYSTEM_SKILLS].map((skill) => [skill.id, getSkillClass(skill)] as const),
);

/**
 * The class of a skill known only by id: a system skill's class from code, anything else (a user or external skill)
 * is a capability skill (ADR 020 §1). For callers that hold ids but not definitions, such as the API.
 */
export function lookupSkillClass(skillId: string): SkillClass {
  return SYSTEM_SKILL_CLASS_BY_ID.get(skillId) ?? 'capability';
}
