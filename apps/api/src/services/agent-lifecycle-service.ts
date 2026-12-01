import crypto from 'node:crypto';
import { eq, and, inArray, notInArray } from 'drizzle-orm';
import type { Database, DatabaseTransaction, AgentUpdateRow } from '@herobids/db';
import { agents, agentRuntimeSessions, agentUpdates, users, AgentRepository, AGENT_UPDATE_TERMINAL_STATES } from '@herobids/db';
import { isPinnedImageRef, normalizePersistedAiModelConfig, resolveEffectiveLlmSelection, type ModelDefaults } from '@herobids/domain';
import { ok, err, type Result } from '@herobids/domain';
import type { ExternalBackendClient } from '@herobids/domain/external-backend';
import { ensurePublishedBlueprintForAgent } from './agent-blueprint-sync-service.js';
import { recomputeBlueprintPerformanceScore } from './blueprint-performance-scorer.js';

// ── Error types ───────────────────────────────────────────────────────────

export type AgentLifecycleError =
  | { code: 'agent.not_found'; message: string }
  | { code: 'agent.not_owned'; message: string }
  | { code: 'agent.invalid_status'; message: string; currentStatus: string }
  | { code: 'agent.model_selection_incomplete'; message: string }
  | { code: 'agent.skill_portability'; message: string }
  | { code: 'agent.update_in_progress'; message: string; updateId: string }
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
        .select({ status: agents.status, modelPolicy: agents.modelPolicy })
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

      // Claim the agent atomically (stopped → starting)
      const [claimedAgent] = await tx
        .update(agents)
        .set({
          status: 'starting',
          pauseState: null,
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
            .set({ status: 'stopped', updatedAt: new Date() })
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

export async function resumeAgent(
  db: Database,
  agentId: string,
  userId: string,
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

      const activeUpdateId = await findActiveUpdateId(tx, agentId);
      if (activeUpdateId) {
        return { kind: 'update_in_progress' as const, updateId: activeUpdateId };
      }

      if (agent.status !== 'paused') {
        return { kind: 'not_paused' as const, currentStatus: agent.status };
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

    return ok({ status: 'active' });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error resuming agent',
    });
  }
}

// ── Stop ──────────────────────────────────────────────────────────────────

export async function stopAgent(
  db: Database,
  agentId: string,
  userId: string,
  tradertonReadClient?: ExternalBackendClient,
  tradertonReadTimeoutMs?: number,
): Promise<Result<{ status: string }, AgentLifecycleError>> {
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

    // Fire-and-forget: recompute blueprint performance score after agent stop.
    // The blueprintId is captured from the transaction result above.
    // Isolated in its own try/catch to prevent synchronous throw from
    // corrupting the stop result (matches pattern in startAgent).
    const stoppedBlueprintId = result.kind === 'stopped' ? result.blueprintId : undefined;
    if (stoppedBlueprintId) {
      try {
        recomputeBlueprintPerformanceScore(db, stoppedBlueprintId, tradertonReadClient, tradertonReadTimeoutMs).catch((err) => {
          console.error('Failed to recompute blueprint performance score on agent stop', { err, agentId });
        });
      } catch {
        // noop
      }
    }

    return ok({ status: 'stopped' });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error stopping agent',
    });
  }
}

// ── Update ────────────────────────────────────────────────────────────────

export interface AgentUpdateTarget {
  /** Runtime backend the API is configured for. Current and latest images only compare within one backend. */
  runtimeBackend: string;
  /** Operator-pinned image a new launch would use. Null when no pin is configured. */
  latestImageRef: string | null;
}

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
 */
export async function requestAgentUpdate(
  db: Database,
  agentId: string,
  userId: string,
  target: AgentUpdateTarget,
): Promise<Result<{ update: AgentUpdateRow; created: boolean }, AgentLifecycleError>> {
  try {
    return await db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ status: agents.status })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .for('update');
      if (!agent) {
        return err({ code: 'agent.not_found', message: 'Agent not found' });
      }

      const repo = new AgentRepository(tx);
      const active = await repo.getActiveAgentUpdate(agentId);
      if (active) {
        return ok({ update: active, created: false });
      }

      // The update pauses the agent itself, so only an active agent can start one. A paused agent is a user
      // pause (the update's own pause belongs to an active update, returned above) and is never taken over.
      const current = await repo.getCurrentSession(agentId);
      if (agent.status !== 'active' || !current) {
        return err({ code: 'agent.update_not_running', message: 'update is available only while the agent is active' });
      }
      if (!target.latestImageRef) {
        return err({ code: 'agent.update_no_target', message: 'no operator image pin is configured for this backend' });
      }
      if (current.imageRef === target.latestImageRef) {
        return err({ code: 'agent.update_not_available', message: 'agent already runs the latest image' });
      }

      return ok(await repo.createAgentUpdate({
        id: crypto.randomUUID(),
        agentId,
        sourceSessionId: current.id,
        targetImageRef: target.latestImageRef,
        meta: { requestedBy: userId, sourceKind: 'active', runtimeBackend: target.runtimeBackend },
      }));
    });
  } catch (cause) {
    return err({
      code: 'agent.internal_error',
      message: cause instanceof Error ? cause.message : 'Unexpected error requesting agent update',
    });
  }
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

