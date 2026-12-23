import crypto from 'node:crypto';
import { eq, and, asc, inArray, notInArray } from 'drizzle-orm';
import type { Database, DatabaseTransaction, AgentUpdateRow } from '@herobids/db';
import { agents, agentRuntimeSessions, agentUpdates, users, AgentRepository, AGENT_UPDATE_TERMINAL_STATES, isTeardownInProgress, isUserPauseState, TEARDOWN_IN_PROGRESS_MESSAGE } from '@herobids/db';
import { isPinnedImageRef, normalizePersistedAiModelConfig, resolveEffectiveLlmSelection, type ModelDefaults } from '@herobids/domain';
import { ok, err, type Result } from '@herobids/domain';
import type { ExternalBackendClient } from '@herobids/domain/external-backend';
import { captureAppliedBaseline, captureStartedConfigSnapshot, ensurePublishedBlueprintForAgent, hasUnappliedAgentChanges } from './agent-blueprint-sync-service.js';
import { recomputeBlueprintPerformanceScore } from './blueprint-performance-scorer.js';

// ── Error types ───────────────────────────────────────────────────────────

export type AgentLifecycleError =
  | { code: 'agent.not_found'; message: string }
  | { code: 'agent.not_owned'; message: string }
  | { code: 'agent.invalid_status'; message: string; currentStatus: string }
  | { code: 'agent.model_selection_incomplete'; message: string }
  | { code: 'agent.skill_portability'; message: string }
  | { code: 'agent.update_in_progress'; message: string; updateId: string }
  | { code: 'agent.teardown_in_progress'; message: string }
  | { code: 'agent.update_not_running'; message: string }
  | { code: 'agent.update_no_target'; message: string }
  | { code: 'agent.update_not_available'; message: string }
  | { code: 'agent.update_not_cancellable'; message: string }
  | { code: 'agent.update_not_found'; message: string }
  | { code: 'agent.internal_error'; message: string };

// Start, stop, pause and resume are refused while an update holds the agent. Each guarded transaction locks the
// agent row (SELECT ... FOR UPDATE) before this read, and so does update creation, so the check and the write
// cannot interleave. Delete is not covered by that lock: its guard in routes/agents.ts runs outside any
// transaction (see plan section 13). The partial unique index on agent_updates stays as the backstop.
export async function findActiveUpdateId(tx: Database | DatabaseTransaction, agentId: string): Promise<string | null> {
  const [active] = await tx
    .select({ id: agentUpdates.id })
    .from(agentUpdates)
    .where(and(eq(agentUpdates.agentId, agentId), notInArray(agentUpdates.state, AGENT_UPDATE_TERMINAL_STATES)))
    .limit(1);
  return active?.id ?? null;
}

const UPDATE_IN_PROGRESS_MESSAGE = 'An update is in progress for this agent. Wait for it to finish or cancel it.';

// ── Start ─────────────────────────────────────────────────────────────────

