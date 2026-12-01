// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentUpdateRecord, AgentUpdateState, AgentUpdateStatus } from '../../lib/api-client.js';
import {
  RESTORED_FAILURE_MAX_AGE_MS,
  UPDATE_POLL_CEILING_MS,
  UPDATE_POLL_FAST_INTERVAL_MS,
  UPDATE_POLL_FAST_WINDOW_MS,
  UPDATE_POLL_MEDIUM_INTERVAL_MS,
  UPDATE_POLL_MEDIUM_WINDOW_MS,
  UPDATE_POLL_SLOW_INTERVAL_MS,
} from './agent-update.js';

const UPDATE_POLL_INTERVAL_MS = UPDATE_POLL_FAST_INTERVAL_MS;
import { useAgentUpdate } from './useAgentUpdate.js';

const api = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  startUpdate: vi.fn(),
  getUpdate: vi.fn(),
}));

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  return { ...actual, agents: { ...actual.agents, ...api } };
});

const { ApiError } = await import('../../lib/api-client.js');

const AGENT_ID = 'agent-1';

function updateStatus(overrides: Partial<AgentUpdateStatus> = {}): AgentUpdateStatus {
  return {
    currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-old',
    currentImageDigest: null,
    latestImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
    latestImageDigest: null,
    updateAvailable: true,
    updateAllowed: true,
    updateBlockedReason: null,
    update: null,
    ...overrides,
  };
}

function record(state: AgentUpdateState, failureReason: string | null = null, id = 'update-1'): AgentUpdateRecord {
  const now = new Date().toISOString();
  return { id, agentId: AGENT_ID, state, failureReason, createdAt: now, updatedAt: now, finishedAt: null };
}

/** A finished update that ended `msAgo` before the (fake) current time. */
function endedRecord(state: AgentUpdateState, failureReason: string | null, msAgo: number, id = 'update-1'): AgentUpdateRecord {
  const endedAt = new Date(Date.now() - msAgo).toISOString();
  return { ...record(state, failureReason, id), updatedAt: endedAt, finishedAt: endedAt };
}

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

/** Lets pending promises and react-query timers settle, advancing fake time by `ms`. */
async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderUpdate(options: { agentStatus?: string; checkOnMount?: boolean } = {}) {
  return renderHook(
    () => useAgentUpdate(AGENT_ID, { agentStatus: options.agentStatus ?? 'active', checkOnMount: options.checkOnMount }),
    { wrapper },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T12:00:00.000Z'));
  window.sessionStorage.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.updateStatus.mockReset().mockResolvedValue(updateStatus());
  api.startUpdate.mockReset().mockResolvedValue({ update: record('requested') });
  api.getUpdate.mockReset().mockResolvedValue({ update: record('requested') });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.useRealTimers();
});

describe('useAgentUpdate status', () => {
  it('offers the update when a newer version exists', async () => {
    const { result } = renderUpdate();
    await settle();

    expect(api.updateStatus).toHaveBeenCalledWith(AGENT_ID);
    expect(result.current.status?.updateAvailable).toBe(true);
    expect(result.current.action).toBe('update');
  });

  it('asks to check, not to update, when the agent is up to date', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAvailable: false }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.action).toBe('check');
  });

  it('offers the update when the agent version is unknown', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ currentImageRef: null, updateAvailable: null }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.status?.currentImageRef).toBeNull();
    expect(result.current.action).toBe('update');
  });

  it.each(['stopped', 'crashed'])('shows no update action for a %s agent and never reads its status', async (agentStatus) => {
    const { result } = renderUpdate({ agentStatus });
    await settle();

    expect(api.updateStatus).not.toHaveBeenCalled();
    expect(result.current.action).toBe('hidden');
    expect(result.current.status).toBeUndefined();
  });

  it('blocks the action when the server says the agent is not running', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.action).toBe('blocked');
  });

  it('reads the status only when asked, for a row that does not check on mount', async () => {
    const { result } = renderUpdate({ checkOnMount: false });
    await settle();
    expect(api.updateStatus).not.toHaveBeenCalled();
    expect(result.current.action).toBe('check');

    let checked: AgentUpdateStatus | undefined;
    await act(async () => { checked = await result.current.checkForUpdates(); });
    await settle();

    expect(api.updateStatus).toHaveBeenCalledTimes(1);
    expect(checked?.updateAvailable).toBe(true);
    expect(result.current.action).toBe('update');
  });

  it('checks again when asked, so a newer version shows without a reload', async () => {
    api.updateStatus.mockResolvedValueOnce(updateStatus({ updateAvailable: false }));
    const { result } = renderUpdate();
    await settle();
    expect(result.current.action).toBe('check');

    api.updateStatus.mockResolvedValueOnce(updateStatus({ updateAvailable: true }));
    await act(async () => { await result.current.checkForUpdates(); });
    await settle();

    expect(api.updateStatus).toHaveBeenCalledTimes(2);
    expect(result.current.action).toBe('update');
  });

  it('exposes a failed check', async () => {
    api.updateStatus.mockRejectedValue(new ApiError(500, 'internal_error', 'boom'));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.checkError).toBeInstanceOf(ApiError);
    expect(result.current.status).toBeUndefined();
  });
});

