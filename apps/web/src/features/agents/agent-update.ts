import type { IntlShape } from 'react-intl';
import { ApiError, type AgentUpdateRecord, type AgentUpdateState, type AgentUpdateStatus } from '../../lib/api-client.js';
import { localizeApiError } from '../../lib/localize-api-error.js';

// An in-flight update is read often at first, to follow the stages, then less often, because a long
// copy changes slowly. Past the ceiling the page stops asking and tells the user to check back later.
export const UPDATE_POLL_FAST_INTERVAL_MS = 2_000;
export const UPDATE_POLL_FAST_WINDOW_MS = 30_000;
export const UPDATE_POLL_MEDIUM_INTERVAL_MS = 5_000;
export const UPDATE_POLL_MEDIUM_WINDOW_MS = 5 * 60_000;
export const UPDATE_POLL_SLOW_INTERVAL_MS = 15_000;
export const UPDATE_POLL_CEILING_MS = 30 * 60_000;

/** Delay before the next read of an update that has been polled for `elapsedMs`, or false once the ceiling is reached. */
export function updatePollDelay(elapsedMs: number): number | false {
  if (elapsedMs >= UPDATE_POLL_CEILING_MS) return false;
  if (elapsedMs < UPDATE_POLL_FAST_WINDOW_MS) return UPDATE_POLL_FAST_INTERVAL_MS;
  if (elapsedMs < UPDATE_POLL_MEDIUM_WINDOW_MS) return UPDATE_POLL_MEDIUM_INTERVAL_MS;
  return UPDATE_POLL_SLOW_INTERVAL_MS;
}

/**
 * A failed or rolled-back update found when the page loads is shown only while it is this recent. An
 * older one is history, not news, and would greet the user again in every new browser session.
 */
export const RESTORED_FAILURE_MAX_AGE_MS = 24 * 60 * 60_000;

const ACTIVE_STATES: ReadonlySet<AgentUpdateState> = new Set([
  'requested', 'starting_candidate', 'transferring', 'verifying', 'promoting', 'retiring',
]);

/** Message ids for the stage an active update is in. Every id is a literal so a typo fails type-checking. */
const STAGE_MESSAGE_IDS = {
  requested: 'agents.update.stage.requested',
  starting_candidate: 'agents.update.stage.starting_candidate',
  transferring: 'agents.update.stage.transferring',
  verifying: 'agents.update.stage.verifying',
  promoting: 'agents.update.stage.promoting',
  retiring: 'agents.update.stage.retiring',
} as const;

/**
 * Failure codes the worker writes to `failureReason` (plan section 5.2 and the orchestrator).
 * The message id is the code itself, the same convention `localizeApiError` uses for API errors.
 */
const FAILURE_CODES = [
  'agent.update_workspace_too_large',
  'agent.update_agent_busy',
  'agent.update_workspace_transfer_failed',
  'agent.update_not_running',
  'agent.update_source_unreadable',
  'agent.update_handover_failed',
  // Billing refusals of an apply-edits candidate (the worker's BILLING_REFUSAL_CODES).
  'billing.account_suspended',
  'billing.insufficient_funds',
  'billing.top_up_required',
  'billing.limit_exceeded',
] as const;

const ROLLED_BACK_PREFIX = 'rolled_back_after_';
const WORKSPACE_TOO_LARGE_CODE = 'agent.update_workspace_too_large';
const BYTES_PER_MEGABYTE = 1024 * 1024;

export type UpdatePhase = 'in_progress' | 'succeeded' | 'failed' | 'cancelled';

/** True while the worker is still working on the update, so polling must continue. */
export function isUpdateActive(update: Pick<AgentUpdateRecord, 'state'> | null | undefined): boolean {
  return update != null && ACTIVE_STATES.has(update.state);
}

export function updatePhase(update: Pick<AgentUpdateRecord, 'state'>): UpdatePhase {
  if (ACTIVE_STATES.has(update.state)) return 'in_progress';
  if (update.state === 'done') return 'succeeded';
  if (update.state === 'cancelled') return 'cancelled';
  return 'failed';
}

/** Stage text for an active update. A terminal state has no stage, so it falls back to the first one. */
export function updateStageMessageId(state: AgentUpdateState): string {
  return state in STAGE_MESSAGE_IDS ? STAGE_MESSAGE_IDS[state as keyof typeof STAGE_MESSAGE_IDS] : STAGE_MESSAGE_IDS.requested;
}

/**
 * Catalog id of the user message for a finished, unsuccessful update. The raw `failureReason`
 * is never shown: it maps to a fixed message or to the generic one.
 */