export async function startAgent(
  db: Database,
  agentId: string,
  userId: string,
  tradertonReadClient?: ExternalBackendClient,
  tradertonReadTimeoutMs?: number,
  operatorModelDefaults?: ModelDefaults,
): Promise<Result<{ status: string; sessionId?: string }, AgentLifecycleError>> {
  const sessionId = crypto.randomUUID();
  const now = new Date();

  try {
    const result = await db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ status: agents.status, modelPolicy: agents.modelPolicy, notificationPolicy: agents.notificationPolicy, permissionLevel: agents.permissionLevel, teardownStartedAt: agents.teardownStartedAt, teardownFailedAt: agents.teardownFailedAt })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');

      if (!agent) {
        return { kind: 'not_found' as const };
      }

      if (isTeardownInProgress(agent.teardownStartedAt, agent.teardownFailedAt)) {
        return { kind: 'teardown_in_progress' as const };
      }

      const activeUpdateId = await findActiveUpdateId(tx, agentId);
      if (activeUpdateId) {
        return { kind: 'update_in_progress' as const, updateId: activeUpdateId };
      }

      if (agent.status !== 'stopped') {
        return { kind: 'not_stopped' as const, status: agent.status };
      }

      // Validate effective model selection before accepting the start request.
      const agentModelPolicy = (agent.modelPolicy as Record<string, unknown> | null | undefined) ?? null;
      const agentProvider = typeof agentModelPolicy?.['provider'] === 'string' ? agentModelPolicy['provider'] : undefined;
      const agentLightModel = typeof agentModelPolicy?.['lightModel'] === 'string' ? agentModelPolicy['lightModel'] : undefined;
      const agentHeavyModel = typeof agentModelPolicy?.['heavyModel'] === 'string' ? agentModelPolicy['heavyModel'] : undefined;

      const [userRow] = await tx
        .select({ aiModelConfig: users.aiModelConfig })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      // Same fallback order as the worker launch (agent → user → operator modelDefaults), so a start
      // accepted by create is not refused here.
      const userAiConfig = normalizePersistedAiModelConfig(userRow?.aiModelConfig);
      const effectiveSelection = resolveEffectiveLlmSelection({
        agentConfig: {
          provider: agentProvider,
          lightModel: agentLightModel,
          heavyModel: agentHeavyModel,
          userModelDefaults: userAiConfig,
          operatorModelDefaults: operatorModelDefaults ?? null,
        },
      });

      if (!effectiveSelection.provider || !effectiveSelection.lightModel || !effectiveSelection.heavyModel) {
        return { kind: 'model_selection_incomplete' as const };
      }

      // Claim the agent atomically (stopped → starting). The snapshot is written in the same statement
      // so it reflects the config the container will load; the row lock keeps edits out until the claim.
      const startedConfigSnapshot = await captureStartedConfigSnapshot(tx, { id: agentId, ...agent });
      const [claimedAgent] = await tx
        .update(agents)
        .set({
          status: 'starting',
          pauseState: null,
          startedConfigSnapshot,
          updatedAt: now,
        })
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.userId, userId),
            eq(agents.status, 'stopped'),
          ),
        )
        .returning({ id: agents.id });

      if (!claimedAgent) {
        return { kind: 'not_stopped' as const, status: 'starting' };
      }

      // Stop any active runtime sessions before inserting the new one
      await tx
        .update(agentRuntimeSessions)
        .set({ status: 'stopped', stoppedAt: now })
        .where(
          and(
            eq(agentRuntimeSessions.agentId, agentId),
            inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
          ),
        );

      await tx.insert(agentRuntimeSessions).values({
        id: sessionId,
        agentId,
        status: 'starting',
      });

      return { kind: 'started' as const };
    });

    if (result.kind === 'not_found') {
      return err({ code: 'agent.not_found', message: 'Agent not found' });
    }

    if (result.kind === 'update_in_progress') {
      return err({ code: 'agent.update_in_progress', message: UPDATE_IN_PROGRESS_MESSAGE, updateId: result.updateId });
    }

    if (result.kind === 'teardown_in_progress') {
      return err({ code: 'agent.teardown_in_progress', message: TEARDOWN_IN_PROGRESS_MESSAGE });
    }

    if (result.kind === 'not_stopped') {
      return err({
        code: 'agent.invalid_status',
        message: 'Agent is not stopped',
        currentStatus: result.status,
      });
    }

    if (result.kind === 'model_selection_incomplete') {
      return err({
        code: 'agent.model_selection_incomplete',
        message: 'Agent cannot start — set provider, lightModel, and heavyModel in agent config or user AI settings',
      });
    }

    // Ensure the agent has a published blueprint matching its current config.
    // Loud failure: if sync fails, revert the agent claim and fail the start request.
    const blueprintSyncResult = await ensurePublishedBlueprintForAgent(db, agentId, userId, tradertonReadClient, tradertonReadTimeoutMs);
    if (!blueprintSyncResult.ok) {
      // Revert the agent claim and runtime session so we don't leave stale state.
      // Use a transaction with status guards: if the worker already claimed the
      // session (starting → launching), we must NOT overwrite that state.
      try {
        await db.transaction(async (tx) => {
          await tx.update(agents)
            .set({ status: 'stopped', startedConfigSnapshot: null, updatedAt: new Date() })
            .where(and(eq(agents.id, agentId), eq(agents.status, 'starting')));
          await tx.update(agentRuntimeSessions)
            .set({ status: 'stopped', stoppedAt: new Date() })
            .where(and(eq(agentRuntimeSessions.id, sessionId), eq(agentRuntimeSessions.status, 'starting')));
        });
      } catch (revertErr) {
        // Best-effort logging — don't mask the original blueprint sync failure.
        // Use console.error as a fallback since startAgent() receives db but not a logger.
        console.error(
          'Failed to revert agent claim after blueprint sync failure',
          { err: revertErr, agentId, sessionId },
        );
      }

      const syncErr = blueprintSyncResult.error;
      if (syncErr.code === 'agent.not_found') {
        return err({ code: 'agent.not_found', message: syncErr.message });
      }
      if (syncErr.code === 'agent.not_owned') {
        return err({ code: 'agent.not_owned', message: syncErr.message });
      }
      if (syncErr.code === 'blueprint.skill_portability') {
        return err({ code: 'agent.skill_portability', message: syncErr.message });
      }
      return err({
        code: 'agent.internal_error',
        message: syncErr.message,
      });
    }

    // Fire-and-forget: recompute blueprint performance score after agent start.
    // All non-ok blueprint sync paths return early above, so blueprintSyncResult is
    // guaranteed ok here. Isolated in its own try/catch to prevent synchronous
    // throw from corrupting the start result.
    try {
      recomputeBlueprintPerformanceScore(db, blueprintSyncResult.data.blueprintId, tradertonReadClient, tradertonReadTimeoutMs).catch((err) => {
        console.error('Failed to recompute blueprint performance score on agent start', { err, agentId });
      });
    } catch {
      // noop
    }

    return ok({ status: 'starting', sessionId });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error starting agent',
    });
  }
}

