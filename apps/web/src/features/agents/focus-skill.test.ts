import { describe, expect, it } from 'vitest';
import type { Skill } from '../../lib/api-client.js';
import { listFocusCandidates, resolveFocusSkillId, resolveFocusSkillPatch } from './focus-skill.js';

function makeKnown(...skills: Array<Pick<Skill, 'id' | 'name' | 'skillClass'>>): Map<string, Skill> {
  return new Map(skills.map((skill) => [skill.id, skill as Skill]));
}

const KNOWN = makeKnown(
  { id: 'harness-1', name: 'Harness', skillClass: 'harness' },
  { id: 'cap-a', name: 'Alpha', skillClass: 'capability' },
  { id: 'cap-b', name: 'Beta', skillClass: 'capability' },
);

describe('listFocusCandidates', () => {
  it('lists only the selected capability skills, in selection order', () => {
    expect(listFocusCandidates(['cap-b', 'harness-1', 'cap-a'], KNOWN)).toEqual([
      { id: 'cap-b', name: 'Beta' },
      { id: 'cap-a', name: 'Alpha' },
    ]);
  });

  it('does not offer a skill that was not selected', () => {
    expect(listFocusCandidates(['cap-a'], KNOWN)).toEqual([{ id: 'cap-a', name: 'Alpha' }]);
  });

  it('shows an unknown selected skill by id and treats it as a capability skill', () => {
    expect(listFocusCandidates(['mystery'], KNOWN)).toEqual([{ id: 'mystery', name: 'mystery' }]);
  });

  it('offers nothing when only harness skills are selected', () => {
    expect(listFocusCandidates(['harness-1'], KNOWN)).toEqual([]);
  });

  it('lists a duplicated selected id once', () => {
    expect(listFocusCandidates(['cap-a', 'cap-a'], KNOWN)).toHaveLength(1);
  });
});

describe('resolveFocusSkillId', () => {
  const candidates = [{ id: 'cap-a', name: 'Alpha' }, { id: 'cap-b', name: 'Beta' }];

  it('keeps the choice while it is still a candidate', () => {
    expect(resolveFocusSkillId(candidates, 'cap-b')).toBe('cap-b');
  });

  it('pre-selects the first candidate when nothing was chosen', () => {
    expect(resolveFocusSkillId(candidates, null)).toBe('cap-a');
  });

  it('moves to the first remaining candidate when the choice was unselected', () => {
    expect(resolveFocusSkillId([{ id: 'cap-b', name: 'Beta' }], 'cap-a')).toBe('cap-b');
  });

  it('returns null when there are no candidates', () => {
    expect(resolveFocusSkillId([], 'cap-a')).toBeNull();
  });
});

describe('resolveFocusSkillPatch', () => {
  it('omits the focus when the selector still holds its initial value', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: 'cap-a', choice: 'cap-a', selectedSkillIds: ['cap-a', 'cap-b'], known: KNOWN })).toBeUndefined();
  });

  it('sends the focus once the creator changed it', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: 'cap-a', choice: 'cap-b', selectedSkillIds: ['cap-a', 'cap-b'], known: KNOWN })).toBe('cap-b');
  });

  it('omits the focus when the creator changed it back to the initial value', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: 'cap-a', choice: 'cap-a', selectedSkillIds: ['cap-b', 'cap-a'], known: KNOWN })).toBeUndefined();
  });

  it('sends the first remaining capability skill when the initial focus skill is unselected', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: 'cap-a', choice: 'cap-a', selectedSkillIds: ['cap-b'], known: KNOWN })).toBe('cap-b');
  });

  it('never sends the stale id of an unselected focus skill', () => {
    const sent = resolveFocusSkillPatch({ initialFocusSkillId: 'cap-a', choice: 'cap-a', selectedSkillIds: ['harness-1'], known: KNOWN });
    expect(sent).toBeUndefined();
  });

  it('does not turn a platform default into a creator choice when a skill is only added', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: null, choice: null, selectedSkillIds: ['cap-a'], known: KNOWN })).toBeUndefined();
  });

  it('sends the creator pick when the agent had no focus before', () => {
    expect(resolveFocusSkillPatch({ initialFocusSkillId: null, choice: 'cap-b', selectedSkillIds: ['cap-a', 'cap-b'], known: KNOWN })).toBe('cap-b');
  });
});
