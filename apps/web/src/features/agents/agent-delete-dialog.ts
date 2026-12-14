import type { AgentDeleteAgentRef, AgentDeletePreview, AgentDeleteScope } from '../../lib/api-client.js';

export interface AgentDeleteDialogState {
  scope: AgentDeleteScope;
  /** The subtree and agent-only options are offered only when the agent has children. */
  showScopeOptions: boolean;
  agentCount: number;
  botCount: number;
  /** Deleted agents that are not stopped. Delete shuts them down first, so they only warn. */
  shutdownAgents: AgentDeleteAgentRef[];
  /** Kept agents that are not stopped. Delete is refused until this is empty. */
  blockingAgents: AgentDeleteAgentRef[];
  canConfirm: boolean;
}

/** Derives what the dialog shows for the chosen scope. Falls back to the preview's default scope. */
export function resolveAgentDeleteDialogState(
  preview: AgentDeletePreview,
  selectedScope: AgentDeleteScope | null,
): AgentDeleteDialogState {
  const scope = selectedScope && preview.availableScopes.includes(selectedScope)
    ? selectedScope
    : preview.defaultScope;
  const counts = preview.scopes[scope];
  // A scope without its blocker list cannot be shown to be free of kept agents that are not stopped, so it fails closed.
  const blockers = counts?.blockingAgents;
  return {
    scope,
    showScopeOptions: preview.availableScopes.length > 1,
    agentCount: counts?.agentCount ?? preview.agentCount,
    botCount: counts?.botCount ?? preview.botCount,
    shutdownAgents: counts?.shutdownAgents ?? [],
    blockingAgents: blockers ?? [],
    canConfirm: blockers !== undefined && blockers.length === 0,
  };
}
