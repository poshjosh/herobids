import type { AgentUpdateRow } from '@herobids/db';

/** The only failure whose size and limit are meaningful to the user (plan section 5.2). */
const WORKSPACE_TOO_LARGE_REASON = 'agent.update_workspace_too_large';

/**
 * What the API returns for an update. An allow-list: the row's `meta`, session ids, image refs and
 * digests are internals and never leave the API.
 */
export interface AgentUpdateDto {
  id: string;
  agentId: string;
  state: AgentUpdateRow['state'];
  /** A bounded code, never runtime error text. */
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** Set only for `agent.update_workspace_too_large`, and only when the worker recorded the number. */
  workspaceBytes?: number;
  workspaceLimitBytes?: number;
}

function readByteCount(meta: AgentUpdateRow['meta'], key: string): number | undefined {
  const value = meta?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function toAgentUpdateDto(row: AgentUpdateRow): AgentUpdateDto {
  const dto: AgentUpdateDto = {
    id: row.id,
    agentId: row.agentId,
    state: row.state,
    failureReason: row.failureReason ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
  if (row.failureReason === WORKSPACE_TOO_LARGE_REASON) {
    const workspaceBytes = readByteCount(row.meta, 'workspaceBytes');
    const workspaceLimitBytes = readByteCount(row.meta, 'workspaceLimitBytes');
    if (workspaceBytes !== undefined) dto.workspaceBytes = workspaceBytes;
    if (workspaceLimitBytes !== undefined) dto.workspaceLimitBytes = workspaceLimitBytes;
  }
  return dto;
}
