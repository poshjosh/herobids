import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useIntl } from 'react-intl';
import { ApiError, agents as agentsApi, skills as skillsApi, type AgentArtifact, type AgentRuntimeSession, type AgentStartupFailureReason, type AgentStartupProgressPhase, type CapabilityReadiness, type AgentActivityEntry } from '../../lib/api-client.js';
import { Card, LoadingRows, ErrorState, ErrorBanner, Button, StatusBadge, RelativeTime, KV, SectionLabel, SECTION_TITLE_STYLE, FieldLabel } from '../../lib/ui.js';
import { EditAgentModal } from './EditAgentModal.js';
import { SkillPicker } from './SkillPicker.js';
import { AgentConnectionField } from './AgentConnectionField.js';
import { useEventStream, type UserEvent } from '../../lib/useEventStream.js';
import { extractAgentObjective, formatCapabilityFamily, formatCapabilityState, formatSkillSelection, listSelectableSkills, resolveCapabilityFamilies, resolveSelectedSkills } from './agent-display.js';
import { localizeApiError } from '../../lib/localize-api-error.js';
import { AgentActivityTimeline } from './AgentActivityTimeline.js';
import { PeerThreads } from './PeerThreads.js';
import { NotificationsBlock } from '../notifications/NotificationsBlock.js';
import { AgentEvaluations } from './AgentEvaluations.js';
import { AgentDeleteDialog } from './AgentDeleteDialog.js';
import { ChildAgentAllowanceCard } from './ChildAgentAllowanceCard.js';
import { AgentUpdateDialog } from './AgentUpdateDialog.js';
import { AgentUpdateNotice } from './AgentUpdateNotice.js';
import { formatImageVersion, updateActionLabelId } from './agent-update.js';
import { useAgentUpdate } from './useAgentUpdate.js';
import { useSession } from '../../app/providers/SessionProvider.js';
import { getToken } from '../../lib/session.js';

// Typed message-id maps for the startup view. Every id is a literal, so a missing or misspelled
// key fails type-checking here instead of rendering a raw id at runtime.
const STARTUP_PROGRESS_LABEL_IDS = {
  waiting_for_capacity: 'agents.detail.startupProgress.waiting_for_capacity',
  booting: 'agents.detail.startupProgress.booting',
} as const satisfies Record<AgentStartupProgressPhase, string>;

const STARTUP_FAILURE_MESSAGE_IDS = {
  start_timeout: 'agents.detail.startupFailure.start_timeout',
  queue_deadline: 'agents.detail.startupFailure.queue_deadline',
  boot_deadline: 'agents.detail.startupFailure.boot_deadline',
  observation_failure: 'agents.detail.startupFailure.observation_failure',
} as const satisfies Record<AgentStartupFailureReason, string>;

/** Failure reason of the most recent run (runs are oldest first), or null when it did not fail during startup. */
function latestStartupFailureReason(runs: AgentRuntimeSession[] | undefined): AgentStartupFailureReason | null {
  return runs?.[runs.length - 1]?.startupFailureReason ?? null;
}