// ── Pause ─────────────────────────────────────────────────────────────────

export async function pauseAgent(
  db: Database,
  agentId: string,
  userId: string,
  reason?: string,
  requestedBy: string = 'user',
): Promise<Result<{ status: string }, AgentLifecycleError>> {
  try {
    const result = await db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ status: agents.status })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');

      if (!agent) {
        return { kind: 'not_found' as const };
      }

      // An update owns the agent's pause while it runs (D7). A user pause now would be indistinguishable from it
      // and would be overwritten or lifted by the update's resume.
      const activeUpdateId = await findActiveUpdateId(tx, agentId);
      if (activeUpdateId) {
        return { kind: 'update_in_progress' as const, updateId: activeUpdateId };
      }

      // Idempotent — already paused
      if (agent.status === 'paused') {
        return { kind: 'already_paused' as const };
      }

      await tx
        .update(agents)
        .set({
          status: 'paused',
          pauseState: {
            reason: reason || 'user_requested',
            requestedBy,
            pausedAt: new Date().toISOString(),
          },
          updatedAt: new Date(),
        })
        .where(eq(agents.id, agentId));

      return { kind: 'paused' as const };
    });

    if (result.kind === 'not_found') {
      return err({ code: 'agent.not_found', message: 'Agent not found' });
    }

    if (result.kind === 'update_in_progress') {
      return err({ code: 'agent.update_in_progress', message: UPDATE_IN_PROGRESS_MESSAGE, updateId: result.updateId });
    }

    return ok({ status: result.kind === 'already_paused' ? 'paused' : 'paused' });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error pausing agent',
    });
  }
}

// ── Resume ────────────────────────────────────────────────────────────────

export type ResumeAgentOutcome =
  | { kind: 'resumed'; status: 'active' }
  | { kind: 'applying_edits'; updateId: string };

/**
 * Resumes a user-paused agent. When the agent has edits its container has not loaded, resume starts the apply-edits
 * update instead and returns `applying_edits`; the user's pause stays until that update succeeds. The pending check
 * runs under the same row lock as the status check, and the apply-edits start runs in that transaction too, so the
 * branch cannot be decided on a stale read. An in-flight update is never joined here, so resume still reports
 * update_in_progress.
 */
