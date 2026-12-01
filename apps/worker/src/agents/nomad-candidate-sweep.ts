import type { AgentRepository } from '@herobids/db';
import { createLogger } from '../logger.js';
import { UPDATE_STALE_AFTER_MS } from './agent-container-sweep.js';
import type { NomadCandidateJob, NomadRuntimeAdapter } from './nomad-runtime-adapter.js';

const logger = createLogger('nomad-candidate-sweep');

type SweepRepository = Pick<
  AgentRepository,
  | 'getAgent'
  | 'getSession'
  | 'getActiveAgentUpdate'
  | 'getCurrentSession'
  | 'getSessionsByRuntimeRef'
  | 'isSessionRetainedByUpdate'
>;

type SweepAdapter = Pick<NomadRuntimeAdapter, 'listCandidateJobs' | 'discardCandidate'>;

export interface NomadSweepCounts {
  scanned: number;
  purged: number;
  /** Purged because the agent row no longer exists (a delete whose cleanup signal never arrived). */
  purgedOrphans: number;
  /** Agent row missing, and left alone because `purgeOrphans` is off. */
  skippedOrphan: number;
  /** Agent row missing, and left alone because this run already made `maxOrphanPurgesPerRun` orphan purge attempts. */
  skippedOrphanOverCap: number;
  /** Job Meta does not name the agent in the job name, or is absent or unreadable. */
  skippedMetaMismatch: number;
  /**
   * Agent row exists, but the job's Meta session is missing, unknown to this database, another agent's, or in a
   * status the sweep does not purge on. No positive evidence that the job is abandoned, so it is left alone.
   */
  skippedUnknownSession: number;
  skippedYoung: number;
  skippedNoAge: number;
  skippedInFlight: number;
  /** Referenced by a live or held session, or the agent's current session. */
  kept: number;
  errors: number;
}

/** Session statuses that end a session. Anything else, including `standby`, counts as non-terminal. */
const TERMINAL_SESSION_STATUSES: ReadonlySet<string> = new Set(['stopped', 'crashed']);

/**
 * Reclaims update candidate jobs (`agent-<agentId>-<8 hex>`) that nothing references any more: a candidate whose
 * update was interrupted or failed, a replaced job that retirement could not purge, or a job left behind by a
 * deleted agent. Runs at worker start and on an interval, after `recoverInterruptedUpdates` has failed stale rows.
 *
 * A job is purged only when ALL hold:
 * - Its Meta `herobids.agentId` equals the agent ID in its name. A job with absent or different Meta is not a
 *   candidate of that agent, so it is skipped and counted.
 * - Its submit time is known and older than the stale threshold. A job with no known age is never purged.
 * - The agent has no non-terminal update (the orchestrator owns the candidate). Re-read just before the purge.
 * - No session recording this job as its `runtimeRef` (other than the job's own standby session) is non-terminal, or retained by an update that is
 *   non-terminal or `update_failed` (the operator may need it).
 * - The agent row exists, the job is not its current session's ref, and this database positively shows the job is
 *   abandoned: the session named by the job's Meta `herobids.sessionId` exists, belongs to the same agent, and is
 *   either `stopped`/`crashed` and not retained by an update, or `standby` while the agent has no non-terminal
 *   update. A job whose Meta session is missing, unknown, another agent's, or in any other status is skipped and
 *   counted (`skippedUnknownSession`). Without this, a stale or restored database that has the agent row but not
 *   the sessions would read a live promoted job as unreferenced.
 *   Or the agent row is gone and the operator enabled `purgeOrphans`, which needs no session evidence.
 *
 * Orphans (agent row gone) are the risky case: a worker whose database does not know the agent, such as a fresh
 * local DB pointed at a shared cluster or namespace, or a restored or empty DB, sees a live promoted job as an
 * orphan. So the orphan purge is off unless `purgeOrphans` is set, which is only safe where this worker's DB is
 * the sole authority for the namespace. While it is off, an orphan is only logged at warn. While it is on, a run
 * purges at most `maxOrphanPurgesPerRun` orphans and then logs `operator_action_required`, because many orphans
 * at once means the DB is probably wrong rather than that many agents were deleted.
 *
 * The canonical `agent-<id>` job is never touched: the listing returns candidate-format jobs only, and the
 * adapter refuses to discard anything else. Logs IDs and counts only.
 */
