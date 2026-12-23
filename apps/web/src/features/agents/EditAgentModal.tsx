import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useIntl } from 'react-intl';
import { getAllowedReasoningLevels, RUNTIME_POLICY_CEILINGS, ReasoningLevelSchema } from '@herobids/domain';
import { agents as agentsApi, capabilities as capabilitiesApi, connections as connectionsApi, skills as skillsApi, ai as aiApi, providerCatalog as providerCatalogApi, auth as authApi, type Agent } from '../../lib/api-client.js';
import { Modal, Button, FieldLabel, ErrorBanner, inputStyle } from '../../lib/ui.js';
import { formatExecutionMode, hasCapabilityFamily, listSelectableSkills, resolveSelectedSkills, resolvePromptTemplate, resolveGoalPlaceholderKey, selectedSkillsHaveCapabilityFamily } from './agent-display.js';
import { SkillPicker } from './SkillPicker.js';
import { FocusSkillSelect } from './FocusSkillSelect.js';
import { listFocusCandidates, resolveFocusSkillId, resolveFocusSkillPatch, useKnownSkills } from './focus-skill.js';
import { localizeApiError } from '../../lib/localize-api-error.js';
import { mapApiErrorToFieldErrors } from './api-field-errors.js';
import { ModelSelectionFields, resolveDefaultModelSelection } from '../settings/ModelSelectionFields.js';
import { buildUpdateAgentPayload, normalizeEscalationPolicy } from './agent-payloads.js';
import { validateCreateAgentForm, validateEditAgentConnections, type ValidationConstraints } from './form-validation.js';
import { TradingGuardrailsFields } from './AgentControlsSection.js';
import { formatCadence } from './agent-cadence.js';
import { getTickIntervalValidationMessageId, isWholeMinuteTickInterval, parseTickIntervalMinutesInput } from './tick-interval.js';
import { type CapabilityMode } from './CapabilitySelector.js';
import { type AgentStyleValue, resolveStyleDefaults, formatStyleSummary, resolveModelPricing, type RuntimePolicyOverrides } from './style-mapping.js';

const STYLE_LABEL_KEYS: Record<AgentStyleValue, string> = {
  careful: 'agents.style.careful.label',
  balanced: 'agents.style.balanced.label',
  bold: 'agents.style.bold.label',
};
import { technicalFormStateToPayload } from './technical-config-helpers.js';
import { VENUE_TYPE_MAP, buildVenueTypeMap } from './venue-mapping.js';
import { PromptInputBlock } from './PromptInputBlock.js';
import { AgentFormBody, AgentIdentityFields } from './AgentFormBody.js';
import { NotificationsBlock } from '../notifications/NotificationsBlock.js';
import { type AgentFormState, agentToFormState } from './agent-form-state.js';
import { RuntimePolicySection } from './RuntimePolicySection.js';
import { ModelOutputLimitWarning } from './ModelOutputLimitWarning.js';
import { AgentConnectionField } from './AgentConnectionField.js';
import {
  saveEditAgentOAuthDraft,
  loadEditAgentOAuthDraft,
  clearEditAgentOAuthDraft,
  applyOAuthReturnToForm,
} from './edit-agent-oauth-draft.js';

interface EditAgentModalProps {
  agentId: string;
  onClose: () => void;
  initialData: Agent;
  isAdmin?: boolean;
}

