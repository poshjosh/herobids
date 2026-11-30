import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { AgentRepository } from '@herobids/db';
import type {
  Result,
  RuntimeCandidateLaunchConfig,
  RuntimePort,
} from '@herobids/domain';
import { err, ok } from '@herobids/domain';
import { createLogger } from '../logger.js';
import { openRestoreGate } from './restore-gate.js';
import { manifestsEqual } from './workspace-manifest.js';

const logger = createLogger('agent-handover');

export type HandoverStage =
  | 'create_session'
  | 'start_candidate'
  | 'pause_source'
  | 'freeze_source'
  | 'source_manifest'
  | 'transfer'
  | 'candidate_manifest'
  | 'verify'
  | 'promote'
  | 'promote_unknown'
  | 'retire'
  | 'rename'
  | 'open_gate'
  | 'resume_source';

export interface HandoverError {
  stage: HandoverStage;
  /**
   * True once the repository may have committed the promotion. Phase 2 does not roll these back.
   * `promote_unknown` also sets this: the outcome cannot be proven, so nothing is discarded or resumed.
   */
  promoted: boolean;
  message: string;
  /** Runtime error code when the failure came from a runtime call, so callers can match it without parsing text. */
  code?: string;
  /** Set once a candidate was promoted, so a caller can run a reverse handover from it. */
  candidateSessionId?: string;
}

export interface HandoverInput {
  agentId: string;
  sourceSessionId: string;
  sourceRuntimeRef: string;
  updateShortId: string;
}

export interface HandoverResult {
  candidateSessionId: string;
  runtimeRef: string;
  imageDigest: string;
  /** False when the source could not be retired after promotion; a reconcile sweep must finish it. */
  sourceRetired: boolean;
  /** True when the source is still running after the stop retries. */
  sourceStillRunning: boolean;
}

export interface HandoverDeps {
  runtime: Pick<
    RuntimePort,
    | 'startCandidate'
    | 'transferWorkspace'
    | 'computeWorkspaceManifest'
    | 'retire'
    | 'stop'
    | 'rename'
    | 'discardCandidate'
    | 'freeze'
    | 'thaw'
  >;
  repository: Pick<
    AgentRepository,
    'createSession' | 'updateSession' | 'promoteStandbySession' | 'getSession' | 'pauseAgentForUpdate' | 'resumeAfterUpdate'
  >;
  redis: Redis;
  buildCandidateConfig: (
    candidateSessionId: string,
    updateShortId: string,
  ) => RuntimeCandidateLaunchConfig | Promise<RuntimeCandidateLaunchConfig>;
  /**
   * Called before each side effect with the stage about to run. Returning false before
   * promotion aborts the handover. Return values are ignored after promotion.
   */
  onStage?: (stage: HandoverStage) => Promise<boolean>;
}

const POST_PROMOTION_ATTEMPTS = 3;
const POST_PROMOTION_BACKOFF_MS = 100;

function describeError(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (cause && typeof cause === 'object' && 'message' in cause) {
    return String((cause as { message: unknown }).message);
  }
  return String(cause);
}

/** Logged in place of raw error text, which can carry runtime or database detail. */
export function errorKind(cause: unknown): string {
  return cause instanceof Error ? cause.name : typeof cause;
}

function expectOk<T, E extends { message: string }>(res: Result<T, E>): void {
  if (!res.ok) throw new Error(res.error.message);
}

/** Runs a step up to POST_PROMOTION_ATTEMPTS times. Returns the last error message, or null on success. */
async function attemptWithRetries(step: () => Promise<void>): Promise<string | null> {
  let message = '';
  for (let attempt = 1; attempt <= POST_PROMOTION_ATTEMPTS; attempt++) {
    try {
      await step();
      return null;
    } catch (cause) {
      message = describeError(cause);
    }
    if (attempt < POST_PROMOTION_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, POST_PROMOTION_BACKOFF_MS * attempt));
    }
  }
  return message;
}

/**
 * Swaps an agent's runtime to a candidate built from the source's workspace.
 * The candidate starts in standby with its restore gate closed, so it does nothing
 * until the gate opens after promotion. The source agent is paused for the duration
 * so it cannot write after the workspace is verified.
 */