export async function resumeAgent(
  db: Database,
  agentId: string,
  userId: string,
  target: AgentUpdateTarget,
  // Skips the apply-edits path and runs the normal resume on the old container. Refused when there is no runtime
  // session (no container to resume). The edits stay pending (the start snapshot and blueprint are not touched), so
  // the next resume without this flag applies them.
  options: { skipPendingEdits?: boolean } = {},
): Promise<Result<ResumeAgentOutcome, AgentLifecycleError>> {
  try {
    const result = await db.transaction(async (tx) => {
      const [agent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');

      if (!agent) {
        return { kind: 'not_found' as const };
      }

      const activeUpdateId = await findActiveUpdateId(tx, agentId);
      if (activeUpdateId) {
        return { kind: 'update_in_progress' as const, updateId: activeUpdateId };
      }

      if (agent.status !== 'paused') {
        return { kind: 'not_paused' as const, currentStatus: agent.status };
      }

      if (options.skipPendingEdits && !isUserPauseState(agent.pauseState)) {
        return { kind: 'skip_refused' as const };
      }

      // Pending edits are applied by an update on the current container. A user pause with pending edits and no session
      // has no container to apply them to, so it is refused, also with skipPendingEdits: there is nothing to resume.
      if (isUserPauseState(agent.pauseState)) {
        const session = await new AgentRepository(tx).getCurrentSession(agentId);
        if (session && !options.skipPendingEdits && await hasUnappliedAgentChanges(tx, agent)) {
          const started = await startAgentUpdateInTx(tx, agentId, userId, target, { applyPendingEdits: true });
          return { kind: 'applying_edits' as const, started };
        }
        if (!session && await hasUnappliedAgentChanges(tx, agent)) {
          return { kind: 'no_container_with_edits' as const };
        }
      }

      await tx
        .update(agents)
        .set({
          status: 'active',
          pauseState: null,
          updatedAt: new Date(),
        })
        .where(eq(agents.id, agentId));

      return { kind: 'resumed' as const };
    });

    if (result.kind === 'not_found') {
      return err({ code: 'agent.not_found', message: 'Agent not found' });
    }

    if (result.kind === 'update_in_progress') {
      return err({ code: 'agent.update_in_progress', message: UPDATE_IN_PROGRESS_MESSAGE, updateId: result.updateId });
    }

    if (result.kind === 'not_paused') {
      return err({
        code: 'agent.invalid_status',
        message: 'Agent is not paused',
        currentStatus: result.currentStatus,
      });
    }

    if (result.kind === 'skip_refused') {
      // Same code the apply-edits start refuses a non-user pause with, so the route maps it to the same 409.
      return err({ code: 'agent.update_not_running', message: 'only a user pause can be resumed without applying edits' });
    }

    if (result.kind === 'no_container_with_edits') {
      return err({ code: 'agent.update_not_running', message: 'This agent has no running container, so it cannot apply its edits. Stop and start it to apply them.' });
    }

    if (result.kind === 'applying_edits') {
      if (!result.started.ok) return err(result.started.error);
      // An update that appeared after the pre-read is returned, not created. It may be a system update, so refuse
      // rather than report that this resume's edits are applying.
      if (!result.started.data.created) {
        return err({ code: 'agent.update_in_progress', message: UPDATE_IN_PROGRESS_MESSAGE, updateId: result.started.data.update.id });
      }
      return ok({ kind: 'applying_edits', updateId: result.started.data.update.id });
    }

    return ok({ kind: 'resumed', status: 'active' });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error resuming agent',
    });
  }
}

// ── Shutdown ──────────────────────────────────────────────────────────────

