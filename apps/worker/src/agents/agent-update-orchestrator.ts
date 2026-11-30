import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { isStoppedSourceUpdateRefused, type AgentRepository, type AgentUpdateRow, type AgentUpdateState } from '@herobids/db';
import type { Result, RuntimeCandidateLaunchConfig } from '@herobids/domain';
import { err, ok, runtimeError } from '@herobids/domain';
import { createLogger } from '../logger.js';
import { getWorkspaceQuotaBytes } from '../tools/file-limits.js';
import { errorKind, handoverAgentRuntime, type HandoverDeps, type HandoverError, type HandoverStage } from './handover.js';

const logger = createLogger('agent-update-orchestrator');

/** Update ids executing in this process. The container sweep must not fail or thaw rows these still own. */
const liveUpdateIds = new Set<string>();

/** True while this process is executing the update. Sweep recovery skips such rows. */
export function isAgentUpdateLive(updateId: string): boolean {
  return liveUpdateIds.has(updateId);
}

const QUIESCENCE_TIMEOUT_CODE = 'agent.update_quiescence_timeout';

export type AgentUpdateErrorCode =
  | 'agent.update_in_progress'
  | 'agent.update_not_found'
  | 'agent.update_not_cancellable'
  | 'agent.update_no_source'
  | 'agent.update_source_unreadable'
  | 'agent.update_workspace_too_large'
  | 'agent.update_quiescence_timeout'
  | 'agent.update_handover_failed'
  | 'agent.update_stopped_source_unsupported';

export interface AgentUpdateError {
  code: AgentUpdateErrorCode;
  message: string;
  /** Set when the error refers to an existing in-flight update. */
  updateId?: string;
}

type OrchestratorRuntime = HandoverDeps['runtime'];

type OrchestratorRepository = HandoverDeps['repository'] & Pick<
  AgentRepository,
  | 'createAgentUpdate'
  | 'getAgentUpdate'
  | 'transitionAgentUpdate'
  | 'requestAgentUpdateCancel'
  | 'listRequestedAgentUpdates'
  | 'claimRequestedAgentUpdate'
  | 'getCurrentSession'
  | 'getLatestStoppedSession'
  | 'getSession'
  | 'updateSession'
  | 'withAgentLock'
>;

export interface AgentUpdateOrchestratorDeps {
  runtime: OrchestratorRuntime;
  repository: OrchestratorRepository;
  redis: Redis;
  /** Runtime backend of this worker. A stopped Docker source is refused; other backends complete with a warning. */
  runtimeBackend: string;
  /** Builds a candidate launch config. `image` overrides the default image (update target or previous digest). */
  buildCandidateConfig: (candidateSessionId: string, updateShortId: string, image?: string) =>
    RuntimeCandidateLaunchConfig | Promise<RuntimeCandidateLaunchConfig>;
  /** Max wait for the source container to freeze before the update is aborted (ms). */
  quiesceTimeoutMs: number;
  /** How long a replaced runtime is kept for rollback after promotion (ms). */
  rollbackWindowMs: number;
  /** Workspace size ceiling in bytes. Defaults to the AGENT_WORKSPACE_QUOTA_MB quota. */
  workspaceQuotaBytes?: () => number;
}

interface ResolvedSource {
  kind: 'active' | 'stopped';
  session: { id: string; runtimeRef: string | null; imageDigest: string | null };
}

/** Pre-promotion gate stages mapped to the update transition that must succeed before the stage runs. */
const STAGE_TRANSITIONS: Partial<Record<HandoverStage, { from: AgentUpdateState; to: AgentUpdateState; refuseIfCancelRequested: boolean }>> = {
  start_candidate: { from: 'quiescing', to: 'starting_candidate', refuseIfCancelRequested: true },
  transfer: { from: 'starting_candidate', to: 'transferring', refuseIfCancelRequested: true },
  candidate_manifest: { from: 'transferring', to: 'verifying', refuseIfCancelRequested: true },
  promote: { from: 'verifying', to: 'promoting', refuseIfCancelRequested: true },
  // Post-promotion stages ignore cancel: the promotion has already committed.
  retire: { from: 'promoting', to: 'retiring', refuseIfCancelRequested: false },
  resume_source: { from: 'retiring', to: 'resuming', refuseIfCancelRequested: false },
};

