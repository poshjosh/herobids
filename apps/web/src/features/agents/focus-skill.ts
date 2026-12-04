import { useCallback, useMemo, useState } from 'react';
import type { Skill } from '../../lib/api-client.js';

/**
 * Focus skill helpers (ADR 020 §2). An agent has at most one focus skill: the capability
 * skill whose full instructions are in its prompt. The creator picks it in the agent form.
 * Harness skills are always in the prompt and can never be the focus.
 */

export interface FocusCandidate {
  id: string;
  /** The skill name, or its id when the skill is not known to the form. */
  name: string;
}

/**
 * The selected skills that may be the focus, in selection order: capability skills only.
 * A selected skill the form does not know is shown by id and treated as a capability skill.
 */
export function listFocusCandidates(selectedSkillIds: string[], known: ReadonlyMap<string, Skill>): FocusCandidate[] {
  const candidates: FocusCandidate[] = [];
  const seen = new Set<string>();
  for (const id of selectedSkillIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const skill = known.get(id);
    if (skill?.skillClass === 'harness') continue;
    candidates.push({ id, name: skill?.name ?? id });
  }
  return candidates;
}

/** The creator's choice when it is still a candidate, else the first candidate, else null. */
export function resolveFocusSkillId(candidates: FocusCandidate[], choice: string | null | undefined): string | null {
  if (choice != null && candidates.some((candidate) => candidate.id === choice)) return choice;
  return candidates[0]?.id ?? null;
}

/**
 * The `focusSkillId` to send in a PATCH, or `undefined` to omit it (keep the stored focus).
 *
 * It is sent only when the creator changed the selector away from its initial value, or when
 * the initial focus skill was unselected and the selector moved on. Saving unrelated edits
 * must not turn an agent-chosen or platform-default focus into a creator-set one.
 */
export function resolveFocusSkillPatch(input: {
  initialFocusSkillId: string | null;
  choice: string | null;
  selectedSkillIds: string[];
  known: ReadonlyMap<string, Skill>;
}): string | undefined {
  const { initialFocusSkillId, choice, selectedSkillIds, known } = input;
  const effective = resolveFocusSkillId(listFocusCandidates(selectedSkillIds, known), choice);
  if (effective === null || effective === initialFocusSkillId) return undefined;
  const touched = choice !== initialFocusSkillId;
  const initialRemoved = initialFocusSkillId !== null && !selectedSkillIds.includes(initialFocusSkillId);
  return touched || initialRemoved ? effective : undefined;
}

function isSameSkillView(left: Skill | undefined, right: Skill): boolean {
  return left !== undefined && left.name === right.name && left.skillClass === right.skillClass;
}

/**
 * Keeps an id -> Skill map for the form: seeded from the skills the form already loaded,
 * plus whatever the picker reports (search results the form never fetched itself).
 */
export function useKnownSkills(seed: Skill[]): { known: ReadonlyMap<string, Skill>; rememberSkills: (skills: Skill[]) => void } {
  const [reported, setReported] = useState<ReadonlyMap<string, Skill>>(() => new Map());
  const rememberSkills = useCallback((skills: Skill[]) => {
    setReported((previous) => {
      const fresh = skills.filter((skill) => !isSameSkillView(previous.get(skill.id), skill));
      if (fresh.length === 0) return previous;
      const next = new Map(previous);
      for (const skill of fresh) next.set(skill.id, skill);
      return next;
    });
  }, []);
  const known = useMemo(() => {
    const merged = new Map(reported);
    for (const skill of seed) merged.set(skill.id, skill);
    return merged;
  }, [reported, seed]);
  return { known, rememberSkills };
}
