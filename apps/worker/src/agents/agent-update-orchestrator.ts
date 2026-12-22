import { createHash, randomUUID } from 'node:crypto';
import { type AgentPauseState, type AgentRepository, type AgentUpdateRow, type AgentUpdateState, isUserPauseState, type SkillPinMove } from '@herobids/db';
import type { Result, RuntimeCandidateLaunchConfig } from '@herobids/domain';
import { err, ok, RUNTIME_ERROR_CODES, SYSTEM_SKILLS } from '@herobids/domain';
import { createLogger } from '../logger.js';
import { getWorkspaceQuotaBytes } from '../tools/file-limits.js';
import { leaveRecordedPins, reapplyPins, restoreRecordedPins } from './agent-update-skill-pins.js';
import { canonicalContainerName } from './docker-agent-manager.js';
import { agentJobId } from './nomad-runtime-adapter.js';
import {
  type BillingRefusalCode,
  errorKind,
  handoverAgentRuntime,
  isBillingRefusalCode,
  UPDATE_AGENT_BUSY_CODE,
  UPDATE_TRANSFER_FAILED_CODE,
  type HandoverDeps,
  type HandoverError,
  type HandoverStage,
} from './handover.js';

const logger = createLogger('agent-update-orchestrator');

/** Update ids executing in this process. The container sweep must not fail or resume rows these still own. */
const liveUpdateIds = new Set<string>();

/** True while this process is executing the update. Sweep recovery skips such rows. */
export function isAgentUpdateLive(updateId: string): boolean {
  return liveUpdateIds.has(updateId);
}

export type AgentUpdateErrorCode =
  | 'agent.update_in_progress'
  | 'agent.update_not_found'
  | 'agent.update_not_cancellable'
  | 'agent.update_not_running'
  | 'agent.update_source_unreadable'
  | 'agent.update_workspace_too_large'
  | 'agent.update_agent_busy'
  | 'agent.update_workspace_transfer_failed'
  | 'agent.update_handover_failed'
  /** A candidate launch refused by billing (apply-edits updates only). The same codes a session start reports. */
  | BillingRefusalCode;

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
  | 'getSession'
  | 'updateSession'
  | 'withAgentLock'
  | 'pauseAgentForUpdate'
  | 'resumeAgentAfterUpdate'
  | 'getUserPauseState'
  | 'completeApplyEditsUpdate'
  | 'repinSystemSkillAssignments'
  | 'restoreSkillAssignments'
  | 'recordSkillPinMoves'
  | 'mergeAgentUpdateMeta'
>;

export interface AgentUpdateOrchestratorDeps {
  runtime: OrchestratorRuntime;
  repository: OrchestratorRepository;
  /** Runtime backend of this worker. Used for the audit trail. */
  runtimeBackend: string;
  /** Builds a candidate launch config. `image` overrides the default image (update target or previous digest). */
  buildCandidateConfig: (
    candidateSessionId: string,
    updateShortId: string,
    image?: string,
    options?: { checkBilling?: boolean },
  ) => RuntimeCandidateLaunchConfig | Promise<RuntimeCandidateLaunchConfig>;
  /** Workspace size ceiling in bytes. Defaults to the AGENT_WORKSPACE_QUOTA_MB quota. */
  workspaceQuotaBytes?: () => number;
}


/** Pre-promotion gate stages mapped to the update transition that must succeed before the stage runs. */
const STAGE_TRANSITIONS: Partial<Record<HandoverStage, { from: AgentUpdateState; to: AgentUpdateState; refuseIfCancelRequested: boolean }>> = {
  start_candidate: { from: 'requested', to: 'starting_candidate', refuseIfCancelRequested: true },
  transfer: { from: 'starting_candidate', to: 'transferring', refuseIfCancelRequested: true },
  verify: { from: 'transferring', to: 'verifying', refuseIfCancelRequested: true },
  promote: { from: 'verifying', to: 'promoting', refuseIfCancelRequested: true },
  // Post-promotion stages ignore cancel: the promotion has already committed.
  retire: { from: 'promoting', to: 'retiring', refuseIfCancelRequested: false },
};

/** Update states from which the source runtime is still the current one (nothing has been promoted yet). */
const PRE_PROMOTION_STATES: ReadonlySet<AgentUpdateState> = new Set([
  'requested', 'starting_candidate', 'transferring', 'verifying', 'promoting',
]);

