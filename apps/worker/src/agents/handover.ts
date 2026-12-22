import type { AgentRepository } from '@herobids/db';
import type {
  Result,
  RuntimeCandidateLaunchConfig,
  RuntimePort,
  WorkspaceManifestEntry,
} from '@herobids/domain';
import { err, ok, RUNTIME_ERROR_CODES } from '@herobids/domain';
import { createLogger } from '../logger.js';
import { manifestsEqual } from './workspace-manifest.js';

const logger = createLogger('agent-handover');

/** The agent wrote to its workspace while it was copied. Not retried: a busy agent usually stays busy. */
export const UPDATE_AGENT_BUSY_CODE = 'agent.update_agent_busy';
/** The copy or candidate check still failed after the automatic retry. */
export const UPDATE_TRANSFER_FAILED_CODE = 'agent.update_workspace_transfer_failed';
const MAX_TRANSFER_ATTEMPTS = 2;

/** Billing refusals of a candidate launch, the same codes a session start reports. */
export const BILLING_REFUSAL_CODES = [
  'billing.account_suspended',
  'billing.insufficient_funds',
  'billing.top_up_required',
  'billing.limit_exceeded',
] as const;
export type BillingRefusalCode = (typeof BILLING_REFUSAL_CODES)[number];

export function isBillingRefusalCode(code: string | undefined): code is BillingRefusalCode {
  return (BILLING_REFUSAL_CODES as readonly string[]).includes(code ?? '');
}

/** Thrown by the candidate config build when billing refuses the launch. The handover records the code. */
export class BillingRefusedError extends Error {
  readonly code: BillingRefusalCode;

  constructor(code: BillingRefusalCode, message: string) {
    super(message);
    this.name = 'BillingRefusedError';
    this.code = code;
  }
}

export type HandoverStage =
  | 'create_session'
  | 'start_candidate'
  | 'source_manifest'
  | 'transfer'
  | 'verify'
  | 'promote'
  | 'promote_unknown'
  | 'retire'
  | 'rename';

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
  /**
   * True when the replaced runtime may still be running at the time of a post-promotion failure (it was not
   * stopped yet, or its stop failed). The caller must not resume the agent while this is set.
   */
  sourceStillRunning?: boolean;
  /**
   * True when a failure before promotion could not remove the candidate (its discard failed). The candidate
   * is not gated: it waits only while the agent is paused, so the caller must keep the agent paused, because
   * a resume would let it start working next to the source.
   */
  candidateMayRemain?: boolean;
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
  /** Image the candidate runs. Null only when the runtime cannot report it. */
  imageRef: string | null;
  /** Docker image ID, or the digest a Nomad ref carries. Null for a Nomad tag pin, where `imageRef` is the identity. */
  imageDigest: string | null;
  /** False when the source could not be removed after promotion; the sweep must finish it. */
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
  >;
  repository: Pick<
    AgentRepository,
    'createSession' | 'updateSession' | 'promoteStandbySession' | 'getSession'
  >;
  buildCandidateConfig: (
    candidateSessionId: string,
    updateShortId: string,
  ) => RuntimeCandidateLaunchConfig | Promise<RuntimeCandidateLaunchConfig>;
  /**
   * Called before each side effect with the stage about to run, and the candidate session once it exists
   * (every stage after `create_session`). Returning false before promotion aborts the handover. Return values
   * are ignored after promotion.
   */
  onStage?: (stage: HandoverStage, context: { candidateSessionId?: string }) => Promise<boolean>;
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

/** A failed start whose runtime may still exist (the adapter could not purge it) names it in the error context. */
function leftoverRuntimeRef(error: { context?: Record<string, unknown> }): string | undefined {
  const ref = error.context?.['runtimeRef'];
  return typeof ref === 'string' && ref.length > 0 ? ref : undefined;
}

/**
 * The code a failed source read or copy reports. A source that changed under tar means the agent was writing,
 * which is `agent.update_agent_busy` and is never retried, like a manifest difference.
 */
