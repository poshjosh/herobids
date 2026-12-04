// Test fixture for the skill tools (plan 003): a ToolContext skillSession and externalSkillSession over fake skills.

import type { AssignedSkillView, ResolvedFocus, ToolContext } from '@herobids/domain';

export const EXTERNAL_REF = 'traderton/skills/crypto-trading';

export function assignedSkill(partial: Partial<AssignedSkillView> & { id: string }): AssignedSkillView {
  return {
    name: partial.id,
    description: `${partial.id} description`,
    skillClass: 'capability',
    instructions: `${partial.id} INSTRUCTIONS`,
    ...partial,
  };
}

export const SYSTEM_PROGRAMMING = assignedSkill({ id: 'programming', slug: 'system/programming', name: 'Programming', instructions: 'PROGRAMMING BODY' });
export const SYSTEM_LONG_RUNNING = assignedSkill({ id: 'long-running-task', slug: 'system/long-running-task', name: 'Long running task', skillClass: 'harness', instructions: 'LRT BODY' });
export const USER_SKILL = assignedSkill({ id: 'user-1', slug: 'alice/weather', name: 'Weather', instructions: 'WEATHER BODY' });
export const EXTERNAL_SKILL = assignedSkill({ id: 'ext_crypto', sourceRef: EXTERNAL_REF, name: 'Crypto Trading', instructions: '' });

export interface FakeSkillSession {
  assignedSkills: () => AssignedSkillView[];
  focus: () => ResolvedFocus | null;
  applyFocus: (focus: ResolvedFocus) => void;
  hasRead: (skillId: string) => boolean;
  markRead: (skillId: string) => void;
  _read: Set<string>;
  _focus: ResolvedFocus | null;
}

export function makeSkillSession(
  skills: AssignedSkillView[] = [SYSTEM_PROGRAMMING, SYSTEM_LONG_RUNNING, USER_SKILL, EXTERNAL_SKILL],
  focus: ResolvedFocus | null = null,
): FakeSkillSession {
  const read = new Set<string>();
  const session: FakeSkillSession = {
    assignedSkills: () => skills,
    focus: () => session._focus,
    applyFocus: (next) => { session._focus = next; },
    hasRead: (id) => read.has(id),
    markRead: (id) => { read.add(id); },
    _read: read,
    _focus: focus,
  };
  return session;
}

export function makeExternalSession(options: {
  available?: boolean;
  toolReport?: { outcome: string; toolNames: string[]; droppedTools: Array<{ name: string; reason: string }> };
} = {}): NonNullable<ToolContext['externalSkillSession']> {
  const { available = true, toolReport } = options;
  return {
    assignedRefs: () => [EXTERNAL_REF],
    availabilityFor: () => ({ available, name: 'Crypto Trading', description: 'trade' }),
    ...(toolReport ? { toolReportFor: () => toolReport } : {}),
  };
}