export function updateFailureMessageId(update: Pick<AgentUpdateRecord, 'state' | 'failureReason'>): string {
  if (update.state === 'cancelled') return 'agents.update.cancelled';
  if (update.state === 'update_failed') return 'agents.update.failed.attention';
  const reason = update.failureReason ?? '';
  if (reason.startsWith(ROLLED_BACK_PREFIX)) return 'agents.update.failed.rolledBack';
  return (FAILURE_CODES as readonly string[]).includes(reason) ? reason : 'agent.update_handover_failed';
}

/**
 * Message for a finished, unsuccessful update. A workspace-too-large failure names the size and the limit
 * (plan section 5.2) when the worker recorded both, and otherwise uses the message without numbers.
 */
export function updateFailureMessage(
  intl: IntlShape,
  update: Pick<AgentUpdateRecord, 'state' | 'failureReason' | 'workspaceBytes' | 'workspaceLimitBytes'>,
): string {
  if (update.state === 'failed' && update.failureReason === WORKSPACE_TOO_LARGE_CODE) {
    const size = sizeMegabytes(update.workspaceBytes);
    const limit = limitMegabytes(update.workspaceLimitBytes);
    if (size !== null && limit !== null) return intl.formatMessage({ id: 'agents.update.failed.workspaceTooLarge' }, { size, limit });
  }
  return intl.formatMessage({ id: updateFailureMessageId(update) });
}

/** Whole megabytes, rounded up, so a refused workspace never reads as no bigger than the limit. */
function sizeMegabytes(bytes: number | null | undefined): number | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  return Math.ceil(bytes / BYTES_PER_MEGABYTE);
}

/** Whole megabytes, rounded down, for the same reason. */
function limitMegabytes(bytes: number | null | undefined): number | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  return Math.max(1, Math.floor(bytes / BYTES_PER_MEGABYTE));
}

/**
 * Whether an update read from the status on page load is worth showing: a recent failure or rollback.
 * A success is never restored (the new version already shows in the version row), nor is a cancel the
 * user asked for, nor an old failure.
 */
export function isRestorableFailure(update: AgentUpdateRecord | null | undefined, now: number): boolean {
  if (!update || updatePhase(update) !== 'failed') return false;
  const endedAt = Date.parse(update.finishedAt ?? update.updatedAt);
  return Number.isFinite(endedAt) && now - endedAt <= RESTORED_FAILURE_MAX_AGE_MS;
}

// Refusal codes that carry their own catalog message. Any other error code may come with raw server text
// (for example `agent.internal_error` with a database message), so it is never shown.
const USER_FACING_ERROR_CODES: ReadonlySet<string> = new Set([
  'agent.update_in_progress',
  'agent.update_not_running',
  'agent.update_no_target',
  'agent.update_not_available',
  'agent.teardown_in_progress',
  'not_found',
  'forbidden',
  'rate_limited',
  'network_unavailable',
]);

/** Message for a failed request of the update flow: the catalog message for a known code, else the fixed fallback, never `error.message`. */
export function localizeUpdateError(intl: IntlShape, error: unknown, fallbackId: string): string {
  if (error instanceof ApiError && USER_FACING_ERROR_CODES.has(error.code)) {
    return localizeApiError(intl, error, fallbackId);
  }
  return intl.formatMessage({ id: fallbackId });
}

/** True when polling the update failed because the server has no such update. */
export function isUpdateNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * Whether the Update action should be offered. An agent with no recorded image (launched before versions
 * were recorded) reports `updateAvailable: null`, and plan Q5 says it shows "version unknown" and offers
 * the update, as long as a target image exists.
 */
export function offersUpdate(status: AgentUpdateStatus): boolean {
  if (status.updateAvailable === true) return true;
  return status.updateAvailable === null
    && !status.currentImageRef
    && !status.currentImageDigest
    && Boolean(status.latestImageRef);
}

export type UpdateCheckOutcome = 'update_available' | 'up_to_date' | 'blocked' | 'unavailable';

/** What a completed check tells the user. */
export function checkOutcome(status: AgentUpdateStatus): UpdateCheckOutcome {
  if (!status.updateAllowed) return 'blocked';
  if (offersUpdate(status)) return 'update_available';
  return status.updateAvailable === false ? 'up_to_date' : 'unavailable';
}

/**
 * Agent statuses that have a runtime. These show an update action (plan section 9): usable for an `active`
 * agent, blocked with a reason for the others. Anything else (stopped, crashed, or a status this list does not
 * know) gets none. A paused agent is listed so a reload in the middle of an update, when the update's own pause
 * holds the agent, can still find and follow that update.
 */
const STATUSES_WITH_RUNTIME: ReadonlySet<string> = new Set(['active', 'paused', 'unhealthy', 'starting']);

export function agentHasUpdateAction(agentStatus: string): boolean {
  return STATUSES_WITH_RUNTIME.has(agentStatus);
}