/**
 * Refused before any side effect. Docker Start removes the canonical container, so a workspace kept in a
 * stopped container does not survive the user's next Start.
 */
const STOPPED_SOURCE_UNSUPPORTED: AgentUpdateError = {
  code: 'agent.update_stopped_source_unsupported',
  message: "a stopped agent's update is not available yet because Docker Start discards the workspace",
};

/** Short, collision-resistant suffix for candidate container names. */
function updateShortId(updateId: string): string {
  return updateId.replace(/-/g, '').slice(0, 8);
}

export class AgentUpdateOrchestrator {
  private reconciling = false;

  constructor(private readonly deps: AgentUpdateOrchestratorDeps) {}

  /**
   * Creates the update record. Single-flight: when a non-terminal update exists for the agent,
   * returns `agent.update_in_progress` with that update's id instead of creating a second one.
   * Call {@link executeUpdate} with the returned id to run it.
   * The source read and the insert run under the agent row lock, like the API path.
   */
  async requestUpdate(input: {
    agentId: string;
    requestedBy: string;
    targetImageRef?: string | null;
  }): Promise<Result<AgentUpdateRow, AgentUpdateError>> {
    return this.deps.repository.withAgentLock(input.agentId, async (locked) => {
      const source = await this.resolveSource(locked, input.agentId);
      if (!source) {
        return err({ code: 'agent.update_no_source', message: 'agent has no current or stopped runtime' });
      }
      if (source.kind === 'stopped' && isStoppedSourceUpdateRefused(this.deps.runtimeBackend)) {
        return err(STOPPED_SOURCE_UNSUPPORTED);
      }
      const id = randomUUID();
      const { update, created } = await locked.createAgentUpdate({
        id,
        agentId: input.agentId,
        sourceSessionId: source.session.id,
        targetImageRef: input.targetImageRef ?? null,
        meta: { requestedBy: input.requestedBy, sourceKind: source.kind, runtimeBackend: this.deps.runtimeBackend },
      });
      if (!created) {
        return err({
          code: 'agent.update_in_progress',
          message: 'an update is already in progress for this agent',
          updateId: update.id,
        });
      }
      if (source.kind === 'active') return ok(update);
      // A stopped non-Docker source has no workspace to carry over, so there is no runtime work to run.
      await locked.transitionAgentUpdate(id, 'requested', 'done', { meta: { noWorkspaceToCarryOver: true } });
      return ok((await locked.getAgentUpdate(id)) ?? update);
    });
  }

  /**
   * Records a cancel request. Allowed only before promotion (Q6). The request takes effect at the
   * next stage gate, so an update that has already promoted cannot be cancelled.
   */
  async cancelUpdate(updateId: string, requestedBy: string): Promise<Result<AgentUpdateRow, AgentUpdateError>> {
    const row = await this.deps.repository.getAgentUpdate(updateId);
    if (!row) return err({ code: 'agent.update_not_found', message: 'update not found', updateId });
    const recorded = await this.deps.repository.requestAgentUpdateCancel(updateId, requestedBy);
    if (!recorded) {
      return err({ code: 'agent.update_not_cancellable', message: 'update is past the point of cancellation', updateId });
    }
    return ok((await this.deps.repository.getAgentUpdate(updateId)) ?? row);
  }