/** Destructive stop: the worker removes the container and clears the workspace. Delete uses it before removing the agent. */
export async function shutdownAgent(
  db: Database,
  agentId: string,
  userId: string,
  tradertonReadClient?: ExternalBackendClient,
  tradertonReadTimeoutMs?: number,
): Promise<Result<{ status: string; wasRunning: boolean }, AgentLifecycleError>> {
  const now = new Date();

  try {
    const result = await db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ status: agents.status, blueprintId: agents.blueprintId })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');

      if (!agent) return { kind: 'not_found' as const };

      const activeUpdateId = await findActiveUpdateId(tx, agentId);
      if (activeUpdateId) return { kind: 'update_in_progress' as const, updateId: activeUpdateId };

      if (agent.status === 'stopped') return { kind: 'already_stopped' as const };

      await tx
        .update(agents)
        .set({ status: 'stopped', pauseState: null, updatedAt: now })
        .where(eq(agents.id, agentId));

      await tx
        .update(agentRuntimeSessions)
        .set({ status: 'stopped', stoppedAt: now })
        .where(
          and(
            eq(agentRuntimeSessions.agentId, agentId),
            inArray(agentRuntimeSessions.status, ['starting', 'launching', 'running', 'unhealthy']),
          ),
        );

      return { kind: 'stopped' as const, blueprintId: agent.blueprintId };
    });

    if (result.kind === 'not_found') {
      return err({ code: 'agent.not_found', message: 'Agent not found' });
    }

    if (result.kind === 'update_in_progress') {
      return err({ code: 'agent.update_in_progress', message: UPDATE_IN_PROGRESS_MESSAGE, updateId: result.updateId });
    }

    // Fire-and-forget: recompute blueprint performance score after agent shutdown.
    // The blueprintId is captured from the transaction result above.
    // Isolated in its own try/catch to prevent synchronous throw from
    // corrupting the shutdown result (matches pattern in startAgent).
    const stoppedBlueprintId = result.kind === 'stopped' ? result.blueprintId : undefined;
    if (stoppedBlueprintId) {
      try {
        recomputeBlueprintPerformanceScore(db, stoppedBlueprintId, tradertonReadClient, tradertonReadTimeoutMs).catch((err) => {
          console.error('Failed to recompute blueprint performance score on agent shutdown', { err, agentId });
        });
      } catch {
        // noop
      }
    }

    return ok({ status: 'stopped', wasRunning: result.kind === 'stopped' });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error shutting down agent',
    });
  }
}

/** The outcome of beginTeardown. `claimed` carries the timestamp the matching endTeardown must present. */
export type TeardownClaim =
  | { kind: 'claimed'; claimedAt: Date }
  | { kind: 'not_found' }
  | { kind: 'in_progress' };

/**
 * Claims every listed agent in one transaction, so a claim is all or nothing and never has to be undone. Returns `claimed`
 * only when every agent was free. It then sets teardownStartedAt and clears teardownFailedAt, so a Delete retry takes a
 * failed claim over. When any holds a live claim, nothing is set and the result is `in_progress`, so a second Delete is
 * refused at once. A missing row is `not_found`. The row lock serialises concurrent claims. The caller passes claimedAt
 * to endTeardown or markTeardownFailed.
 */
export async function beginTeardown(db: Database, agentIds: string[], userId: string): Promise<TeardownClaim> {
  return db.transaction(async (tx): Promise<TeardownClaim> => {
    const rows = await tx
      .select({ id: agents.id, teardownStartedAt: agents.teardownStartedAt, teardownFailedAt: agents.teardownFailedAt })
      .from(agents)
      .where(and(inArray(agents.id, agentIds), eq(agents.userId, userId)))
      // Locks in id order, so overlapping multi-agent claims take their row locks in the same order and cannot deadlock.
      .orderBy(asc(agents.id))
      .for('update');
    if (rows.length < agentIds.length) return { kind: 'not_found' };
    // A failed claim is taken over, so only a live claim, one without the failed marker, refuses.
    if (rows.some((row) => row.teardownFailedAt == null && isTeardownInProgress(row.teardownStartedAt, null))) return { kind: 'in_progress' };
    const now = new Date();
    await tx.update(agents).set({ teardownStartedAt: now, teardownFailedAt: null })
      .where(inArray(agents.id, agentIds));
    return { kind: 'claimed', claimedAt: now };
  });
}

/**
 * Clears the flag only where it still equals claimedAt. A Delete that outlived the stale window may have been taken
 * over by a newer one, and its release must not clear that newer claim.
 */