/** `meta.reason` of an update started from the user's pause to apply pending edits. It keeps that pause (see run). */
const APPLY_EDITS_REASON = 'apply_edits';

/** Outcome of lifting an apply-edits update's user pause in the same transaction as its `done` transition. */
type EditPauseLift = 'lifted' | 'not_paused' | 'pause_changed';

function isApplyEdits(row: Pick<AgentUpdateRow, 'meta'>): boolean {
  return row.meta?.['reason'] === APPLY_EDITS_REASON;
}

/** Short, collision-resistant suffix for candidate container names. */
function updateShortId(updateId: string): string {
  return updateId.replace(/-/g, '').slice(0, 8);
}

/** Rollback candidates need their own 8-hex ID (Nomad job IDs are fixed-format). Derived, so retries reuse it. */
function reverseUpdateShortId(updateId: string): string {
  return createHash('sha256').update(`${updateId}:reverse`).digest('hex').slice(0, 8);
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
      const source = await locked.getCurrentSession(input.agentId);
      if (!source) {
        return err({ code: 'agent.update_not_running', message: 'update is available only while the agent is running' });
      }
      const { update, created } = await locked.createAgentUpdate({
        id: randomUUID(),
        agentId: input.agentId,
        sourceSessionId: source.id,
        targetImageRef: input.targetImageRef ?? null,
        meta: { requestedBy: input.requestedBy, sourceKind: 'active', runtimeBackend: this.deps.runtimeBackend },
      });
      if (!created) {
        return err({
          code: 'agent.update_in_progress',
          message: 'an update is already in progress for this agent',
          updateId: update.id,
        });
      }
      return ok(update);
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
   * so a second poller cannot run the same row. A cancel recorded before the claim ends the row before
   * any candidate starts.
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
      // Awaited on purpose: `finally` clears the live flag, which the handler needs set.
      try {
        return await this.holdIfPastPromotion(row, cause);
      } catch (handlerCause) {
        // Its DB reads failed, so the update's outcome is unknown: leave the row for the sweep and tell the operator.
        logger.error(
          { alert: 'operator_action_required', updateId, agentId: row.agentId, error: errorKind(handlerCause) },
          'agent update crash handler failed; update left for operator',
        );
        await this.logPinsLeft(row, 'crash_handler_failed');
        return null;
      }
    } finally {
      liveUpdateIds.delete(updateId);
    }
  }

  /**
   * A crash before the promotion commits is left for the startup sweep. A crash after it is never recovered
   * automatically: the rename and the session state need the operator, so the row is held as update_failed.
   */
  private async holdIfPastPromotion(row: AgentUpdateRow, cause: unknown): Promise<AgentUpdateRow | null> {
    const { repository } = this.deps;
    const current = await repository.getAgentUpdate(row.id);
    if (!current) return null;
    const currentSession = await repository.getCurrentSession(row.agentId);
    // The passed row predates the first stage gate, which records the source resolved at execute time.
    const sourceSessionId = current.sourceSessionId;
    const promoted = current.state === 'retiring'
      || (current.state === 'promoting' && currentSession !== null && currentSession.id !== sourceSessionId);
    // A crash during a reverse handover may be classified as promoted here, so pins are then conservatively left (logged).
    if (!promoted) {
      // A terminal row already settled the pause (the agent is resumed before the terminal transition).
      if (PRE_PROMOTION_STATES.has(current.state)) {
        // 'promoting' without the source as current session means the promotion outcome cannot be proven.
        const sourceCurrent = current.state !== 'promoting' || currentSession?.id === sourceSessionId;
        if (sourceCurrent) await this.restorePinsIfMoved(row, 'crashed_before_promotion');
        else await this.logPinsLeft(row, 'promotion_outcome_unknown');
        await this.settlePause(row, sourceCurrent, sourceCurrent ? 'crashed_before_promotion' : 'promotion_outcome_unknown');
      }
      return current;
    }
    logger.error(
      { alert: 'operator_action_required', updateId: row.id, agentId: row.agentId, state: current.state, error: errorKind(cause) },
      'agent update crashed after promotion; held for operator',
    );
    await this.logPinsLeft(row, 'crashed_after_promotion');
    return this.recordTerminal(row.id, current, 'update_failed', 'crashed_after_promotion');
  }

  private async run(row: AgentUpdateRow): Promise<AgentUpdateRow | null> {
    const { repository } = this.deps;
    const id = row.id;

    // A cancel recorded before the run starts ends the update without pausing the agent.
    if (row.meta?.['cancelRequestedAt']) return this.recordTerminal(id, row, 'cancelled', 'cancelled');

    // The pause comes first so the old runtime stops taking work before anything else happens. A pause that
    // changed no row means the agent is not active (stopped, crashed or paused by the user): refuse with no side
    // effect, and never resume (there is no pause of ours to lift).
    // An apply-edits update starts from the user's pause and never takes over agents.pauseState. The pause it keeps
    // is the snapshot the API wrote on the row; the agent must still hold exactly that pause.
    const paused = isApplyEdits(row)
      ? await this.userPauseStillHeld(row)
      : await repository.pauseAgentForUpdate(row.agentId);
    if (!paused) {
      return this.failBeforePromotion(id, 'agent.update_not_running', {}, undefined, false);
    }

    const source = await this.deps.repository.getCurrentSession(row.agentId);
    if (!source) return this.failBeforePromotion(id, 'agent.update_not_running');
    const sourceRef = source.runtimeRef ?? this.deriveSourceRef(row.agentId);
    if (!sourceRef) return this.failBeforePromotion(id, 'agent.update_source_unreadable');

    // Size pre-check runs before any candidate starts, so an oversized workspace is refused cheaply.
    const manifest = await this.deps.runtime.computeWorkspaceManifest(sourceRef);
    if (!manifest.ok) {
      if (manifest.error.code === RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE) {
        return this.failBeforePromotion(id, 'agent.update_workspace_too_large', { code: manifest.error.code, message: manifest.error.message });
      }
      // The agent wrote while its workspace was read: the same outcome as a busy agent at the M1 versus M2 check.
      if (manifest.error.code === RUNTIME_ERROR_CODES.WORKSPACE_CHANGED) {
        return this.failBeforePromotion(id, 'agent.update_agent_busy', { code: manifest.error.code, message: manifest.error.message });
      }
      // The inner message is only in this log line: the row keeps the bounded reason, so no workspace data reaches it.
      return this.failBeforePromotion(id, 'agent.update_source_unreadable', { code: manifest.error.code, message: manifest.error.message });
    }
    const totalBytes = manifest.data.reduce((sum, entry) => sum + entry.size, 0);
    const quota = (this.deps.workspaceQuotaBytes ?? getWorkspaceQuotaBytes)();
    if (totalBytes > quota) {
      // Both numbers go on the row so the user is told the size and the limit (plan 5.2).
      return this.failBeforePromotion(
        id,
        'agent.update_workspace_too_large',
        { bytes: totalBytes, limitBytes: quota },
        { workspaceBytes: totalBytes, workspaceLimitBytes: quota },
      );
    }

    await this.repinSystemSkills(id, row.agentId);

    const handover = await handoverAgentRuntime({
      runtime: this.deps.runtime,
      repository,
      buildCandidateConfig: (candidateSessionId, shortId) =>
        this.deps.buildCandidateConfig(candidateSessionId, shortId, row.targetImageRef ?? undefined, { checkBilling: isApplyEdits(row) }),
      onStage: (stage, context) => this.onStage(id, stage, source.id, context),
    }, {
      agentId: row.agentId,
      sourceSessionId: source.id,
      sourceRuntimeRef: sourceRef,
      updateShortId: updateShortId(id),
    });

    if (handover.ok) {
      const result = handover.data;
      // Resume while the single-flight lock is still held (the row is not terminal yet), so a new update cannot
      // pause the agent between this resume and the terminal transition. An apply-edits update lifts the user's
      // pause only after its row is done (below), so a failed or held row never leaves the agent active.
      await this.settlePause(
        row,
        !result.sourceStillRunning,
        result.sourceStillRunning ? 'source_still_running' : 'handover_done',
      );
      const current = await repository.getAgentUpdate(id);
      if (!current) {
        // The stage transitions only reach 'retiring' when the update row exists, so a missing row here is unexpected.
        // Close the promoted update as failed from its last known state rather than guessing a new one.
        logger.error({ alert: 'operator_action_required', updateId: id, agentId: row.agentId }, 'update row missing at done transition');
        await repository.transitionAgentUpdate(id, 'retiring', 'update_failed', { failureReason: 'done_row_missing' });
        return repository.getAgentUpdate(id);
      }
      const now = new Date();
      const patch = {
        candidateSessionId: result.candidateSessionId,
        promotedSessionId: result.candidateSessionId,
        promotedAt: now,
        targetImageDigest: result.imageDigest,
        meta: { sourceRetired: result.sourceRetired, sourceStillRunning: result.sourceStillRunning },
      };
      // A successful apply-edits update closes its row and lifts the user's pause in one transaction, so a crash
      // cannot leave a terminal row with the agent still paused. A held outcome (source still running) keeps the pause.
      const liftsEditPause = isApplyEdits(row) && !result.sourceStillRunning;
      const pausedUserState = row.meta?.['pausedUserState'] as AgentPauseState | undefined;
      let done: boolean;
      let editLift: EditPauseLift | undefined;
      if (liftsEditPause && isUserPauseState(pausedUserState)) {
        const outcome = await repository.completeApplyEditsUpdate(id, row.agentId, current.state, patch, pausedUserState);
        if (outcome.outcome === 'held') {
          // The runtime is promoted but its edits are not recorded as the agent's baseline. The user pause stays.
          logger.error(
            { alert: 'operator_action_required', updateId: id, agentId: row.agentId, reason: outcome.failureReason },
            'apply-edits update promoted but its baseline was not published; agent left paused',
          );
          return repository.getAgentUpdate(id);
        }
        done = outcome.outcome === 'done';
        if (outcome.outcome === 'done') editLift = outcome.lift;
      } else {
        done = await repository.transitionAgentUpdate(id, current.state, 'done', patch);
      }
      if (!done) {
        // Promotion succeeded but the row could not be closed. Fail closed so the lock is released.
        logger.error({ alert: 'operator_action_required', updateId: id, agentId: row.agentId }, 'done transition lost');
        return this.recordTerminal(id, await repository.getAgentUpdate(id), 'update_failed', 'done_transition_lost');
      }
      logger.info({ updateId: id, agentId: row.agentId, candidateSessionId: result.candidateSessionId }, 'agent update done');
      if (liftsEditPause) this.reportEditPauseLift(row, editLift);
      return repository.getAgentUpdate(id);
    }

    const failure = handover.error;
    const current = await repository.getAgentUpdate(id);
    if (failure.stage === 'promote_unknown') {
      // Outcome unproven: either runtime may be the current one.
      await this.logPinsLeft(row, 'promote_unknown', { final: false });
      await this.settlePause(row, false, 'promote_unknown');
      return this.recordTerminal(id, current, 'update_failed', 'promote_unknown');
    }
    if (!failure.promoted && failure.candidateMayRemain) {
      // The candidate could not be removed. It starts working as soon as the agent is resumed, so the agent stays
      // paused next to the intact source and an operator removes the candidate first.
      logger.error(
        { alert: 'operator_action_required', updateId: id, agentId: row.agentId, stage: failure.stage },
        'update candidate may still be running; agent left paused for operator',
      );
      await this.restorePinsIfMoved(row, 'candidate_may_remain');
      await this.settlePause(row, false, 'candidate_may_remain');
      return this.recordTerminal(id, current, 'update_failed', 'candidate_may_remain', {
        meta: { errorCode: 'agent.update_handover_failed', errorStage: failure.stage },
      });
    }
    if (!failure.promoted) {
      const code: AgentUpdateErrorCode = failure.code === UPDATE_AGENT_BUSY_CODE
        ? 'agent.update_agent_busy'
        : failure.code === UPDATE_TRANSFER_FAILED_CODE
          ? 'agent.update_workspace_transfer_failed'
          : isBillingRefusalCode(failure.code)
            ? failure.code
            : 'agent.update_handover_failed';
      return this.failBeforePromotion(id, code, { stage: failure.stage, errorCode: failure.code, message: failure.message });
    }
    return this.reverseAfterPromotion(row, failure, source.id);
  }

  /**
   * True when the agent still holds the user pause the API snapshotted on the row (`meta.pausedUserState`). False
   * otherwise, so the update is refused like a non-active start. Nothing on the agent changes.
   */
  private async userPauseStillHeld(row: AgentUpdateRow): Promise<boolean> {
    const snapshot = row.meta?.['pausedUserState'] as AgentPauseState | undefined;
    if (!isUserPauseState(snapshot)) return false;
    const held = await this.deps.repository.getUserPauseState(row.agentId);
    return held !== null
      && held.reason === snapshot.reason
      && held.requestedBy === snapshot.requestedBy
      && held.pausedAt === snapshot.pausedAt;
  }

  /**
   * System skills ship with the platform release, so an image update moves the agent's system skill pins to their
   * current revisions before the candidate's runtime descriptor is built from them. The moves are recorded on the
   * update row (`meta.skillPinMoves`) and restored when the old image stays (or becomes again) the current runtime,
   * see {@link restorePinsIfMoved} and the startup sweep: the prompt lists a skill's `requiredTools` without a
   * registry filter, and newer skill text may assume tool descriptions that only the newer image carries.
   * Warn-and-continue: on failure the agent keeps its old revisions. If the moves cannot be recorded they are undone
   * at once, so no moved pin exists without a record.
   */
  private async repinSystemSkills(updateId: string, agentId: string): Promise<void> {
    const { repository } = this.deps;
    let moved: SkillPinMove[];
    try {
      moved = await repository.repinSystemSkillAssignments(agentId, SYSTEM_SKILLS.map((skill) => skill.id));
    } catch (cause) {
      logger.warn({ updateId, agentId, error: errorKind(cause) }, 'agent update could not move system skills to current revisions');
      return;
    }
    if (moved.length === 0) return;
    try {
      await repository.recordSkillPinMoves(updateId, moved);
    } catch (cause) {
      logger.warn({ updateId, agentId, error: errorKind(cause) }, 'agent update could not record moved system skill pins; undoing them');
      await restoreRecordedPins(repository, { id: updateId, agentId, meta: { skillPinMoves: moved } }, 'record_failed');
      return;
    }
    logger.info(
      { updateId, agentId, count: moved.length, skillIds: moved.map((pin) => pin.skillId) },
      'agent update moved system skills to current revisions',
    );
  }

  /** Reads the update row fresh (its meta holds the recorded moves). Null when the row cannot be read. */
  private async readRowForPins(row: Pick<AgentUpdateRow, 'id' | 'agentId'>): Promise<AgentUpdateRow | null> {
    try {
      return await this.deps.repository.getAgentUpdate(row.id);
    } catch (cause) {
      logger.warn({ updateId: row.id, agentId: row.agentId, error: errorKind(cause) }, 'could not read the recorded skill pin moves');
      return null;
    }
  }

  /**
   * Puts the pins this update moved back. Call it only when the old image is the current runtime. A skill-list save
   * made since the repin wins (the repository compares the revision). Never throws. Returns the restored moves.
   */
  private async restorePinsIfMoved(row: Pick<AgentUpdateRow, 'id' | 'agentId'>, reason: string): Promise<SkillPinMove[]> {
    const fresh = await this.readRowForPins(row);
    return fresh ? restoreRecordedPins(this.deps.repository, fresh, reason) : [];
  }

  /** The outcome is unknown or the new image is current, so the pins stay on the current revisions. Never throws. */
  private async logPinsLeft(
    row: Pick<AgentUpdateRow, 'id' | 'agentId'>,
    reason: string,
    options: { final?: boolean } = {},
  ): Promise<void> {
    const fresh = await this.readRowForPins(row);
    if (fresh) await leaveRecordedPins(this.deps.repository, fresh, reason, options);
  }

  /**
   * Sessions launched before runtime refs were recorded have none. Their runtime still carries the backend's
   * canonical name, so the ref is derived from it. Null when this backend has no such name.
   */
  private deriveSourceRef(agentId: string): string | null {
    if (this.deps.runtimeBackend === 'docker') return canonicalContainerName(agentId);
    if (this.deps.runtimeBackend === 'nomad') return agentJobId(agentId);
    return null;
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
      await this.logPinsLeft(row, 'promotion_state_unknown');
      await this.settlePause(row, false, 'promotion_state_unknown');
      return this.recordTerminal(id, current, 'update_failed', 'promotion_state_unknown');
    }
    const now = new Date();
    await repository.transitionAgentUpdate(id, stateNow, stateNow, {
      promotedSessionId: candidateSessionId,
      promotedAt: now,
      meta: { forwardFailedStage: failure.stage },
    });

    const candidate = await repository.getSession(candidateSessionId);
    const previous = await repository.getSession(sourceSessionId);
    const previousImage = previous ? this.reverseImage(previous) : null;
    if (!candidate?.runtimeRef || !previousImage) {
      logger.error(
        { alert: 'operator_action_required', updateId: id, stage: failure.stage },
        'reverse handover unavailable: missing candidate ref or previous image',
      );
      await this.logPinsLeft(row, 'reverse_unavailable');
      await this.settlePause(row, false, 'reverse_unavailable');
      return this.recordTerminal(id, await repository.getAgentUpdate(id), 'update_failed', 'reverse_unavailable');
    }

    // The reverse candidate's launch config reads the pins inside the handover, so they are restored first. If the
    // reverse then fails, the new image stays current, so the pins are moved forward again.
    const restoredPins = await this.restorePinsIfMoved(row, 'rolling_back');
    const reverse = await handoverAgentRuntime({
      runtime: this.deps.runtime,
      repository,
      buildCandidateConfig: (reverseSessionId, shortId) =>
        this.deps.buildCandidateConfig(reverseSessionId, shortId, previousImage),
    }, {
      agentId: row.agentId,
      sourceSessionId: candidateSessionId,
      sourceRuntimeRef: candidate.runtimeRef,
      updateShortId: reverseUpdateShortId(id),
    });

    const latest = await repository.getAgentUpdate(id);
    if (reverse.ok) {
      // The previous image is current again. Resume only when the replaced runtime (forward failure) and the
      // promoted one (reverse source) are both known to be gone.
      const oldRuntimeMayRun = failure.sourceStillRunning === true || reverse.data.sourceStillRunning;
      await this.settlePause(row, !oldRuntimeMayRun, oldRuntimeMayRun ? 'source_still_running' : 'reverse_done');
      if (oldRuntimeMayRun) {
        // The agent stays paused, so "returned to its previous version" would mislead: the operator must act.
        return this.recordTerminal(id, latest, 'update_failed', 'reverse_done_source_still_running', {
          rollbackSessionId: reverse.data.candidateSessionId,
          meta: { reverseHandoverImage: previousImage, forwardStage: failure.stage },
        });
      }
      await repository.transitionAgentUpdate(id, latest?.state ?? stateNow, 'failed', {
        rollbackSessionId: reverse.data.candidateSessionId,
        failureReason: `rolled_back_after_${failure.stage}`,
        meta: { reverseHandoverImage: previousImage },
      });
      logger.warn({ updateId: id, agentId: row.agentId, rollbackSessionId: reverse.data.candidateSessionId }, 'agent update rolled back to previous image');
      return repository.getAgentUpdate(id);
    }

    logger.error(
      {
        alert: 'operator_action_required',
        updateId: id,
        agentId: row.agentId,
        forwardStage: failure.stage,
        reverseStage: reverse.error.stage,
      },
      'reverse handover failed; update held for operator, old container kept for manual recovery',
    );
    // No runtime is safely current, so the agent stays paused for the operator.
    await reapplyPins(this.deps.repository, row, restoredPins);
    await this.settlePause(row, false, 'reverse_failed');
    return this.recordTerminal(id, latest, 'update_failed', 'reverse_failed', {
      ...(reverse.error.candidateSessionId ? { rollbackSessionId: reverse.error.candidateSessionId } : {}),
      meta: {
        errorCode: 'agent.update_handover_failed',
        errorStage: reverse.error.stage,
        forwardStage: failure.stage,
      },
    });
  }

  /**
   * The image a reverse handover launches. Docker uses the recorded image ID, because the tag may now point at
   * the new image. A Nomad session records a bare digest only when its ref carried one, and a bare digest is not
   * a pullable ref, so Nomad always reverts to the recorded ref (the version identity there).
   */
  private reverseImage(previous: { imageRef: string | null; imageDigest: string | null }): string | null {
    if (this.deps.runtimeBackend === 'nomad') return previous.imageRef;
    return previous.imageDigest ?? previous.imageRef;
  }

  /**
   * Stage gate. Pre-promotion refusals abort the handover; post-promotion results are ignored by it.
   * The first gate also records the source resolved at execute time, which recovery compares against later,
   * and the candidate session, so recovery can end it if the update is interrupted before promotion.
   */
  private async onStage(
    updateId: string,
    stage: HandoverStage,
    resolvedSourceSessionId: string,
    context: { candidateSessionId?: string },
  ): Promise<boolean> {
    const transition = STAGE_TRANSITIONS[stage];
    if (!transition) return true;
    const patch = stage === 'start_candidate'
      ? {
        sourceSessionId: resolvedSourceSessionId,
        ...(context.candidateSessionId ? { candidateSessionId: context.candidateSessionId } : {}),
      }
      : {};
    const moved = await this.deps.repository.transitionAgentUpdate(
      updateId,
      transition.from,
      transition.to,
      patch,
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
    /** Merged into the update row's meta when the update fails (not when a cancel wins). */
    meta?: Record<string, unknown>,
    /** False only when this update never paused the agent (the pause itself was refused). */
    resumeAgent = true,
  ): Promise<AgentUpdateRow | null> {
    const row = await this.deps.repository.getAgentUpdate(updateId);
    logger.warn({ updateId, code, ...detail }, 'agent update ended before promotion');
    if (!row) return null;
    // The source was never stopped, so it stays current: put the pins back.
    await this.restorePinsIfMoved(row, code);
    // Lift our pause, then close the row.
    if (resumeAgent) await this.settlePause(row, true, code);
    const cancelled = Boolean(row.meta?.['cancelRequestedAt']);
    return this.recordTerminal(
      updateId, row, cancelled ? 'cancelled' : 'failed', cancelled ? 'cancelled' : code,
      cancelled || !meta ? {} : { meta },
    );
  }

  /**
   * The one place that decides whether the update's own pause is lifted. `resume` is true only when exactly one
   * runtime is safely current; otherwise the agent stays paused and the operator is alerted. The repository
   * resumes only a pause with reason `software_update` requested by `system`, so a user's pause is never lifted.
   * An apply-edits update has no pause of its own: its user pause is lifted only together with the `done` transition
   * (`completeApplyEditsUpdate`). Never throws: a failed resume is logged and leaves the agent paused.
   */
  private async settlePause(
    row: Pick<AgentUpdateRow, 'id' | 'agentId' | 'meta'>,
    resume: boolean,
    reason: string,
  ): Promise<void> {
    const ids = { updateId: row.id, agentId: row.agentId, reason };
    if (!resume) {
      logger.error({ alert: 'operator_action_required', ...ids }, 'agent left paused after update; no runtime is safely current');
      return;
    }
    if (isApplyEdits(row)) {
      logger.info(ids, 'apply-edits update keeps the user pause until its row is done');
      return;
    }
    try {
      const resumed = await this.deps.repository.resumeAgentAfterUpdate(row.agentId);
      if (!resumed) logger.warn(ids, 'agent not resumed: it is not paused by this update');
    } catch (cause) {
      logger.error({ alert: 'operator_action_required', ...ids, error: errorKind(cause) }, 'agent resume failed; agent left paused');
    }
  }

  /**
   * Reports how the user pause of an apply-edits update was lifted. The lift itself runs in the same transaction as
   * the `done` transition (`completeApplyEditsUpdate`), so this only logs. `undefined` means the row had no valid
   * user-pause snapshot, so nothing was lifted and the agent stays paused for the operator.
   */
  private reportEditPauseLift(row: Pick<AgentUpdateRow, 'id' | 'agentId'>, lift: EditPauseLift | undefined): void {
    const ids = { updateId: row.id, agentId: row.agentId };
    if (lift === 'lifted') return;
    if (lift === 'not_paused') {
      // A user resumed the agent while the update ran. The row is done and the agent is active, so nothing is wrong.
      logger.info(ids, 'apply-edits update done; agent was no longer paused, nothing to lift');
      return;
    }
    if (lift === 'pause_changed') {
      logger.error({ alert: 'operator_action_required', ...ids }, 'agent pause changed during apply-edits update; agent left paused');
      return;
    }
    logger.error({ alert: 'operator_action_required', ...ids }, 'apply-edits update has no recorded user pause; agent left paused');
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

}
