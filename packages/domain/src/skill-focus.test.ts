import { describe, expect, it } from 'vitest';
import { BASE_SKILL, KNOWN_AGENT_TOOL_NAMES, SYSTEM_SKILLS } from './index.js';
import { checkFocusChoice, describeFocusChoiceError, lookupSkillClass, resolveFocus, type FocusCandidate } from './skill-focus.js';

function candidate(partial: Partial<FocusCandidate> & { skillId: string }): FocusCandidate {
  return { orderIndex: 0, assignmentSource: 'user_select', storedFocus: null, ...partial };
}

describe('resolveFocus', () => {
  it('uses a creator-set focus even when another skill comes first', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'a', orderIndex: 0 }),
      candidate({ skillId: 'b', orderIndex: 1, storedFocus: 'creator' }),
    ]);
    expect(focus).toEqual({ skillId: 'b', source: 'creator' });
  });

  it('reports an agent-set focus as agent', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'a', orderIndex: 0 }),
      candidate({ skillId: 'b', orderIndex: 1, storedFocus: 'agent' }),
    ]);
    expect(focus).toEqual({ skillId: 'b', source: 'agent' });
  });

  it('defaults to the first capability skill by order', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'b', orderIndex: 2 }),
      candidate({ skillId: 'a', orderIndex: 1 }),
    ]);
    expect(focus).toEqual({ skillId: 'a', source: 'default' });
  });

  it('breaks an order tie by skill id', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'b', orderIndex: 1 }),
      candidate({ skillId: 'a', orderIndex: 1 }),
    ]);
    expect(focus?.skillId).toBe('a');
  });

  it('skips skills the platform or the agent added when choosing the default', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'dep', orderIndex: 0, assignmentSource: 'dependency' }),
      candidate({ skillId: 'mine', orderIndex: 1, assignmentSource: 'agent_self' }),
      candidate({ skillId: 'picked', orderIndex: 2, assignmentSource: 'user_select' }),
    ]);
    expect(focus).toEqual({ skillId: 'picked', source: 'default' });
  });

  it('counts blueprint and guided-setup assignments as the creator\'s', () => {
    expect(resolveFocus([candidate({ skillId: 'bp', assignmentSource: 'blueprint_instantiate' })])?.skillId).toBe('bp');
    expect(resolveFocus([candidate({ skillId: 'gs', assignmentSource: 'guided_setup' })])?.skillId).toBe('gs');
  });

  it('never defaults to a harness skill', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'long-running-task', orderIndex: 0, skillClass: 'harness' }),
      candidate({ skillId: 'job-search', orderIndex: 1 }),
    ]);
    expect(focus).toEqual({ skillId: 'job-search', source: 'default' });
  });

  it('ignores a stored focus on a harness skill', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'long-running-task', skillClass: 'harness', storedFocus: 'creator' }),
      candidate({ skillId: 'job-search', orderIndex: 1 }),
    ]);
    expect(focus).toEqual({ skillId: 'job-search', source: 'default' });
  });

  it('has no focus when every capability skill was added by the platform or the agent', () => {
    expect(resolveFocus([
      candidate({ skillId: 'dep', assignmentSource: 'dependency' }),
      candidate({ skillId: 'mine', assignmentSource: 'agent_self' }),
    ])).toBeNull();
  });

  it('has no focus without skills', () => {
    expect(resolveFocus([])).toBeNull();
  });

  it('keeps a stored focus on a skill the platform added', () => {
    const focus = resolveFocus([
      candidate({ skillId: 'dep', assignmentSource: 'dependency', storedFocus: 'agent' }),
    ]);
    expect(focus).toEqual({ skillId: 'dep', source: 'agent' });
  });
});

describe('checkFocusChoice', () => {
  const assigned = [
    { id: 'job-search' },
    { id: 'long-running-task', skillClass: 'harness' as const },
  ];

  it('accepts an assigned capability skill', () => {
    expect(checkFocusChoice('job-search', assigned)).toEqual({ ok: true });
  });

  it('refuses a skill the agent does not hold', () => {
    expect(checkFocusChoice('web-access', assigned)).toEqual({ ok: false, code: 'focus.not_assigned' });
  });

  it('refuses a harness skill', () => {
    expect(checkFocusChoice('long-running-task', assigned)).toEqual({ ok: false, code: 'focus.harness' });
  });
});

describe('lookupSkillClass', () => {
  it('reads a system skill\'s class from code and treats any other id as a capability skill', () => {
    expect(lookupSkillClass('base')).toBe('harness');
    expect(lookupSkillClass('long-running-task')).toBe('harness');
    expect(lookupSkillClass('agent-communication')).toBe('harness');
    expect(lookupSkillClass('web-access')).toBe('capability');
    expect(lookupSkillClass('child-agent-management')).toBe('capability');
    expect(lookupSkillClass('ext_8f2c')).toBe('capability');
  });

  it('agrees with the class set on every system skill', () => {
    for (const skill of [BASE_SKILL, ...SYSTEM_SKILLS]) {
      expect(lookupSkillClass(skill.id), skill.id).toBe(skill.skillClass);
    }
  });
});

describe('describeFocusChoiceError', () => {
  it('gives a message for each refusal', () => {
    expect(describeFocusChoiceError('focus.not_assigned')).toMatch(/one of the agent's skills/);
    expect(describeFocusChoiceError('focus.harness')).toMatch(/harness skill/);
  });
});

describe('set_focus_skill is a base tool', () => {
  it('is known, and the base skill carries it so it is visible to every agent whatever the focus', () => {
    expect(KNOWN_AGENT_TOOL_NAMES).toContain('set_focus_skill');
    expect(BASE_SKILL.requiredTools).toContain('set_focus_skill');
    expect(SYSTEM_SKILLS.filter((skill) => skill.requiredTools.includes('set_focus_skill'))).toEqual([]);
  });
});
