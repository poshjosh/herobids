import { createIntl } from 'react-intl';
import { describe, expect, it } from 'vitest';
import { messages as arMessages } from '../../app/i18n/locales/ar.js';
import { messages as enMessages } from '../../app/i18n/locales/en.js';
import { messages as hiMessages } from '../../app/i18n/locales/hi.js';
import { ApiError, type AgentUpdateRecord, type AgentUpdateState, type AgentUpdateStatus } from '../../lib/api-client.js';
import { localizeApiError } from '../../lib/localize-api-error.js';
import {
  RESTORED_FAILURE_MAX_AGE_MS,
  UPDATE_POLL_CEILING_MS,
  UPDATE_POLL_FAST_INTERVAL_MS,
  UPDATE_POLL_FAST_WINDOW_MS,
  UPDATE_POLL_MEDIUM_INTERVAL_MS,
  UPDATE_POLL_MEDIUM_WINDOW_MS,
  UPDATE_POLL_SLOW_INTERVAL_MS,
  agentCanBeUpdated,
  agentHasUpdateAction,
  blockedMessageId,
  checkOutcome,
  formatImageVersion,
  isRestorableFailure,
  isUpdateActive,
  isUpdateNotFound,
  localizeUpdateError,
  offersUpdate,
  readDismissedUpdateId,
  rememberDismissedUpdateId,
  resolveUpdateAction,
  updateActionLabelId,
  updateFailureMessage,
  updateFailureMessageId,
  updatePhase,
  updatePollDelay,
  updateStageMessageId,
} from './agent-update.js';

const OLD_REF = 'ghcr.io/poshjosh/herobids-agent:sha-1a2b3c4';
const NEW_REF = 'ghcr.io/poshjosh/herobids-agent:sha-9f8e7d6';

function status(overrides: Partial<AgentUpdateStatus> = {}): AgentUpdateStatus {
  return {
    currentImageRef: OLD_REF,
    currentImageDigest: null,
    latestImageRef: NEW_REF,
    latestImageDigest: null,
    updateAvailable: true,
    updateAllowed: true,
    updateBlockedReason: null,
    update: null,
    ...overrides,
  };
}

function record(overrides: Partial<AgentUpdateRecord> = {}): AgentUpdateRecord {
  return {
    id: 'update-1',
    agentId: 'agent-1',
    state: 'failed',
    failureReason: 'agent.update_agent_busy',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:05:00.000Z',
    finishedAt: '2026-12-03T10:05:00.000Z',
    ...overrides,
  };
}

const ALL_STATES: AgentUpdateState[] = [
  'requested', 'starting_candidate', 'transferring', 'verifying', 'promoting',
  'retiring', 'done', 'failed', 'cancelled', 'update_failed',
];

