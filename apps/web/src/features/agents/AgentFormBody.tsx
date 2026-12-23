import { useState, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useIntl } from 'react-intl';
import { FieldLabel, inputStyle } from '../../lib/ui.js';
import { bots as botsApi, type Skill } from '../../lib/api-client.js';
import type { AgentFormState } from './agent-form-state.js';
import { selectedSkillsHaveCapabilityFamily } from './agent-display.js';
import { TechnicalConfigSection } from './TechnicalConfigSection.js';
import { StrategyPresetSelector } from '../../lib/StrategyPresetSelector.js';
import { AdvancedSettingsSection } from './AdvancedSettingsSection.js';
import { AgentControlsSection } from './AgentControlsSection.js';
import { WakeSourceSection, TRADING_WAKE_SOURCES } from './WakeSourceSection.js';
import { validateCreateAgentForm, type ValidationConstraints } from './form-validation.js';
import { presetParamsToFormState } from './technical-config-helpers.js';
import { PermissionLevelSelector } from './PermissionLevelSelector.js';

// ---------------------------------------------------------------------------
// ADVANCED_FIELD_TAB — maps validated field names to Advanced Settings tab index
// ---------------------------------------------------------------------------

/**
 * Strategy preset keys that are valid for agents.
 * DCA is intentionally excluded — it is a bot-only strategy and the API
 * rejects it for agent preset application (preset_not_supported_for_agent).
 */
const AGENT_STRATEGY_PRESET_KEYS = [
  'momentum',
  'momentum-position',
  'range',
  'swing',
  'scalper',
  'contrarian',
] as const;

// ---------------------------------------------------------------------------
// ADVANCED_FIELD_TAB — maps validated field names to Advanced Settings tab index
// ---------------------------------------------------------------------------

/**
 * Maps validated field names to the Advanced Settings tab index that contains them.
 * Update this whenever a field moves between tabs or a new validated field is added.
 *   0 = AI
 *   1 = Capabilities (per-family config, e.g. trading setup + strategy for the
 *       trading family)
 */
export const ADVANCED_FIELD_TAB: Record<string, number> = {
  // AI
  goal: 0,
  connectionIds: 0,
  tickIntervalMins: 0,
  maxHoldDurationMs: 0,
  dailySpendBudgetUsd: 0,
  permissionLevel: 0,
  // Capabilities (trading family: setup + strategy)
  authorizationMode: 1,
  executionMode: 1,
  venue: 1,
  dailyMaxLossPct: 1,
  maxSlippageBps: 1,
  maxOpenPositions: 1,
  maxPositionSizePct: 1,
  stopLossPct: 1,
  stopLossCooldownSecs: 1,
  openPositionEscalationToJudgePolicy: 1,
};

/**
 * Map an agent personality style to the strategy preset tier the backend uses.
 * Mirrors `agentStyleToPresetStyle()` in @herobids/domain — kept in sync so the
 * UI fetches the same tier the API will resolve on write.
 */
function agentStyleToPresetTier(style: string | null | undefined): 'economy' | 'standard' | 'premium' {
  switch (style) {
    case 'careful':
      return 'economy';
    case 'bold':
      return 'premium';
    default:
      return 'standard';
  }
}

// ---------------------------------------------------------------------------
// AgentFormBodyProps
// ---------------------------------------------------------------------------

export interface AgentFormBodyProps {
  // Core form state
  value: AgentFormState;
  onChange: (patch: Partial<AgentFormState>) => void;

  // Display flags (computed by caller)
  showIntelligence: boolean;
  showTradingControls: boolean;
  requiresTradingSetup: boolean;
  isAdmin: boolean;

  /** Agent personality style — drives the derived preset tier (economy/standard/premium). */
  agentStyle?: string | null;

  /** Paused agent: the trading-input set (capital, filter/strategy/technical, platform assessment) is shown but disabled. */
  tradingInputsLocked?: boolean;

  // Skills
  selectableSkills: Skill[];
  skillsLoading: boolean;
  skillsError: string | null;

  // Validation
  formErrors: Record<string, string>;
  onClearFieldError: (field: string) => void;
  onBlurField: (field: string) => void;
  validationConstraints: ValidationConstraints;

  // Tick interval
  tickIntervalError: string | null;
  tickIntervalNotice?: string | null;
  effectiveTickIntervalMs?: number | null;

