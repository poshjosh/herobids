import { useCallback, useEffect, useRef, useState } from 'react';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agents as agentsApi, type AgentUpdateRecord, type AgentUpdateStatus } from '../../lib/api-client.js';
import {
  UPDATE_POLL_CEILING_MS,
  agentHasUpdateAction,
  blockedMessageId,
  isRestorableFailure,
  isUpdateActive,
  isUpdateNotFound,
  readDismissedUpdateId,
  rememberDismissedUpdateId,
  resolveUpdateAction,
  updatePhase,
  updatePollDelay,
} from './agent-update.js';

interface UseAgentUpdateOptions {
  /** The agent's lifecycle status. Only an agent with a runtime has an update action and a status to fetch. */
  agentStatus: string;
  /**
   * Read the update status when the hook mounts. Off for rows in a list, which read it only when the user
   * asks to check, so a list of agents does not issue one request per row.
   */
  checkOnMount?: boolean;
}

/**
 * Update flow for one agent, shared by the detail page and the quick actions: the version status,
 * a "check for updates" refresh, an idempotent start, and the progress of the update.
 *
 * The update followed is the one this hook started, else the one the status reports as active, so a reload
 * in the middle of an update picks it up again. A recent failed or rolled-back update in the status is shown
 * once and can be dismissed. The update record is polled while it is active, with a growing delay and a
 * ceiling, and react-query stops polling on unmount. An update followed from the status stays followed
 * (latched) after it ends, so its outcome shows even when the refreshed status no longer reports it as active.
 */