describe('useAgentUpdate start', () => {
  it('posts once when start is requested twice in a row', async () => {
    const { result } = renderUpdate();
    await settle();

    act(() => {
      result.current.startUpdate();
      result.current.startUpdate();
    });
    await settle();

    expect(api.startUpdate).toHaveBeenCalledTimes(1);
    expect(result.current.update?.id).toBe('update-1');
  });

  it('follows the update the server returns when one is already running', async () => {
    api.startUpdate.mockResolvedValue({ update: record('transferring', null, 'update-9') });
    api.getUpdate.mockResolvedValue({ update: record('transferring', null, 'update-9') });
    const { result } = renderUpdate();
    await settle();

    act(() => result.current.startUpdate());
    await settle();

    expect(result.current.update).toMatchObject({ id: 'update-9', state: 'transferring' });
    expect(api.getUpdate).toHaveBeenCalledWith(AGENT_ID, 'update-9');
    expect(result.current.action).toBe('in_progress');
  });

  it('does not post again while an update is active', async () => {
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();
    expect(result.current.isUpdateActive).toBe(true);

    act(() => result.current.startUpdate());
    await settle();

    expect(api.startUpdate).toHaveBeenCalledTimes(1);
  });

  it('exposes a refused start with its error code', async () => {
    api.startUpdate.mockRejectedValue(new ApiError(409, 'agent.update_not_running', 'refused'));
    const { result } = renderUpdate();
    await settle();

    act(() => result.current.startUpdate());
    await settle();

    expect(result.current.startError).toMatchObject({ code: 'agent.update_not_running' });
    expect(result.current.update).toBeUndefined();
    expect(result.current.isUpdateActive).toBe(false);
  });

  it('allows another start after a refusal', async () => {
    api.startUpdate.mockRejectedValueOnce(new ApiError(409, 'agent.update_not_running', 'refused'));
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();

    act(() => result.current.startUpdate());
    await settle();

    expect(api.startUpdate).toHaveBeenCalledTimes(2);
    expect(result.current.update?.id).toBe('update-1');
  });

  it('starts a fresh update after reset', async () => {
    api.startUpdate.mockResolvedValueOnce({ update: record('failed', 'agent.update_agent_busy') });
    // The end-of-update refresh invalidates the update query too, so every read answers with the failed record.
    api.getUpdate.mockResolvedValue({ update: record('failed', 'agent.update_agent_busy') });
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();
    expect(result.current.update?.state).toBe('failed');

    act(() => result.current.reset());
    await settle();
    expect(result.current.update).toBeUndefined();

    api.startUpdate.mockResolvedValueOnce({ update: record('requested', null, 'update-2') });
    api.getUpdate.mockResolvedValue({ update: record('requested', null, 'update-2') });
    act(() => result.current.startUpdate());
    await settle();

    expect(result.current.update?.id).toBe('update-2');
  });
});