export async function endTeardown(db: Database, agentIds: string[], claimedAt: Date): Promise<void> {
  if (agentIds.length === 0) return;
  await db.update(agents).set({ teardownStartedAt: null })
    .where(and(inArray(agents.id, agentIds), eq(agents.teardownStartedAt, claimedAt)));
}

/**
 * Marks the claim as failed. The flag stays set and does not expire, so Start, Edit and writers stay refused until a
 * Delete retry takes it over. Matches claimedAt like endTeardown, so an attempt that outlived its claim cannot mark a newer one.
 */
export async function markTeardownFailed(db: Database, agentIds: string[], claimedAt: Date): Promise<void> {
  if (agentIds.length === 0) return;
  await db.update(agents).set({ teardownFailedAt: new Date() })
    .where(and(inArray(agents.id, agentIds), eq(agents.teardownStartedAt, claimedAt)));
}

// ── Update ────────────────────────────────────────────────────────────────

export interface AgentUpdateTarget {
  /** Runtime backend the API is configured for. Current and latest images only compare within one backend. */
  runtimeBackend: string;
  /** Operator-pinned image a new launch would use. Null when no pin is configured. */
  latestImageRef: string | null;
}

/** Target used when the API has no operator image pin configured (the Docker default). */
export const DEFAULT_AGENT_UPDATE_TARGET: AgentUpdateTarget = { runtimeBackend: 'docker', latestImageRef: null };

/**
 * Returns the pin unchanged when it names a digest or a non-latest tag. Returns null for an untagged or `latest`
 * ref, so an update has no target rather than a floating one. The tag is read after the last path segment because
 * a registry port (`host:5000/image`) also contains a colon.
 */
export function validateAgentUpdatePin(ref: string | null | undefined): string | null {
  return ref && isPinnedImageRef(ref) ? ref : null;
}

/**
 * Creates an update for an active agent. Idempotent: when an update is already in flight, returns it with
 * `created: false`. The agent row lock makes the checks and the insert atomic against Start, Stop, Pause and Resume.
 * An agent that is not `active` (stopped, crashed, or paused by the user) or has no current session is refused
 * with `agent.update_not_running`: the update pauses the agent itself and never takes over a user's pause.
 * With `applyPendingEdits` the path starts from the user's `paused` instead: the update keeps that pause and
 * lifts it only on success (the worker records the update as `meta.reason: 'apply_edits'`). That path rebuilds
 * on the same image, and with no pin it targets the session's current image rather than refusing.
 */
export async function requestAgentUpdate(
  db: Database,
  agentId: string,
  userId: string,
  target: AgentUpdateTarget,
  options: { applyPendingEdits?: boolean } = {},
): Promise<Result<{ update: AgentUpdateRow; created: boolean }, AgentLifecycleError>> {
  try {
    return await db.transaction((tx) => startAgentUpdateInTx(tx, agentId, userId, target, options));
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error requesting agent update',
    });
  }
}

/**
 * Starts an update, or returns the active one, inside the caller's transaction. Locks the agent row first, so a caller
 * that already holds it (resume) re-locks it at no cost and decides on the same state it sees here.
 */