export function EditAgentModal({ agentId, onClose, initialData, isAdmin }: EditAgentModalProps) {
  const intl = useIntl();
  const qc = useQueryClient();
  const hasExplicitModelOverride = Boolean(initialData.provider || initialData.lightModel || initialData.heavyModel);
  const skillsQuery = useQuery({
    queryKey: ['skills'],
    queryFn: () => skillsApi.list({ scope: 'selectable' }),
  });
  const availableModelsQuery = useQuery({
    queryKey: ['ai', 'available-models'],
    queryFn: () => aiApi.availableModels(),
  });
  const aiSettingsQuery = useQuery({
    queryKey: ['ai', 'settings'],
    queryFn: () => aiApi.settings(),
  });
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: () => authApi.me(),
  });
  const selectableSkills = listSelectableSkills(skillsQuery.data?.skills ?? []);
  const { known: knownSkills, rememberSkills } = useKnownSkills(selectableSkills);
  const selectableSkillIds = new Set(selectableSkills.map((skill) => skill.id));
  const preservedSkillIds = (initialData.skillIds ?? []).filter((skillId) => !selectableSkillIds.has(skillId));
  const initialTickIntervalIsLegacy = initialData.tickIntervalMs != null && !isWholeMinuteTickInterval(initialData.tickIntervalMs);
  // The API refuses any PATCH carrying a trading-input key while paused (409 agent.trading_edit_while_paused).
  const tradingInputsLocked = initialData.status === 'paused';

  const policyManuallySetRef = useRef(false);
  const [form, setForm] = useState<AgentFormState>(() => agentToFormState(initialData));
  const [style, setStyle] = useState<AgentStyleValue>(
    (initialData.style as AgentStyleValue) ?? 'balanced',
  );
  const [runtimePolicyOverrides, setRuntimePolicyOverrides] = useState<RuntimePolicyOverrides | null>(
    (initialData.runtimePolicyOverrides as RuntimePolicyOverrides | null) ?? null,
  );
  const executionModeTouchedRef = useRef(false);
  const [tickIntervalTouched, setTickIntervalTouched] = useState(false);
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [modelOverrideEnabled, setModelOverrideEnabled] = useState(hasExplicitModelOverride);
  const [modelForm, setModelForm] = useState({
    provider: initialData.provider ?? '',
    lightModel: initialData.lightModel ?? '',
    heavyModel: initialData.heavyModel ?? '',
  });
  const inheritedModelSettings = aiSettingsQuery.data?.aiModelConfig ?? null;

  // OAuth return handling — restore draft after redirect back from provider.
  // Uses window.location directly (not useLocation) to avoid router context
  // dependency in static/server-side render tests.
  const handledOauthReturnRef = useRef(false);
  useEffect(() => {
    if (handledOauthReturnRef.current) return;

    const params = new URLSearchParams(window.location.search);
    if (params.get('oauthReturn') !== '1') return;

    handledOauthReturnRef.current = true;
    const restoredDraft = loadEditAgentOAuthDraft();
    const connectionId = params.get('connectionId');
    const status = params.get('status');

    const restored = applyOAuthReturnToForm(form, restoredDraft, connectionId, agentId);
    if (restored) {
      setForm(restored.form);
      setStyle(restored.style);
      setModelOverrideEnabled(restored.modelOverrideEnabled);
      setModelForm(restored.modelForm);
      setRuntimePolicyOverrides(restored.runtimePolicyOverrides);
    }

    if (status === 'ok') {
      void qc.invalidateQueries({ queryKey: ['connections'] });
      void qc.invalidateQueries({ queryKey: ['capabilities', 'trading', 'connections'] });
    }

    clearEditAgentOAuthDraft();

    // Clean up OAuth return params from URL without a full navigation
    params.delete('oauthReturn');
    params.delete('edit');
    params.delete('connectionId');
    params.delete('status');
    params.delete('error');
    const nextSearch = params.toString();
    const nextUrl = nextSearch
      ? `${window.location.pathname}?${nextSearch}`
      : window.location.pathname;
    window.history.replaceState(null, '', nextUrl);
  }, [agentId, qc]);

  // Resolve the effective reasoning levels for display in the model override section.
  // If the agent has an explicit override in runtimePolicyOverrides, use that.
  // Otherwise the runtime uses the style default (D22); saved AI settings apply only when an agent is created.
  const resolvedRuntimeOverrides = runtimePolicyOverrides ?? {};
  const styleDefaults = resolveStyleDefaults(style);
  const inheritedScoutReasoning = intl.formatMessage({ id: `aiModels.reasoning.${styleDefaults.scoutReasoning}` });
  const inheritedJudgeReasoning = intl.formatMessage({ id: `aiModels.reasoning.${styleDefaults.judgeReasoning}` });
  const effectiveScoutReasoning = (resolvedRuntimeOverrides.scoutReasoning as string | null) ?? null;
  const effectiveJudgeReasoning = (resolvedRuntimeOverrides.judgeReasoning as string | null) ?? null;

  function setScoutReasoning(value: string | null) {
    const level = ReasoningLevelSchema.safeParse(value);
    setRuntimePolicyOverrides((prev) => {
      if (!level.success) {
        // Remove from overrides (inherit from settings)
        const next = { ...(prev ?? {}) };
        delete next.scoutReasoning;
        return Object.keys(next).length > 0 ? (next as RuntimePolicyOverrides) : null;
      }
      return { ...(prev ?? {}), scoutReasoning: level.data };
    });
  }

  function setJudgeReasoning(value: string | null) {
    const level = ReasoningLevelSchema.safeParse(value);
    setRuntimePolicyOverrides((prev) => {
      if (!level.success) {
        const next = { ...(prev ?? {}) };
        delete next.judgeReasoning;
        return Object.keys(next).length > 0 ? (next as RuntimePolicyOverrides) : null;
      }
      return { ...(prev ?? {}), judgeReasoning: level.data };
    });
  }
  const tradingCapabilityQuery = useQuery({
    queryKey: ['agents', agentId, 'capability-readiness', 'trading'],
    queryFn: async () => agentsApi.capabilityReadiness(agentId, 'trading'),
  });
  const currentHasTradingCapability = tradingCapabilityQuery.data != null && tradingCapabilityQuery.data.state !== 'unconfigured';
  const riskDefaultsQuery = useQuery({
    queryKey: ['agents', 'risk-defaults'],
    queryFn: () => agentsApi.riskDefaults(),
  });
  const agentConnectionsQuery = useQuery({
    queryKey: ['agents', agentId, 'capabilities', 'trading', 'connections'],
    queryFn: () => agentsApi.tradingConnections(agentId),
  });
  const agentGenericConnectionsQuery = useQuery({
    queryKey: ['agents', agentId, 'connections'],
    queryFn: () => agentsApi.getConnections(agentId),
  });
  const allConnectionsQuery = useQuery({
    queryKey: ['connections'],
    queryFn: () => connectionsApi.list(),
  });
  const docsQuery = useQuery({
    queryKey: ['agent-documents', agentId],
    queryFn: () => agentsApi.listDocuments(agentId),
  });
  const availableConnectionsQuery = useQuery({
    queryKey: ['capabilities', 'trading', 'connections'],
    queryFn: () => capabilitiesApi.tradingConnections(),
  });
  const providerCatalogQuery = useQuery({
    queryKey: ['providerCatalog'],
    queryFn: () => providerCatalogApi.get(),
    staleTime: 60 * 60 * 1000,
  });

  const venueTypeMap = providerCatalogQuery.data?.providers
    ? buildVenueTypeMap(providerCatalogQuery.data.providers)
    : VENUE_TYPE_MAP;
  const availableConnections = (availableConnectionsQuery.data?.connections ?? []).filter(
    (connection) => connection.status === 'active',
  );
  // Generic connections (all providers including Gmail) for the picker display
  const genericConnections = (allConnectionsQuery.data?.connections ?? []).filter(
    (c) => c.status === 'active',
  );
  // Build a merged view for the connection picker
  const allPickerConnections = useMemo(() => {
    const seen = new Set<string>();
    const merged: Array<{ connectionId: string; provider: string; label: string; status: string; profile?: Record<string, unknown> | null }> = [];
    for (const c of availableConnections) {
      if (!seen.has(c.connectionId)) {
        seen.add(c.connectionId);
        merged.push({ connectionId: c.connectionId, provider: c.provider, label: c.label, status: c.connectionStatus, profile: c.profile });
      }
    }
    for (const c of genericConnections) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        merged.push({ connectionId: c.id, provider: c.provider, label: c.label, status: c.status, profile: c.profile });
      }
    }
    return merged;
  }, [availableConnections, genericConnections]);

  // Auto-select connection when skills change (6.4)
  const prevSkillIdsRef = useRef<string[]>(form.skillIds);
  useEffect(() => {
    if (!allConnectionsQuery.isSuccess && !availableConnectionsQuery.isSuccess) return;
    const prevSkillIds = prevSkillIdsRef.current;
    prevSkillIdsRef.current = form.skillIds;

    setForm((prev) => {
      // Don't override existing selections
      if ((prev.connectionIds ?? []).length > 0) return prev;

      // Phase 4 (EC-3): detect trading via the selected skills' capability family
      // (config-driven for backend-approved external skills), not hard-coded ids.
      const hasEmailSkill = selectedSkillsHaveCapabilityFamily(prev.skillIds, selectableSkills, 'email');
      const hasTradingSkill = selectedSkillsHaveCapabilityFamily(prev.skillIds, selectableSkills, 'trading');
      const newlyAddedEmail = hasEmailSkill && !selectedSkillsHaveCapabilityFamily(prevSkillIds, selectableSkills, 'email');
      const newlyAddedTrading = hasTradingSkill && !selectedSkillsHaveCapabilityFamily(prevSkillIds, selectableSkills, 'trading');

      if (newlyAddedEmail) {
        const emailConn = allPickerConnections.find((c) => c.provider === 'gmail');
        if (emailConn) {
          return { ...prev, connectionIds: [emailConn.connectionId] };
        }
      }

      if (newlyAddedTrading) {
        const tradingConns = allPickerConnections.filter((c) => venueTypeMap[c.provider] !== undefined);
        if (tradingConns.length === 1) {
          return { ...prev, connectionIds: [tradingConns[0]!.connectionId] };
        }
      }

      return prev;
    });
  }, [form.skillIds, allConnectionsQuery.isSuccess, availableConnectionsQuery.isSuccess, allPickerConnections]);

  // Initialize connectionIds from the agent's current connections (both trading + generic)
  useEffect(() => {
    const tradingReady = agentConnectionsQuery.isSuccess;
    const genericReady = agentGenericConnectionsQuery.isSuccess;
    if (!tradingReady && !genericReady) return;

    const activeIds = new Set<string>();
    // Trading connections
    for (const c of (agentConnectionsQuery.data?.connections ?? [])) {
      if (c.grantStatus === 'active') activeIds.add(c.connectionId);
    }
    // Generic connections (includes non-trading like Gmail)
    for (const c of (agentGenericConnectionsQuery.data?.connections ?? [])) {
      if (c.grantStatus === 'active' || c.status === 'active') activeIds.add(c.connectionId);
    }

    const activeIdsArr = [...activeIds];
    setForm((prev) => {
      const prevIds = prev.connectionIds ?? [];
      if (prevIds.length === activeIdsArr.length && prevIds.every((id) => activeIdsArr.includes(id))) {
        return prev;
      }
      return { ...prev, connectionIds: activeIdsArr };
    });
  }, [agentConnectionsQuery.isSuccess, agentConnectionsQuery.data?.connections, agentGenericConnectionsQuery.isSuccess, agentGenericConnectionsQuery.data?.connections]);

  const selectedSkills = resolveSelectedSkills(form.skillIds, selectableSkills);
  const initialFocusSkillId = initialData.focusSkillId ?? null;
  // A draft restored after an OAuth return may predate the focus field.
  const focusChoice = form.focusSkillId ?? null;
  const focusCandidates = listFocusCandidates(form.skillIds, knownSkills);
  const focusSkillId = resolveFocusSkillId(focusCandidates, focusChoice);
  const hasBotManagementSkill = selectedSkillsHaveCapabilityFamily(form.skillIds, selectableSkills, 'trading');
  const tickIntervalValidationMessageId = getTickIntervalValidationMessageId(form.tickIntervalMins);
  const tickIntervalError = tickIntervalValidationMessageId
    ? intl.formatMessage({ id: tickIntervalValidationMessageId })
    : null;
  // Server-resolved default, shown as helper text only (never written into the field).
  // Hidden once the skills change, since the server classifies by skills and the
  // value may no longer apply.
  const skillsUnchanged = form.skillIds.length === (initialData.skillIds ?? []).length
    && form.skillIds.every((skillId) => (initialData.skillIds ?? []).includes(skillId));
  const serverDefaultTickIntervalMs = initialData.tickIntervalSource === 'non_trading_default'
    && skillsUnchanged
    && form.tickIntervalMins.trim() === ''
    ? (initialData.effectiveTickIntervalMs ?? null)
    : null;
  const tickIntervalNotice = initialTickIntervalIsLegacy && !tickIntervalTouched && tickIntervalError == null
    ? intl.formatMessage({ id: 'agents.controls.tickInterval.legacyNotice' })
    : serverDefaultTickIntervalMs != null
      ? intl.formatMessage(
          { id: 'agents.controls.tickInterval.effectiveDefaultNotice' },
          { cadence: formatCadence(serverDefaultTickIntervalMs) },
        )
      : null;
  const effectiveTickIntervalMs = initialTickIntervalIsLegacy && !tickIntervalTouched
    ? (initialData.tickIntervalMs ?? null)
    : null; // server-resolved defaults feed the notice only, never the cadence estimate
  function resolveEditedTickIntervalMs(tickIntervalMins: string): number | null {
    if (initialTickIntervalIsLegacy && !tickIntervalTouched) {
      return initialData.tickIntervalMs ?? null;
    }

    const parsed = parseTickIntervalMinutesInput(tickIntervalMins);
    return parsed.kind === 'valid' ? parsed.tickIntervalMs : null;
  }
  const showIntelligence = form.capabilityMode === 'intelligence' || form.capabilityMode === 'hybrid';
  // Trading-family presence is derived entirely from the agent's selected skills.
  const requiresTradingSetup = hasCapabilityFamily(selectedSkills, 'trading');
  // Until the skills query resolves we fall back to the agent's persisted trading
  // readiness so we don't flicker the trading config away on open.
  const hasTradingCapability = showIntelligence && (skillsQuery.isSuccess
    ? hasCapabilityFamily(selectedSkills, 'trading')
    : currentHasTradingCapability);
  // Field-value fallback: show trading controls whenever stored values are present,
  // including agents that have trading values but no explicit trading skills.
  // Trading-family presence is derived from skills; deselecting all trading skills
  // clears the trading-session overrides, and trading controls fall away once no
  // trading values remain.
  const showTradingControls = requiresTradingSetup || hasTradingCapability
    || Boolean(form.capital.trim() || form.dailyMaxLossPct.trim() || form.maxDrawdownPct.trim() || form.maxSlippageBps.trim() || form.maxOpenPositions.trim() || form.maxPositionSizePct.trim() || form.stopLossPct.trim() || form.stopLossCooldownSecs.trim());
  const validationConstraints: ValidationConstraints = {
    maxOpenPositions: riskDefaultsQuery.data?.maxOpenPositions ?? 10,
    maxPositionSizePct: riskDefaultsQuery.data?.maxPositionSizePct ?? 100,
    stopLossPct: riskDefaultsQuery.data?.stopLossPct ?? 100,
  };
  // Locked trading inputs are disabled and omitted from the payload, so their stored values
  // must not block a save. Blanking them skips their validation.
  const riskValidationIntent = {
    maxOpenPositions: tradingInputsLocked ? '' : form.maxOpenPositions,
    maxPositionSizePct: tradingInputsLocked ? '' : form.maxPositionSizePct,
    stopLossPct: tradingInputsLocked ? '' : form.stopLossPct,
  };

  // Sync capabilityMode from technicalPreFilterEnabled toggle + trading skill presence
  useEffect(() => {
    setForm((state) => {
      const resolvedSkills = selectableSkills.filter((s) => state.skillIds.includes(s.id));
      const hasTradingSkill = hasCapabilityFamily(resolvedSkills, 'trading');
      const derived: CapabilityMode = state.technicalPreFilterEnabled && hasTradingSkill ? 'hybrid' : 'intelligence';
      if (derived !== state.capabilityMode) {
        return { ...state, capabilityMode: derived };
      }
      return state;
    });
  }, [form.skillIds, form.technicalPreFilterEnabled, selectableSkills]);

  // Pre-fill goal from promptTemplate when skills change and goal is empty
  useEffect(() => {
    if (form.goal.trim()) return;
    if (!skillsQuery.data) return;
    const template = resolvePromptTemplate(form.skillIds, skillsQuery.data.skills);
    if (template) {
      setForm((prev) => ({ ...prev, goal: template }));
    }
  }, [form.skillIds, skillsQuery.data]);

  useEffect(() => {
    if (!modelOverrideEnabled || modelForm.provider || inheritedModelSettings) {
      return;
    }
    const defaultSelection = resolveDefaultModelSelection(availableModelsQuery.data?.providers ?? [], availableModelsQuery.data?.defaults);
    if (!defaultSelection) {
      return;
    }
    setModelForm(defaultSelection);
  }, [availableModelsQuery.data?.providers, inheritedModelSettings, modelForm.provider, modelOverrideEnabled]);

  function clearFieldError(field: string) {
    setFormErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function validateFieldOnBlur(fieldName: string) {
    const result = validateCreateAgentForm({
      name: form.name,
      goal: form.goal,
      capabilityMode: form.capabilityMode,
      capital: form.capital,
      tickIntervalMins: form.tickIntervalMins,
      ...riskValidationIntent,
      // In edit mode, venue is managed via trading connection — always pass as truthy
      venue: 'connected',
      venueType: '',
      executionMode: form.executionMode,
      // Capital is optional in edit mode (blank = unlimited)
      requiresTradingSetup: false,
    }, validationConstraints);

    setFormErrors((prev) => {
      const fieldError = result.errors[fieldName];
      const hasExisting = fieldName in prev;
      if (!fieldError && !hasExisting) return prev;
      const next = { ...prev };
      if (fieldError) {
        next[fieldName] = fieldError;
      } else {
        delete next[fieldName];
      }
      return next;
    });
  }

  const mutation = useMutation({
    mutationFn: async () => {
      const skillIds = Array.from(new Set([...preservedSkillIds, ...form.skillIds.filter((skillId) => selectableSkillIds.has(skillId))]));
      const activeConnection = agentConnectionsQuery.data?.connections
        ?.find(c => c.grantStatus === 'active' && c.connectionStatus === 'active');
      const connectionVenue = activeConnection?.provider ?? '';
      const connectionVenueType = (venueTypeMap[connectionVenue] ?? '') as '' | 'orderbook' | 'swap';
      const hasStrategyPreset = form.strategyPreset && form.strategyPreset !== 'custom';
      const technicalPayload = (!hasStrategyPreset && form.technicalPreFilterEnabled)
        ? technicalFormStateToPayload(form.technicalConfig, connectionVenue || undefined, connectionVenueType || undefined)
        : null;
      const agent = await agentsApi.update(agentId, buildUpdateAgentPayload({
        name: form.name,
        prompt: form.goal,
        capabilityMode: form.capabilityMode,
        hybridMode: form.hybridMode ?? 'scanner_gated',
        technicalPreFilterEnabled: form.technicalPreFilterEnabled,
        technical: technicalPayload,
        strategyPreset: hasStrategyPreset
          ? form.strategyPreset
          : undefined,
        skillIds,
        focusSkillId: resolveFocusSkillPatch({
          initialFocusSkillId,
          choice: focusChoice,
          selectedSkillIds: form.skillIds,
          known: knownSkills,
        }),
        hasBotManagementSkill,
        executionMode: form.executionMode,
        hasTradingCapability,
        connectionIds: form.connectionIds,
        emailDelivery: form.emailDelivery,
        costPreset: form.costPreset,
        dailySpendBudgetUsd: form.dailySpendBudgetUsd,
        dailyMaxLossPct: form.dailyMaxLossPct,
        maxDrawdownPct: form.maxDrawdownPct,
        maxSlippageBps: form.maxSlippageBps,
        maxOpenPositions: form.maxOpenPositions,
        maxPositionSizePct: form.maxPositionSizePct,
        stopLossPct: form.stopLossPct,
        stopLossCooldownSecs: form.stopLossCooldownSecs,
        tickIntervalMins: form.tickIntervalMins,
        preserveOriginalTickIntervalMs: !tickIntervalTouched,
        capital: form.capital,
        tradingProfileAvailable: initialData.tradingProfileAvailable,
        tradingInputsLocked,
        openPositionEscalationToJudgePolicy: normalizeEscalationPolicy(form.openPositionEscalationToJudgePolicy),
        modelOverrideEnabled,
        modelForm,
        style,
        runtimePolicyOverrides: runtimePolicyOverrides ?? undefined,
        subscribedSources: form.subscribedSources,
        platformAssessmentEnabled: form.platformAssessmentEnabled,
        platformAssessmentReviewIntervalHours: form.platformAssessmentReviewIntervalHours,
        authorizationMode: form.authorizationMode,
        permissionLevel: form.permissionLevel,
      }));

      if (form.pendingFiles.length > 0) {
        for (const file of form.pendingFiles) {
          try {
            await agentsApi.uploadDocument(agentId, file);
          } catch (err) {
            console.warn('Document upload failed:', file.name, err);
          }
        }
      }

      return agent;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agents', agentId] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agent-documents', agentId] });
      onClose();
    },
    onError: (error) => {
      const { fieldErrors } = mapApiErrorToFieldErrors(error);
      if (Object.keys(fieldErrors).length > 0) setFormErrors((prev) => ({ ...prev, ...fieldErrors }));
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const result = validateCreateAgentForm({
      name: form.name,
      goal: form.goal,
      capabilityMode: form.capabilityMode,
      capital: form.capital,
      tickIntervalMins: form.tickIntervalMins,
      ...riskValidationIntent,
      venue: 'connected',
      venueType: '',
      executionMode: form.executionMode,
      requiresTradingSetup: false,
    }, validationConstraints);
    if (!result.valid || tickIntervalError != null) {
      setFormErrors(result.errors);
      return;
    }

    // Block save when removing the last connection from a live or venue-backed
    // (shadow) agent without explicitly switching execution mode. Skipped while
    // locked: connections and execution mode are not sent, so nothing changes.
    const hasExistingActiveConnections = (agentConnectionsQuery.data?.connections ?? [])
      .some((c) => c.grantStatus === 'active');
    const connectionError = tradingInputsLocked ? null : validateEditAgentConnections({
      storedExecutionMode: initialData.executionMode,
      formExecutionMode: form.executionMode,
      connectionIds: form.connectionIds ?? [],
      hasExistingActiveConnections,
      executionModeWasTouched: executionModeTouchedRef.current,
    });
    if (connectionError) {
      setFormErrors({ ...result.errors, connectionIds: connectionError });
      return;
    }

    mutation.mutate();
  };

  return (
    <Modal title={intl.formatMessage({ id: 'agents.edit.title' })} onClose={onClose} closeOnBackdropClick={false} maxWidth="var(--content-max-width)">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <form id="edit-agent-form" onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <AgentIdentityFields
            value={form}
            onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
            formErrors={formErrors}
            onClearFieldError={clearFieldError}
            onBlurField={validateFieldOnBlur}
          />
          <NotificationsBlock variant="page" />
          {tradingInputsLocked && (
            <div style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary)', lineHeight: '1.5' }}>
              {intl.formatMessage({ id: 'agents.edit.tradingLockedWhilePaused' })}
            </div>
          )}

          {/* Prompt + files + style — unified block */}
          <div style={{ marginBottom: '8px' }}>
          <PromptInputBlock
            dataField="goal"
            goal={form.goal}
            onGoalChange={(goal) => {
              clearFieldError('goal');
              setForm((prev) => ({ ...prev, goal }));
            }}
            onGoalBlur={() => validateFieldOnBlur('goal')}
            goalPlaceholder={intl.formatMessage({ id: resolveGoalPlaceholderKey(form.skillIds, selectableSkills) })}
            goalLabel={intl.formatMessage({ id: 'agents.edit.objective' })}
            goalError={formErrors.goal}
            pendingFiles={form.pendingFiles}
            onPendingFilesChange={(pendingFiles) => setForm((prev) => ({ ...prev, pendingFiles }))}
            existingDocs={docsQuery.data}
            onDeleteExistingDoc={async (docId) => {
              try {
                await agentsApi.deleteDocument(agentId, docId);
                await docsQuery.refetch();
              } catch (err) {
                console.warn('Document delete failed:', err);
              }
            }}
            style={style}
            styleDisabled={tradingInputsLocked}
            onStyleChange={(nextStyle) => {
              const defaults = resolveStyleDefaults(nextStyle);
              setStyle(nextStyle);
              const tradingSources = ['watch_threshold', 'discovery_delta', 'regime_change'];
              setForm((prev) => {
                const styleSources = prev.technicalPreFilterEnabled
                  ? [...tradingSources, 'scanner']
                  : tradingSources;
                return {
                  ...prev,
                  costPreset: defaults.costPreset,
                  dailySpendBudgetUsd: defaults.dailySpendBudgetUsd,
                  subscribedSources: styleSources,
                  ...(policyManuallySetRef.current
                    ? {}
                    : { openPositionEscalationToJudgePolicy: defaults.openPositionEscalationToJudgePolicy }),
                };
              });
            }}
          />

          {/* Style summary */}
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '0' }}>
            {formatStyleSummary(
              style,
              intl.formatMessage({ id: STYLE_LABEL_KEYS[style] }),
              resolveModelPricing(
                availableModelsQuery.data?.providers ?? [],
                modelOverrideEnabled ? modelForm.provider : (inheritedModelSettings?.provider ?? ''),
                modelOverrideEnabled ? modelForm.lightModel : (inheritedModelSettings?.lightModel ?? ''),
                modelOverrideEnabled ? modelForm.heavyModel : (inheritedModelSettings?.heavyModel ?? ''),
              ),
              resolveEditedTickIntervalMs(form.tickIntervalMins),
            )}
          </div>

          </div>

          {/* Skills — the agent is known by its skills. Trading-family config
               below appears only when a trading skill is selected. Clearing all
               trading skills also clears any trading-session hour overrides so
               the hour grid (0-23) becomes editable again. */}
          <div style={{ marginBottom: '20px' }}>
            <FieldLabel>{intl.formatMessage({ id: 'agents.create.skills' })}</FieldLabel>
            <SkillPicker
              initialSkills={selectableSkills}
              selectedSkillIds={form.skillIds}
              onChange={(skillIds) => {
                const stillTrading = hasCapabilityFamily(
                  selectableSkills.filter((s) => skillIds.includes(s.id)),
                  'trading',
                );
                setForm((prev) => ({ ...prev, skillIds }));
                if (!stillTrading) {
                  setRuntimePolicyOverrides((current) => {
                    if (!current?.tradingSessions) return current;
                    const { tradingSessions: _, ...rest } = current;
                    return Object.keys(rest).length > 0 ? rest : null;
                  });
                }
              }}
              onSkillsKnown={rememberSkills}
              loading={skillsQuery.isLoading}
              errorMessage={skillsQuery.error instanceof Error ? skillsQuery.error.message : null}
            />
            <FocusSkillSelect
              candidates={focusCandidates}
              value={focusSkillId}
              onChange={(nextFocusSkillId) => setForm((prev) => ({ ...prev, focusSkillId: nextFocusSkillId }))}
            />
          </div>

          <AgentFormBody
            value={form}
            onChange={(patch) => {
              const nextForm = { ...form, ...patch };
              if (patch.tickIntervalMins !== undefined) {
                setTickIntervalTouched(true);
                clearFieldError('maxHoldDurationMs');
              }
              setForm(nextForm);
            }}
            showIntelligence={showIntelligence}
            showTradingControls={showTradingControls}
            requiresTradingSetup={requiresTradingSetup}
            tradingInputsLocked={tradingInputsLocked}
            isAdmin={isAdmin ?? false}
            agentStyle={style}
            accountEmail={meQuery.data?.email ?? null}
            selectableSkills={selectableSkills}
            skillsLoading={skillsQuery.isLoading}
            skillsError={skillsQuery.error instanceof Error ? skillsQuery.error.message : null}
            formErrors={formErrors}
            onClearFieldError={clearFieldError}
            onBlurField={validateFieldOnBlur}
            validationConstraints={validationConstraints}
            tickIntervalError={tickIntervalError}
            skipUnchangedTicks={runtimePolicyOverrides?.skipUnchangedTicks ?? null}
            hasTradingCapability={requiresTradingSetup}
            onSkipUnchangedChange={(nextValue) => {
              setRuntimePolicyOverrides((prev) => {
                const next = { ...(prev ?? {}) };
                if (nextValue === null) {
                  delete next.skipUnchangedTicks;
                } else {
                  next.skipUnchangedTicks = nextValue;
                }
                return Object.keys(next).length > 0 ? (next as RuntimePolicyOverrides) : null;
              });
            }}
            tickIntervalNotice={tickIntervalNotice}
            effectiveTickIntervalMs={effectiveTickIntervalMs}
            subscribedSources={form.subscribedSources}
            onSubscribedSourcesChange={(sources) => setForm((prev) => ({ ...prev, subscribedSources: sources }))}
            computeBudgetSlot={
              <RuntimePolicySection
                style={style}
                overrides={runtimePolicyOverrides}
                onChange={(overrides) => {
                  clearFieldError('maxHoldDurationMs');
                  setRuntimePolicyOverrides(overrides);
                }}
                maxHoldDurationError={formErrors.maxHoldDurationMs ?? null}
                alwaysExpanded
                showTradingSessionPresets={showTradingControls}
              />
            }
            connectionSlot={
              <fieldset disabled={tradingInputsLocked} style={{ border: 'none', margin: 0, padding: 0, minWidth: 0, opacity: tradingInputsLocked ? 0.7 : 1 }}>
                <AgentConnectionField
                  connectionIds={form.connectionIds ?? []}
                  onChange={(ids) => setForm((prev) => ({ ...prev, connectionIds: ids }))}
                  oauthReturnTo={`/agents/${agentId}?edit=1&oauthReturn=1`}
                  onBeforeOAuthRedirect={() => {
                    const { pendingFiles: _, ...serializableForm } = form;
                    saveEditAgentOAuthDraft({
                      agentId,
                      form: serializableForm,
                      style,
                      modelOverrideEnabled,
                      modelForm,
                      runtimePolicyOverrides,
                    });
                  }}
                />
              </fieldset>
            }
            modelSlot={
              showIntelligence ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  <div>
                    <div style={{ fontSize: '0.875rem', fontWeight: '600', marginBottom: '4px' }}>
                      {intl.formatMessage({ id: 'agents.edit.models.title' })}
                    </div>
                    <div style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary)', lineHeight: '1.5' }}>
                      {modelOverrideEnabled
                        ? intl.formatMessage({ id: 'agents.edit.models.description' })
                        : intl.formatMessage({ id: 'agents.edit.models.inherited' }, {
                          provider: inheritedModelSettings?.provider ?? intl.formatMessage({ id: 'common.default' }),
                          lightModel: inheritedModelSettings?.lightModel ?? intl.formatMessage({ id: 'common.default' }),
                          heavyModel: inheritedModelSettings?.heavyModel ?? intl.formatMessage({ id: 'common.default' }),
                        })}
                    </div>
                  </div>

                  {!modelOverrideEnabled ? (
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ fontSize: '0.8125rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                        {intl.formatMessage({ id: 'agents.edit.models.inheritHelp' })}
                      </div>
                      <Button
                        variant="secondary"
                        type="button"
                        onClick={() => {
                          setModelOverrideEnabled(true);
                          if (inheritedModelSettings) {
                            setModelForm({
                              provider: inheritedModelSettings.provider ?? '',
                              lightModel: inheritedModelSettings.lightModel ?? '',
                              heavyModel: inheritedModelSettings.heavyModel ?? '',
                            });
                          }
                        }}
                      >
                        {intl.formatMessage({ id: 'agents.edit.models.override' })}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <ModelSelectionFields
                        value={modelForm}
                        providers={availableModelsQuery.data?.providers ?? []}
                        loading={availableModelsQuery.isLoading}
                        loadingLabel={intl.formatMessage({ id: 'aiModels.loading' })}
                        emptyLabel={intl.formatMessage({ id: 'aiModels.empty' })}
                        providerLabel={intl.formatMessage({ id: 'aiModels.provider.label' })}
                        providerPlaceholder={intl.formatMessage({ id: 'aiModels.provider.placeholder' })}
                        economyLabel={intl.formatMessage({ id: 'aiModels.economy.label' })}
                        economyHelp={intl.formatMessage({ id: 'aiModels.economy.help' })}
                        premiumLabel={intl.formatMessage({ id: 'aiModels.premium.label' })}
                        premiumHelp={intl.formatMessage({ id: 'aiModels.premium.help' })}
                        onChange={setModelForm}
                      />

                      {/* Reasoning level dropdowns */}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                        <div>
                          <FieldLabel>{intl.formatMessage({ id: 'agents.edit.models.reasoning.scoutLabel' })}</FieldLabel>
                          <select
                            aria-label={intl.formatMessage({ id: 'agents.edit.models.reasoning.scoutLabel' })}
                            value={effectiveScoutReasoning ?? ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              setScoutReasoning(val === '' ? null : val);
                            }}
                            style={{ ...inputStyle, cursor: 'pointer', width: '100%' }}
                          >
                            <option value="">
                              {intl.formatMessage({ id: 'agents.edit.models.reasoning.inherit' }, { value: inheritedScoutReasoning })}
                            </option>
                            {getAllowedReasoningLevels(RUNTIME_POLICY_CEILINGS.scoutReasoningMax).map((level) => (
                              <option key={level} value={level}>{intl.formatMessage({ id: `aiModels.reasoning.${level}` })}</option>
                            ))}
                          </select>
                          <div style={{ marginTop: '6px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                            {intl.formatMessage({ id: 'agents.edit.models.reasoning.scoutHelp' })}
                          </div>
                        </div>
                        <div>
                          <FieldLabel>{intl.formatMessage({ id: 'agents.edit.models.reasoning.judgeLabel' })}</FieldLabel>
                          <select
                            aria-label={intl.formatMessage({ id: 'agents.edit.models.reasoning.judgeLabel' })}
                            value={effectiveJudgeReasoning ?? ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              setJudgeReasoning(val === '' ? null : val);
                            }}
                            style={{ ...inputStyle, cursor: 'pointer', width: '100%' }}
                          >
                            <option value="">
                              {intl.formatMessage({ id: 'agents.edit.models.reasoning.inherit' }, { value: inheritedJudgeReasoning })}
                            </option>
                            <option value="none">{intl.formatMessage({ id: 'aiModels.reasoning.none' })}</option>
                            <option value="low">{intl.formatMessage({ id: 'aiModels.reasoning.low' })}</option>
                            <option value="medium">{intl.formatMessage({ id: 'aiModels.reasoning.medium' })}</option>
                            <option value="high">{intl.formatMessage({ id: 'aiModels.reasoning.high' })}</option>
                          </select>
                          <div style={{ marginTop: '6px', fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                            {intl.formatMessage({ id: 'agents.edit.models.reasoning.judgeHelp' })}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' }}>
                        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                          {intl.formatMessage({ id: 'agents.edit.models.overrideHelp' })}
                        </div>
                        <Button
                          variant="secondary"
                          type="button"
                          onClick={() => {
                            setModelOverrideEnabled(false);
                            setModelForm({ provider: '', lightModel: '', heavyModel: '' });
                          }}
                        >
                          {intl.formatMessage({ id: 'agents.edit.models.clearOverride' })}
                        </Button>
                      </div>
                    </>
                  )}

                  <ModelOutputLimitWarning
                    style={style}
                    overrides={runtimePolicyOverrides}
                    lightModel={modelOverrideEnabled
                      ? modelForm.lightModel
                      : (inheritedModelSettings?.lightModel ?? availableModelsQuery.data?.defaults?.lightModel)}
                    heavyModel={modelOverrideEnabled
                      ? modelForm.heavyModel
                      : (inheritedModelSettings?.heavyModel ?? availableModelsQuery.data?.defaults?.heavyModel)}
                  />
                </div>
              ) : null
            }
            tradingSetupSlot={
              showTradingControls ? (
                <div>
                  {(requiresTradingSetup || hasTradingCapability) && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '48px' }}>
                      <FieldLabel>{intl.formatMessage({ id: 'agents.executionMode.label' })}</FieldLabel>
                      <select style={{ ...inputStyle, cursor: 'pointer' }} disabled={tradingInputsLocked} value={form.executionMode} onChange={(e) => { executionModeTouchedRef.current = true; const executionMode = e.target.value as AgentFormState['executionMode']; setForm((prev) => ({ ...prev, executionMode })); }}>
                        <option value="">{intl.formatMessage({ id: 'agents.edit.executionModeUnset' })}</option>
                        <option value="test">{intl.formatMessage({ id: 'agents.create.executionMode.test' })}</option>
                        <option value="live">{intl.formatMessage({ id: 'agents.create.executionMode.live' })}</option>
                      </select>
                      <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                        {intl.formatMessage({ id: 'agents.edit.executionModeHelp' }, { mode: formatExecutionMode(form.executionMode, intl) })}
                      </div>
                    </div>
                  )}

                  {/* Trade Authorization */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '48px' }}>
                    <FieldLabel>{intl.formatMessage({ id: 'agents.authorizationMode.label' })}</FieldLabel>
                    <select
                      style={{ ...inputStyle, cursor: 'pointer' }}
                      value={form.authorizationMode}
                      onChange={(e) => setForm((prev) => ({ ...prev, authorizationMode: e.target.value as 'direct' | 'approval_required' }))}
                    >
                      <option value="direct">{intl.formatMessage({ id: 'agents.authorizationMode.direct' })}</option>
                      <option value="approval_required">{intl.formatMessage({ id: 'agents.authorizationMode.approvalRequired' })}</option>
                    </select>
                    <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                      {form.authorizationMode === 'direct'
                        ? intl.formatMessage({ id: 'agents.authorizationMode.directHelp' })
                        : intl.formatMessage({ id: 'agents.authorizationMode.approvalRequiredHelp' })}
                    </div>
                  </div>

                  <div style={{ fontSize: '0.875rem', fontWeight: '600', marginBottom: '12px' }}>
                    {intl.formatMessage({ id: 'agents.create.tradingControls.title' })}
                  </div>
                  <TradingGuardrailsFields
                    value={{
                      dailyMaxLossPct: form.dailyMaxLossPct,
                      maxDrawdownPct: form.maxDrawdownPct,
                      maxSlippageBps: form.maxSlippageBps,
                      maxOpenPositions: form.maxOpenPositions,
                      maxPositionSizePct: form.maxPositionSizePct,
                      stopLossPct: form.stopLossPct,
                      stopLossCooldownSecs: form.stopLossCooldownSecs,
                      openPositionEscalationToJudgePolicy: form.openPositionEscalationToJudgePolicy,
                    }}
                    disabled={tradingInputsLocked}
                    defaults={riskDefaultsQuery.data ?? null}
                    fieldErrors={formErrors}
                    onClearFieldError={clearFieldError}
                    onBlurField={validateFieldOnBlur}
                    onChange={(patch) => {
                      if ('openPositionEscalationToJudgePolicy' in patch) {
                        policyManuallySetRef.current = true;
                      }
                      setForm((prev) => ({ ...prev, ...patch }));
                    }}
                  />
                </div>
              ) : null
            }
            advancedActionsSlot={
              <>
                <Button variant="ghost" onClick={onClose} type="button">{intl.formatMessage({ id: 'common.cancel' })}</Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={mutation.isPending
                    || agentConnectionsQuery.isLoading
                    || !form.name.trim()
                    || tickIntervalError != null
                    || (modelOverrideEnabled && (!modelForm.provider || !modelForm.lightModel || !modelForm.heavyModel))}
                >
                  {mutation.isPending ? intl.formatMessage({ id: 'agents.edit.saving' }) : intl.formatMessage({ id: 'common.saveChanges' })}
                </Button>
              </>
            }
            onAdvancedToggle={setAdvancedOpen}
          />

        </form>

        {mutation.isError && !mapApiErrorToFieldErrors(mutation.error).fullyMapped && <ErrorBanner message={localizeApiError(intl, mutation.error, 'common.errorTitle')} />}

        {advancedOpen && (
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose} type="button">{intl.formatMessage({ id: 'common.cancel' })}</Button>
          <Button
            variant="primary"
            type="submit"
            form="edit-agent-form"
            disabled={mutation.isPending
              || agentConnectionsQuery.isLoading
              || !form.name.trim()
              || tickIntervalError != null
              || (modelOverrideEnabled && (!modelForm.provider || !modelForm.lightModel || !modelForm.heavyModel))}
          >
            {mutation.isPending ? intl.formatMessage({ id: 'agents.edit.saving' }) : intl.formatMessage({ id: 'common.saveChanges' })}
          </Button>
        </div>
        )}
      </div>
    </Modal>
  );
}