describe('useAgentUpdate polling', () => {
  it('does not poll when no update is active', async () => {
    renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 5);

    expect(api.getUpdate).not.toHaveBeenCalled();
  });

  it('follows the stages of an update and stops at the terminal state', async () => {
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring') })
      .mockResolvedValueOnce({ update: record('verifying') })
      .mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();

    await settle(UPDATE_POLL_INTERVAL_MS * 3);
    expect(result.current.update?.state).toBe('done');
    expect(result.current.isUpdateActive).toBe(false);

    const callsAtEnd = api.getUpdate.mock.calls.length;
    await settle(UPDATE_POLL_INTERVAL_MS * 10);
    expect(api.getUpdate.mock.calls.length).toBe(callsAtEnd);
  });

  it.each(['failed', 'cancelled', 'update_failed'] as const)('stops polling at the %s state', async (terminal) => {
    api.getUpdate.mockResolvedValue({ update: record(terminal, 'agent.update_agent_busy') });
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS);
    expect(result.current.update?.state).toBe(terminal);

    const callsAtEnd = api.getUpdate.mock.calls.length;
    await settle(UPDATE_POLL_INTERVAL_MS * 10);
    expect(api.getUpdate.mock.calls.length).toBe(callsAtEnd);
  });

  it('keeps the last stage and tries again when a poll fails', async () => {
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring') })
      .mockRejectedValueOnce(new ApiError(0, 'network_unavailable', 'Network unavailable'))
      .mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();

    await settle(UPDATE_POLL_INTERVAL_MS * 4);

    expect(result.current.update?.state).toBe('done');
  });

  it('stops polling when the update cannot be found', async () => {
    api.getUpdate.mockRejectedValue(new ApiError(404, 'not_found', 'not found'));
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS);

    const callsAfterNotFound = api.getUpdate.mock.calls.length;
    await settle(UPDATE_POLL_INTERVAL_MS * 10);

    expect(api.getUpdate.mock.calls.length).toBe(callsAfterNotFound);
  });

  it('stops polling when the page unmounts', async () => {
    const { result, unmount } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS);
    expect(api.getUpdate).toHaveBeenCalled();

    unmount();
    const callsAtUnmount = api.getUpdate.mock.calls.length;
    await settle(UPDATE_POLL_INTERVAL_MS * 10);

    expect(api.getUpdate.mock.calls.length).toBe(callsAtUnmount);
  });

  it('refreshes the agent once when the update ends', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    const agentRefreshes = invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(['agents']));
    expect(agentRefreshes).toHaveLength(1);
  });
});