async function startAgentUpdateInTx(
  tx: DatabaseTransaction,
  agentId: string,
  userId: string,
  target: AgentUpdateTarget,
  options: { applyPendingEdits?: boolean },
): Promise<Result<{ update: AgentUpdateRow; created: boolean }, AgentLifecycleError>> {
  const applyEdits = options.applyPendingEdits === true;
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
    .for('update');
  if (!agent) {
    return err({ code: 'agent.not_found', message: 'Agent not found' });
  }
  if (isTeardownInProgress(agent.teardownStartedAt, agent.teardownFailedAt)) {
    return err({ code: 'agent.teardown_in_progress', message: TEARDOWN_IN_PROGRESS_MESSAGE });
  }

  const repo = new AgentRepository(tx);
  const active = await repo.getActiveAgentUpdate(agentId);
  if (active) {
    return ok({ update: active, created: false });
  }

  // The update pauses the agent itself, so only an active agent can start one. A paused agent is a user
  // pause (the update's own pause belongs to an active update, returned above) and is never taken over,
  // unless the caller asks for the apply-edits path, which keeps that pause. That path needs a user pause:
  // the update system's own hold is refused here, with the same predicate the worker applies.
  const current = await repo.getCurrentSession(agentId);
  const userPause = applyEdits && agent.status === 'paused' && isUserPauseState(agent.pauseState)
    ? agent.pauseState
    : null;
  const startable = applyEdits ? userPause !== null : agent.status === 'active';
  if (!startable || !current) {
    return err({ code: 'agent.update_not_running', message: 'update is available only while the agent is active' });
  }
  // The user-facing Update refuses a missing pin and a same-image rebuild. The apply-edits path rebuilds the
  // agent's pending edits on its current image when no pin exists (D1), so it skips both refusals.
  if (!applyEdits) {
    if (!target.latestImageRef) {
      return err({ code: 'agent.update_no_target', message: 'no operator image pin is configured for this backend' });
    }
    if (current.imageRef === target.latestImageRef) {
      return err({ code: 'agent.update_not_available', message: 'agent already runs the latest image' });
    }
  }
  const targetImageRef = target.latestImageRef ?? current.imageRef;
  if (!targetImageRef) {
    return err({ code: 'agent.update_no_target', message: 'no operator image pin is configured for this backend' });
  }
  // Nomad's candidate launch refuses an unpinned ref. Without this, a no-pin apply-edits rebuild would fail at launch
  // after the update was created. Refusing here keeps the user's pause and the pending edits.
  if (applyEdits && target.runtimeBackend === 'nomad' && !isPinnedImageRef(targetImageRef)) {
    return err({
      code: 'agent.update_no_target',
      message: 'Pending edits cannot be applied on Nomad: the agent image is not pinned. Ask an operator to set an image pin, then resume.',
    });
  }

  return ok(await repo.createAgentUpdate({
    id: crypto.randomUUID(),
    agentId,
    sourceSessionId: current.id,
    targetImageRef,
    // The user's pause is captured here, under the row lock, so the worker compares against what was paused.
    meta: userPause
      ? {
        requestedBy: userId,
        sourceKind: 'paused',
        runtimeBackend: target.runtimeBackend,
        reason: 'apply_edits',
        pausedUserState: userPause,
        // Captured under the same row lock, so the baseline matches the config the update starts from.
        appliedBaseline: await captureAppliedBaseline(tx, agent),
      }
      : { requestedBy: userId, sourceKind: 'active', runtimeBackend: target.runtimeBackend },
  }));
}

/** Reads an update owned by the user's agent. Returns `agent.update_not_found` for another agent's update. */
export async function getAgentUpdateForUser(
  db: Database,
  agentId: string,
  userId: string,
  updateId: string,
): Promise<Result<{ update: AgentUpdateRow }, AgentLifecycleError>> {
  try {
    const [agent] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.userId, userId)));
    if (!agent) {
      return err({ code: 'agent.not_found', message: 'Agent not found' });
    }

    const update = await new AgentRepository(db).getAgentUpdate(updateId);
    if (!update || update.agentId !== agentId) {
      return err({ code: 'agent.update_not_found', message: 'Update not found' });
    }
    return ok({ update });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error reading agent update',
    });
  }
}

/** Requests cancel. The repository only accepts pre-promotion states, so a promoted update is refused. */
export async function cancelAgentUpdate(
  db: Database,
  agentId: string,
  userId: string,
  updateId: string,
): Promise<Result<{ update: AgentUpdateRow }, AgentLifecycleError>> {
  const read = await getAgentUpdateForUser(db, agentId, userId, updateId);
  if (!read.ok) return read;

  try {
    const repo = new AgentRepository(db);
    const accepted = await repo.requestAgentUpdateCancel(updateId, userId);
    if (!accepted) {
      return err({ code: 'agent.update_not_cancellable', message: 'update can no longer be cancelled' });
    }
    return ok({ update: (await repo.getAgentUpdate(updateId)) ?? read.data.update });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error cancelling agent update',
    });
  }
}

