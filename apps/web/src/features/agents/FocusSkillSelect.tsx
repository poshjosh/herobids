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
  const hintId = `${selectId}-hint`;
  if (candidates.length === 0) return null;

  return (
    <div data-field="focusSkillId" style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '12px' }}>
      <FieldLabel htmlFor={selectId}>{intl.formatMessage({ id: 'agents.focusSkill.label' })}</FieldLabel>
      <select
        id={selectId}
        aria-describedby={hintId}
        style={{ ...inputStyle, cursor: 'pointer' }}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
      >
        {candidates.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
        ))}
      </select>
      <div id={hintId} style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
        {intl.formatMessage({ id: 'agents.focusSkill.hint' })}
      </div>
    </div>
  );
}