describe('update availability', () => {
  it('offers the update when a newer version exists', () => {
    expect(offersUpdate(status())).toBe(true);
    expect(checkOutcome(status())).toBe('update_available');
  });

  it('reports up to date when the versions match', () => {
    const upToDate = status({ currentImageRef: NEW_REF, updateAvailable: false });
    expect(offersUpdate(upToDate)).toBe(false);
    expect(checkOutcome(upToDate)).toBe('up_to_date');
  });

  it('offers the update to an agent with no recorded image, as its version is unknown', () => {
    const unknown = status({ currentImageRef: null, currentImageDigest: null, updateAvailable: null });
    expect(offersUpdate(unknown)).toBe(true);
    expect(checkOutcome(unknown)).toBe('update_available');
  });

  it('offers nothing when there is no target image to move to', () => {
    const noTarget = status({ currentImageRef: null, latestImageRef: null, updateAvailable: null });
    expect(offersUpdate(noTarget)).toBe(false);
    expect(checkOutcome(noTarget)).toBe('unavailable');
  });

  it('does not guess when the versions are known but cannot be compared', () => {
    expect(offersUpdate(status({ updateAvailable: null }))).toBe(false);
  });

  it('is blocked when the agent has no running session', () => {
    const blocked = status({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' });
    expect(checkOutcome(blocked)).toBe('blocked');
  });
});

describe('update action', () => {
  it.each(['stopped', 'crashed'])('hides the action for a %s agent without reading its status', (agentStatus) => {
    expect(agentCanBeUpdated(agentStatus)).toBe(false);
    expect(resolveUpdateAction({ agentStatus, status: status(), updateActive: false })).toBe('hidden');
  });

  it('can update only an active agent', () => {
    expect(agentCanBeUpdated('active')).toBe(true);
    for (const agentStatus of ['starting', 'paused', 'unhealthy', 'stopped', 'crashed', 'stopping', '']) {
      expect(agentCanBeUpdated(agentStatus)).toBe(false);
    }
  });
  it.each(['starting', 'paused', 'unhealthy'])('shows a blocked action for a %s agent, with no check to run', (agentStatus) => {
    expect(agentHasUpdateAction(agentStatus)).toBe(true);
    expect(resolveUpdateAction({ agentStatus, status: undefined, updateActive: false })).toBe('blocked');
    expect(resolveUpdateAction({ agentStatus, status: status(), updateActive: false })).toBe('blocked');
  });
  it('shows progress for a paused agent while its update runs, because the update holds the pause', () => {
    expect(resolveUpdateAction({ agentStatus: 'paused', status: status({ updateAllowed: false }), updateActive: true })).toBe('in_progress');
  });

  it.each(['stopping', 'deleting', 'archived', ''])('offers no update to an agent in the unknown status "%s"', (agentStatus) => {
    expect(agentCanBeUpdated(agentStatus)).toBe(false);
    expect(resolveUpdateAction({ agentStatus, status: status(), updateActive: false })).toBe('hidden');
  });

  it('tells a starting or unhealthy agent to wait, a paused agent to resume, and any other blocked agent to start it first', () => {
    expect(blockedMessageId('starting')).toBe('agents.update.notReadyYet');
    expect(enMessages['agents.update.notReadyYet']).toMatch(/still starting/);
    expect(blockedMessageId('unhealthy')).toBe('agents.update.notHealthy');
    expect(enMessages['agents.update.notHealthy']).toMatch(/not healthy yet/);
    expect(enMessages['agents.update.notHealthy']).not.toMatch(/Start it first/);
    expect(blockedMessageId('paused')).toBe('agents.update.paused');
    expect(enMessages['agents.update.paused']).toMatch(/Resume your agent first/);
    expect(blockedMessageId('active')).toBe('agents.update.notRunning');
    for (const id of ['agents.update.notReadyYet', 'agents.update.notHealthy', 'agents.update.paused']) {
      for (const catalog of [enMessages, arMessages, hiMessages]) expect(catalog[id]).toBeTruthy();
    }
  });

  it('asks to check until a status is known', () => {
    expect(resolveUpdateAction({ agentStatus: 'active', status: undefined, updateActive: false })).toBe('check');
  });

  it('becomes Update when a newer version exists and Check when up to date', () => {
    expect(resolveUpdateAction({ agentStatus: 'active', status: status(), updateActive: false })).toBe('update');
    expect(resolveUpdateAction({ agentStatus: 'active', status: status({ updateAvailable: false }), updateActive: false })).toBe('check');
  });

  it('is blocked when the server says the agent is not running', () => {
    expect(resolveUpdateAction({ agentStatus: 'active', status: status({ updateAllowed: false }), updateActive: false })).toBe('blocked');
  });

  it('shows progress while an update is active, before anything else', () => {
    expect(resolveUpdateAction({ agentStatus: 'active', status: status(), updateActive: true })).toBe('in_progress');
  });

  it('labels each action with a catalog message', () => {
    for (const action of ['check', 'update', 'in_progress', 'blocked'] as const) {
      expect(enMessages[updateActionLabelId(action)], action).toBeTruthy();
    }
    expect(enMessages[updateActionLabelId('check')]).toBe('Check for updates');
    expect(enMessages[updateActionLabelId('update')]).toBe('Update');
  });
});

describe('update progress and phase', () => {
  it('treats every state before done as active, and the rest as ended', () => {
    const active = ALL_STATES.filter((state) => isUpdateActive({ state }));
    expect(active).toEqual(['requested', 'starting_candidate', 'transferring', 'verifying', 'promoting', 'retiring']);
    expect(isUpdateActive(undefined)).toBe(false);
  });

  it('maps ended states to a phase', () => {
    expect(updatePhase({ state: 'done' })).toBe('succeeded');
    expect(updatePhase({ state: 'failed' })).toBe('failed');
    expect(updatePhase({ state: 'update_failed' })).toBe('failed');
    expect(updatePhase({ state: 'cancelled' })).toBe('cancelled');
    expect(updatePhase({ state: 'transferring' })).toBe('in_progress');
  });

  it('has stage text in every locale for each active state', () => {
    for (const state of ALL_STATES.filter((s) => isUpdateActive({ state: s }))) {
      const id = updateStageMessageId(state);
      for (const catalog of [enMessages, arMessages, hiMessages]) expect(catalog[id], `${state} ${id}`).toBeTruthy();
    }
  });
});

describe('failure messages', () => {
  const failed = (failureReason: string | null, state: AgentUpdateState = 'failed') => ({ state, failureReason });

  it.each([
    ['agent.update_workspace_too_large', 'Your workspace is over the size limit for updates. Remove some files and try again.'],
    ['agent.update_agent_busy', 'Your agent was busy while we copied its workspace, so the copy may be incomplete. Nothing was changed and your agent is still running on its current version. If your agent is working on a task, wait until it finishes, then try the update again. An update while it is busy may fail and need to be repeated.'],
    ['agent.update_workspace_transfer_failed', "We couldn't copy your workspace to the new version. Nothing was changed and your agent is still running on its current version. Try again in a few minutes."],
    ['agent.update_not_running', "Your agent isn't active, so it couldn't be updated. Nothing was changed. Start or resume it, then update."],
  ])('shows the fixed message for %s when the record carries no numbers', (code, text) => {
    const id = updateFailureMessageId(failed(code));
    expect(id).toBe(code);
    expect(enMessages[id]).toBe(text);
  });

  it('translates each failure message in every locale', () => {
    const ids = [
      'agent.update_workspace_too_large', 'agent.update_agent_busy', 'agent.update_workspace_transfer_failed',
      'agent.update_not_running', 'agent.update_handover_failed', 'agent.update_source_unreadable',
      'agent.update_no_target', 'agent.update_not_available', 'agent.update_in_progress',
      'agents.update.cancelled', 'agents.update.failed.rolledBack', 'agents.update.failed.attention',
      'agents.update.failed.workspaceTooLarge', 'agents.update.takingLonger', 'agents.update.notFound', 'agents.update.notReadyYet',
      'agents.update.paused', 'agents.update.notHealthy',
    ];
    for (const id of ids) {
      for (const catalog of [enMessages, arMessages, hiMessages]) expect(catalog[id], id).toBeTruthy();
    }
  });

  it('never shows an unknown failure reason, only the generic message', () => {
    const id = updateFailureMessageId(failed('docker: connection refused to 10.0.0.4:2375'));
    expect(id).toBe('agent.update_handover_failed');
    expect(enMessages[id]).not.toContain('docker');
    expect(updateFailureMessageId(failed(null))).toBe('agent.update_handover_failed');
  });

  it('says the agent was returned to its previous version after a rollback', () => {
    expect(updateFailureMessageId(failed('rolled_back_after_retire'))).toBe('agents.update.failed.rolledBack');
  });

  it('asks the user to contact support when the update needs the team', () => {
    expect(updateFailureMessageId(failed('promote_unknown', 'update_failed'))).toBe('agents.update.failed.attention');
  });

  it('asks for support, not "returned to its previous version", when a rollback left the old runtime possibly running', () => {
    expect(updateFailureMessageId(failed('reverse_done_source_still_running', 'update_failed'))).toBe('agents.update.failed.attention');
  });

  it('says a cancelled update changed nothing', () => {
    expect(updateFailureMessageId(failed('cancelled', 'cancelled'))).toBe('agents.update.cancelled');
  });

  it('shows the same message for an API refusal as for a worker failure with the same code', () => {
    const intl = createIntl({ locale: 'en', messages: enMessages });
    const refusal = new ApiError(409, 'agent.update_not_running', 'update is available only while the agent is running');
    expect(localizeApiError(intl, refusal, 'common.errorTitle')).toBe(enMessages['agent.update_not_running']);
  });
});

describe('version labels', () => {
  it('shows the pinned tag', () => {
    expect(formatImageVersion(OLD_REF, null)).toBe('1a2b3c4');
  });

  it('shortens a full commit tag to its first 8 characters', () => {
    const fullRef = 'ghcr.io/poshjosh/herobids-agent:sha-983ab197596dbef682ee2b1a9c7bdd605edc05c9';
    expect(formatImageVersion(fullRef, null)).toBe('983ab197...');
  });

  it('shows a short digest when the ref has no useful tag', () => {
    const digest = `sha256:${'a1b2c3d4e5f6'.repeat(5)}abcd`;
    expect(formatImageVersion('herobids-agent:latest', digest)).toBe('sha256:a1b2c3d4e5f6');
    expect(formatImageVersion(null, digest)).toBe('sha256:a1b2c3d4e5f6');
    expect(formatImageVersion(`ghcr.io/poshjosh/herobids-agent@${digest}`, null)).toBe('sha256:a1b2c3d4e5f6');
  });

  it('reads the tag after the last path segment, not a registry port', () => {
    expect(formatImageVersion('registry.local:5000/herobids-agent', null)).toBe('herobids-agent');
    expect(formatImageVersion('registry.local:5000/herobids-agent:v2', null)).toBe('v2');
  });

  it('falls back to the tag, then the image name', () => {
    expect(formatImageVersion('herobids-agent:latest', null)).toBe('latest');
  });

  it('is null when no image is recorded', () => {
    expect(formatImageVersion(null, null)).toBeNull();
  });
});

describe('workspace too large message', () => {
  const MB = 1024 * 1024;
  const intl = createIntl({ locale: 'en', messages: enMessages });
  const tooLarge = (extra: Partial<AgentUpdateRecord>) => record({ failureReason: 'agent.update_workspace_too_large', ...extra });

  it('names the size and the limit in whole megabytes when both are recorded', () => {
    expect(updateFailureMessage(intl, tooLarge({ workspaceBytes: 150 * MB, workspaceLimitBytes: 100 * MB })))
      .toBe('Your workspace is 150 MB. Updates support up to 100 MB. Remove some files and try again.');
  });

  it('rounds the size up and the limit down, so the size never reads as within the limit', () => {
    expect(updateFailureMessage(intl, tooLarge({ workspaceBytes: 100 * MB + 1, workspaceLimitBytes: 100 * MB + 500_000 })))
      .toBe('Your workspace is 101 MB. Updates support up to 100 MB. Remove some files and try again.');
  });

  it.each([
    ['no numbers', {}],
    ['only the size', { workspaceBytes: 150 * MB }],
    ['only the limit', { workspaceLimitBytes: 100 * MB }],
    ['a zero size', { workspaceBytes: 0, workspaceLimitBytes: 100 * MB }],
    ['a non-finite limit', { workspaceBytes: 150 * MB, workspaceLimitBytes: Number.NaN }],
  ])('falls back to the message without numbers for %s', (_name, extra) => {
    expect(updateFailureMessage(intl, tooLarge(extra))).toBe(enMessages['agent.update_workspace_too_large']);
  });

  it('ignores the numbers for any other failure', () => {
    const busy = record({ failureReason: 'agent.update_agent_busy', workspaceBytes: 150 * MB, workspaceLimitBytes: 100 * MB });
    expect(updateFailureMessage(intl, busy)).toBe(enMessages['agent.update_agent_busy']);
  });

  it('interpolates {size} and {limit} in every locale', () => {
    for (const [locale, catalog] of [['en', enMessages], ['ar', arMessages], ['hi', hiMessages]] as const) {
      const text = catalog['agents.update.failed.workspaceTooLarge'];
      expect(text, locale).toContain('{size}');
      expect(text, locale).toContain('{limit}');
      const formatted = createIntl({ locale, messages: catalog }).formatMessage({ id: 'agents.update.failed.workspaceTooLarge' }, { size: 150, limit: 100 });
      expect(formatted, locale).toMatch(/150/);
      expect(formatted, locale).toMatch(/100/);
      expect(formatted, locale).not.toContain('{');
    }
  });
});

describe('update polling schedule', () => {
  it('reads every 2 seconds for the first 30 seconds, then every 5, then every 15', () => {
    expect(updatePollDelay(0)).toBe(UPDATE_POLL_FAST_INTERVAL_MS);
    expect(updatePollDelay(UPDATE_POLL_FAST_WINDOW_MS - 1)).toBe(2_000);
    expect(updatePollDelay(UPDATE_POLL_FAST_WINDOW_MS)).toBe(UPDATE_POLL_MEDIUM_INTERVAL_MS);
    expect(updatePollDelay(UPDATE_POLL_MEDIUM_WINDOW_MS - 1)).toBe(5_000);
    expect(updatePollDelay(UPDATE_POLL_MEDIUM_WINDOW_MS)).toBe(UPDATE_POLL_SLOW_INTERVAL_MS);
    expect(updatePollDelay(UPDATE_POLL_CEILING_MS - 1)).toBe(15_000);
  });

  it('stops at the ceiling of 30 minutes', () => {
    expect(UPDATE_POLL_CEILING_MS).toBe(30 * 60_000);
    expect(updatePollDelay(UPDATE_POLL_CEILING_MS)).toBe(false);
    expect(updatePollDelay(UPDATE_POLL_CEILING_MS * 2)).toBe(false);
  });
});

describe('restored failure', () => {
  const NOW = Date.parse('2026-12-03T12:00:00.000Z');

  it('restores a recent failed or rolled-back update', () => {
    expect(isRestorableFailure(record(), NOW)).toBe(true);
    expect(isRestorableFailure(record({ failureReason: 'rolled_back_after_retire' }), NOW)).toBe(true);
    expect(isRestorableFailure(record({ state: 'update_failed', failureReason: 'promote_unknown' }), NOW)).toBe(true);
  });

  it.each<AgentUpdateState>(['done', 'cancelled', 'requested', 'transferring', 'retiring'])('never restores a %s update', (state) => {
    expect(isRestorableFailure(record({ state }), NOW)).toBe(false);
  });

  it('never restores a failure older than the limit, and counts from when it ended', () => {
    const ended = (msAgo: number) => new Date(NOW - msAgo).toISOString();
    expect(isRestorableFailure(record({ finishedAt: ended(RESTORED_FAILURE_MAX_AGE_MS) }), NOW)).toBe(true);
    expect(isRestorableFailure(record({ finishedAt: ended(RESTORED_FAILURE_MAX_AGE_MS + 1) }), NOW)).toBe(false);
    expect(isRestorableFailure(record({ finishedAt: null, updatedAt: ended(RESTORED_FAILURE_MAX_AGE_MS + 1) }), NOW)).toBe(false);
  });

  it('restores nothing when there is no update or its time cannot be read', () => {
    expect(isRestorableFailure(null, NOW)).toBe(false);
    expect(isRestorableFailure(undefined, NOW)).toBe(false);
    expect(isRestorableFailure(record({ finishedAt: 'not a date', updatedAt: 'not a date' }), NOW)).toBe(false);
  });
});

describe('update request errors', () => {
  const intl = createIntl({ locale: 'en', messages: enMessages });

  it.each([
    'agent.update_in_progress', 'agent.update_not_running', 'agent.update_no_target', 'agent.update_not_available',
    'not_found', 'forbidden', 'rate_limited', 'network_unavailable',
  ])('shows the catalog message for the known code %s', (code) => {
    const error = new ApiError(409, code, 'server text that must not be needed');
    expect(localizeUpdateError(intl, error, 'agent.update_handover_failed')).toBe(enMessages[code]);
  });

  it.each([
    new ApiError(500, 'agent.internal_error', 'pg: relation "agent_updates" does not exist'),
    new ApiError(500, 'internal_error', 'pg: relation "agent_updates" does not exist', undefined, undefined, 'ref-123'),
    new ApiError(409, 'agent.update_not_cancellable', 'update can no longer be cancelled'),
    new ApiError(400, 'validation_error', 'field x is invalid'),
    new ApiError(502, 'api_error', 'HTTP 502'),
    new Error('fetch failed: connect ECONNREFUSED 10.0.0.4:5432'),
    'a thrown string',
  ])('shows only the fixed fallback for an unknown error', (error) => {
    const message = localizeUpdateError(intl, error, 'agent.update_handover_failed');
    expect(message).toBe(enMessages['agent.update_handover_failed']);
    expect(message).not.toMatch(/pg:|relation|10\.0\.0\.4|HTTP 502|field x/);
    expect(localizeUpdateError(intl, error, 'common.errorTitle')).toBe(enMessages['common.errorTitle']);
  });

  it('recognises a missing update by its 404', () => {
    expect(isUpdateNotFound(new ApiError(404, 'not_found', 'not found'))).toBe(true);
    expect(isUpdateNotFound(new ApiError(500, 'internal_error', 'boom'))).toBe(false);
    expect(isUpdateNotFound(new Error('404'))).toBe(false);
    expect(isUpdateNotFound(null)).toBe(false);
  });
});

describe('dismissed update without browser storage', () => {
  it('reads nothing and does not throw where there is no storage', () => {
    expect(readDismissedUpdateId('agent-1')).toBeNull();
    expect(() => rememberDismissedUpdateId('agent-1', 'update-7')).not.toThrow();
  });
});

describe('update copy', () => {
  it('has the exact idle note in English', () => {
    expect(enMessages['agents.update.idleNote']).toBe(
      'If your agent is working on a task, wait until it finishes before updating. An update while it is busy may fail and need to be repeated.',
    );
  });

  it('says stop clears the workspace and points to update for keeping files', () => {
    expect(enMessages['agents.detail.stopTooltip']).toContain('clears its workspace files');
    // Update is not offered as an alternative to Stop: it moves a running agent, and Stop does not move anything.
    for (const catalog of [enMessages, arMessages, hiMessages]) expect(catalog['agents.detail.stopTooltip']).toBeTruthy();
    expect(enMessages['agents.detail.stopTooltip']).toBe(
      'Stops the agent and clears its workspace files. Costs go down to zero. Use Update to move to a new version without losing files.',
    );
    expect(enMessages['agents.detail.stopTooltip']).not.toMatch(/instead/i);
    for (const id of ['agents.detail.pauseTooltip', 'agents.detail.stopTooltip']) {
      expect(enMessages[id], id).not.toMatch(/relaunch/i);
    }
  });
});
