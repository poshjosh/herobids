import { useId } from 'react';
import { useIntl } from 'react-intl';
import { FieldLabel, inputStyle } from '../../lib/ui.js';
import type { FocusCandidate } from './focus-skill.js';

interface FocusSkillSelectProps {
  candidates: FocusCandidate[];
  /** The effective focus skill id; it is always one of `candidates`. */
  value: string | null;
  onChange: (skillId: string) => void;
}

/** Picks the one selected capability skill whose full instructions go in the agent's prompt. */
export function FocusSkillSelect({ candidates, value, onChange }: FocusSkillSelectProps) {
  const intl = useIntl();
  const selectId = useId();
  if (candidates.length === 0) return null;

  return (
    // Same rhythm as the other fields: 20px between field groups, and FieldLabel supplies the label-to-input gap.
    <div data-field="focusSkillId" style={{ marginTop: '20px' }}>
      <FieldLabel htmlFor={selectId}>{intl.formatMessage({ id: 'agents.focusSkill.label' })}</FieldLabel>
      <select
        id={selectId}
        style={{ ...inputStyle, cursor: 'pointer' }}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
      >
        {candidates.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
        ))}
      </select>
    </div>
  );
}