export function useAgentUpdate(agentId: string, { agentStatus, checkOnMount = true }: UseAgentUpdateOptions) {
  const qc = useQueryClient();
  const canUpdate = agentHasUpdateAction(agentStatus);
  // Both are kept with their agent, so a hook that is reused for another agent does not follow the old one's update.
  const [started, setStarted] = useState<{ agentId: string; updateId: string } | null>(null);
  const [dismissed, setDismissed] = useState<{ agentId: string; updateId: string | null }>(
    () => ({ agentId, updateId: readDismissedUpdateId(agentId) }),
  );
  // The update first seen as active in the status, kept after the status moves on to its terminal row.
  const [latchedSeeded, setLatchedSeeded] = useState<{ agentId: string; updateId: string } | null>(null);
  const [timedOutUpdateId, setTimedOutUpdateId] = useState<string | null>(null);
  const startInFlightRef = useRef(false);
  const pollClockRef = useRef<{ updateId: string; startedAt: number } | null>(null);

  const startedId = started?.agentId === agentId ? started.updateId : null;
  const dismissedId = dismissed.agentId === agentId ? dismissed.updateId : readDismissedUpdateId(agentId);

  const statusQuery = useQuery({
    queryKey: ['agents', agentId, 'update-status'],
    queryFn: () => agentsApi.updateStatus(agentId),
    enabled: checkOnMount && canUpdate,
  });
  const status: AgentUpdateStatus | undefined = canUpdate ? statusQuery.data : undefined;
  const statusUpdate = status?.update ?? null;

  // Followed: the update this hook started, else one the status reports as in flight (a reload mid-update,
  // or an update started in another tab), unless the user has put that one away.
  const seededId = statusUpdate !== null && isUpdateActive(statusUpdate) && statusUpdate.id !== dismissedId
    ? statusUpdate.id
    : null;
  const latchedSeededId = latchedSeeded?.agentId === agentId ? latchedSeeded.updateId : null;
  const followedId = startedId ?? latchedSeededId ?? seededId;

  useEffect(() => {
    if (seededId !== null) setLatchedSeeded((current) => (
      current?.agentId === agentId && current.updateId === seededId ? current : { agentId, updateId: seededId }
    ));
  }, [agentId, seededId]);

  const updateQuery = useQuery({
    queryKey: ['agents', agentId, 'update', followedId],
    queryFn: followedId === null ? skipToken : async () => (await agentsApi.getUpdate(agentId, followedId)).update,
    // A failed poll keeps the last record and the next interval tries again.
    retry: false,
    refetchInterval: (query) => {
      if (query.queryKey[3] === null || isUpdateNotFound(query.state.error)) return false;
      // An update followed from the status has no cached record until its first read succeeds, so a failed
      // first read (not a 404) keeps polling instead of stopping silently.
      const awaitingFirstRead = query.state.data === undefined;
      if (!awaitingFirstRead && !isUpdateActive(query.state.data)) return false;
      const updateId = String(query.queryKey[3]);
      let clock = pollClockRef.current;
      if (clock?.updateId !== updateId) {
        clock = { updateId, startedAt: Date.now() };
        pollClockRef.current = clock;
      }
      return updatePollDelay(Date.now() - clock.startedAt);
    },
  });
  const progressNotFound = followedId !== null && isUpdateNotFound(updateQuery.error);
  const followedUpdate: AgentUpdateRecord | undefined = followedId === null || progressNotFound ? undefined : updateQuery.data;
  const followedActive = isUpdateActive(followedUpdate);

  // After the ceiling the page stops polling (the delay above turns false) and says to check back later.
  useEffect(() => {
    if (followedId === null || !followedActive) return undefined;
    const timer = setTimeout(() => setTimedOutUpdateId(followedId), UPDATE_POLL_CEILING_MS);
    return () => clearTimeout(timer);
  }, [followedId, followedActive]);
  const pollTimedOut = followedActive && timedOutUpdateId === followedId;

  // A failure the status reports, for an update this page did not follow, is shown once.
  const restoredFailure = followedId === null
    && statusUpdate !== null
    && statusUpdate.agentId === agentId
    && statusUpdate.id !== dismissedId
    && isRestorableFailure(statusUpdate, Date.now())
    ? statusUpdate
    : undefined;
  const update = followedUpdate ?? restoredFailure;

  const startMutation = useMutation({
    mutationFn: () => agentsApi.startUpdate(agentId),
    onSuccess: ({ update: startedUpdate }) => {
      qc.setQueryData(['agents', agentId, 'update', startedUpdate.id], startedUpdate);
      setStarted({ agentId, updateId: startedUpdate.id });
    },
  });

  // Refresh what the rest of the page shows (status, sessions, version) once, when a followed update ends.
  // The status of a row that does not check on mount is a disabled query, which invalidation skips, so it
  // is read explicitly. A status query that is already refetching is reused rather than cancelled.
  const handledEndRef = useRef<string | null>(null);
  const { refetch: refetchStatus } = statusQuery;
  useEffect(() => {
    if (!followedUpdate || isUpdateActive(followedUpdate)) return;
    const endKey = `${followedUpdate.id}:${followedUpdate.state}`;
    if (handledEndRef.current === endKey) return;
    handledEndRef.current = endKey;
    // A failure watched live is not news after a reload, so it is recorded as seen. It stays on screen
    // (the followed update is not gated by this) until the user puts it away.
    if (updatePhase(followedUpdate) === 'failed') {
      setDismissed({ agentId, updateId: followedUpdate.id });
      rememberDismissedUpdateId(agentId, followedUpdate.id);
    }
    void qc.invalidateQueries({ queryKey: ['agents'] });
    if (canUpdate) void refetchStatus({ cancelRefetch: false });
  }, [agentId, canUpdate, qc, followedUpdate, refetchStatus]);

  const checkForUpdates = useCallback(async (): Promise<AgentUpdateStatus | undefined> => {
    const result = await refetchStatus();
    return result.data;
  }, [refetchStatus]);

  const { mutate: startMutate } = startMutation;
  const startUpdate = useCallback(() => {
    // A second click, or a click while an update runs, must not post again. The server is idempotent too.
    if (startInFlightRef.current || followedActive) return;
    startInFlightRef.current = true;
    startMutate(undefined, { onSettled: () => { startInFlightRef.current = false; } });
  }, [startMutate, followedActive]);

  // Puts the current update away: stops following it and keeps it from coming back from the status.
  const { reset: resetStart } = startMutation;
  const putAwayId = update?.id ?? followedId;
  const reset = useCallback(() => {
    if (putAwayId !== null && putAwayId !== undefined) {
      setDismissed({ agentId, updateId: putAwayId });
      rememberDismissedUpdateId(agentId, putAwayId);
    }
    setStarted(null);
    setLatchedSeeded(null);
    resetStart();
  }, [agentId, putAwayId, resetStart]);

  const { refetch: refetchUpdate } = updateQuery;
  const refreshProgress = useCallback(() => { void refetchUpdate(); }, [refetchUpdate]);

  // Follows an update started elsewhere (a resume that applies pending edits), with the same polling as Update.
  const followUpdate = useCallback((updateId: string) => {
    setStarted({ agentId, updateId });
  }, [agentId]);

  const isStarting = startMutation.isPending;
  const updateActive = followedActive || isStarting;

  return {
    status,
    isChecking: statusQuery.isFetching,
    checkError: statusQuery.isError ? statusQuery.error : null,
    checkForUpdates,
    startUpdate,
    isStarting,
    startError: startMutation.isError ? startMutation.error : null,
    update,
    isUpdateActive: updateActive,
    /** Set while an active update could not be read on the last poll. */
    progressError: followedActive && updateQuery.isError ? updateQuery.error : null,
    /** The server has no such update: following it is over and the user can start again. */
    progressNotFound,
    /** The update is still running, but the page stopped asking after the polling ceiling. */
    pollTimedOut,
    refreshProgress,
    followUpdate,
    reset,
    action: resolveUpdateAction({ agentStatus, status, updateActive }),
    /** Catalog id of the text that says why the update action is blocked. */
    blockedMessageId: blockedMessageId(agentStatus),
  };
}

export type AgentUpdateController = ReturnType<typeof useAgentUpdate>;