  // D9: skip-unchanged check-ins
  skipUnchangedTicks?: boolean | null;
  hasTradingCapability?: boolean;
  onSkipUnchangedChange?: (value: boolean | null) => void;

  // Slots (caller injects shell-specific chrome)
  modelSlot: React.ReactNode;
  connectionSlot?: React.ReactNode;
  /** Renders connectionSlot inside the AI tab instead of above Advanced Settings. */
  connectionInAiTab?: boolean;
  /** Rendered first in the AI tab (create form: objective and skills). */
  aiLeadSlot?: React.ReactNode;
  tradingSetupSlot?: React.ReactNode;
  computeBudgetSlot?: React.ReactNode;

  /** Cancel/Review (or Save) buttons rendered at the top of Advanced Settings. */
  advancedActionsSlot?: React.ReactNode;
  /** Called when the Advanced Settings section is expanded or collapsed. */
  onAdvancedToggle?: (open: boolean) => void;

  /** Account email shown read-only next to the email delivery control. */
  accountEmail?: string | null;

  // Wake source subscriptions
  subscribedSources: string[];
  onSubscribedSourcesChange: (sources: string[]) => void;
}

// ---------------------------------------------------------------------------
// AgentFormBody
// ---------------------------------------------------------------------------

const fieldGap: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
  marginBottom: '20px',
};

const errorStyle: React.CSSProperties = {
  color: 'var(--color-danger)',
  fontSize: '0.75rem',
  marginTop: '2px',
};

export type AgentIdentityFieldsProps = Pick<AgentFormBodyProps, 'value' | 'onChange' | 'formErrors' | 'onClearFieldError' | 'onBlurField'>;

/** Agent name, rendered at the top of the create and edit forms. */
export function AgentIdentityFields(props: AgentIdentityFieldsProps) {
  const intl = useIntl();
  return (
    <>
      {/* Name + auto-hint */}
      <div data-field="name" style={fieldGap}>
        <FieldLabel>
          {intl.formatMessage({ id: 'agents.create.name' })}
        </FieldLabel>
        <input
          style={inputStyle}
          type="text"
          value={props.value.name}
          onChange={(e) => {
            props.onClearFieldError('name');
            props.onChange({ name: e.target.value });
          }}
          onBlur={() => props.onBlurField('name')}
          placeholder={intl.formatMessage({ id: 'agents.create.namePlaceholder' })}
          maxLength={100}
          required
        />
        {props.formErrors.name && (
          <div style={errorStyle}>{props.formErrors.name}</div>
        )}
      </div>
    </>
  );
}