export async function sweepNomadCandidateJobs(deps: {
  repository: SweepRepository;
  adapter: SweepAdapter;
  /** Operator config `nomad.candidateSweep.purgeOrphans`. */
  purgeOrphans: boolean;
  /** Operator config `nomad.candidateSweep.maxOrphanPurgesPerRun`. */
  maxOrphanPurgesPerRun: number;
  now?: Date;
}): Promise<NomadSweepCounts> {
  const { repository, adapter, purgeOrphans, maxOrphanPurgesPerRun } = deps;
  const now = deps.now ?? new Date();
  const counts: NomadSweepCounts = {
    scanned: 0, purged: 0, purgedOrphans: 0, skippedOrphan: 0, skippedOrphanOverCap: 0, skippedMetaMismatch: 0, skippedUnknownSession: 0,
    skippedYoung: 0, skippedNoAge: 0, skippedInFlight: 0, kept: 0, errors: 0,
  };
  let orphanPurgeAttempts = 0;

  const listed = await adapter.listCandidateJobs();
  if (!listed.ok) {
    counts.errors += 1;
    logger.error({ code: listed.error.code }, 'Nomad candidate job listing failed; sweep skipped');
    return counts;
  }

  for (const job of listed.data) {
    counts.scanned += 1;
    try {
      if (job.metaAgentId !== job.agentId) {
        counts.skippedMetaMismatch += 1;
        logger.warn({ agentId: job.agentId, runtimeRef: job.runtimeRef, hasMeta: job.metaAgentId !== null }, 'Skipped Nomad job whose Meta does not name the agent in its name');
        continue;
      }
      if (!job.submittedAt) {
        counts.skippedNoAge += 1;
        continue;
      }
      if (now.getTime() - job.submittedAt.getTime() < UPDATE_STALE_AFTER_MS) {
        counts.skippedYoung += 1;
        continue;
      }
      // Re-read per job: an update may have started after the listing was taken.
      if (await repository.getActiveAgentUpdate(job.agentId)) {
        counts.skippedInFlight += 1;
        continue;
      }

      const agent = await repository.getAgent(job.agentId);
      const evidence = agent ? await readAbandonedEvidence(repository, job) : null;
      if (agent && (await isJobReferenced(repository, job.agentId, job.runtimeRef, evidence?.standbySessionId))) {
        counts.kept += 1;
        continue;
      }
      if (await repository.getActiveAgentUpdate(job.agentId)) {
        counts.skippedInFlight += 1;
        continue;
      }
      if (agent && !evidence) {
        counts.skippedUnknownSession += 1;
        logger.warn({ agentId: job.agentId, runtimeRef: job.runtimeRef }, 'Skipped Nomad candidate job whose Meta session is not known to be ended or standby for this agent');
        continue;
      }

      if (!agent) {
        if (!purgeOrphans) {
          counts.skippedOrphan += 1;
          logger.warn({ agentId: job.agentId, runtimeRef: job.runtimeRef }, 'Nomad candidate job has no agent row in this database; left alone because nomad.candidateSweep.purgeOrphans is off');
          continue;
        }
        if (orphanPurgeAttempts >= maxOrphanPurgesPerRun) {
          counts.skippedOrphanOverCap += 1;
          continue;
        }
        orphanPurgeAttempts += 1;
      }

      const discarded = await adapter.discardCandidate(job.runtimeRef);
      if (!discarded.ok) {
        counts.errors += 1;
        logger.error({ agentId: job.agentId, runtimeRef: job.runtimeRef, code: discarded.error.code }, 'Failed to purge unreferenced update candidate job');
        continue;
      }
      counts.purged += 1;
      if (!agent) counts.purgedOrphans += 1;
      logger.warn({ agentId: job.agentId, runtimeRef: job.runtimeRef, orphan: !agent }, 'Purged unreferenced update candidate job');
    } catch (cause) {
      // A failed lookup must never read as "agent row is gone", so the job is left for the next run.
      counts.errors += 1;
      logger.error({ runtimeRef: job.runtimeRef, error: cause instanceof Error ? cause.name : typeof cause }, 'Nomad candidate sweep failed for one job');
    }
  }

  if (counts.skippedOrphanOverCap > 0) {
    logger.error(
      { alert: 'operator_action_required', skippedOrphans: counts.skippedOrphanOverCap, purgedOrphans: counts.purgedOrphans, maxOrphanPurgesPerRun },
      'Nomad candidate sweep found more orphan jobs than the per-run cap; the rest were skipped. This database may not be the authority for the namespace',
    );
  }
  logger.info({ ...counts }, 'Nomad candidate job sweep complete');
  return counts;
}

/**
 * Positive evidence that the job is abandoned, read from the session its Meta names. Null when there is none. The
 * session must exist, belong to the job's agent, and be terminal and not retained by an update, or `standby`.
 * A standby session is returned by ID so {@link isJobReferenced} can ignore it: it only counts as abandoned while
 * the agent has no non-terminal update, which the caller checks before it purges.
 */
async function readAbandonedEvidence(
  repository: SweepRepository,
  job: NomadCandidateJob,
): Promise<{ standbySessionId: string | null } | null> {
  if (!job.metaSessionId) return null;
  const session = await repository.getSession(job.metaSessionId);
  if (!session || session.agentId !== job.agentId) return null;
  if (session.status === 'standby') return { standbySessionId: session.id };
  if (!TERMINAL_SESSION_STATUSES.has(session.status)) return null;
  return (await repository.isSessionRetainedByUpdate(session.id)) ? null : { standbySessionId: null };
}

/**
 * True when a live session, a held session, or the agent's current session still points at the job.
 * `ignoredStandbySessionId` is the job's own standby session, which does not hold it.
 */
async function isJobReferenced(
  repository: SweepRepository,
  agentId: string,
  runtimeRef: string,
  ignoredStandbySessionId: string | null | undefined,
): Promise<boolean> {
  const sessions = await repository.getSessionsByRuntimeRef(runtimeRef);
  for (const session of sessions) {
    if (session.id === ignoredStandbySessionId) continue;
    if (!TERMINAL_SESSION_STATUSES.has(session.status)) return true;
    if (await repository.isSessionRetainedByUpdate(session.id)) return true;
  }
  const current = await repository.getCurrentSession(agentId);
  return current?.runtimeRef === runtimeRef;
}
