import { useId } from 'react';
import { useIntl } from 'react-intl';
import { FieldLabel, inputStyle } from '../../lib/ui.js';
import { deriveExpectedCadence, estimateDailySpend, hasExplicitTickInterval } from './agent-cadence.js';
import { parseTickIntervalMinutesInput } from './tick-interval.js';

export type AgentCostPresetValue = '' | 'minimal' | 'standard' | 'premium' | 'custom';

export interface AgentControlsFormValue {
  costPreset: AgentCostPresetValue;
  dailySpendBudgetUsd: string;
  tickIntervalMins: string;
  dailyMaxLossPct: string;
  maxSlippageBps: string;
  maxOpenPositions: string;
  maxPositionSizePct: string;
  stopLossPct: string;
  stopLossCooldownSecs: string;
}

interface AgentControlsSectionProps {
  value: AgentControlsFormValue;
  onChange: (patch: Partial<AgentControlsFormValue>) => void;
  showBotControls: boolean;
  tickIntervalError?: string | null;
  tickIntervalNotice?: string | null;
  effectiveTickIntervalMs?: number | null;
  /** D9: the per-agent skip-unchanged override — `null`/`undefined` = follow skills. */
  skipUnchangedTicks?: boolean | null;
  /** D9: whether the selected skills have a trading capability (drives the default). */
  hasTradingCapability?: boolean;
  /** D9: toggle handler. `null` means "reset to the skills-derived default". */
  onSkipUnchangedChange?: (value: boolean | null) => void;
  fieldErrors?: Record<string, string>;
  onClearFieldError?: (field: string) => void;
  onBlurField?: (field: string) => void;
}

export interface TradingGuardrailsFormValue {
  dailyMaxLossPct: string;
  maxDrawdownPct: string;
  maxSlippageBps: string;
  maxOpenPositions: string;
  maxPositionSizePct: string;
  stopLossPct: string;
  stopLossCooldownSecs: string;
  openPositionEscalationToJudgePolicy: 'never' | 'uncovered_or_triggered' | 'always';
}

export interface AgentRiskDefaultsView {
  maxOpenPositions: number;
  maxPositionSizePct: number;
  stopLossPct: number;
  stopLossCooldownMs: number;
  dailyMaxLossPct: number;
  maxDrawdownPct: number;
}

interface TradingGuardrailsFieldsProps {
  value: TradingGuardrailsFormValue;
  onChange: (patch: Partial<TradingGuardrailsFormValue>) => void;
  /** Paused agent: the risk limits are shown but disabled. The escalation policy is not in the trading-input set and stays editable. */
  disabled?: boolean;
  defaults?: AgentRiskDefaultsView | null;
  fieldErrors?: Record<string, string>;
  onClearFieldError?: (field: string) => void;
  onBlurField?: (field: string) => void;
}