export async function handoverAgentRuntime(
  deps: HandoverDeps,
  input: HandoverInput,
): Promise<Result<HandoverResult, HandoverError>> {
  const { runtime, repository, redis } = deps;
  const { agentId, sourceSessionId, sourceRuntimeRef, updateShortId } = input;
  const gate = async (stage: HandoverStage): Promise<boolean> => {
    if (!deps.onStage) return true;
    try {
      return await deps.onStage(stage);
    } catch (cause) {
      logger.error({ agentId, stage, error: errorKind(cause) }, 'stage gate failed');
      return false;
    }
  };
  const canonicalName = `herobids-agent-${agentId}`;
  // Generated once per handover call and reused by every retry of the retire step,
  // so a retried retire renames to the same name and stays idempotent.
  const retiredName = `${canonicalName}-retired-${randomBytes(4).toString('hex')}`;

  let candidateSessionId: string | undefined;
  let candidateRef: string | undefined;
  let sourcePaused = false;
  let sourceFrozen = false;

  const resumeSource = async (): Promise<void> => {
    if (!sourcePaused) return;
    const resumed = await repository.resumeAfterUpdate(agentId);
    sourcePaused = false;
    // Zero rows means the row changed under us (for example a stop). It is not ours to restore.
    if (!resumed) {
      logger.warn({ agentId, sourceSessionId }, 'source not resumed: row is no longer paused for a software update');
    }
  };

  const abortBeforePromotion = async (
    stage: HandoverStage,
    message: string,
    code?: string,
  ): Promise<Result<never, HandoverError>> => {
    logger.warn({ agentId, sourceSessionId, candidateSessionId, stage, code: code ?? null }, 'handover aborted before promotion');
    // Cleanup is owned by the handover: abort discards the candidate, success retires the source.
    // There is no separate reconcile sweep in Phase 2.
    if (sourceFrozen) {
      const thawed = await runtime.thaw(sourceRuntimeRef);
      if (thawed.ok) {
        sourceFrozen = false;
      } else {
        logger.error({ agentId, sourceSessionId, sourceRuntimeRef, code: thawed.error.code }, 'failed to thaw source after abort');
      }
    }
    if (candidateRef) {
      const discarded = await runtime.discardCandidate(candidateRef);
      if (!discarded.ok) {
        logger.error({ candidateRef, code: discarded.error.code }, 'failed to discard candidate');
      }
    }
    if (candidateSessionId) {
      // 'crashed' keeps the aborted candidate out of latestSession, which only returns 'stopped' rows.
      try {
        await repository.updateSession(candidateSessionId, { status: 'crashed', stoppedAt: new Date() });
      } catch (cause) {
        logger.error({ candidateSessionId, error: errorKind(cause) }, 'failed to mark candidate session crashed');
      }
    }
    try {
      await resumeSource();
    } catch (cause) {
      logger.error({ sourceSessionId, error: errorKind(cause) }, 'failed to resume source');
    }
    return err({ stage, promoted: false, message, code });
  };

  // Quiesce first: the source is paused and frozen before any candidate exists, so a timeout or refusal
  // here starts nothing and only needs the source resumed.
  // Fail closed: a source that is not active (stopped, user-paused, crashed) is never handed over.
  let paused: boolean;
  try {
    paused = await repository.pauseAgentForUpdate(agentId);
  } catch (cause) {
    return abortBeforePromotion('pause_source', describeError(cause));
  }
  if (!paused) return abortBeforePromotion('pause_source', 'source agent is not active');
  sourcePaused = true;

  // The DB pause alone does not stop in-flight writes. Freezing the container closes the window between
  // the source manifest and verify, so no write can land after the manifest is taken.
  // Marked before the call: a freeze that fails partway may still have paused the container, so abort thaws it.
  sourceFrozen = true;
  const frozen = await runtime.freeze(sourceRuntimeRef);
  if (!frozen.ok) return abortBeforePromotion('freeze_source', frozen.error.message, frozen.error.code);

  try {
    candidateSessionId = await repository.createSession({ agentId, status: 'standby' });
  } catch (cause) {
    return abortBeforePromotion('create_session', describeError(cause));
  }

  // The candidate starts in standby with its restore gate closed, so it does not run until promotion.
  if (!(await gate('start_candidate'))) return abortBeforePromotion('start_candidate', 'update stage refused');
  let candidateConfig: RuntimeCandidateLaunchConfig;
  try {
    candidateConfig = await deps.buildCandidateConfig(candidateSessionId, updateShortId);
  } catch (error) {
    return abortBeforePromotion('start_candidate', error instanceof Error ? error.message : String(error));
  }
  const started = await runtime.startCandidate(candidateConfig);
  if (!started.ok) return abortBeforePromotion('start_candidate', started.error.message);
  candidateRef = started.data.runtimeRef;
  if (!candidateRef) return abortBeforePromotion('start_candidate', 'candidate has no runtime ref');
  const imageDigest = started.data.imageDigest;

  const sourceManifest = await runtime.computeWorkspaceManifest(sourceRuntimeRef);
  if (!sourceManifest.ok) return abortBeforePromotion('source_manifest', sourceManifest.error.message);

  if (!(await gate('transfer'))) return abortBeforePromotion('transfer', 'update stage refused');
  const transfer = await runtime.transferWorkspace(sourceRuntimeRef, candidateRef);
  if (!transfer.ok) return abortBeforePromotion('transfer', transfer.error.message);

  if (!(await gate('candidate_manifest'))) return abortBeforePromotion('candidate_manifest', 'update stage refused');
  const candidateManifest = await runtime.computeWorkspaceManifest(candidateRef);
  if (!candidateManifest.ok) return abortBeforePromotion('candidate_manifest', candidateManifest.error.message);

  if (!manifestsEqual(sourceManifest.data, candidateManifest.data)) {
    return abortBeforePromotion('verify', 'workspace manifest mismatch between source and candidate');
  }
  logger.info(
    { agentId, sourceSessionId, candidateSessionId, files: sourceManifest.data.length, bytes: transfer.data.bytes },
    'workspace verified',
  );

  if (!imageDigest) return abortBeforePromotion('promote', 'candidate has no image digest');

  const stagedSessionId: string = candidateSessionId;
  const stagedRef: string = candidateRef;

  if (!(await gate('promote'))) return abortBeforePromotion('promote', 'update cancelled before promotion');

  try {
    const promotion = await repository.promoteStandbySession({
      agentId,
      fromSessionId: sourceSessionId,
      toSessionId: stagedSessionId,
      imageDigest,
      // The container keeps its candidate name until the rename below, so the row never points at a missing name.
      runtimeRef: stagedRef,
    });
    if (!promotion.ok) return abortBeforePromotion('promote', promotion.reason);
  } catch (cause) {
    // The commit may have landed before the call failed. Only a row still in standby proves it did not.
    const outcome: { row: { status: string } | null } = { row: null };
    const readError = await attemptWithRetries(async () => {
      outcome.row = await repository.getSession(stagedSessionId);
    });
    if (readError !== null) {
      // Unknown outcome: do not discard the candidate and do not resume the source.
      logger.error(
        { agentId, sourceSessionId, candidateSessionId: stagedSessionId, error: readError },
        'promotion outcome unknown; source and candidate left as-is',
      );
      return err({ stage: 'promote_unknown', promoted: true, message: readError });
    }
    if (outcome.row?.status === 'standby') {
      return abortBeforePromotion('promote', describeError(cause));
    }
    // Any other status means the commit landed. Discarding or resuming now would undo a live promotion.
    logger.error(
      { agentId, sourceSessionId, candidateSessionId: stagedSessionId, status: outcome.row?.status ?? null },
      'promotion committed although the call threw; stopping handover',
    );
    return err({ stage: 'promote', promoted: true, message: describeError(cause), candidateSessionId: stagedSessionId });
  }

  // Past this point the candidate is the agent's current session. Failures are reported with promoted: true.
  const failAfterPromotion = (stage: HandoverStage, message: string): Result<never, HandoverError> => {
    logger.error({ agentId, sourceSessionId, candidateSessionId: stagedSessionId, stage }, 'handover failed after promotion');
    return err({ stage, promoted: true, message, candidateSessionId: stagedSessionId });
  };

  // The source stays frozen through retire. Thawing it first would let writes land after the candidate
  // became current, and those writes would be lost. A stopped container needs no thaw. If the stop
  // fails, the source is left frozen and the container sweep thaws and stops it.
  let sourceRetired = false;
  let sourceStillRunning = false;
  await gate('retire');
  const retireError = await attemptWithRetries(async () => {
    expectOk(await runtime.retire(sourceRuntimeRef, retiredName));
  });
  if (retireError === null) {
    sourceRetired = true;
  } else {
    logger.error({ agentId, sourceSessionId, sourceRuntimeRef }, 'source retire failed after promotion');
    const stopError = await attemptWithRetries(async () => {
      expectOk(await runtime.stop(sourceRuntimeRef));
    });
    if (stopError !== null) {
      sourceStillRunning = true;
      logger.error({ agentId, sourceSessionId, sourceRuntimeRef }, 'source still running after stop retries; reconcile required');
    }
  }

  // The candidate keeps its staged name when the source was not retired, so the row still matches the container.
  if (sourceRetired) {
    let renamed = false;
    const renameError = await attemptWithRetries(async () => {
      if (renamed) return;
      expectOk(await runtime.rename(stagedRef, canonicalName));
      renamed = true;
    });
    if (renameError !== null) return failAfterPromotion('rename', renameError);

    const rowError = await attemptWithRetries(async () => {
      await repository.updateSession(stagedSessionId, { runtimeRef: canonicalName });
    });
    if (rowError !== null) {
      // Roll the container back to the staged name so the row (still stagedRef) and the container agree.
      const rollback = await runtime.rename(canonicalName, stagedRef);
      if (!rollback.ok) {
        logger.error(
          { agentId, candidateSessionId: stagedSessionId, code: rollback.error.code },
          'rollback rename failed; row and container disagree',
        );
      }
      return failAfterPromotion('rename', rowError);
    }
  }

  const runtimeRef = sourceRetired ? canonicalName : stagedRef;

  const gateError = await attemptWithRetries(() => openRestoreGate(redis, stagedSessionId));
  if (gateError !== null) return failAfterPromotion('open_gate', gateError);

  await gate('resume_source');
  const resumeError = await attemptWithRetries(resumeSource);
  if (resumeError !== null) return failAfterPromotion('resume_source', resumeError);

  logger.info({ agentId, sourceSessionId, candidateSessionId: stagedSessionId, sourceRetired, sourceStillRunning }, 'handover complete');
  return ok({ candidateSessionId: stagedSessionId, runtimeRef, imageDigest, sourceRetired, sourceStillRunning });
}