describe('useAgentUpdate after a reload', () => {
  it('follows an update the status reports as in flight, so a reload mid-update shows its progress', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: record('transferring', null, 'update-7') }));
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring', null, 'update-7') })
      .mockResolvedValue({ update: record('verifying', null, 'update-7') });
    const { result } = renderUpdate();
    await settle(50);

    expect(api.getUpdate).toHaveBeenCalledWith(AGENT_ID, 'update-7');
    expect(result.current.update).toMatchObject({ id: 'update-7', state: 'transferring' });
    expect(result.current.isUpdateActive).toBe(true);
    expect(result.current.action).toBe('in_progress');

    await settle(UPDATE_POLL_INTERVAL_MS);
    expect(result.current.update?.state).toBe('verifying');
    expect(api.startUpdate).not.toHaveBeenCalled();
  });

  it('follows an update that holds the agent paused, so a reload mid-update still shows its progress', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({
      updateAllowed: false,
      updateBlockedReason: 'agent.update_not_running',
      update: record('transferring', null, 'update-7'),
    }));
    api.getUpdate.mockResolvedValue({ update: record('transferring', null, 'update-7') });
    const { result } = renderUpdate({ agentStatus: 'paused' });
    await settle(50);
    expect(api.getUpdate).toHaveBeenCalledWith(AGENT_ID, 'update-7');
    expect(result.current.action).toBe('in_progress');
  });
  it('blocks a paused agent that has no update running, telling the user to resume it', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }));
    const { result } = renderUpdate({ agentStatus: 'paused' });
    await settle();
    expect(result.current.action).toBe('blocked');
    expect(result.current.blockedMessageId).toBe('agents.update.paused');
  });
  it('follows the update through to its end and then refreshes the agent', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: record('transferring', null, 'update-7') }));
    api.getUpdate.mockResolvedValue({ update: record('done', null, 'update-7') });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS);

    expect(result.current.update?.state).toBe('done');
    expect(result.current.isUpdateActive).toBe(false);
    const agentRefreshes = invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(['agents']));
    expect(agentRefreshes).toHaveLength(1);
  });

  it('keeps a followed success visible after the refreshed status reports it as ended, until reset', async () => {
    api.updateStatus
      .mockResolvedValueOnce(updateStatus({ update: record('transferring', null, 'update-7') }))
      .mockResolvedValue(updateStatus({ updateAvailable: false, update: endedRecord('done', null, 1_000, 'update-7') }));
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring', null, 'update-7') })
      .mockResolvedValue({ update: record('done', null, 'update-7') });
    const { result } = renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(api.updateStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.current.update).toMatchObject({ id: 'update-7', state: 'done' });
    expect(result.current.isUpdateActive).toBe(false);

    act(() => result.current.reset());
    await settle(UPDATE_POLL_INTERVAL_MS * 3);
    expect(result.current.update).toBeUndefined();
    expect(result.current.action).toBe('check');
  });

  it('keeps a followed failure visible after the refreshed status reports it as ended, until reset', async () => {
    api.updateStatus
      .mockResolvedValueOnce(updateStatus({ update: record('transferring', null, 'update-7') }))
      .mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 1_000, 'update-7') }));
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring', null, 'update-7') })
      .mockResolvedValue({ update: record('failed', 'agent.update_agent_busy', 'update-7') });
    const { result } = renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(result.current.update).toMatchObject({ id: 'update-7', state: 'failed' });

    act(() => result.current.reset());
    await settle(UPDATE_POLL_INTERVAL_MS * 3);
    expect(result.current.update).toBeUndefined();
    expect(result.current.action).toBe('update');
  });

  it('keeps polling a followed update when its first read fails with a server error', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: record('transferring', null, 'update-7') }));
    api.getUpdate
      .mockRejectedValueOnce(new ApiError(500, 'internal_error', 'boom'))
      .mockResolvedValueOnce({ update: record('verifying', null, 'update-7') })
      .mockResolvedValue({ update: record('done', null, 'update-7') });
    const { result } = renderUpdate();
    await settle(50);
    expect(api.getUpdate).toHaveBeenCalledTimes(1);
    expect(result.current.progressNotFound).toBe(false);

    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(api.getUpdate.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(result.current.update?.state).toBe('done');
  });

  it('records a failure it followed to its end as seen, so a reload does not restore it', async () => {
    api.updateStatus.mockResolvedValue(updateStatus());
    api.getUpdate.mockResolvedValue({ update: record('failed', 'agent.update_agent_busy') });
    const first = renderUpdate();
    await settle();
    act(() => first.result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS);
    expect(first.result.current.update?.state).toBe('failed');
    first.unmount();

    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 5_000) }));
    const reloaded = renderUpdate();
    await settle();

    expect(reloaded.result.current.update).toBeUndefined();
  });

  it('does not restore a failure the status reports for another agent', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({
      update: { ...endedRecord('failed', 'agent.update_agent_busy', 60_000), agentId: 'agent-other' },
    }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.update).toBeUndefined();
  });

  it('does not follow an update that is not active in the status', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('done', null, 1_000) }));
    renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(api.getUpdate).not.toHaveBeenCalled();
  });

  it('does not follow an in-flight update the user already put away (a 404 after reset must not loop)', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: record('transferring', null, 'update-7') }));
    api.getUpdate.mockRejectedValue(new ApiError(404, 'not_found', 'not found'));
    const { result } = renderUpdate();
    await settle(50);
    expect(result.current.progressNotFound).toBe(true);
    const callsBeforeReset = api.getUpdate.mock.calls.length;

    act(() => result.current.reset());
    await settle(UPDATE_POLL_INTERVAL_MS * 5);

    expect(api.getUpdate.mock.calls.length).toBe(callsBeforeReset);
    expect(result.current.progressNotFound).toBe(false);
    expect(result.current.update).toBeUndefined();
  });

  it('shows a recent failed update from the status, without polling it', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 60_000) }));
    const { result } = renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(result.current.update).toMatchObject({ state: 'failed', failureReason: 'agent.update_agent_busy' });
    expect(result.current.isUpdateActive).toBe(false);
    expect(api.getUpdate).not.toHaveBeenCalled();
    // The failed update does not block the next one: the action goes back to what the version status says.
    expect(result.current.action).toBe('update');
  });

  it('shows a rolled-back update from the status', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'rolled_back_after_retire', 60_000) }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.update?.failureReason).toBe('rolled_back_after_retire');
  });

  it('never shows a finished success from the status, so it is not a perpetual banner', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('done', null, 60_000) }));
    const { result } = renderUpdate();
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(result.current.update).toBeUndefined();
  });

  it('never shows a cancelled update from the status', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('cancelled', 'cancelled', 60_000) }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.update).toBeUndefined();
  });

  it('never shows a failure from before the age limit', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', RESTORED_FAILURE_MAX_AGE_MS + 60_000) }));
    const { result } = renderUpdate();
    await settle();

    expect(result.current.update).toBeUndefined();
  });

  it('shows no restored failure for a stopped agent, whose status is not read', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 60_000) }));
    const { result } = renderUpdate({ agentStatus: 'stopped' });
    await settle();

    expect(result.current.update).toBeUndefined();
  });

  it('puts a restored failure away on dismissal, and keeps it away across a reload and a refetch', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 60_000) }));
    const first = renderUpdate();
    await settle();
    expect(first.result.current.update?.id).toBe('update-1');

    act(() => first.result.current.reset());
    await settle();
    expect(first.result.current.update).toBeUndefined();

    await act(async () => { await first.result.current.checkForUpdates(); });
    await settle();
    expect(first.result.current.update).toBeUndefined();

    first.unmount();
    const reloaded = renderUpdate();
    await settle();
    expect(reloaded.result.current.update).toBeUndefined();
  });

  it('shows a later failure again after an earlier one was dismissed', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 60_000, 'update-1') }));
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.reset());
    await settle();
    expect(result.current.update).toBeUndefined();

    api.updateStatus.mockResolvedValue(updateStatus({ update: endedRecord('failed', 'agent.update_agent_busy', 30_000, 'update-2') }));
    await act(async () => { await result.current.checkForUpdates(); });
    await settle();

    expect(result.current.update?.id).toBe('update-2');
  });

  it('does not carry one agent\'s followed update over to another agent', async () => {
    api.startUpdate.mockResolvedValue({ update: record('transferring', null, 'update-a') });
    api.getUpdate.mockResolvedValue({ update: record('transferring', null, 'update-a') });
    const { result, rerender } = renderHook(
      ({ agentId }: { agentId: string }) => useAgentUpdate(agentId, { agentStatus: 'active' }),
      { wrapper, initialProps: { agentId: 'agent-a' } },
    );
    await settle();
    act(() => result.current.startUpdate());
    await settle();
    expect(result.current.update?.id).toBe('update-a');

    api.getUpdate.mockClear();
    rerender({ agentId: 'agent-b' });
    await settle(UPDATE_POLL_INTERVAL_MS * 3);

    expect(result.current.update).toBeUndefined();
    expect(api.getUpdate).not.toHaveBeenCalledWith('agent-b', 'update-a');
  });
});