export function AgentControlsSection({
  value,
  onChange,
  tickIntervalError = null,
  tickIntervalNotice = null,
  effectiveTickIntervalMs = null,
  skipUnchangedTicks = null,
  hasTradingCapability = false,
  onSkipUnchangedChange,
  fieldErrors,
  onClearFieldError,
  onBlurField,
}: AgentControlsSectionProps) {
  const intl = useIntl();
  const tickIntervalHelpId = useId();
  const parsedTickInterval = parseTickIntervalMinutesInput(value.tickIntervalMins);
  const tickIntervalMsValue = effectiveTickIntervalMs != null
    ? String(effectiveTickIntervalMs)
    : parsedTickInterval.kind === 'valid'
      ? String(parsedTickInterval.tickIntervalMs)
      : '';
  const explicitCadence = hasExplicitTickInterval(tickIntervalMsValue || null);
  // With no tick value the cadence would come from the style/preset (a trading
  // default) and can contradict the "default for this agent's skills" hint for a
  // non-trading agent, so only estimate then when the skills are trading.
  const showCadenceEstimate = tickIntervalMsValue !== '' || hasTradingCapability;
  const cadence = showCadenceEstimate
    ? deriveExpectedCadence(
      tickIntervalMsValue || null,
      value.costPreset || null,
      value.dailySpendBudgetUsd || null,
    )
    : null;
  const estimatedDailySpend = showCadenceEstimate
    ? estimateDailySpend(
      tickIntervalMsValue || null,
      value.costPreset || null,
      value.dailySpendBudgetUsd ? Number(value.dailySpendBudgetUsd) : null,
    )
    : null;

  // D9: the effective skip-unchanged value shown by the checkbox — the override
  // when set, otherwise the skills-derived default (on for trading agents).
  const effectiveSkipUnchanged = skipUnchangedTicks ?? hasTradingCapability;

  // D9 cost hint: when skipping is off and the interval is under 60 min, every
  // tick is a full judge run. runs/day = round(1440 / intervalMins).
  const MINUTES_PER_DAY = 1440;
  const COST_HINT_INTERVAL_CEILING_MINS = 60;
  const skipUnchangedCostHintRuns = !effectiveSkipUnchanged
    && parsedTickInterval.kind === 'valid'
    && parsedTickInterval.minutes < COST_HINT_INTERVAL_CEILING_MINS
    ? Math.round(MINUTES_PER_DAY / parsedTickInterval.minutes)
    : null;

  // One helper element per state, always the field's aria-describedby target:
  // validation error > server error > notice (legacy / effective default) > generic hint.
  const tickIntervalHelpIsError = Boolean(tickIntervalError ?? fieldErrors?.tickIntervalMins);
  const tickIntervalHelp = tickIntervalError
    ?? fieldErrors?.tickIntervalMins
    ?? tickIntervalNotice
    ?? (value.tickIntervalMins.trim() === ''
      ? intl.formatMessage({ id: 'agents.controls.tickInterval.defaultHint' })
      : null);
  const sectionStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  };
  const rowStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' };
  const helperTextStyle: React.CSSProperties = { marginTop: '4px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' };
  const errorTextStyle: React.CSSProperties = { ...helperTextStyle, color: 'var(--color-danger)' };

  return (
    <div style={sectionStyle}>
      <div>
        <div style={{ fontSize: '0.875rem', fontWeight: '600', marginBottom: '4px' }}>
          {intl.formatMessage({ id: 'agents.create.controls.title' })}
        </div>
        <div style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary)', lineHeight: '1.5' }}>
          {intl.formatMessage({ id: 'agents.create.controls.description' })}
        </div>
      </div>

      <div style={rowStyle}>
        <div>
          <FieldLabel>{intl.formatMessage({ id: 'agents.controls.costPreset' })}</FieldLabel>
          <select
            style={{ ...inputStyle, cursor: 'pointer' }}
            value={value.costPreset}
            onChange={(event) => onChange({ costPreset: event.target.value as AgentCostPresetValue })}
          >
            <option value="">{intl.formatMessage({ id: 'agents.controls.costPreset.systemDefault' })}</option>
            <option value="minimal">{intl.formatMessage({ id: 'agents.controls.costPreset.minimal' })}</option>
            <option value="standard">{intl.formatMessage({ id: 'agents.controls.costPreset.standard' })}</option>
            <option value="premium">{intl.formatMessage({ id: 'agents.controls.costPreset.premium' })}</option>
            <option value="custom">{intl.formatMessage({ id: 'agents.controls.costPreset.custom' })}</option>
          </select>
          <div style={helperTextStyle}>
            {intl.formatMessage({ id: 'agents.controls.costPreset.help' })}
          </div>
        </div>
        <div>
          <FieldLabel>{intl.formatMessage({ id: 'agents.controls.dailySpendBudget' })}</FieldLabel>
          <input
            style={inputStyle}
            type="number"
            min={0.01}
            step="0.01"
            value={value.dailySpendBudgetUsd}
            onChange={(event) => onChange({ dailySpendBudgetUsd: event.target.value })}
            placeholder={intl.formatMessage({ id: 'common.optional' })}
          />
          <div style={helperTextStyle}>
            {intl.formatMessage({ id: 'agents.controls.dailySpendBudget.help' })}
          </div>
        </div>
      </div>

      <div data-field="tickIntervalMins">
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.tickInterval' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={1}
          step={1}
          aria-invalid={tickIntervalError != null || Boolean(fieldErrors?.tickIntervalMins)}
          aria-describedby={tickIntervalHelp ? tickIntervalHelpId : undefined}
          value={value.tickIntervalMins}
          onBlur={() => onBlurField?.('tickIntervalMins')}
          onChange={(event) => {
            onClearFieldError?.('tickIntervalMins');
            onChange({ tickIntervalMins: event.target.value });
          }}
          placeholder={intl.formatMessage({ id: 'agents.controls.tickInterval.placeholder' })}
        />
        {tickIntervalHelp && <div id={tickIntervalHelpId} role={tickIntervalHelpIsError ? 'alert' : undefined} style={tickIntervalHelpIsError ? errorTextStyle : helperTextStyle}>{tickIntervalHelp}</div>}
        {!tickIntervalError && cadence && (
          <div style={{ marginTop: '6px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
            {explicitCadence
              ? intl.formatMessage({ id: 'agents.controls.tickInterval.slowdownCaveat' }, { cadence })
              : intl.formatMessage({ id: 'agents.controls.tickInterval.expectedCadence' }, { cadence })}
          </div>
        )}

        {/* D9: skip-unchanged check-ins toggle. The effective value follows the
            selected skills (on for trading agents) unless the creator overrides it. */}
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', marginTop: '10px' }}>
          <input
            id="skip-unchanged-ticks"
            type="checkbox"
            checked={effectiveSkipUnchanged}
            onChange={(event) => {
              const checked = event.target.checked;
              // Reset to null when the choice matches the skills-derived default,
              // so an untouched/aligned setting is sent as "use default".
              onSkipUnchangedChange?.(checked === hasTradingCapability ? null : checked);
            }}
            style={{ marginTop: '3px' }}
          />
          <label htmlFor="skip-unchanged-ticks" style={{ fontSize: '0.8125rem', cursor: 'pointer', lineHeight: '1.4' }}>
            <span style={{ display: 'block', color: 'var(--color-text)' }}>
              {intl.formatMessage({ id: 'agents.controls.skipUnchanged.label' })}
            </span>
            <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
              {intl.formatMessage({ id: 'agents.controls.skipUnchanged.help' })}
            </span>
          </label>
        </div>
        {skipUnchangedCostHintRuns != null && (
          <div style={{ marginTop: '6px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
            {intl.formatMessage({ id: 'agents.controls.skipUnchanged.costHint' }, { runs: skipUnchangedCostHintRuns })}
          </div>
        )}
      </div>

      {estimatedDailySpend != null && (
        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
          {intl.formatMessage({ id: 'agents.controls.estimatedDailySpend' }, { amount: estimatedDailySpend.toFixed(2) })}
        </div>
      )}
    </div>
  );
}

export function TradingGuardrailsFields({ value, onChange, disabled = false, defaults = null, fieldErrors, onClearFieldError, onBlurField }: TradingGuardrailsFieldsProps) {
  const intl = useIntl();
  const helperTextStyle: React.CSSProperties = { marginTop: '4px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' };
  const errorTextStyle: React.CSSProperties = { ...helperTextStyle, color: 'var(--color-danger)' };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
      <div>
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.dailyMaxLossPct' })}</FieldLabel>
        <input
          style={inputStyle}
          value={value.dailyMaxLossPct}
          disabled={disabled}
          onChange={(event) => onChange({ dailyMaxLossPct: event.target.value })}
          placeholder={intl.formatMessage({ id: 'common.unlimited' })}
        />
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.dailyMaxLossPct.help' })}</div>
      </div>

      <div data-field="maxDrawdownPct">
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.maxDrawdownPct' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={0}
          max={100}
          step="0.01"
          value={value.maxDrawdownPct}
          disabled={disabled}
          onBlur={() => onBlurField?.('maxDrawdownPct')}
          onChange={(event) => {
            onClearFieldError?.('maxDrawdownPct');
            onChange({ maxDrawdownPct: event.target.value });
          }}
          placeholder={defaults ? String(defaults.maxDrawdownPct) : intl.formatMessage({ id: 'common.default' })}
        />
        {fieldErrors?.maxDrawdownPct && <div style={errorTextStyle}>{fieldErrors.maxDrawdownPct}</div>}
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.maxDrawdownPct.help' })}</div>
      </div>

      <div>
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.maxSlippage' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={0}
          value={value.maxSlippageBps}
          disabled={disabled}
          onChange={(event) => onChange({ maxSlippageBps: event.target.value })}
          placeholder={intl.formatMessage({ id: 'common.default' })}
        />
      </div>

      <div data-field="maxOpenPositions">
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.maxOpenPositions' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={1}
          value={value.maxOpenPositions}
          disabled={disabled}
          onBlur={() => onBlurField?.('maxOpenPositions')}
          onChange={(event) => {
            onClearFieldError?.('maxOpenPositions');
            onChange({ maxOpenPositions: event.target.value });
          }}
          placeholder={defaults ? String(defaults.maxOpenPositions) : intl.formatMessage({ id: 'common.default' })}
        />
        {fieldErrors?.maxOpenPositions && <div style={errorTextStyle}>{fieldErrors.maxOpenPositions}</div>}
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.maxOpenPositions.help' })}</div>
      </div>

      <div data-field="maxPositionSizePct">
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.maxPositionSizePct' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={0}
          max={100}
          step="0.01"
          value={value.maxPositionSizePct}
          disabled={disabled}
          onBlur={() => onBlurField?.('maxPositionSizePct')}
          onChange={(event) => {
            onClearFieldError?.('maxPositionSizePct');
            onChange({ maxPositionSizePct: event.target.value });
          }}
          placeholder={defaults ? String(defaults.maxPositionSizePct) : intl.formatMessage({ id: 'common.default' })}
        />
        {fieldErrors?.maxPositionSizePct && <div style={errorTextStyle}>{fieldErrors.maxPositionSizePct}</div>}
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.maxPositionSizePct.help' })}</div>
      </div>

      <div data-field="stopLossPct">
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.stopLossPct' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={0}
          max={100}
          step="0.01"
          value={value.stopLossPct}
          disabled={disabled}
          onBlur={() => onBlurField?.('stopLossPct')}
          onChange={(event) => {
            onClearFieldError?.('stopLossPct');
            onChange({ stopLossPct: event.target.value });
          }}
          placeholder={defaults ? String(defaults.stopLossPct) : intl.formatMessage({ id: 'common.default' })}
        />
        {fieldErrors?.stopLossPct && <div style={errorTextStyle}>{fieldErrors.stopLossPct}</div>}
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.stopLossPct.help' })}</div>
      </div>

      <div>
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.stopLossCooldown' })}</FieldLabel>
        <input
          style={inputStyle}
          type="number"
          min={0}
          step={1}
          value={value.stopLossCooldownSecs}
          disabled={disabled}
          onChange={(event) => onChange({ stopLossCooldownSecs: event.target.value })}
          placeholder={defaults ? String(Math.round(defaults.stopLossCooldownMs / 1000)) : intl.formatMessage({ id: 'common.default' })}
        />
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.stopLossCooldown.help' })}</div>
      </div>

      <div data-field="openPositionEscalationToJudgePolicy" style={{ gridColumn: '1 / -1', marginTop: '32px' }}>
        <FieldLabel>{intl.formatMessage({ id: 'agents.controls.openPositionEscalationPolicy' })}</FieldLabel>
        <select
          value={value.openPositionEscalationToJudgePolicy}
          onBlur={() => onBlurField?.('openPositionEscalationToJudgePolicy')}
          onChange={(e) => {
            onClearFieldError?.('openPositionEscalationToJudgePolicy');
            onChange({ openPositionEscalationToJudgePolicy: e.target.value as 'never' | 'uncovered_or_triggered' | 'always' });
          }}
          style={inputStyle}
        >
          <option value="never">{intl.formatMessage({ id: 'agents.controls.openPositionEscalationPolicy.never' })}</option>
          <option value="uncovered_or_triggered">{intl.formatMessage({ id: 'agents.controls.openPositionEscalationPolicy.uncovered_or_triggered' })}</option>
          <option value="always">{intl.formatMessage({ id: 'agents.controls.openPositionEscalationPolicy.always' })}</option>
        </select>
        <div style={helperTextStyle}>{intl.formatMessage({ id: 'agents.controls.openPositionEscalationPolicy.help' })}</div>
      </div>
    </div>
  );
}