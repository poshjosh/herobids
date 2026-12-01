import type { AgentRepository, AgentUpdateRow } from '@herobids/db';
import { AGENT_UPDATE_PRE_PROMOTION_STATES } from '@herobids/db';
import { createLogger } from '../logger.js';
import { isAgentUpdateLive } from './agent-update-orchestrator.js';
import type { DockerAgentManager } from './docker-agent-manager.js';

const logger = createLogger('agent-container-sweep');

type SweepRepository = Pick<
  AgentRepository,
  | 'listNonTerminalAgentUpdates'
  | 'listPromoteUnknownAgentUpdates'
  | 'getActiveAgentUpdate'
  | 'transitionAgentUpdate'
  | 'getCurrentSession'
  | 'isSessionRetainedByUpdate'
>;

type SweepManager = Pick<DockerAgentManager, 'listAgentContainers' | 'stopByContainerId' | 'discardCandidate'>;

export interface SweepCounts {
  scanned: number;
  kept: number;
  stopped: number;
  discarded: number;
  skippedInFlight: number;
  skippedNoSession: number;
  errors: number;
}

/** A row untouched for longer than this is treated as abandoned. Other replicas may still be working on fresher rows. */
const UPDATE_STALE_AFTER_MS = 15 * 60_000;

function isStale(row: Pick<AgentUpdateRow, 'updatedAt'>, now: Date): boolean {
  return now.getTime() - row.updatedAt.getTime() >= UPDATE_STALE_AFTER_MS;
}

/**
 * A crash during promotion leaves the row in `promoting`. The promotion is a single repository call, so
 * the current session shows its outcome: the source still current means it never committed.
 */
async function recoverStalePromotion(repository: SweepRepository, row: AgentUpdateRow): Promise<boolean> {
  const current = await repository.getCurrentSession(row.agentId);
  if (current && current.id === row.sourceSessionId) {
    const moved = await repository.transitionAgentUpdate(row.id, 'promoting', 'failed', { failureReason: 'interrupted' });
    return moved;
  }
  // Post-promotion recovery needs the restore gate, which the sweep cannot drive. Hold the row for the operator.
  logger.error(
    { alert: 'operator_action_required', updateId: row.id, agentId: row.agentId, promoted: Boolean(current) },
    'stale promotion not auto-recovered; update held',
  );
  await repository.transitionAgentUpdate(row.id, 'promoting', 'update_failed', {
    failureReason: current ? 'promoted_before_crash' : 'promotion_state_unknown',
  });
  return false;
}

/**
 * A `promote_unknown` failure has no recorded outcome. Fail it only when the source is still current, which
 * proves the promotion did not commit. The source was never paused, so nothing else needs undoing.
 */
async function recoverPromoteUnknown(repository: SweepRepository): Promise<number> {
  let recovered = 0;
  for (const row of await repository.listPromoteUnknownAgentUpdates()) {
    if (isAgentUpdateLive(row.id)) continue;
    const current = await repository.getCurrentSession(row.agentId);
    if (!current || current.id !== row.sourceSessionId) {
      logger.error({ alert: 'operator_action_required', updateId: row.id, agentId: row.agentId },
        'promotion outcome unconfirmed; update left for operator');
      continue;
    }
    const moved = await repository.transitionAgentUpdate(row.id, 'update_failed', 'failed', {
      failureReason: 'promote_unknown_source_current',
    });
    if (moved) recovered += 1;
  }
  return recovered;
}

/**
 * Pre-promotion updates interrupted by a crash are failed here so their candidate can be reclaimed.
 * Stale `retiring` rows are held as `update_failed` for the operator: the replaced runtime may still be
 * needed for rollback.
 * Rows driven by a live in-process update are skipped, so the hourly run cannot race that update.
 */