export function AgentFormBody(props: AgentFormBodyProps) {
  const intl = useIntl();
  const [advancedExpandSeq, setAdvancedExpandSeq] = useState(0);
  const [advancedErrorTabIdx, setAdvancedErrorTabIdx] = useState(1);
  const [, setAdvancedOpen] = useState(false);

  // Phase 4 (EC-3): gate bot-management controls on the trading capability family
  // of the selected skills, not a hard-coded 'bot-management' skill id.
  const hasBotManagementSkill = selectedSkillsHaveCapabilityFamily(props.value.skillIds, props.selectableSkills, 'trading');

  // Fetch style-based strategy presets from the backend (single source of truth
  // for preset identity, labels, and descriptions). The tier is derived from the
  // agent's style so the UI previews exactly what the API will resolve on write.
  const presetTier = agentStyleToPresetTier(props.agentStyle);
  const presetsQuery = useQuery({
    queryKey: ['strategy-presets', presetTier],
    queryFn: () => botsApi.getPresets(presetTier),
    enabled: props.value.technicalPreFilterEnabled,
    staleTime: 5 * 60 * 1000,
  });

  // Filter to agent-compatible presets (excludes DCA and any future bot-only strategies)
  const agentPresets = useMemo(
    () => (presetsQuery.data?.presets ?? []).filter((p) =>
      (AGENT_STRATEGY_PRESET_KEYS as readonly string[]).includes(p.key),
    ),
    [presetsQuery.data],
  );

  // Derive a readonly TechnicalConfigFormState from the currently selected preset
  // so TechnicalConfigSection can render the preset's values in disabled mode.
  const selectedPresetFormState = useMemo(() => {
    if (!props.value.strategyPreset || props.value.strategyPreset === 'custom') return null;
    const preset = agentPresets.find((p) => p.key === props.value.strategyPreset);
    if (!preset) return null;
    return presetParamsToFormState(preset.strategy.params);
  }, [props.value.strategyPreset, agentPresets]);

  // ---- internal helpers ----

  function bumpAdvancedExpand(errorKeys: string[]) {
    const advancedKey = errorKeys.find((k) => k in ADVANCED_FIELD_TAB);
    if (advancedKey !== undefined) {
      setAdvancedErrorTabIdx(ADVANCED_FIELD_TAB[advancedKey]!);
      setAdvancedExpandSeq((s) => s + 1);
    }
  }

  // Auto-expand Advanced Settings whenever the parent pushes errors for fields
  // that live inside it (e.g. executionMode, maxOpenPositions). This covers
  // the "Review →" button path where the parent sets formErrors directly.
  useEffect(() => {
    const advancedErrorKeys = Object.keys(props.formErrors).filter((k) => k in ADVANCED_FIELD_TAB);
    if (advancedErrorKeys.length > 0) {
      bumpAdvancedExpand(advancedErrorKeys);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.formErrors]);

  function handleFieldBlur(fieldName: string) {
    // Derive venue for validation: only live mode needs a non-empty venue
    const venue =
      props.value.executionMode === 'live'
        ? 'connected'
        : '';

    const result = validateCreateAgentForm(
      {
        name: props.value.name,
        goal: props.value.goal,
        capabilityMode: props.value.capabilityMode,
        capital: props.value.capital,
        tickIntervalMins: props.value.tickIntervalMins,
        maxOpenPositions: props.value.maxOpenPositions,
        maxPositionSizePct: props.value.maxPositionSizePct,
        stopLossPct: props.value.stopLossPct,
        venue,
        venueType: '',
        executionMode: props.value.executionMode,
        requiresTradingSetup: props.requiresTradingSetup,
        hasConnection: (props.value.connectionIds ?? []).length > 0,
      },
      props.validationConstraints,
    );

    // Notify parent to update its error state
    props.onBlurField(fieldName);

    // Auto-expand advanced settings if error is in a non-default tab
    if (result.errors[fieldName] && fieldName in ADVANCED_FIELD_TAB) {
      bumpAdvancedExpand([fieldName]);
    }
  }

  // ---- styles ----

  const helperStyle: React.CSSProperties = {
    marginTop: '2px',
    fontSize: '0.75rem',
    color: 'var(--color-text-muted)',
    lineHeight: '1.5',
  };

  // ---- render ----

  return (
    <>
      {/* Capital — only when trading setup is required */}
      {props.showTradingControls && props.requiresTradingSetup && (
        <div data-field="capital" style={fieldGap}>
          <FieldLabel>
            {intl.formatMessage({ id: 'agents.controls.capital' })}
          </FieldLabel>
          <input
            style={inputStyle}
            value={props.value.capital}
            onChange={(e) => {
              props.onClearFieldError('capital');
              props.onChange({ capital: e.target.value });
            }}
            onBlur={() => handleFieldBlur('capital')}
            disabled={props.tradingInputsLocked}
            placeholder=""
          />
          {props.formErrors.capital && (
            <div style={errorStyle}>{props.formErrors.capital}</div>
          )}
          <div style={helperStyle}>
            {intl.formatMessage({ id: 'agents.controls.capital.help' })}
          </div>
        </div>
      )}

      {/* Platform link — available for all agents so non-trading skills can use generic providers like Gmail */}
      {!props.connectionInAiTab && props.connectionSlot && (
        <div style={fieldGap}>{props.connectionSlot}</div>
      )}

      {/* Actions at top of Advanced Settings.
           Always visible — when collapsed these are the only buttons; when expanded
           the bottom duplicates are also shown. */}
      {props.advancedActionsSlot && (
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', margin: '24px 0 16px' }}>
          {props.advancedActionsSlot}
        </div>
      )}

      {/* Advanced Settings (tabs) */}
      <AdvancedSettingsSection
        expandSeq={advancedExpandSeq}
        errorTabIdx={advancedErrorTabIdx}
        formErrors={props.formErrors}
        fieldTabMap={ADVANCED_FIELD_TAB}
        onToggle={(open) => {
          setAdvancedOpen(open);
          props.onAdvancedToggle?.(open);
        }}
        aiConfig={
          <div style={{ display: 'flex', flexDirection: 'column', gap: '48px' }}>
            {props.aiLeadSlot}
            {props.connectionInAiTab && props.connectionSlot}
            {props.modelSlot}
            <PermissionLevelSelector
              value={props.value.permissionLevel}
              onChange={(level) => props.onChange({ permissionLevel: level })}
            />
            <AgentControlsSection
              value={{
                costPreset: props.value.costPreset,
                dailySpendBudgetUsd: props.value.dailySpendBudgetUsd,
                tickIntervalMins: props.value.tickIntervalMins,
                dailyMaxLossPct: props.value.dailyMaxLossPct,
                maxSlippageBps: props.value.maxSlippageBps,
                maxOpenPositions: props.value.maxOpenPositions,
                maxPositionSizePct: props.value.maxPositionSizePct,
                stopLossPct: props.value.stopLossPct,
                stopLossCooldownSecs: props.value.stopLossCooldownSecs,
              }}
              onChange={(patch) => {
                // Map AgentControlsFormValue fields to AgentFormState
                const agentPatch: Partial<AgentFormState> = {};
                if ('costPreset' in patch && patch.costPreset !== undefined) agentPatch.costPreset = patch.costPreset;
                if ('dailySpendBudgetUsd' in patch && patch.dailySpendBudgetUsd !== undefined) agentPatch.dailySpendBudgetUsd = patch.dailySpendBudgetUsd;
                if ('tickIntervalMins' in patch && patch.tickIntervalMins !== undefined) agentPatch.tickIntervalMins = patch.tickIntervalMins;
                if ('dailyMaxLossPct' in patch && patch.dailyMaxLossPct !== undefined) agentPatch.dailyMaxLossPct = patch.dailyMaxLossPct;
                if ('maxSlippageBps' in patch && patch.maxSlippageBps !== undefined) agentPatch.maxSlippageBps = patch.maxSlippageBps;
                if ('maxOpenPositions' in patch && patch.maxOpenPositions !== undefined) agentPatch.maxOpenPositions = patch.maxOpenPositions;
                if ('maxPositionSizePct' in patch && patch.maxPositionSizePct !== undefined) agentPatch.maxPositionSizePct = patch.maxPositionSizePct;
                if ('stopLossPct' in patch && patch.stopLossPct !== undefined) agentPatch.stopLossPct = patch.stopLossPct;
                if ('stopLossCooldownSecs' in patch && patch.stopLossCooldownSecs !== undefined) agentPatch.stopLossCooldownSecs = patch.stopLossCooldownSecs;
                props.onChange(agentPatch);
              }}
              showBotControls={hasBotManagementSkill}
              tickIntervalError={props.tickIntervalError}
              tickIntervalNotice={props.tickIntervalNotice}
              effectiveTickIntervalMs={props.effectiveTickIntervalMs}
              skipUnchangedTicks={props.skipUnchangedTicks}
              hasTradingCapability={props.hasTradingCapability}
              onSkipUnchangedChange={props.onSkipUnchangedChange}
              fieldErrors={props.formErrors}
              onClearFieldError={props.onClearFieldError}
              onBlurField={handleFieldBlur}
            />
            {props.computeBudgetSlot}

            {/* Email delivery — tri-state override */}
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem', marginBottom: '6px' }}>
                {intl.formatMessage({ id: 'agents.create.emailDelivery' })}
              </div>
              <div style={{ fontSize: '0.6875rem', color: 'var(--color-text-muted)', marginBottom: '8px' }}>
                {props.accountEmail
                  ? `${intl.formatMessage({ id: 'agents.create.emailDelivery.help' })} — ${props.accountEmail}`
                  : intl.formatMessage({ id: 'agents.create.emailDelivery.helpNoEmail' })}
              </div>
              <select
                style={{ ...inputStyle, cursor: 'pointer' }}
                value={props.value.emailDelivery}
                onChange={(e) => props.onChange({ emailDelivery: e.target.value as 'inherit' | 'allow' | 'disable' })}
              >
                <option value="inherit">{intl.formatMessage({ id: 'agents.create.emailDelivery.inherit' })}</option>
                <option value="allow">{intl.formatMessage({ id: 'agents.create.emailDelivery.allow' })}</option>
                <option value="disable">{intl.formatMessage({ id: 'agents.create.emailDelivery.disable' })}</option>
              </select>
            </div>
          </div>
        }
        capabilities={
          (props.requiresTradingSetup || props.showTradingControls) ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '48px' }}>
              {/* Trading-family setup (execution mode, venue, guardrails). */}
              {props.tradingSetupSlot}

              {/* Trading-family strategy configuration — only for genuine
                   trading-family agents (derived from skills). */}
            {props.requiresTradingSetup && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '48px' }}>
              {/* Filter Trades — 3-way selector replacing pre-filter toggle + hybrid mode */}
              <div>
                <FieldLabel>{intl.formatMessage({ id: 'agents.technical.filterTrades.label' })}</FieldLabel>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginBottom: '12px', lineHeight: '1.4' }}>
                  Reduce cost by filtering trade options before AI agent sees them.
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {([
                    { value: 'off' as const, label: 'Off', description: 'No filtering.' },
                    { value: 'mixed' as const, label: 'Mixed', description: 'Filter, but let agent also make own trade decisions.' },
                    { value: 'scanner_gated' as const, label: 'Filter', description: 'Filter trade options before AI agent sees them.' },
                  ]).map((option) => {
                    const filterMode: 'off' | 'mixed' | 'scanner_gated' =
                      !props.value.technicalPreFilterEnabled ? 'off'
                      : props.value.hybridMode === 'mixed' ? 'mixed'
                      : 'scanner_gated';
                    const active = filterMode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        disabled={props.tradingInputsLocked}
                        onClick={() => {
                          if (option.value === 'off') {
                            props.onChange({ capabilityMode: 'intelligence', hybridMode: undefined, technicalPreFilterEnabled: false });
                            props.onSubscribedSourcesChange(props.subscribedSources.filter(s => s !== 'scanner'));
                          } else if (option.value === 'mixed') {
                            props.onChange({ capabilityMode: 'hybrid', hybridMode: 'mixed', technicalPreFilterEnabled: true });
                            if (!props.subscribedSources.includes('scanner')) {
                              props.onSubscribedSourcesChange([...props.subscribedSources, 'scanner']);
                            }
                          } else {
                            props.onChange({ capabilityMode: 'hybrid', hybridMode: 'scanner_gated', technicalPreFilterEnabled: true });
                          }
                        }}
                        style={{
                          flex: 1,
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: `1.5px solid ${active ? 'var(--color-brand)' : 'var(--color-border)'}`,
                          background: active ? 'var(--color-brand-subtle, rgba(99,102,241,0.06))' : 'var(--color-surface-1)',
                          cursor: 'pointer',
                          textAlign: 'left' as const,
                          transition: 'border-color 0.12s',
                        }}
                      >
                        <div style={{ fontSize: '0.8125rem', fontWeight: '600', color: 'var(--color-text-primary)', marginBottom: '4px' }}>
                          {option.label}
                        </div>
                        <div style={{ fontSize: '0.6875rem', color: 'var(--color-text-muted)', lineHeight: '1.4' }}>
                          {option.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Periodic Strategy Assessment — only when scanner_gated */}
              {props.value.capabilityMode === 'hybrid' && props.value.hybridMode === 'scanner_gated' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '16px' }}>
                  <FieldLabel>{intl.formatMessage({ id: 'agents.technical.platformAssessment.label' })}</FieldLabel>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.4' }}>
                    {intl.formatMessage({ id: 'agents.technical.platformAssessment.description' })}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8125rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      disabled={props.tradingInputsLocked}
                      checked={props.value.platformAssessmentEnabled}
                      onChange={(e) => {
                        props.onChange({
                          platformAssessmentEnabled: e.target.checked,
                          platformAssessmentReviewIntervalHours: e.target.checked ? '24' : '',
                        });
                      }}
                    />
                    {intl.formatMessage({ id: 'agents.technical.platformAssessment.enable' })}
                  </label>
                  {props.value.platformAssessmentEnabled && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                        Review interval
                      </label>
                      <select
                        style={{ ...inputStyle, cursor: 'pointer', maxWidth: '200px' }}
                        disabled={props.tradingInputsLocked}
                        value={props.value.platformAssessmentReviewIntervalHours}
                        onChange={(e) => props.onChange({ platformAssessmentReviewIntervalHours: e.target.value })}
                      >
                        <option value="6">6 hours</option>
                        <option value="12">12 hours</option>
                        <option value="24">24 hours</option>
                        <option value="48">48 hours</option>
                        <option value="96">96 hours</option>
                      </select>
                    </div>
                  )}
                </div>
              )}

              {/* Wake sources — hidden only when scanner_gated (scanner is the sole trading wake source) */}
              {(props.value.capabilityMode !== 'hybrid' || props.value.hybridMode !== 'scanner_gated') && (
                <WakeSourceSection
                  sources={TRADING_WAKE_SOURCES}
                  selected={props.subscribedSources}
                  onChange={(sources) => {
                  // DESIGN DECISION: Reminders are always-on for ALL agents.
                  if (sources.length > 0 && !sources.includes('reminder')) {
                    props.onSubscribedSourcesChange([...sources, 'reminder']);
                  } else {
                    props.onSubscribedSourcesChange(sources);
                  }
                }}
              />
              )}

              {/* Technical Config — hidden when filter mode is off */}
              <div style={{ display: props.value.technicalPreFilterEnabled ? 'block' : 'none' }}>
                <fieldset disabled={props.tradingInputsLocked} style={{ border: 'none', margin: 0, padding: 0, minWidth: 0, opacity: props.tradingInputsLocked ? 0.7 : 1 }}>
                  <StrategyPresetSelector
                    value={props.value.strategyPreset}
                    onChange={(key) => props.onChange({ strategyPreset: key })}
                    presets={agentPresets}
                    loading={presetsQuery.isLoading}
                  />
                </fieldset>

                {/* Readonly preset preview — shown when a named preset is selected.
                    Displays the preset's resolved strategy values in a disabled form
                    so the user can see what the preset contains before committing. */}
                {props.value.strategyPreset && props.value.strategyPreset !== 'custom' && selectedPresetFormState && (
                  <>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginBottom: '12px',
                        marginTop: '48px',
                      }}
                    >
                      <div style={{ fontSize: '0.8125rem', fontWeight: '600' }}>
                        {intl.formatMessage({ id: 'agents.technical.title' })}
                      </div>
                      <button
                        type="button"
                        disabled={props.tradingInputsLocked}
                        onClick={() => {
                          // Transition to custom mode: populate technicalConfig with
                          // the preset's values so the user starts editing from there.
                          props.onChange({
                            strategyPreset: 'custom',
                            technicalConfig: selectedPresetFormState,
                          });
                        }}
                        style={{
                          padding: '4px 10px',
                          fontSize: '0.75rem',
                          fontWeight: '500',
                          borderRadius: '6px',
                          border: '1px solid var(--color-border)',
                          background: 'var(--color-surface-1)',
                          color: 'var(--color-text-primary)',
                          cursor: 'pointer',
                        }}
                      >
                        {intl.formatMessage({ id: 'agents.technical.customize' })}
                      </button>
                    </div>
                    <TechnicalConfigSection
                      value={selectedPresetFormState}
                      onChange={() => {/* noop — disabled mode */}}
                      disabled
                    />
                  </>
                )}

                {/* Detailed technical editor — only shown in custom mode.
                    Manual edits keep the preset marked 'custom' (custom-on-divergence:
                    once the user is in the raw editor, the config is no longer preset-managed). */}
                {(!props.value.strategyPreset || props.value.strategyPreset === 'custom') && (
                  <>
                    <div
                      style={{
                        fontSize: '0.8125rem',
                        fontWeight: '600',
                        marginBottom: '12px',
                        marginTop: '48px',
                      }}
                    >
                      {intl.formatMessage({ id: 'agents.technical.title' })}
                    </div>
                    <TechnicalConfigSection
                      value={props.value.technicalConfig}
                      disabled={props.tradingInputsLocked}
                      onChange={(technicalConfig) =>
                        // Any manual edit to raw technical config marks the config as custom,
                        // ensuring we never silently submit a stale preset alongside diverged params.
                        props.onChange({ technicalConfig, strategyPreset: 'custom' })
                      }
                      showErrors={Object.keys(props.formErrors).length > 0}
                      onClearFieldError={props.onClearFieldError}
                    />
                  </>
                )}
              </div>
            </div>
            )}
            </div>
          ) : null
        }
      />

    </>
  );
}
