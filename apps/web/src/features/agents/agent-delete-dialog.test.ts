import { describe, expect, it } from 'vitest';
import type { AgentDeletePreview } from '../../lib/api-client.js';
import { resolveAgentDeleteDialogState } from './agent-delete-dialog.js';

const withChildren: AgentDeletePreview = {
  availableScopes: ['subtree', 'agent'],
  defaultScope: 'subtree',
  agentCount: 3,
  botCount: 4,
  scopes: {
    subtree: { agentCount: 3, botCount: 4, shutdownAgents: [], blockingAgents: [] },
    agent: { agentCount: 1, botCount: 1, shutdownAgents: [], blockingAgents: [] },
  },
};

const withoutChildren: AgentDeletePreview = {
  availableScopes: ['agent'],
  defaultScope: 'agent',
  agentCount: 1,
  botCount: 2,
  scopes: { agent: { agentCount: 1, botCount: 2, shutdownAgents: [], blockingAgents: [] } },
};

describe('resolveAgentDeleteDialogState', () => {
  it('defaults to deleting the agent and all its descendants when it has children', () => {
    const state = resolveAgentDeleteDialogState(withChildren, null);

    expect(state.scope).toBe('subtree');
    expect(state.showScopeOptions).toBe(true);
    expect(state.agentCount).toBe(3);
    expect(state.botCount).toBe(4);
  });

  it('shows the counts for the agent-only option when the user chooses it', () => {
    const state = resolveAgentDeleteDialogState(withChildren, 'agent');

    expect(state.scope).toBe('agent');
    expect(state.agentCount).toBe(1);
    expect(state.botCount).toBe(1);
  });

  it('hides the scope options and deletes only the agent when it has no children', () => {
    const state = resolveAgentDeleteDialogState(withoutChildren, null);

    expect(state.scope).toBe('agent');
    expect(state.showScopeOptions).toBe(false);
    expect(state.agentCount).toBe(1);
    expect(state.botCount).toBe(2);
  });

  it('ignores a selected scope the preview does not offer', () => {
    const state = resolveAgentDeleteDialogState(withoutChildren, 'subtree');

    expect(state.scope).toBe('agent');
  });

  it('allows confirmation when every agent in the subtree is stopped', () => {
    expect(resolveAgentDeleteDialogState(withChildren, null).canConfirm).toBe(true);
  });

  it('refuses confirmation when a scope has no blocker list, rather than assuming none', () => {
    const preview = {
      ...withChildren,
      scopes: { subtree: { agentCount: 3, botCount: 4, shutdownAgents: [] } },
    } as unknown as AgentDeletePreview;

    expect(resolveAgentDeleteDialogState(preview, 'subtree').canConfirm).toBe(false);
  });

  it('allows confirmation for running agents, which Delete shuts down first', () => {
    const preview: AgentDeletePreview = {
      ...withChildren,
      scopes: {
        ...withChildren.scopes,
        subtree: { agentCount: 3, botCount: 4, shutdownAgents: [{ id: 'child-1', status: 'active' }], blockingAgents: [] },
      },
    };

    const state = resolveAgentDeleteDialogState(preview, 'subtree');

    expect(state.canConfirm).toBe(true);
    expect(state.shutdownAgents).toEqual([{ id: 'child-1', status: 'active' }]);
    expect(state.blockingAgents).toEqual([]);
  });

  it('blocks the agent-only option and lists the kept child that is not stopped', () => {
    const preview: AgentDeletePreview = {
      ...withChildren,
      scopes: {
        ...withChildren.scopes,
        agent: { agentCount: 1, botCount: 1, shutdownAgents: [], blockingAgents: [{ id: 'child-1', status: 'active' }] },
      },
    };

    const state = resolveAgentDeleteDialogState(preview, 'agent');

    expect(state.canConfirm).toBe(false);
    expect(state.blockingAgents).toEqual([{ id: 'child-1', status: 'active' }]);
  });

  it('does not block the subtree option for the same running child, since it is deleted too', () => {
    const preview: AgentDeletePreview = {
      ...withChildren,
      scopes: {
        subtree: { agentCount: 3, botCount: 4, shutdownAgents: [{ id: 'child-1', status: 'paused' }], blockingAgents: [] },
        agent: { agentCount: 1, botCount: 1, shutdownAgents: [], blockingAgents: [{ id: 'child-1', status: 'paused' }] },
      },
    };

    expect(resolveAgentDeleteDialogState(preview, 'subtree').canConfirm).toBe(true);
    expect(resolveAgentDeleteDialogState(preview, 'agent').canConfirm).toBe(false);
  });

  it('lets the agent-only option shut down a running agent when its children are stopped', () => {
    const preview: AgentDeletePreview = {
      ...withChildren,
      scopes: {
        ...withChildren.scopes,
        agent: { agentCount: 1, botCount: 1, shutdownAgents: [{ id: 'agent-1', status: 'active' }], blockingAgents: [] },
      },
    };

    const state = resolveAgentDeleteDialogState(preview, 'agent');

    expect(state.canConfirm).toBe(true);
    expect(state.shutdownAgents).toEqual([{ id: 'agent-1', status: 'active' }]);
  });
});