/** Agent details, configuration and runtime panels. Rendered on the agent settings page. */
export function AgentDetails({ agentId }: { agentId: string }) {
  const id = agentId;
  const intl = useIntl();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const { user } = useSession();

  const [isEditing, setIsEditing] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isUpdateDialogOpen, setIsUpdateDialogOpen] = useState(false);
  const [activePromptTab, setActivePromptTab] = useState<'judgeSystem' | 'scoutSystem' | 'userContext' | 'judgeUserContext' | 'hybridSystem'>('judgeSystem');
  const [expandedArtifactId, setExpandedArtifactId] = useState<string | null>(null);

  // Auto-open edit modal when returning from OAuth (detected via edit=1 URL param)
  const handledEditParamRef = useRef(false);

  useEffect(() => {
    if (handledEditParamRef.current) return;
    const params = new URLSearchParams(location.search);
    if (params.get('edit') === '1') {
      handledEditParamRef.current = true;
      setIsEditing(true);
    }
  }, [location.search]);

  const handleEvent = useCallback((event: UserEvent) => {
    if (event.type === 'agent.status' && event.agentId === id) {
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'capability-readiness'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'prompt'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'activity-feed'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'messages'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'artifacts'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'sessions'] });
    } else if ((event.type === 'decision.accepted' || event.type === 'decision.rejected') && event.agentId === id) {
      void qc.invalidateQueries({ queryKey: ['agents', id, 'activity-feed'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'messages'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'artifacts'] });
    }
  }, [id, qc]);
  useEventStream(handleEvent);

  const query = useQuery({
    queryKey: ['agents', id],
    queryFn: () => agentsApi.get(id!),
    enabled: !!id,
    refetchInterval: 30_000,
  });

  const shouldPollRuntimePanels = Boolean(query.data?.activeSession)
    || ['active', 'starting', 'paused', 'unhealthy'].includes(query.data?.status ?? '');
  const canViewPrompts = user?.planEntitlements?.agents.canViewOwnPrompts ?? true;

  const agent = query.data;

  // Until the agent loads, 'stopped' keeps the update status unfetched.
  const agentUpdate = useAgentUpdate(id, { agentStatus: agent?.status ?? 'stopped' });

  const skillsQuery = useQuery({
    queryKey: ['skills'],
    queryFn: () => skillsApi.list({ scope: 'selectable' }),
  });

  const selectedSkills = resolveSelectedSkills(agent?.skillIds ?? [], skillsQuery.data?.skills ?? []);

  // Capability families are derived from the agent's actual skills — not a
  // hardcoded trading check. One readiness card is rendered per family.
  const capabilityFamilies = resolveCapabilityFamilies(selectedSkills);
  const hasAnyCapability = capabilityFamilies.length > 0;

  const capabilityQuery = useQuery({
    queryKey: ['agents', id, 'capability-readiness'],
    queryFn: () => agentsApi.capabilityReadiness(id!),
    enabled: !!id && hasAnyCapability,
  });
  // Only surface readiness for families the agent actually carries, in the same
  // sorted order as the derived family list, so the UI never shows a stale family.
  const readinessByFamily = new Map((capabilityQuery.data?.capabilities ?? []).map((cap) => [cap.family, cap] as const));
  const familyCapabilities = capabilityFamilies
    .map((family) => readinessByFamily.get(family))
    .filter((cap): cap is CapabilityReadiness => cap !== undefined);

  // Inline capability setup: source the agent's current connection ids the same
  // way EditAgentModal does — union the active trading grants with the active
  // generic connections — and seed a controlled local selection from them so
  // the inline AgentConnectionField reflects what the agent currently has.
  const agentTradingConnectionsQuery = useQuery({
    queryKey: ['agents', id, 'capabilities', 'trading', 'connections'],
    queryFn: () => agentsApi.tradingConnections(id!),
    enabled: !!id,
  });
  const agentGenericConnectionsQuery = useQuery({
    queryKey: ['agents', id, 'connections'],
    queryFn: () => agentsApi.getConnections(id!),
    enabled: !!id,
  });

  const [localConnectionIds, setLocalConnectionIds] = useState<string[]>([]);
  useEffect(() => {
    if (!agentTradingConnectionsQuery.isSuccess && !agentGenericConnectionsQuery.isSuccess) return;
    const activeIds = new Set<string>();
    for (const c of agentTradingConnectionsQuery.data?.connections ?? []) {
      if (c.grantStatus === 'active') activeIds.add(c.connectionId);
    }
    for (const c of agentGenericConnectionsQuery.data?.connections ?? []) {
      if (c.grantStatus === 'active' || c.status === 'active') activeIds.add(c.connectionId);
    }
    const nextIds = [...activeIds];
    setLocalConnectionIds((prev) => {
      if (prev.length === nextIds.length && prev.every((cid) => nextIds.includes(cid))) return prev;
      return nextIds;
    });
  }, [
    agentTradingConnectionsQuery.isSuccess,
    agentTradingConnectionsQuery.data?.connections,
    agentGenericConnectionsQuery.isSuccess,
    agentGenericConnectionsQuery.data?.connections,
  ]);

  const [capabilitySaveError, setCapabilitySaveError] = useState<string | null>(null);

  const skillsMutation = useMutation({
    mutationFn: (skillIds: string[]) => agentsApi.update(id!, { skillIds }),
    onSuccess: () => {
      setCapabilitySaveError(null);
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'capability-readiness'] });
      void qc.invalidateQueries({ queryKey: ['skills'] });
    },
    onError: (error) => setCapabilitySaveError(localizeApiError(intl, error, 'common.errorTitle')),
  });

  const connectionsMutation = useMutation({
    mutationFn: (connectionIds: string[]) => agentsApi.update(id!, { connectionIds }),
    onSuccess: () => {
      setCapabilitySaveError(null);
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'capability-readiness'] });
      void qc.invalidateQueries({ queryKey: ['connections'] });
      void qc.invalidateQueries({ queryKey: ['capabilities', 'trading', 'connections'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'connections'] });
      void qc.invalidateQueries({ queryKey: ['agents', id, 'capabilities', 'trading', 'connections'] });
    },
    onError: (error) => setCapabilitySaveError(localizeApiError(intl, error, 'common.errorTitle')),
  });

  const capabilitySaving = skillsMutation.isPending || connectionsMutation.isPending;

  const startMutation = useMutation({
    mutationFn: () => agentsApi.start(id!),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
    },
  });

  const pauseMutation = useMutation({
    mutationFn: () => agentsApi.pause(id!, 'User paused from UI'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
    },
  });

  const resumeMutation = useMutation({
    mutationFn: (skipPendingEdits: boolean) => agentsApi.resume(id!, { skipPendingEdits }),
    onSuccess: (result) => {
      // Pending edits are applying through an update: follow it with the same progress the Update button shows.
      if (result.status === 'applying_edits' && result.updateId) agentUpdate.followUpdate(result.updateId);
      void qc.invalidateQueries({ queryKey: ['agents', id] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
    },
  });
  // From the 202 until the followed update is read and ends. A missing update releases it, so the button is never stuck.
  const applyingEdits = resumeMutation.data?.status === 'applying_edits'
    && (agentUpdate.isUpdateActive || (agentUpdate.update === undefined && !agentUpdate.progressNotFound));

  const handleDownloadArtifact = useCallback(async (artifactId: string, artifactType: string) => {
    const url = agentsApi.getArtifactDownloadUrl(id!, artifactId);
    try {
      const token = getToken();
      const response = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) throw new Error(`Download failed: ${response.status}`);

      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `${artifactType}-${artifactId.slice(0, 8)}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch {
      window.open(url, '_blank');
    }
  }, [id]);

  const activityFeedQuery = useQuery({
    queryKey: ['agents', id, 'activity-feed'],
    queryFn: () => agentsApi.activityFeed(id!, { limit: 30 }),
    enabled: !!id,
    refetchInterval: shouldPollRuntimePanels ? 15_000 : false,
  });

  const promptQuery = useQuery({
    queryKey: ['agents', id, 'prompt'],
    queryFn: async () => {
      try {
        return await agentsApi.prompt(id!);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'prompt_not_available') {
          return null;
        }

        throw error;
      }
    },
    enabled: !!id && canViewPrompts,
    refetchInterval: shouldPollRuntimePanels ? 15_000 : false,
  });

  const artifactsQuery = useQuery({
    queryKey: ['agents', id, 'artifacts'],
    queryFn: () => agentsApi.artifacts(id!, 10),
    enabled: !!id,
    refetchInterval: shouldPollRuntimePanels ? 15_000 : false,
  });

  const sessionsQuery = useQuery({
    queryKey: ['agents', id, 'sessions'],
    queryFn: () => agentsApi.sessions(id!),
    enabled: !!id,
    refetchInterval: shouldPollRuntimePanels ? 15_000 : false,
  });
  const startupFailureReason = latestStartupFailureReason(sessionsQuery.data);

  if (query.isLoading) return <LoadingRows count={5} />;
  if (query.isError) return <ErrorState message={localizeApiError(intl, query.error, 'common.errorTitle')} onRetry={() => void query.refetch()} />;

  if (!agent) return <ErrorState message={intl.formatMessage({ id: 'agents.detail.notFound' })} />;

  const objective = extractAgentObjective(agent.prompt);
  const operatorContextItems: string[] = [
    selectedSkills.length > 0 ? `Skills: ${formatSkillSelection(selectedSkills, intl)}` : null,
  ].filter((item): item is string => item !== null);
  const lifecycleError = startMutation.error ?? pauseMutation.error ?? resumeMutation.error;
  const childAgentLimitCeiling = user?.planEntitlements?.limits.childAgentLimitCeiling ?? 0;
  const runtimeAlert = agent.status === 'crashed'
    ? intl.formatMessage({ id: 'agents.detail.runtimeAlert.crashed' })
    : (agent.activeSession?.status === 'unhealthy' && agent.status !== 'stopped')
      ? intl.formatMessage({ id: 'agents.detail.runtimeAlert.unhealthy' })
      : null;
  return (
    <>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '20px' }}>
            {(agent.status === 'stopped' || agent.status === 'crashed' || agent.status === 'paused') && (
              <Button variant="secondary" onClick={() => setIsEditing(true)}>
                {intl.formatMessage({ id: 'agents.detail.editConfig' })}
              </Button>
            )}
            {agent.status === 'stopped' && (
              <Button variant="primary" onClick={() => startMutation.mutate()} disabled={startMutation.isPending}>
                {startMutation.isPending ? intl.formatMessage({ id: 'agents.detail.starting' }) : intl.formatMessage({ id: 'agents.detail.start' })}
              </Button>
            )}
            {agent.status === 'active' && (
              <Button variant="secondary" title={intl.formatMessage({ id: 'agents.detail.pauseTooltip' })} onClick={() => pauseMutation.mutate()} disabled={pauseMutation.isPending}>
                {intl.formatMessage({ id: 'agents.detail.pause' })}
              </Button>
            )}
            {agent.status === 'paused' && (
              <Button variant="primary" onClick={() => resumeMutation.mutate(false)} disabled={resumeMutation.isPending || applyingEdits}>
                {applyingEdits ? intl.formatMessage({ id: 'agents.detail.applyingEdits' }) : intl.formatMessage({ id: 'agents.detail.resume' })}
              </Button>
            )}
            {agent.status === 'paused' && agent.hasPendingConfigChanges && agent.pauseState?.requestedBy === 'user' && (
              <Button variant="secondary" onClick={() => resumeMutation.mutate(true)} disabled={resumeMutation.isPending || applyingEdits}>
                {intl.formatMessage({ id: 'agents.detail.resumeWithoutEdits' })}
              </Button>
            )}
            {agentUpdate.action !== 'hidden' && (
              <>
                <Button
                  variant="secondary"
                  onClick={() => setIsUpdateDialogOpen(true)}
                  disabled={agentUpdate.action === 'blocked'}
                  aria-describedby={agentUpdate.action === 'blocked' ? 'agent-update-blocked' : undefined}
                >
                  {intl.formatMessage({ id: updateActionLabelId(agentUpdate.action) })}
                </Button>
                {agentUpdate.action === 'blocked' && (
                  <span id="agent-update-blocked" style={{ alignSelf: 'center', fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                    {intl.formatMessage({ id: agentUpdate.blockedMessageId })}
                  </span>
                )}
              </>
            )}
            {(agent.status === 'stopped' || agent.status === 'crashed') && (
              <Button
                variant="danger"
                onClick={() => setIsDeleteDialogOpen(true)}
              >
                {intl.formatMessage({ id: 'common.delete' })}
              </Button>
            )}
      </div>

      <NotificationsBlock variant="page" style={{ marginBottom: '20px' }} />

      {isDeleteDialogOpen && (
        <AgentDeleteDialog
          agentId={id!}
          onClose={() => setIsDeleteDialogOpen(false)}
          onDeleted={() => navigate('/agents')}
        />
      )}

      {isUpdateDialogOpen && (
        <AgentUpdateDialog controller={agentUpdate} onClose={() => setIsUpdateDialogOpen(false)} />
      )}

      {isEditing && (
        <EditAgentModal
          agentId={id!}
          onClose={() => setIsEditing(false)}
          initialData={agent}
          isAdmin={user?.isAdmin}
        />
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {runtimeAlert && <ErrorBanner message={runtimeAlert} />}
        {lifecycleError && <ErrorBanner message={localizeApiError(intl, lifecycleError, 'common.errorTitle')} />}
        <AgentUpdateNotice controller={agentUpdate} dismissible />

        <Card>
          <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
            <KV label={intl.formatMessage({ id: 'common.status' })} value={<StatusBadge status={agent.status} />} />
            {agent.status === 'paused' && agent.hasPendingConfigChanges && (
              <span style={{ alignSelf: 'center', fontSize: '0.875rem', color: 'var(--color-text-muted)' }}>
                {intl.formatMessage({ id: 'agents.detail.pendingChanges' })}
              </span>
            )}
            {agent.activeSession?.startupProgress && (
              <KV label={intl.formatMessage({ id: 'agents.detail.startupProgress' })} value={intl.formatMessage({ id: STARTUP_PROGRESS_LABEL_IDS[agent.activeSession.startupProgress.phase] })} />
            )}
            {!agent.activeSession && startupFailureReason && (
              <KV label={intl.formatMessage({ id: 'agents.detail.startupFailure' })} value={intl.formatMessage({ id: STARTUP_FAILURE_MESSAGE_IDS[startupFailureReason] })} />
            )}
            {agentUpdate.status?.updateAllowed && (
              <KV
                label={intl.formatMessage({ id: 'agents.update.version' })}
                value={(
                  <>
                    <span style={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
                      {formatImageVersion(agentUpdate.status.currentImageRef, agentUpdate.status.currentImageDigest)
                        ?? intl.formatMessage({ id: 'agents.update.versionUnknown' })}
                    </span>
                    {agentUpdate.action === 'update' && (
                      <span style={{ marginInlineStart: '8px', fontSize: '0.75rem', color: 'var(--color-brand)' }}>
                        {intl.formatMessage({ id: 'agents.update.available' })}
                      </span>
                    )}
                  </>
                )}
              />
            )}
            <KV label={intl.formatMessage({ id: 'common.created' })} value={<RelativeTime timestamp={agent.createdAt} />} />
            <KV label={intl.formatMessage({ id: 'common.updated' })} value={<RelativeTime timestamp={agent.updatedAt} />} />
          </div>
        </Card>

        <Card>
          <details>
            <summary
              style={{
                ...SECTION_TITLE_STYLE,
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              {intl.formatMessage({ id: 'agents.detail.objective' })}
            </summary>
            <div style={{ marginTop: '12px' }}>
          <p style={{ margin: '0 0 12px', fontSize: '0.8125rem', lineHeight: '1.5' }}>{objective}</p>
          {operatorContextItems.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
              {operatorContextItems.map((item) => (
                <span
                  key={item}
                  style={{
                    padding: '3px 8px',
                    borderRadius: '20px',
                    background: 'var(--color-surface-2)',
                    fontSize: '0.75rem',
                    color: 'var(--color-text-secondary)',
                  }}
                >
                  {item}
                </span>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
            {agent.activeSession?.startedAt && (
              <KV label={intl.formatMessage({ id: 'agents.detail.activeSince' })} value={<RelativeTime timestamp={agent.activeSession.startedAt} />} />
            )}
            {sessionsQuery.isSuccess && (
              <KV label={intl.formatMessage({ id: 'agents.detail.sessionsRun' })} value={String((sessionsQuery.data as unknown[]).length)} />
            )}
          </div>
            </div>
          </details>
        </Card>

        <PeerThreads key={`peer-${id}`} agentId={id ?? ''} agentName={agent.name} />

        <section aria-label={intl.formatMessage({ id: 'agents.detail.capabilities' })}>
          <Card>
            <details>
              <summary
                style={{
                  ...SECTION_TITLE_STYLE,
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                {intl.formatMessage({ id: 'agents.detail.capabilities' })}
              </summary>
              <div style={{ marginTop: '12px' }}>
            {skillsQuery.isLoading && <LoadingRows count={2} />}
            {skillsQuery.isError && <ErrorState message={localizeApiError(intl, skillsQuery.error, 'common.errorTitle')} />}
            {!skillsQuery.isLoading && !skillsQuery.isError && capabilityQuery.isLoading && <LoadingRows count={2} />}
            {capabilityQuery.isError && <ErrorState message={localizeApiError(intl, capabilityQuery.error, 'common.errorTitle')} />}
            {!skillsQuery.isLoading && !skillsQuery.isError && !hasAnyCapability && (
              <div style={{ marginBottom: '16px' }}>
                <div style={{ fontSize: '0.875rem', fontWeight: '600', marginBottom: '4px' }}>{intl.formatMessage({ id: 'agents.detail.capabilities.emptyTitle' })}</div>
                <div style={{ color: 'var(--color-text-muted)', fontSize: '0.8125rem', lineHeight: '1.5' }}>{intl.formatMessage({ id: 'agents.detail.capabilities.emptyBody' })}</div>
              </div>
            )}
            {!skillsQuery.isLoading && !skillsQuery.isError && hasAnyCapability && familyCapabilities.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {familyCapabilities.map((capability) => (
                  <section
                    key={capability.family}
                    aria-label={intl.formatMessage({ id: 'agents.summary.capabilityReadinessAria' }, { capability: formatCapabilityFamily(capability.family, intl) })}
                    style={{ padding: '14px 16px', border: '1px solid var(--color-border)', borderRadius: '8px', background: 'var(--color-surface-1)' }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginBottom: '8px' }}>
                      <div>
                        <div style={{ fontSize: '0.875rem', fontWeight: '600' }}>{formatCapabilityFamily(capability.family, intl)}</div>
                        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{formatCapabilityState(capability.state, intl)}</div>
                        {capability.state === 'unconfigured' && capability.family === 'trading' && (
                          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary)', marginTop: '4px', lineHeight: '1.4' }}>
                            {intl.formatMessage({ id: 'agents.capabilityState.unconfigured.tradingNote' })}
                          </div>
                        )}
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => navigate(`/agents/${agent.id}/capabilities/${capability.family}`)}
                      >
                        {capability.effectiveReady
                          ? intl.formatMessage({ id: 'agents.summary.openCapability' }, { capability: formatCapabilityFamily(capability.family, intl) })
                          : intl.formatMessage({ id: 'agents.summary.configureCapability' }, { capability: formatCapabilityFamily(capability.family, intl) })}
                      </Button>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.75rem', color: 'var(--color-text-secondary)' }}>
                      <div>{intl.formatMessage({ id: 'agents.detail.connectionReadiness' })}: {formatCapabilityState(capability.connectionReadiness, intl)}</div>
                      <div>{intl.formatMessage({ id: 'agents.detail.agentEligibility' })}: {intl.formatMessage({ id: `agents.eligibility.${capability.agentEligibility}` })}</div>
                      <div>{intl.formatMessage({ id: 'agents.detail.effectiveReady' })}: {capability.effectiveReady ? intl.formatMessage({ id: 'common.yes' }) : intl.formatMessage({ id: 'common.no' })}</div>
                      <div>{intl.formatMessage({ id: 'common.connection' })}: {capability.connectionId ?? intl.formatMessage({ id: 'agents.detail.notAssigned' })}</div>
                      {capability.reasons.length > 0 && (
                        <div>{intl.formatMessage({ id: 'agents.detail.reasons' })}: {capability.reasons.join('; ')}</div>
                      )}
                    </div>
                  </section>
                ))}
              </div>
            )}
            {!skillsQuery.isLoading && !skillsQuery.isError && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', marginTop: hasAnyCapability ? '16px' : '0' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <FieldLabel>{intl.formatMessage({ id: 'agents.detail.capabilities.addSkills' })}</FieldLabel>
                  <SkillPicker
                    initialSkills={listSelectableSkills(skillsQuery.data?.skills ?? [])}
                    selectedSkillIds={agent.skillIds ?? []}
                    loading={skillsQuery.isLoading}
                    // Skill-load errors are already surfaced by the section-level
                    // ErrorState above; this block only renders when the query is
                    // not in an error state, so there is nothing to forward here.
                    errorMessage={null}
                    onChange={(skillIds) => skillsMutation.mutate(skillIds)}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <AgentConnectionField
                    connectionIds={localConnectionIds}
                    onChange={(connectionIds) => {
                      setLocalConnectionIds(connectionIds);
                      connectionsMutation.mutate(connectionIds);
                    }}
                    oauthReturnTo={`/agents/${id}?oauthReturn=1`}
                  />
                </div>
                {capabilitySaving && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                    {intl.formatMessage({ id: 'agents.detail.capabilities.saving' })}
                  </div>
                )}
                {capabilitySaveError && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-danger, #dc2626)' }}>
                    {intl.formatMessage({ id: 'agents.detail.capabilities.saveError' }, { error: capabilitySaveError })}
                  </div>
                )}
              </div>
            )}
              </div>
            </details>
          </Card>
        </section>

        {agent.activeSession && (
          <Card>
            <details>
              <summary
                style={{
                  ...SECTION_TITLE_STYLE,
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                {intl.formatMessage({ id: 'agents.detail.runtimeHealth' })}
              </summary>
              <div style={{ marginTop: '12px' }}>
                <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
                  <KV label={intl.formatMessage({ id: 'agents.detail.session' })} value={agent.activeSession.id.slice(0, 8)} />
                  <KV label={intl.formatMessage({ id: 'common.status' })} value={<StatusBadge status={agent.activeSession.status} />} />
                  <KV label={intl.formatMessage({ id: 'agents.detail.lastHeartbeat' })} value={<RelativeTime timestamp={agent.activeSession.lastHeartbeatAt} />} />
                </div>
              </div>
            </details>
          </Card>
        )}

        <ChildAgentAllowanceCard key={agent.id} agent={agent} ceiling={childAgentLimitCeiling} />

        <Card>
          <details>
            <summary
              style={{
                ...SECTION_TITLE_STYLE,
                marginBottom: '0',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              {intl.formatMessage({ id: 'agents.detail.promptSurfaces' })}
            </summary>
            <div style={{ marginTop: '12px' }}>
          {!canViewPrompts && (
            <p style={{ margin: 0, fontSize: '0.8125rem', lineHeight: '1.5', color: 'var(--color-text-muted)' }}>
              Prompt visibility is not available on your current plan.
            </p>
          )}
          {canViewPrompts && promptQuery.isLoading && <LoadingRows count={1} />}
          {canViewPrompts && promptQuery.isError && (
            <ErrorState
              message={localizeApiError(intl, promptQuery.error, 'common.errorTitle')}
              onRetry={() => void promptQuery.refetch()}
            />
          )}
          {canViewPrompts && promptQuery.isSuccess && promptQuery.data === null && (
            <p style={{ margin: 0, fontSize: '0.8125rem', lineHeight: '1.5', color: 'var(--color-text-muted)' }}>
              {intl.formatMessage({ id: 'agents.detail.promptUnavailable' })}
            </p>
          )}
          {canViewPrompts && promptQuery.isSuccess && promptQuery.data !== null && (() => {
            const data = promptQuery.data;
            const tabs: Array<{ key: typeof activePromptTab; label: string }> = [
              { key: 'judgeSystem', label: intl.formatMessage({ id: 'agents.detail.promptTab.judgeSystem' }) },
              { key: 'scoutSystem', label: intl.formatMessage({ id: 'agents.detail.promptTab.scoutSystem' }) },
              { key: 'userContext', label: intl.formatMessage({ id: 'agents.detail.promptTab.userContext' }) },
              { key: 'judgeUserContext', label: intl.formatMessage({ id: 'agents.detail.promptTab.judgeUserContext' }) },
              { key: 'hybridSystem', label: intl.formatMessage({ id: 'agents.detail.promptTab.hybridSystem' }) },
            ];
            const activeContent = data[activePromptTab];
            return (
              <div>
                <div
                  role="tablist"
                  aria-label={intl.formatMessage({ id: 'agents.detail.promptSurfaces' })}
                  style={{ display: 'flex', gap: '4px', marginBottom: '10px', flexWrap: 'wrap' }}
                >
                  {tabs.map((tab) => (
                    <button
                      key={tab.key}
                      id={`agent-prompt-tab-${tab.key}`}
                      type="button"
                      role="tab"
                      aria-selected={activePromptTab === tab.key}
                      aria-controls={`agent-prompt-panel-${tab.key}`}
                      onClick={() => setActivePromptTab(tab.key)}
                      style={{
                        padding: '4px 10px',
                        fontSize: '0.75rem',
                        borderRadius: '6px',
                        border: '1px solid var(--color-border)',
                        background: activePromptTab === tab.key ? 'var(--color-surface-3)' : 'transparent',
                        color: activePromptTab === tab.key ? 'var(--color-text-primary)' : 'var(--color-text-muted)',
                        cursor: 'pointer',
                        fontWeight: activePromptTab === tab.key ? 600 : 400,
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <div
                  id={`agent-prompt-panel-${activePromptTab}`}
                  role="tabpanel"
                  aria-labelledby={`agent-prompt-tab-${activePromptTab}`}
                >
                  {activeContent == null ? (
                    <p style={{ margin: 0, fontSize: '0.8125rem', lineHeight: '1.5', color: 'var(--color-text-muted)' }}>
                      {intl.formatMessage({ id: 'agents.detail.promptSurfaceUnavailable' })}
                    </p>
                  ) : (
                    <pre
                      style={{
                        margin: 0,
                        padding: '12px 14px',
                        background: 'var(--color-surface-2)',
                        borderRadius: '8px',
                        border: '1px solid var(--color-border)',
                        fontSize: '0.75rem',
                        lineHeight: '1.5',
                        color: 'var(--color-text-secondary)',
                        fontFamily: 'monospace',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        overflow: 'auto',
                        maxHeight: '200px',
                      }}
                    >
                      {activeContent}
                    </pre>
                  )}
                </div>
              </div>
            );
          })()}
            </div>
          </details>
        </Card>

        {/* Evaluations */}
        <AgentEvaluations agentId={id!} />

        <Card>
          <SectionLabel prominent>{intl.formatMessage({ id: 'agents.detail.artifacts' })}</SectionLabel>
          {artifactsQuery.isLoading && <LoadingRows count={3} />}
          {artifactsQuery.isSuccess && artifactsQuery.data.length === 0 && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: '0.8125rem' }}>{intl.formatMessage({ id: 'agents.detail.noArtifacts' })}</p>
          )}
          {artifactsQuery.isSuccess && artifactsQuery.data.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.8125rem' }}>
              {artifactsQuery.data.map((a: AgentArtifact) => {
                const isExpanded = expandedArtifactId === a.id;
                const hasLocation = a.location?.url || a.location?.body;
                const hasMetadata = a.metadata && Object.keys(a.metadata).length > 0;
                const hasDetail = a.summary || hasLocation || hasMetadata;

                return (
                  <div key={a.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedArtifactId(isExpanded ? null : a.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpandedArtifactId(isExpanded ? null : a.id); } }}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '6px 0',
                        borderBottom: '1px solid var(--color-border)',
                        cursor: 'pointer',
                        borderRadius: '4px',
                        transition: 'background 0.1s',
                      }}
                      onMouseEnter={(e) => { (e.currentTarget as HTMLDivElement).style.background = 'var(--color-surface-2)'; }}
                      onMouseLeave={(e) => { (e.currentTarget as HTMLDivElement).style.background = 'transparent'; }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontSize: '0.6875rem', color: 'var(--color-text-muted)', transition: 'transform 0.15s', transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)' }}>▶</span>
                        <span>
                          <span style={{ fontWeight: '500' }}>{a.artifactType}</span>
                          {' · '}
                          <span style={{ color: 'var(--color-text-muted)' }}>{a.contentType}</span>
                          {a.summary && (
                            <span style={{ marginLeft: '8px', color: 'var(--color-text-secondary)', maxWidth: '400px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block', verticalAlign: 'bottom' }}>
                              {a.summary}
                            </span>
                          )}
                        </span>
                      </span>
                      <RelativeTime timestamp={a.createdAt} />
                    </div>
                    {isExpanded && (
                      <div style={{
                        margin: '8px 0 12px 18px',
                        padding: '12px',
                        borderRadius: '6px',
                        background: 'var(--color-surface-1)',
                        border: '1px solid var(--color-border)',
                        fontSize: '0.8125rem',
                        lineHeight: '1.6',
                      }}>
                        {a.summary && (
                          <div style={{ marginBottom: hasLocation || hasMetadata ? '10px' : '0' }}>
                            <div style={{ fontSize: '0.6875rem', fontWeight: '600', color: 'var(--color-text-muted)', marginBottom: '4px' }}>
                              {intl.formatMessage({ id: 'agents.detail.artifactSummary', defaultMessage: 'Summary' })}
                            </div>
                            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--color-text-primary)' }}>{a.summary}</div>
                          </div>
                        )}
                        {hasLocation && (
                          <div style={{ marginBottom: hasMetadata ? '10px' : '0' }}>
                            <div style={{ fontSize: '0.6875rem', fontWeight: '600', color: 'var(--color-text-muted)', marginBottom: '4px' }}>
                              {intl.formatMessage({ id: 'agents.detail.artifactContent', defaultMessage: 'Content' })}
                            </div>
                            {a.location!.url ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <a
                                  href={a.location!.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  style={{ color: 'var(--color-accent)', textDecoration: 'underline', wordBreak: 'break-all', flex: '1 1 auto' }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {a.location!.url}
                                </a>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={(e) => { e.stopPropagation(); void handleDownloadArtifact(a.id, a.artifactType); }}
                                >
                                  {intl.formatMessage({ id: 'common.download', defaultMessage: 'Download' })}
                                </Button>
                              </div>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={(e) => { e.stopPropagation(); void handleDownloadArtifact(a.id, a.artifactType); }}
                              >
                                {intl.formatMessage({ id: 'common.download', defaultMessage: 'Download' })}
                              </Button>
                            )}
                          </div>
                        )}
                        {hasMetadata && (
                          <div>
                            <div style={{ fontSize: '0.6875rem', fontWeight: '600', color: 'var(--color-text-muted)', marginBottom: '4px' }}>
                              {intl.formatMessage({ id: 'agents.detail.artifactMetadata', defaultMessage: 'Metadata' })}
                            </div>
                            <pre style={{
                              margin: 0,
                              padding: '8px',
                              borderRadius: '4px',
                              background: 'var(--color-surface-2)',
                              fontSize: '0.75rem',
                              fontFamily: 'monospace',
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                              maxHeight: '200px',
                              overflow: 'auto',
                              color: 'var(--color-text-secondary)',
                            }}>
                              {JSON.stringify(a.metadata, null, 2)}
                            </pre>
                          </div>
                        )}
                        {!hasDetail && (
                          <div style={{ color: 'var(--color-text-muted)' }}>
                            {intl.formatMessage({ id: 'agents.detail.artifactNoDetail', defaultMessage: 'No additional details available.' })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card>
          <details>
            <summary
              style={{
                ...SECTION_TITLE_STYLE,
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              {intl.formatMessage({ id: 'agents.detail.activityTimeline', defaultMessage: 'Activity Timeline' })}
            </summary>
            <div style={{ marginTop: '12px' }}>
              {activityFeedQuery.isError
                ? (
                  <ErrorState
                    message={localizeApiError(intl, activityFeedQuery.error, 'common.errorTitle')}
                    onRetry={() => void activityFeedQuery.refetch()}
                  />
                )
                : (
                  <AgentActivityTimeline
                    entries={(activityFeedQuery.data?.entries ?? []) as AgentActivityEntry[]}
                    isLoading={activityFeedQuery.isLoading}
                    isEmpty={activityFeedQuery.isSuccess && (activityFeedQuery.data?.entries.length ?? 0) === 0}
                  />
                )}
            </div>
          </details>
        </Card>
      </div>
    </>
  );
}