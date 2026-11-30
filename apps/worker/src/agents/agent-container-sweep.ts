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
  | 'resumeAfterUpdate'
  | 'getCurrentSession'
  | 'isSessionRetainedByUpdate'
>;

type SweepManager = Pick<DockerAgentManager, 'listAgentContainers' | 'thawContainer' | 'stopByContainerId' | 'discardCandidate'>;

export interface SweepCounts {
  scanned: number;
  kept: number;
  thawed: number;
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
    if (!moved) return false;
    await repository.resumeAfterUpdate(row.agentId);
    return true;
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
 * A `promote_unknown` failure leaves the source frozen and paused with no outcome recorded. Resume only when
 * the source is still current, which proves the promotion did not commit. The container sweep thaws it next.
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
    if (!moved) continue;
    await repository.resumeAfterUpdate(row.agentId);
    recovered += 1;
  }
  return recovered;
}

/**
 * Pre-promotion updates interrupted by a crash are failed here so their agent can resume and the sweep
 * can reclaim their candidate. Stale `retiring` and `resuming` rows are held as `update_failed` for the
 * operator and the agent is not resumed: the replaced runtime may still be needed for rollback.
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
    // A transfer can outlast the stale window and does not refresh updatedAt, so it is never failed automatically.
    if (row.state === 'transferring') {
      logger.error({ alert: 'operator_action_required', updateId: row.id, agentId: row.agentId },
        'stale workspace transfer not auto-recovered');
      continue;
    }
    if (row.state === 'retiring' || row.state === 'resuming') {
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
    if (!moved) continue;
    await repository.resumeAfterUpdate(row.agentId);
    recovered += 1;
  }
  recovered += await recoverPromoteUnknown(repository);
  if (recovered > 0) logger.warn({ recovered }, 'recovered interrupted agent updates');
  return recovered;
}


/**
 * Reconciles agent containers against the database. Runs at worker start and on an interval.
 *
 * Rules per container, in order:
 * - Agent has a non-terminal update: skip (the orchestrator owns it), except a non-current live source of an
 *   abandoned (stale) update, which is thawed.
 * - Current session of its agent: thaw best-effort (a frozen current source must never stay frozen), keep.
 * - Session retained by an update (rollback window, failed update): thaw and stop if still live, keep.
 * - Canonical stopped container with no update reference: keep, so Docker Start can restart a user-stopped
 *   agent (D4). Updates refuse stopped sources, so this keep is not for updates.
 * - Any other live container: thaw, then stop (canonical) or discard (candidate or retired).
 * - Any other stopped container: discard (candidates and retired containers past the rollback window).
 * - Unlabelled containers (no session label) are skipped and never reclaimed. They have no session to match
 *   against an update or rollback window, so a safe discard path is a documented gap (plan section 13).
 *
 * Logs IDs and counts only, never workspace contents.
 */
export async function sweepAgentContainers(deps: {
  repository: SweepRepository;
  manager: SweepManager;
  now?: () => Date;
}): Promise<SweepCounts> {
  const { repository, manager } = deps;
  const now = deps.now ? deps.now() : new Date();
  const counts: SweepCounts = {
    scanned: 0, kept: 0, thawed: 0, stopped: 0, discarded: 0, skippedInFlight: 0, skippedNoSession: 0, errors: 0,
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
      const current = await repository.getCurrentSession(container.agentId);
      const isCurrent = current?.id === container.sessionId;
      const isStopped = container.status === 'stopped' || container.status === 'crashed';
      const canonicalName = `herobids-agent-${container.agentId}`;

      if (active) {
        // A replaced source left frozen by an abandoned update is thawed. A live update keeps its freeze.
        if (!isCurrent && !isStopped && isStale(active, now) && await repository.isSessionRetainedByUpdate(container.sessionId, now)) {
          await manager.thawContainer(container.containerId);
          counts.thawed += 1;
          counts.kept += 1;
          continue;
        }
        counts.skippedInFlight += 1;
        continue;
      }

      if (isCurrent) {
        await manager.thawContainer(container.containerId);
        counts.thawed += 1;
        counts.kept += 1;
        continue;
      }

      const retained = await repository.isSessionRetainedByUpdate(container.sessionId, now);
      if (retained) {
        if (!isStopped) {
          await manager.thawContainer(container.containerId);
          counts.thawed += 1;
          await manager.stopByContainerId(container.containerId);
          counts.stopped += 1;
        } else {
          counts.kept += 1;
        }
        continue;
      }

      // Kept for Docker Start. Stopped-source updates are refused, so this is not a reason to keep it for updates.
      if (isStopped && container.name === canonicalName) {
        counts.kept += 1;
        continue;
      }

      if (!isStopped && container.name === canonicalName) {
        await manager.thawContainer(container.containerId);
        counts.thawed += 1;
        await manager.stopByContainerId(container.containerId);
        counts.stopped += 1;
        continue;
      }

      // A live source whose rollback window has ended must be thawed before removal, or it is discarded frozen.
      if (!isStopped) {
        await manager.thawContainer(container.containerId);
        counts.thawed += 1;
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