function sourceReadCode(error: { code: string }): string {
  return error.code === RUNTIME_ERROR_CODES.WORKSPACE_CHANGED ? UPDATE_AGENT_BUSY_CODE : error.code;
}

function expectOk<T, E extends { message: string }>(res: Result<T, E>): void {
  if (!res.ok) throw new Error(res.error.message);
}

function expectValue<T, E extends { message: string }>(res: Result<T, E>): T {
  if (!res.ok) throw new Error(res.error.message);
  return res.data;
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
 * The candidate starts in standby while the agent is paused, and its start-up waits for the resume, so it does
 * nothing until the caller resumes the agent. The caller has paused the agent, so the source takes no new work, but
 * its runtime is not stopped and a task already in flight can still write: the workspace is copied once, then a
 * busy check (M1 versus M2) decides whether the copy is trustworthy, and a last read (M3) just before promotion
 * covers writes after M2. This function never pauses or resumes
 * the agent; the caller does.
 */
export async function handoverAgentRuntime(
  deps: HandoverDeps,
  input: HandoverInput,
): Promise<Result<HandoverResult, HandoverError>> {
  const { runtime, repository } = deps;
  const { agentId, sourceSessionId, sourceRuntimeRef, updateShortId } = input;
  const gate = async (stage: HandoverStage): Promise<boolean> => {
    if (!deps.onStage) return true;
    try {
      return await deps.onStage(stage, candidateSessionId ? { candidateSessionId } : {});
    } catch (cause) {
      logger.error({ agentId, stage, error: errorKind(cause) }, 'stage gate failed');
      return false;
    }
  };
  const canonicalName = `herobids-agent-${agentId}`;

  let candidateSessionId: string | undefined;
  let candidateRef: string | undefined;
  // A start reported success without naming the runtime: one exists that this handover cannot discard.
  let candidateRefUnknown = false;

  const abortBeforePromotion = async (
    stage: HandoverStage,
    message: string,
    code?: string,
  ): Promise<Result<never, HandoverError>> => {
    logger.warn({ agentId, sourceSessionId, candidateSessionId, stage, code: code ?? null }, 'handover aborted before promotion');
    // The source runtime was never stopped, so an abort only discards the candidate. The caller lifts the agent's
    // pause, unless the candidate could not be removed: it would start working once the agent is resumed.
    let candidateMayRemain = candidateRefUnknown;
    if (candidateRef) {
      const discarded = await runtime.discardCandidate(candidateRef);
      if (!discarded.ok) {
        candidateMayRemain = true;
        logger.error(
          { alert: 'operator_action_required', agentId, candidateSessionId, candidateRef, code: discarded.error.code },
          'failed to discard candidate; it may still be running',
        );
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
    return err({ stage, promoted: false, message, code, ...(candidateMayRemain ? { candidateMayRemain } : {}) });
  };

  let newSessionId: string;
  try {
    newSessionId = await repository.createSession({ agentId, status: 'standby' });
  } catch (cause) {
    return abortBeforePromotion('create_session', describeError(cause));
  }
  candidateSessionId = newSessionId;

  // The candidate's start-up waits while the agent is paused, so it does no work until the caller resumes the agent.
  if (!(await gate('start_candidate'))) return abortBeforePromotion('start_candidate', 'update stage refused');
  let candidateConfig: RuntimeCandidateLaunchConfig;
  try {
    candidateConfig = await deps.buildCandidateConfig(candidateSessionId, updateShortId);
  } catch (error) {
    if (error instanceof BillingRefusedError) return abortBeforePromotion('start_candidate', error.message, error.code);
    return abortBeforePromotion('start_candidate', describeError(error));
  }
  const started = await runtime.startCandidate(candidateConfig);
  if (!started.ok) {
    // Set so the abort discards a candidate that the adapter could not purge itself.
    candidateRef = leftoverRuntimeRef(started.error);
    return abortBeforePromotion('start_candidate', started.error.message, started.error.code);
  }
  candidateRef = started.data.runtimeRef;
  if (!candidateRef) {
    candidateRefUnknown = true;
    return abortBeforePromotion('start_candidate', 'candidate has no runtime ref');
  }
  let imageRef = started.data.imageRef ?? null;
  let imageDigest = started.data.imageDigest ?? null;

  // Copy once while the source runtime is still up (the agent is paused, but in-flight work may write).
  // A copy or candidate-check error gets one retry with a clean candidate. Busy is never retried: the source
  // wrote during the copy, so the copy may be incomplete.
  if (!(await gate('transfer'))) return abortBeforePromotion('transfer', 'update stage refused');
  let copied = false;
  let verifiedSourceManifest: WorkspaceManifestEntry[] = [];
  let lastTransferError = 'workspace transfer did not complete';
  for (let attempt = 1; attempt <= MAX_TRANSFER_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      const discarded = await runtime.discardCandidate(candidateRef);
      if (!discarded.ok) return abortBeforePromotion('transfer', discarded.error.message, discarded.error.code);
      const restarted = await runtime.startCandidate(candidateConfig);
      if (!restarted.ok) {
        candidateRef = leftoverRuntimeRef(restarted.error);
        return abortBeforePromotion('transfer', restarted.error.message, restarted.error.code);
      }
      candidateRef = restarted.data.runtimeRef;
      if (!candidateRef) {
        candidateRefUnknown = true;
        return abortBeforePromotion('transfer', 'candidate has no runtime ref');
      }
      imageRef = restarted.data.imageRef ?? null;
      imageDigest = restarted.data.imageDigest ?? null;
    }

    // M1: the source manifest before the copy.
    const before = await runtime.computeWorkspaceManifest(sourceRuntimeRef);
    if (!before.ok) return abortBeforePromotion('source_manifest', before.error.message, sourceReadCode(before.error));

    const transfer = await runtime.transferWorkspace(sourceRuntimeRef, candidateRef);
    if (!transfer.ok) {
      if (transfer.error.code === RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE) {
        return abortBeforePromotion('transfer', transfer.error.message, transfer.error.code);
      }
      if (transfer.error.code === RUNTIME_ERROR_CODES.WORKSPACE_CHANGED) {
        return abortBeforePromotion('transfer', 'agent wrote to its workspace during the copy', UPDATE_AGENT_BUSY_CODE);
      }
      lastTransferError = transfer.error.message;
      continue;
    }

    // M2: the source manifest after the copy. M1 differing from M2 means the agent wrote during the copy.
    const after = await runtime.computeWorkspaceManifest(sourceRuntimeRef);
    if (!after.ok) return abortBeforePromotion('source_manifest', after.error.message, sourceReadCode(after.error));
    if (!manifestsEqual(before.data, after.data)) {
      return abortBeforePromotion('verify', 'agent wrote to its workspace during the copy', UPDATE_AGENT_BUSY_CODE);
    }

    const candidateManifest = await runtime.computeWorkspaceManifest(candidateRef);
    if (!candidateManifest.ok) {
      lastTransferError = candidateManifest.error.message;
      continue;
    }
    if (!manifestsEqual(after.data, candidateManifest.data)) {
      lastTransferError = 'workspace manifest mismatch between source and candidate';
      continue;
    }
    logger.info(
      { agentId, sourceSessionId, candidateSessionId, attempt, files: after.data.length, bytes: transfer.data.bytes },
      'workspace verified',
    );
    verifiedSourceManifest = after.data;
    copied = true;
    break;
  }
  if (!copied) return abortBeforePromotion('transfer', lastTransferError, UPDATE_TRANSFER_FAILED_CODE);
  if (!(await gate('verify'))) return abortBeforePromotion('verify', 'update stage refused');

  // Docker reports the image ID. A Nomad tag pin has no digest, so the ref is the version identity there.
  if (!imageDigest && !imageRef) return abortBeforePromotion('promote', 'candidate has no image identity');

  const stagedSessionId: string = candidateSessionId;
  const stagedRef: string = candidateRef;

  // M3: the source manifest just before promotion. A task already running when the agent was paused can keep writing
  // after M2; promotion retires the source, so any such write would be lost.
  const beforePromotion = await runtime.computeWorkspaceManifest(sourceRuntimeRef);
  if (!beforePromotion.ok) {
    return abortBeforePromotion('source_manifest', beforePromotion.error.message, sourceReadCode(beforePromotion.error));
  }
  if (!manifestsEqual(verifiedSourceManifest, beforePromotion.data)) {
    return abortBeforePromotion('verify', 'agent wrote to its workspace before promotion', UPDATE_AGENT_BUSY_CODE);
  }

  if (!(await gate('promote'))) return abortBeforePromotion('promote', 'update cancelled before promotion');

  try {
    const promotion = await repository.promoteStandbySession({
      agentId,
      fromSessionId: sourceSessionId,
      toSessionId: stagedSessionId,
      imageRef,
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
    // The old runtime was never touched, so it may still be running.
    return err({
      stage: 'promote',
      promoted: true,
      message: describeError(cause),
      candidateSessionId: stagedSessionId,
      sourceStillRunning: true,
    });
  }

  // Past this point the candidate is the agent's current session. Failures are reported with promoted: true.
  let sourceStillRunning = false;
  const failAfterPromotion = (stage: HandoverStage, message: string): Result<never, HandoverError> => {
    logger.error({ agentId, sourceSessionId, candidateSessionId: stagedSessionId, stage }, 'handover failed after promotion');
    return err({ stage, promoted: true, message, candidateSessionId: stagedSessionId, sourceStillRunning });
  };

  // The old runtime is stopped and removed, which frees the canonical name for the rename below. Its session is
  // already 'stopped' in the database, so it cannot become current again. If retire fails, fall back to a plain
  // stop; if that fails too, the sweep finishes the job.
  let sourceRetired = false;
  await gate('retire');
  // A timeout means the old allocation may still be shutting down. A retry cannot prove otherwise, and the
  // fallback stop would succeed on Nomad (a purge) and wrongly report the source as gone.
  let retireTimedOut = false;
  const retireError = await attemptWithRetries(async () => {
    if (retireTimedOut) return;
    const retired = await runtime.retire(sourceRuntimeRef);
    if (!retired.ok && retired.error.code === RUNTIME_ERROR_CODES.STOP_TIMEOUT) {
      retireTimedOut = true;
      return;
    }
    expectOk(retired);
  });
  if (retireTimedOut) {
    sourceStillRunning = true;
    logger.error(
      { alert: 'operator_action_required', agentId, sourceSessionId, sourceRuntimeRef, code: RUNTIME_ERROR_CODES.STOP_TIMEOUT },
      'source did not exit in time after promotion; agent stays paused',
    );
  } else if (retireError === null) {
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
  // The rename returns the ref the runtime answers to: canonical on Docker, unchanged on Nomad.
  let runtimeRef = stagedRef;
  if (sourceRetired) {
    let renamedRef: string | null = null;
    const renameError = await attemptWithRetries(async () => {
      if (renamedRef !== null) return;
      renamedRef = expectValue(await runtime.rename(stagedRef, canonicalName));
    });
    if (renameError !== null) return failAfterPromotion('rename', renameError);
    runtimeRef = renamedRef ?? stagedRef;

    const rowError = await attemptWithRetries(async () => {
      await repository.updateSession(stagedSessionId, { runtimeRef });
    });
    if (rowError !== null) {
      // Roll the container back to the staged name so the row (still stagedRef) and the container agree.
      if (runtimeRef !== stagedRef) {
        const rollback = await runtime.rename(runtimeRef, stagedRef);
        if (!rollback.ok) {
          logger.error(
            { agentId, candidateSessionId: stagedSessionId, code: rollback.error.code },
            'rollback rename failed; row and container disagree',
          );
        }
      }
      return failAfterPromotion('rename', rowError);
    }
  }


  logger.info({ agentId, sourceSessionId, candidateSessionId: stagedSessionId, sourceRetired, sourceStillRunning }, 'handover complete');
  return ok({ candidateSessionId: stagedSessionId, runtimeRef, imageRef, imageDigest, sourceRetired, sourceStillRunning });
}