export async function recoverInterruptedUpdates(repository: SweepRepository, now: Date = new Date()): Promise<number> {
  const rows: AgentUpdateRow[] = await repository.listNonTerminalAgentUpdates();
  let recovered = 0;
  for (const row of rows) {
    if (isAgentUpdateLive(row.id)) continue;
    if (!isStale(row, now)) continue;
    if (row.state === 'promoting') {
      if (await recoverStalePromotion(repository, row)) recovered += 1;
      continue;
    }
    // The copy does not refresh updatedAt, so a long transfer can look stale while still running elsewhere.
    if (row.state === 'transferring') {
      logger.error({ alert: 'operator_action_required', updateId: row.id, agentId: row.agentId },
        'stale workspace transfer not auto-failed; update left for operator');
      continue;
    }
    if (row.state === 'retiring') {
      const held = await repository.transitionAgentUpdate(row.id, row.state, 'update_failed', {
        failureReason: 'crashed_after_promotion',
      });
      if (held) {
        logger.error({ alert: 'operator_action_required', updateId: row.id, agentId: row.agentId },
          'stale post-promotion update held for operator');
      }
      continue;
    }
    if (!(AGENT_UPDATE_PRE_PROMOTION_STATES as string[]).includes(row.state)) continue;
    const moved = await repository.transitionAgentUpdate(row.id, row.state, 'failed', { failureReason: 'interrupted' });
    if (moved) recovered += 1;
  }
  recovered += await recoverPromoteUnknown(repository);
  if (recovered > 0) logger.warn({ recovered }, 'recovered interrupted agent updates');
  return recovered;
}


/**
 * Reconciles agent containers against the database. Runs at worker start and on an interval.
 *
 * Rules per container, in order:
 * - No session label: skip. Unlabelled containers are never reclaimed. They have no session to match
 *   against an update, so a safe discard path is a documented gap (plan section 13).
 * - Agent has a non-terminal update: skip (the orchestrator owns it). Re-read per container.
 * - Current session of its agent (read after the update check above): keep, whatever its name.
 * - Session retained by an update (non-terminal or `update_failed`, so the operator can recover it): stop if
 *   still live, keep. This holds even when the container has the canonical name.
 * - Agent has a different current session: the container is superseded (for example the old container left
 *   by a retire fallback). Stop it if live, then discard it, even when it has the canonical name.
 * - Canonical stopped container, agent has no current session: keep, so Docker Start can restart a
 *   user-stopped agent (D4).
 * - Canonical live container, agent has no current session: stop, do not discard.
 * - Any other container (no current session, non-canonical name): discard (candidates and leftovers).
 *
 * Logs IDs and counts only, never workspace contents.
 */
export async function sweepAgentContainers(deps: {
  repository: SweepRepository;
  manager: SweepManager;
}): Promise<SweepCounts> {
  const { repository, manager } = deps;
  const counts: SweepCounts = {
    scanned: 0, kept: 0, stopped: 0, discarded: 0, skippedInFlight: 0, skippedNoSession: 0, errors: 0,
  };

  const containers = await manager.listAgentContainers();

  for (const container of containers) {
    counts.scanned += 1;
    try {
      if (!container.sessionId) {
        counts.skippedNoSession += 1;
        continue;
      }
      // Re-read per container: an update may have started after the listing was taken.
      const active = await repository.getActiveAgentUpdate(container.agentId);
      if (active) {
        counts.skippedInFlight += 1;
        continue;
      }
      const current = await repository.getCurrentSession(container.agentId);
      const isCurrent = current?.id === container.sessionId;
      const isStopped = container.status === 'stopped' || container.status === 'crashed';
      const canonicalName = `herobids-agent-${container.agentId}`;

      if (isCurrent) {
        counts.kept += 1;
        continue;
      }

      const retained = await repository.isSessionRetainedByUpdate(container.sessionId);
      if (retained) {
        if (!isStopped) {
          await manager.stopByContainerId(container.containerId);
          counts.stopped += 1;
        } else {
          counts.kept += 1;
        }
        continue;
      }

      // The agent has a different current session, so this container was replaced (for example a retire
      // fallback that only stopped it, or failed to stop it). `current` was read after the active-update
      // check above, so a promotion in flight is never mistaken for a replacement.
      if (current) {
        if (!isStopped) {
          await manager.stopByContainerId(container.containerId);
          counts.stopped += 1;
        }
        await manager.discardCandidate(container.containerId);
        counts.discarded += 1;
        continue;
      }

      // Kept for Docker Start. Stopped-source updates are refused, so this is not a reason to keep it for updates.
      if (isStopped && container.name === canonicalName) {
        counts.kept += 1;
        continue;
      }

      if (!isStopped && container.name === canonicalName) {
        await manager.stopByContainerId(container.containerId);
        counts.stopped += 1;
        continue;
      }

      await manager.discardCandidate(container.containerId);
      counts.discarded += 1;
    } catch (cause) {
      counts.errors += 1;
      logger.error({ containerId: container.containerId, error: cause instanceof Error ? cause.message : String(cause) },
        'container sweep failed for one container');
    }
  }

  logger.info({ ...counts }, 'agent container sweep complete');
  return counts;
}