/**
 * Only an `active` agent can be updated: the update pauses the agent itself, so a user's pause is never taken
 * over. A paused agent must be resumed first.
 */
export function agentCanBeUpdated(agentStatus: string): boolean {
  return agentStatus === 'active';
}

/**
 * Why the update action is blocked. A starting agent may not have a runtime session yet, and "start it first"
 * would be wrong advice for it. A paused agent is told to resume, not to start, and an unhealthy one is
 * running but not ready, so it is told to wait.
 */
export function blockedMessageId(agentStatus: string): string {
  if (agentStatus === 'starting') return 'agents.update.notReadyYet';
  if (agentStatus === 'unhealthy') return 'agents.update.notHealthy';
  return agentStatus === 'paused' ? 'agents.update.paused' : 'agents.update.notRunning';
}

export type UpdateAction = 'hidden' | 'check' | 'update' | 'in_progress' | 'blocked';

export function resolveUpdateAction(input: {
  agentStatus: string;
  status: AgentUpdateStatus | undefined;
  updateActive: boolean;
}): UpdateAction {
  if (!agentHasUpdateAction(input.agentStatus)) return 'hidden';
  if (input.updateActive) return 'in_progress';
  // Not active: say why, with no check to run. The server refuses it too (`updateAllowed: false`).
  if (!agentCanBeUpdated(input.agentStatus)) return 'blocked';
  if (!input.status) return 'check';
  if (!input.status.updateAllowed) return 'blocked';
  return offersUpdate(input.status) ? 'update' : 'check';
}

/** Label of the update button. A blocked action keeps the check label and says why in its tooltip. */
export function updateActionLabelId(action: Exclude<UpdateAction, 'hidden'>): string {
  switch (action) {
    case 'update': return 'agents.update.action';
    case 'in_progress': return 'agents.update.inProgress';
    case 'check':
    case 'blocked':
      return 'agents.update.check';
  }
}

const SHORT_DIGEST_HEX_LENGTH = 12;

function shortDigest(digest: string): string {
  const [algorithm, hex] = digest.includes(':') ? digest.split(':', 2) as [string, string] : ['sha256', digest];
  return `${algorithm}:${hex.slice(0, SHORT_DIGEST_HEX_LENGTH)}`;
}

/** Splits an image ref into its tag and `@digest`. The tag is read after the last `/`, as a registry port also has a colon. */
function parseImageRef(ref: string): { name: string; tag: string | null; digest: string | null } {
  const [nameAndTag = '', digest = null] = ref.split('@', 2);
  const lastSegment = nameAndTag.slice(nameAndTag.lastIndexOf('/') + 1);
  const colon = lastSegment.indexOf(':');
  return {
    name: colon === -1 ? lastSegment : lastSegment.slice(0, colon),
    tag: colon === -1 ? null : lastSegment.slice(colon + 1),
    digest,
  };
}

const COMMIT_TAG = /^sha-([0-9a-f]+)$/i;
const SHORT_COMMIT_LENGTH = 8;

/** A commit tag such as `sha-983ab197596d...` reads as `983ab197...`. Other tags are shown as they are. */
function formatTag(tag: string): string {
  const commit = COMMIT_TAG.exec(tag)?.[1];
  if (commit === undefined) return tag;
  return commit.length > SHORT_COMMIT_LENGTH ? `${commit.slice(0, SHORT_COMMIT_LENGTH)}...` : commit;
}

/**
 * Short, human label for a version: a pinned tag (a commit tag such as `sha-983ab197596d` shows as `983ab197...`),
 * else a short digest, else the image name. Null when nothing is recorded, which the UI shows as "version unknown".
 */
export function formatImageVersion(ref: string | null, digest: string | null): string | null {
  const parsed = ref ? parseImageRef(ref) : null;
  if (parsed?.tag && parsed.tag !== 'latest') return formatTag(parsed.tag);
  const knownDigest = digest ?? parsed?.digest ?? null;
  if (knownDigest) return shortDigest(knownDigest);
  if (parsed?.tag) return parsed.tag;
  return parsed?.name || null;
}

const DISMISSED_KEY_PREFIX = 'agent-update-dismissed:';

/** The update the user last put away for this agent, remembered for the browser session (as the notifications block does). */
export function readDismissedUpdateId(agentId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${DISMISSED_KEY_PREFIX}${agentId}`);
  } catch {
    return null;
  }
}

export function rememberDismissedUpdateId(agentId: string, updateId: string): void {
  try {
    window.sessionStorage.setItem(`${DISMISSED_KEY_PREFIX}${agentId}`, updateId);
  } catch {
    // Storage can be unavailable (private mode). The update then stays put away only while this page is open.
  }
}
