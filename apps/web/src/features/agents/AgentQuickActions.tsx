import { useState, type CSSProperties, type MouseEvent } from 'react';
import { useIntl } from 'react-intl';
import { useNavigate } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { agents as agentsApi } from '../../lib/api-client.js';
import { canPauseAgent, canStopAgent } from './agent-display.js';
import { EditIcon, PauseIcon, PlayIcon, SettingsIcon, StopIcon, UpdateIcon } from './AgentActionIcons.js';
import { AgentUpdateDialog } from './AgentUpdateDialog.js';
import { updateActionLabelId } from './agent-update.js';
import { useAgentUpdate } from './useAgentUpdate.js';

const ICON_BUTTON_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '32px',
  height: '32px',
  borderRadius: '6px',
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface-1)',
  color: 'var(--color-text-secondary)',
  cursor: 'pointer',
  flexShrink: 0,
  transition: 'background 0.15s, color 0.15s',
};

interface AgentQuickActionsProps {
  agentId: string;
  status: string;
}

/** Settings, edit, start or resume, pause, stop, and update buttons for one agent. Used on agent rows and above the agent chat. */
export function AgentQuickActions({ agentId, status }: AgentQuickActionsProps) {
  const intl = useIntl();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const invalidateAgent = () => {
    void qc.invalidateQueries({ queryKey: ['agents', agentId] });
    void qc.invalidateQueries({ queryKey: ['agents'] });
  };

  const startMutation = useMutation({
    mutationFn: () => agentsApi.start(agentId),
    onSuccess: invalidateAgent,
  });

  const pauseMutation = useMutation({
    mutationFn: () => agentsApi.pause(agentId, 'User paused from dashboard'),
    onSuccess: invalidateAgent,
  });

  const resumeMutation = useMutation({
    mutationFn: () => agentsApi.resume(agentId),
    onSuccess: invalidateAgent,
  });

  const stopMutation = useMutation({
    mutationFn: () => agentsApi.stop(agentId),
    onSuccess: invalidateAgent,
  });

  // A row reads the update status only when the user asks, so a list of agents does not make a request per row.
  const agentUpdate = useAgentUpdate(agentId, { agentStatus: status, checkOnMount: false });
  const [updateOpen, setUpdateOpen] = useState(false);

  const canStart = status === 'stopped' || status === 'crashed';
  const canPause = canPauseAgent(status);
  const canResume = status === 'paused';
  const canStop = canStopAgent(status);
  const anyActionPending = startMutation.isPending || pauseMutation.isPending || resumeMutation.isPending || stopMutation.isPending;

  // Stops the click from reaching a parent that opens the agent.
  const handleAction = (e: MouseEvent, fn: () => void) => {
    e.stopPropagation();
    fn();
  };

  const updateAction = agentUpdate.action;
  const updateLabel = updateAction === 'hidden' ? '' : intl.formatMessage({ id: updateActionLabelId(updateAction) });

  return (
    <>
      <button
        type="button"
        style={ICON_BUTTON_STYLE}
        title={intl.formatMessage({ id: 'agents.quickActions.settings' })}
        aria-label={intl.formatMessage({ id: 'agents.quickActions.settings' })}
        onClick={(e) => handleAction(e, () => navigate(`/agents/${agentId}`))}
      >
        <SettingsIcon />
      </button>
      <button
        type="button"
        style={ICON_BUTTON_STYLE}
        title={intl.formatMessage({ id: 'agents.detail.editConfig' })}
        aria-label={intl.formatMessage({ id: 'agents.detail.editConfig' })}
        disabled={anyActionPending}
        onClick={(e) => handleAction(e, () => navigate(`/agents/${agentId}?edit=1`))}
      >
        <EditIcon />
      </button>

      {(canStart || canResume) && (
        <button
          type="button"
          style={{ ...ICON_BUTTON_STYLE, color: 'var(--color-success)', borderColor: 'var(--color-success)' }}
          title={intl.formatMessage({ id: 'agents.detail.start' })}
          aria-label={intl.formatMessage({ id: 'agents.detail.start' })}
          disabled={anyActionPending}
          onClick={(e) => handleAction(e, () => (canStart ? startMutation : resumeMutation).mutate())}
        >
          <PlayIcon />
        </button>
      )}

      {canPause && (
        <button
          type="button"
          style={ICON_BUTTON_STYLE}
          title={intl.formatMessage({ id: 'agents.detail.pauseTooltip' })}
          aria-label={intl.formatMessage({ id: 'agents.detail.pause' })}
          disabled={anyActionPending}
          onClick={(e) => handleAction(e, () => pauseMutation.mutate())}
        >
          <PauseIcon />
        </button>
      )}

      {updateAction !== 'hidden' && (
        <button
          type="button"
          style={updateAction === 'update' ? { ...ICON_BUTTON_STYLE, color: 'var(--color-brand)', border: '1px solid var(--color-brand)' } : ICON_BUTTON_STYLE}
          title={updateAction === 'blocked' ? intl.formatMessage({ id: agentUpdate.blockedMessageId }) : updateLabel}
          aria-label={updateLabel}
          disabled={anyActionPending || updateAction === 'blocked'}
          onClick={(e) => handleAction(e, () => setUpdateOpen(true))}
        >
          <UpdateIcon />
        </button>
      )}

      {canStop && (
        <button
          type="button"
          style={{ ...ICON_BUTTON_STYLE, color: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}
          title={intl.formatMessage({ id: 'agents.detail.stopTooltip' })}
          aria-label={intl.formatMessage({ id: 'agents.detail.stop' })}
          disabled={anyActionPending}
          onClick={(e) => handleAction(e, () => stopMutation.mutate())}
        >
          <StopIcon />
        </button>
      )}
      {updateOpen && (
        // The dialog is portaled but React still bubbles its events to the row, which opens the agent on click.
        <span style={{ display: 'contents' }} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <AgentUpdateDialog controller={agentUpdate} onClose={() => setUpdateOpen(false)} />
        </span>
      )}
    </>
  );
}