describe('useAgentUpdate polling schedule', () => {
  /** Starts an update that never ends, and records when each read happened. */
  async function startNeverEndingUpdate() {
    const times: number[] = [];
    api.getUpdate.mockImplementation(async () => {
      times.push(Date.now());
      return { update: record('transferring') };
    });
    const hook = renderUpdate();
    await settle();
    act(() => hook.result.current.startUpdate());
    await settle();
    return { ...hook, times };
  }

  const gaps = (times: number[]) => times.slice(1).map((time, index) => time - times[index]!);

  it('reads every 2 seconds at first, then every 5, then every 15', async () => {
    const { times } = await startNeverEndingUpdate();
    const startedAt = times[0]!;

    await settle(UPDATE_POLL_MEDIUM_WINDOW_MS + 60_000);

    const readings = times.slice(1).map((time, index) => ({ at: times[index]! - startedAt, gap: time - times[index]! }));
    expect(readings.length).toBeGreaterThan(10);
    for (const { at, gap } of readings) {
      const expected = at < UPDATE_POLL_FAST_WINDOW_MS
        ? UPDATE_POLL_FAST_INTERVAL_MS
        : at < UPDATE_POLL_MEDIUM_WINDOW_MS ? UPDATE_POLL_MEDIUM_INTERVAL_MS : UPDATE_POLL_SLOW_INTERVAL_MS;
      expect(gap, `gap after ${at} ms`).toBe(expected);
    }
    expect(new Set(gaps(times))).toEqual(new Set([UPDATE_POLL_FAST_INTERVAL_MS, UPDATE_POLL_MEDIUM_INTERVAL_MS, UPDATE_POLL_SLOW_INTERVAL_MS]));
  });

  it('stops reading at the ceiling and says the update is taking longer, while the update itself is still active', async () => {
    const { result, times } = await startNeverEndingUpdate();
    const startedAt = times[0]!;
    expect(result.current.pollTimedOut).toBe(false);

    await settle(UPDATE_POLL_CEILING_MS + UPDATE_POLL_SLOW_INTERVAL_MS);

    expect(result.current.pollTimedOut).toBe(true);
    expect(result.current.update?.state).toBe('transferring');
    expect(result.current.action).toBe('in_progress');
    expect(Math.max(...times) - startedAt).toBeLessThanOrEqual(UPDATE_POLL_CEILING_MS);

    const readsAtCeiling = times.length;
    await settle(UPDATE_POLL_SLOW_INTERVAL_MS * 20);
    expect(times.length).toBe(readsAtCeiling);
  });

  it('does not time out an update that ends before the ceiling', async () => {
    api.getUpdate
      .mockResolvedValueOnce({ update: record('transferring') })
      .mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS * 3);
    await settle(UPDATE_POLL_CEILING_MS * 2);

    expect(result.current.update?.state).toBe('done');
    expect(result.current.pollTimedOut).toBe(false);
  });
});