  /**
   * Claims requested updates and runs them one at a time in this process. The claim is a compare-and-set,
   * so a second poller cannot run the same row. A cancel recorded before the claim ends the row without
   * quiescing the agent, since nothing has been frozen yet.
   */
  async reconcileAgentUpdates(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const requested = await this.deps.repository.listRequestedAgentUpdates();
      for (const row of requested) {
        const claimed = await this.deps.repository.claimRequestedAgentUpdate(row.id, new Date());
        if (!claimed) continue;
        if (row.meta?.['cancelRequestedAt']) {
          await this.recordTerminal(row.id, row, 'cancelled', 'cancelled');
          continue;
        }
        await this.executeUpdate(row.id);
      }
    } catch (cause) {
      logger.error({ error: errorKind(cause) }, 'agent update poll failed');
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Runs a requested update to a terminal state. Never throws for expected failures: each one is
   * recorded on the update row. Returns the final row, or the unchanged row when it was not in `requested`.
   */
  async executeUpdate(updateId: string): Promise<AgentUpdateRow | null> {
    const row = await this.deps.repository.getAgentUpdate(updateId);
    if (!row || row.state !== 'requested') return row;
    liveUpdateIds.add(updateId);
    try {
      return await this.run(row);
    } catch (cause) {
      logger.error({ updateId, agentId: row.agentId, error: errorKind(cause) }, 'agent update crashed');
      return this.holdIfPastPromotion(row, cause);
    } finally {
      liveUpdateIds.delete(updateId);
    }
  }

  /**
   * A crash before the promotion commits is left for the startup sweep. A crash after it is never recovered
   * automatically: the restore gate and rename need the operator, so the row is held as update_failed.
   */
  private async holdIfPastPromotion(row: AgentUpdateRow, cause: unknown): Promise<AgentUpdateRow | null> {
    const { repository } = this.deps;
    const current = await repository.getAgentUpdate(row.id);
    if (!current) return null;
    const currentSession = await repository.getCurrentSession(row.agentId);
    const promoted = current.state === 'retiring'
      || current.state === 'resuming'
      || (current.state === 'promoting' && currentSession !== null && currentSession.id !== row.sourceSessionId);
    if (!promoted) return current;
    logger.error(
      { alert: 'operator_action_required', updateId: row.id, agentId: row.agentId, state: current.state, error: errorKind(cause) },
      'agent update crashed after promotion; held for operator',
    );
    return this.recordTerminal(row.id, current, 'update_failed', 'crashed_after_promotion');
  }

  private async run(row: AgentUpdateRow): Promise<AgentUpdateRow | null> {
    const { repository } = this.deps;
    const id = row.id;

    const source = await this.resolveSource(this.deps.repository, row.agentId);
    if (!source) return this.failBeforePromotion(id, 'agent.update_no_source');
    if (source.kind === 'stopped') {
      if (isStoppedSourceUpdateRefused(this.deps.runtimeBackend)) {
        return this.failBeforePromotion(id, STOPPED_SOURCE_UNSUPPORTED.code);
      }
      await repository.transitionAgentUpdate(id, 'requested', 'done', { meta: { noWorkspaceToCarryOver: true } });
      return repository.getAgentUpdate(id);
    }
    const sourceRef = source.session.runtimeRef;
    if (!sourceRef) return this.failBeforePromotion(id, 'agent.update_source_unreadable');

    // Size pre-check runs before quiescing, so an oversized workspace is refused without pausing the agent.
    const manifest = await this.deps.runtime.computeWorkspaceManifest(sourceRef);
    if (!manifest.ok) {
      return this.failBeforePromotion(id, 'agent.update_source_unreadable', { code: manifest.error.code });
    }
    const totalBytes = manifest.data.reduce((sum, entry) => sum + entry.size, 0);
    const quota = (this.deps.workspaceQuotaBytes ?? getWorkspaceQuotaBytes)();
    if (totalBytes > quota) {
      return this.failBeforePromotion(id, 'agent.update_workspace_too_large', { bytes: totalBytes, limitBytes: quota });
    }

    const quiescing = await repository.transitionAgentUpdate(
      id, 'requested', 'quiescing',
      { meta: { sourceKind: source.kind, sourceSessionId: source.session.id }, sourceSessionId: source.session.id },
      { refuseIfCancelRequested: true },
    );
    if (!quiescing) return this.failBeforePromotion(id, 'agent.update_handover_failed');

    const handover = await handoverAgentRuntime({
      runtime: this.guardedRuntime(),
      repository,
      redis: this.deps.redis,
      buildCandidateConfig: (candidateSessionId, shortId) =>
        this.deps.buildCandidateConfig(candidateSessionId, shortId, row.targetImageRef ?? undefined),
      onStage: (stage) => this.onStage(id, stage),
    }, {
      agentId: row.agentId,
      sourceSessionId: source.session.id,
      sourceRuntimeRef: sourceRef,
      updateShortId: updateShortId(id),
    });

    if (handover.ok) {
      const result = handover.data;
      const current = await repository.getAgentUpdate(id);
      if (!current) {
        // The stage transitions only reach 'resuming' when the update row exists, so a missing row here is unexpected.
        // Close the promoted update as failed from its last known state rather than guessing a new one.
        logger.error({ alert: 'operator_action_required', updateId: id, agentId: row.agentId }, 'update row missing at done transition');
        await repository.transitionAgentUpdate(id, 'resuming', 'update_failed', { failureReason: 'done_row_missing' });
        return repository.getAgentUpdate(id);
      }
      const now = new Date();
      const done = await repository.transitionAgentUpdate(id, current.state, 'done', {
        candidateSessionId: result.candidateSessionId,
        promotedSessionId: result.candidateSessionId,
        promotedAt: now,
        rollbackUntil: new Date(now.getTime() + this.deps.rollbackWindowMs),
        targetImageDigest: result.imageDigest,
        meta: { sourceRetired: result.sourceRetired, sourceStillRunning: result.sourceStillRunning },
      });
      if (!done) {
        // Promotion succeeded but the row could not be closed. Fail closed so the lock is released.
        logger.error({ alert: 'operator_action_required', updateId: id, agentId: row.agentId }, 'done transition lost');
        return this.recordTerminal(id, await repository.getAgentUpdate(id), 'update_failed', 'done_transition_lost');
      }
      logger.info({ updateId: id, agentId: row.agentId, candidateSessionId: result.candidateSessionId }, 'agent update done');
      return repository.getAgentUpdate(id);
    }

    const failure = handover.error;
    const current = await repository.getAgentUpdate(id);
    if (failure.stage === 'promote_unknown') {
      return this.recordTerminal(id, current, 'update_failed', 'promote_unknown');
    }
    if (!failure.promoted) {
      const code: AgentUpdateErrorCode = failure.code === QUIESCENCE_TIMEOUT_CODE
        ? 'agent.update_quiescence_timeout'
        : 'agent.update_handover_failed';
      return this.failBeforePromotion(id, code);
    }
    return this.reverseAfterPromotion(row, failure, source.session.id);
  }

  /**
   * Post-promotion failure: the candidate is already current. Run a reverse handover from it to a
   * runtime on the previous digest, carrying the same workspace. The old runtime is left stopped
   * and held (update_failed keeps it) if the reverse also fails.
   */
  private async reverseAfterPromotion(row: AgentUpdateRow, failure: HandoverError, sourceSessionId: string | null): Promise<AgentUpdateRow | null> {
    const { repository } = this.deps;
    const id = row.id;
    const candidateSessionId = failure.candidateSessionId;
    const current = await repository.getAgentUpdate(id);
    const stateNow: AgentUpdateState = current?.state ?? 'promoting';
    if (!candidateSessionId || !sourceSessionId) {
      logger.error(
        { alert: 'operator_action_required', updateId: id, stage: failure.stage },
        'post-promotion failure without candidate; update held for operator',
      );
      return this.recordTerminal(id, current, 'update_failed', 'promotion_state_unknown');
    }
    const now = new Date();
    await repository.transitionAgentUpdate(id, stateNow, stateNow, {
      promotedSessionId: candidateSessionId,
      promotedAt: now,
      meta: { forwardFailedStage: failure.stage },
    });

    // The forward handover may have left the agent paused for the update. Clear it so the reverse can pause it.
    // This only clears the DB pause. The candidate's restore gate opened during the forward handover, so the
    // candidate is already live on this path. The reverse re-pauses the agent before it freezes the candidate.
    await repository.resumeAfterUpdate(row.agentId);

    const candidate = await repository.getSession(candidateSessionId);
    const previous = await repository.getSession(sourceSessionId);
    if (!candidate?.runtimeRef || !previous?.imageDigest) {
      logger.error(
        { alert: 'operator_action_required', updateId: id, stage: failure.stage },
        'reverse handover unavailable: missing candidate ref or previous digest',
      );
      return this.recordTerminal(id, await repository.getAgentUpdate(id), 'update_failed', 'reverse_unavailable');
    }
    const previousDigest = previous.imageDigest;

    const reverse = await handoverAgentRuntime({
      runtime: this.guardedRuntime(),
      repository,
      redis: this.deps.redis,
      buildCandidateConfig: (reverseSessionId, shortId) =>
        this.deps.buildCandidateConfig(reverseSessionId, shortId, previousDigest),
    }, {
      agentId: row.agentId,
      sourceSessionId: candidateSessionId,
      sourceRuntimeRef: candidate.runtimeRef,
      updateShortId: `${updateShortId(id)}r`,
    });

    const latest = await repository.getAgentUpdate(id);
    if (reverse.ok) {
      const reverseNow = new Date();
      await repository.transitionAgentUpdate(id, latest?.state ?? stateNow, 'failed', {
        rollbackSessionId: reverse.data.candidateSessionId,
        rollbackUntil: new Date(reverseNow.getTime() + this.deps.rollbackWindowMs),
        failureReason: `rolled_back_after_${failure.stage}`,
        meta: { reverseHandoverDigest: previousDigest },
      });
      logger.warn({ updateId: id, agentId: row.agentId, rollbackSessionId: reverse.data.candidateSessionId }, 'agent update rolled back to previous digest');
      return repository.getAgentUpdate(id);
    }

    // The verified runtime is current after a failed reverse. Clear the update pause so the agent is not left
    // stuck; a pause the user set is not software_update, so the repository leaves it in place.
    let resumed = false;
    try {
      resumed = await repository.resumeAfterUpdate(row.agentId);
    } catch (cause) {
      logger.error({ updateId: id, agentId: row.agentId, error: errorKind(cause) }, 'failed to clear update pause after reverse failure');
    }
    logger.error(
      {
        alert: 'operator_action_required',
        updateId: id,
        agentId: row.agentId,
        forwardStage: failure.stage,
        reverseStage: reverse.error.stage,
        resumed,
      },
      'reverse handover failed; update held for operator, old container kept for manual recovery',
    );
    return this.recordTerminal(id, latest, 'update_failed', 'reverse_failed', {
      ...(reverse.error.candidateSessionId ? { rollbackSessionId: reverse.error.candidateSessionId } : {}),
      meta: {
        errorCode: 'agent.update_handover_failed',
        errorStage: reverse.error.stage,
        forwardStage: failure.stage,
      },
    });
  }

  /** Stage gate. Pre-promotion refusals abort the handover; post-promotion results are ignored by it. */
  private async onStage(updateId: string, stage: HandoverStage): Promise<boolean> {
    const transition = STAGE_TRANSITIONS[stage];
    if (!transition) return true;
    const moved = await this.deps.repository.transitionAgentUpdate(
      updateId,
      transition.from,
      transition.to,
      {},
      { refuseIfCancelRequested: transition.refuseIfCancelRequested },
    );
    if (!moved) logger.warn({ updateId, stage }, 'update stage transition refused');
    return moved;
  }

  /**
   * Ends a pre-promotion update. A recorded cancel wins over the failure, so the caller sees the
   * outcome the operator asked for.
   */
  private async failBeforePromotion(
    updateId: string,
    code: AgentUpdateErrorCode,
    detail: Record<string, string | number | undefined> = {},
  ): Promise<AgentUpdateRow | null> {
    const row = await this.deps.repository.getAgentUpdate(updateId);
    logger.warn({ updateId, code, ...detail }, 'agent update ended before promotion');
    if (!row) return null;
    const cancelled = Boolean(row.meta?.['cancelRequestedAt']);
    return this.recordTerminal(updateId, row, cancelled ? 'cancelled' : 'failed', cancelled ? 'cancelled' : code);
  }

  private async recordTerminal(
    updateId: string,
    row: AgentUpdateRow | null,
    to: 'failed' | 'cancelled' | 'update_failed',
    failureReason: string,
    extra: { rollbackSessionId?: string; meta?: Record<string, unknown> } = {},
  ): Promise<AgentUpdateRow | null> {
    const from = row?.state ?? 'requested';
    const moved = await this.deps.repository.transitionAgentUpdate(updateId, from, to, { failureReason, ...extra });
    if (!moved) logger.error({ updateId, from, to }, 'terminal transition lost a compare-and-set race');
    return this.deps.repository.getAgentUpdate(updateId);
  }

  /** Active source: the freeze is raced against the quiescence timeout. The runtime port is unchanged. */
  private guardedRuntime(): OrchestratorRuntime {
    const { runtime } = this.deps;
    return {
      startCandidate: runtime.startCandidate.bind(runtime),
      transferWorkspace: runtime.transferWorkspace.bind(runtime),
      computeWorkspaceManifest: runtime.computeWorkspaceManifest.bind(runtime),
      retire: runtime.retire.bind(runtime),
      stop: runtime.stop.bind(runtime),
      rename: runtime.rename.bind(runtime),
      discardCandidate: runtime.discardCandidate.bind(runtime),
      thaw: runtime.thaw.bind(runtime),
      freeze: (runtimeRef) => this.freezeWithTimeout(runtimeRef),
    };
  }

  private async freezeWithTimeout(runtimeRef: string): ReturnType<OrchestratorRuntime['freeze']> {
    const { runtime, quiesceTimeoutMs } = this.deps;
    const pending = runtime.freeze(runtimeRef);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), quiesceTimeoutMs);
    });
    let outcome: Awaited<typeof pending> | 'timeout';
    try {
      outcome = await Promise.race([pending, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome !== 'timeout') return outcome;

    // The freeze may still land after we give up. Thaw it so a late freeze cannot leave the source frozen.
    pending
      .then(async (late) => {
        if (late.ok) {
          const thawed = await runtime.thaw(runtimeRef);
          if (!thawed.ok) logger.error({ runtimeRef, code: thawed.error.code }, 'failed to thaw late-frozen source');
        }
      })
      .catch((cause: unknown) => logger.error({ runtimeRef, error: errorKind(cause) }, 'late freeze check failed'));
    return err(runtimeError(QUIESCENCE_TIMEOUT_CODE, 'quiescence_timeout'));
  }

  /** Current session first, then the latest stopped one. Standby sessions are never current. */
  private async resolveSource(repo: OrchestratorRepository, agentId: string): Promise<ResolvedSource | null> {
    const current = await repo.getCurrentSession(agentId);
    if (current) return { kind: 'active', session: current };
    const stopped = await repo.getLatestStoppedSession(agentId);
    if (stopped) return { kind: 'stopped', session: stopped };
    return null;
  }
}