describe('useAgentUpdate when the update is not found', () => {
  it('reports it, stops following it, and lets the user start over', async () => {
    api.getUpdate.mockRejectedValue(new ApiError(404, 'not_found', 'not found'));
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle(50);

    expect(result.current.progressNotFound).toBe(true);
    expect(result.current.isUpdateActive).toBe(false);
    expect(result.current.update).toBeUndefined();
    expect(result.current.action).toBe('update');

    act(() => result.current.reset());
    await settle();
    expect(result.current.progressNotFound).toBe(false);

    api.startUpdate.mockResolvedValueOnce({ update: record('requested', null, 'update-2') });
    api.getUpdate.mockResolvedValue({ update: record('requested', null, 'update-2') });
    act(() => result.current.startUpdate());
    await settle();

    expect(result.current.update?.id).toBe('update-2');
  });

  it('does not report a missing update for any other failed poll', async () => {
    api.getUpdate.mockRejectedValue(new ApiError(500, 'internal_error', 'boom'));
    const { result } = renderUpdate();
    await settle();
    act(() => result.current.startUpdate());
    await settle();

    expect(result.current.progressNotFound).toBe(false);
  });
});

describe('useAgentUpdate refreshes the status when an update ends', () => {
  it('reads the status again for a row that does not check on mount, where invalidation skips a disabled query', async () => {
    api.updateStatus.mockResolvedValue(updateStatus());
    api.getUpdate.mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate({ checkOnMount: false });
    await settle();
    await act(async () => { await result.current.checkForUpdates(); });
    await settle();
    expect(result.current.action).toBe('update');
    api.updateStatus.mockClear().mockResolvedValue(updateStatus({ updateAvailable: false, currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new' }));

    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS * 2);

    expect(api.updateStatus).toHaveBeenCalledTimes(1);
    expect(result.current.status?.updateAvailable).toBe(false);
    act(() => result.current.reset());
    await settle();
    expect(result.current.action).toBe('check');
  });

  it('reads the status once, not twice, for a page that checks on mount', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate();
    await settle();
    api.updateStatus.mockClear();

    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS * 2);

    expect(api.updateStatus).toHaveBeenCalledTimes(1);
  });

  it('does not read the status for an agent with no update action', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    const { result } = renderUpdate({ agentStatus: 'stopped' });
    await settle();
    act(() => result.current.startUpdate());
    await settle(UPDATE_POLL_INTERVAL_MS * 2);

    expect(api.updateStatus).not.toHaveBeenCalled();
  });
});
