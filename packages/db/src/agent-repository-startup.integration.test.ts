import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { AgentRepository } from './agent-repository.js';
import { resolveScope } from './agent-evaluation-repository.js';
import * as schema from './schema/index.js';
import {
  createScratchDatabase,
  localDatabaseUrl,
  type ScratchDatabase,
} from './test-helpers/scratch-database.js';
import { truncate } from './test-helpers/integration-db.js';

// Runs only against a local Postgres (DATABASE_URL on localhost), in a database it creates and drops.
const BASE_URL = localDatabaseUrl();
const ALL_MIGRATIONS = '9999_all.sql';

const T0 = new Date('2026-10-30T10:00:00.000Z');
const T1 = new Date('2026-10-30T10:01:00.000Z');
const T2 = new Date('2026-10-30T10:02:00.000Z');

describe.skipIf(!BASE_URL)('AgentRepository startup facts (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let sessionId: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    db = drizzle(pool, { schema });
    repo = new AgentRepository(db);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_runtime_sessions', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-1', 'Momo', 'p', 'active')`;
    sessionId = await repo.createSession({ agentId: 'agent-1' });
  });

  async function readSession() {
    const [row] = await scratch.sql`SELECT status, runtime_registered_at, first_placed_at, placement_allocation_id, startup_failure_reason
      FROM agent_runtime_sessions WHERE id = ${sessionId}`;
    return {
      status: row.status as string,
      runtimeRegisteredAt: row.runtime_registered_at as Date | null,
      firstPlacedAt: row.first_placed_at as Date | null,
      placementAllocationId: row.placement_allocation_id as string | null,
      startupFailureReason: row.startup_failure_reason as string | null,
    };
  }

  async function setStatus(status: string) {
    await scratch.sql`UPDATE agent_runtime_sessions SET status = ${status} WHERE id = ${sessionId}`;
  }

  describe('markRuntimeRegistered', () => {
    it('sets the registration time once and ignores later calls', async () => {
      expect(await repo.markRuntimeRegistered(sessionId, T1)).toBe(true);
      expect(await repo.markRuntimeRegistered(sessionId, T2)).toBe(false);

      expect((await readSession()).runtimeRegisteredAt?.toISOString()).toBe(T1.toISOString());
    });

    it('records registration for a launching session', async () => {
      await setStatus('launching');

      expect(await repo.markRuntimeRegistered(sessionId, T1)).toBe(true);
      expect((await readSession()).runtimeRegisteredAt?.toISOString()).toBe(T1.toISOString());
    });

    it.each(['stopped', 'crashed'])('does not record registration for a %s session', async (status) => {
      await setStatus(status);

      expect(await repo.markRuntimeRegistered(sessionId, T1)).toBe(false);
      expect((await readSession()).runtimeRegisteredAt).toBeNull();
    });
  });

  describe('recordFirstPlacement', () => {
    it('records the first placement', async () => {
      expect(await repo.recordFirstPlacement(sessionId, T1, 'alloc-a')).toBe(true);

      const session = await readSession();
      expect(session.firstPlacedAt?.toISOString()).toBe(T1.toISOString());
      expect(session.placementAllocationId).toBe('alloc-a');
    });

    it('does not move the placement later', async () => {
      await repo.recordFirstPlacement(sessionId, T1, 'alloc-a');

      expect(await repo.recordFirstPlacement(sessionId, T2, 'alloc-b')).toBe(false);

      const session = await readSession();
      expect(session.firstPlacedAt?.toISOString()).toBe(T1.toISOString());
      expect(session.placementAllocationId).toBe('alloc-a');
    });

    it('does not replace the placement with an equal time', async () => {
      await repo.recordFirstPlacement(sessionId, T1, 'alloc-a');

      expect(await repo.recordFirstPlacement(sessionId, T1, 'alloc-b')).toBe(false);
      expect((await readSession()).placementAllocationId).toBe('alloc-a');
    });

    it('replaces the placement and allocation id with an earlier time', async () => {
      await repo.recordFirstPlacement(sessionId, T2, 'alloc-late');

      expect(await repo.recordFirstPlacement(sessionId, T1, 'alloc-early')).toBe(true);

      const session = await readSession();
      expect(session.firstPlacedAt?.toISOString()).toBe(T1.toISOString());
      expect(session.placementAllocationId).toBe('alloc-early');
    });

    it.each(['stopped', 'crashed'])('does not record placement for a %s session', async (status) => {
      await setStatus(status);

      expect(await repo.recordFirstPlacement(sessionId, T1, 'alloc-a')).toBe(false);

      const session = await readSession();
      expect(session.firstPlacedAt).toBeNull();
      expect(session.placementAllocationId).toBeNull();
    });
  });

  describe('expireStartingSession (atomic startup expiry claim)', () => {
    it('claims a starting session whose startup facts are unchanged', async () => {
      expect(await repo.expireStartingSession(sessionId, T2, {
        status: 'starting', runtimeRegisteredAt: null, firstPlacedAt: null,
      }, 'queue_deadline')).toBe(true);

      expect((await readSession()).status).toBe('stopped');
      expect((await readSession()).startupFailureReason).toBe('queue_deadline');
    });

    it('claims a launching session whose registration matches', async () => {
      await setStatus('launching');
      await repo.markRuntimeRegistered(sessionId, T1);

      expect(await repo.expireStartingSession(sessionId, T2, {
        status: 'launching', runtimeRegisteredAt: T1, firstPlacedAt: null,
      }, 'observation_failure')).toBe(true);
      expect((await readSession()).status).toBe('stopped');
    });

    it('fails when a placement landed after the claimant observed the session', async () => {
      await setStatus('launching');
      await repo.markRuntimeRegistered(sessionId, T1);
      await repo.recordFirstPlacement(sessionId, T1, 'alloc-a');

      expect(await repo.expireStartingSession(sessionId, T2, {
        status: 'launching', runtimeRegisteredAt: T1, firstPlacedAt: null,
      }, 'boot_deadline')).toBe(false);

      const session = await readSession();
      expect(session.status).toBe('launching');
      expect(session.firstPlacedAt?.toISOString()).toBe(T1.toISOString());
    });

    it('fails when registration changed after the claimant observed the session', async () => {
      await setStatus('launching');

      await repo.markRuntimeRegistered(sessionId, T1);

      expect(await repo.expireStartingSession(sessionId, T2, {
        status: 'launching', runtimeRegisteredAt: null, firstPlacedAt: null,
      }, 'queue_deadline')).toBe(false);
      expect((await readSession()).status).toBe('launching');
    });

    it('fails when a heartbeat already made the session running', async () => {
      expect(await repo.markSessionRunning(sessionId, T1)).toBe(true);

      expect(await repo.expireStartingSession(sessionId, T2, {
        status: 'starting', runtimeRegisteredAt: null, firstPlacedAt: null,
      }, 'start_timeout')).toBe(false);
      expect((await readSession()).status).toBe('running');
    });

    it('allows only one of two concurrent claims to succeed', async () => {
      const expected = { status: 'starting' as const, runtimeRegisteredAt: null, firstPlacedAt: null };

      const results = await Promise.all([
        repo.expireStartingSession(sessionId, T1, expected, 'start_timeout'),
        repo.expireStartingSession(sessionId, T2, expected, 'start_timeout'),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await readSession()).status).toBe('stopped');
    });
  });

  describe('stop is not resurrected', () => {
    it('keeps a stopped session stopped against late registration, placement, and heartbeat', async () => {
      await setStatus('launching');
      expect(await repo.expireStartingSession(sessionId, T1, {
        status: 'launching', runtimeRegisteredAt: null, firstPlacedAt: null,
      }, 'observation_failure')).toBe(true);

      expect(await repo.markRuntimeRegistered(sessionId, T2)).toBe(false);
      expect(await repo.recordFirstPlacement(sessionId, T2, 'alloc-late')).toBe(false);
      expect(await repo.markSessionRunning(sessionId, T2)).toBe(false);

      const session = await readSession();
      expect(session.status).toBe('stopped');
      expect(session.runtimeRegisteredAt).toBeNull();
      expect(session.firstPlacedAt).toBeNull();
    });
  });

  describe('standby sessions', () => {
    async function setStatusFor(id: string, status: string) {
      await scratch.sql`UPDATE agent_runtime_sessions SET status = ${status} WHERE id = ${id}`;
    }

    it('allows a standby session alongside a running session for the same agent', async () => {
      await setStatus('standby');
      const runningId = await repo.createSession({ agentId: 'agent-1' });
      await setStatusFor(runningId, 'running');

      const [row] = await scratch.sql`SELECT count(*)::int AS n FROM agent_runtime_sessions WHERE agent_id = 'agent-1'`;
      expect(row.n).toBe(2);
    });

    it('still rejects a second active session for the same agent', async () => {
      await setStatus('running');

      await expect(repo.createSession({ agentId: 'agent-1' })).rejects.toThrow();
    });

    it('never returns a standby session as the current session', async () => {
      await setStatus('standby');
      const runningId = await repo.createSession({ agentId: 'agent-1' });
      await setStatusFor(runningId, 'running');

      const current = await repo.getCurrentSession('agent-1');
      expect(current?.id).toBe(runningId);
    });

    it('returns no current session when the only session is standby', async () => {
      await setStatus('standby');

      expect(await repo.getCurrentSession('agent-1')).toBeFalsy();
    });

    it('records startup facts on a standby candidate without making it current', async () => {
      await setStatus('standby');

      expect(await repo.markRuntimeRegistered(sessionId, T1)).toBe(true);
      expect(await repo.recordFirstPlacement(sessionId, T1, 'alloc-candidate')).toBe(true);

      const session = await readSession();
      expect(session.status).toBe('standby');
      expect(session.runtimeRegisteredAt?.toISOString()).toBe(T1.toISOString());
      expect(session.firstPlacedAt?.toISOString()).toBe(T1.toISOString());
      expect(session.placementAllocationId).toBe('alloc-candidate');
      expect(await repo.getCurrentSession('agent-1')).toBeFalsy();
      expect(await repo.getActiveSession('agent-1')).toBeFalsy();
    });
  });

  describe('promoteStandbySession', () => {
    async function readRow(id: string) {
      const [row] = await scratch.sql`SELECT status, image_ref, image_digest, runtime_ref, stopped_at
        FROM agent_runtime_sessions WHERE id = ${id}`;
      return {
        status: row.status as string,
        imageRef: row.image_ref as string | null,
        imageDigest: row.image_digest as string | null,
        runtimeRef: row.runtime_ref as string | null,
        stoppedAt: row.stopped_at as Date | null,
      };
    }

    async function setRowStatus(id: string, status: string) {
      await scratch.sql`UPDATE agent_runtime_sessions SET status = ${status} WHERE id = ${id}`;
    }

    it('stops the from-session and starts the candidate in one step', async () => {
      await setRowStatus(sessionId, 'running');
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });

      expect(await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: candidateId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:new',
        runtimeRef: 'herobids-agent-agent-1-abc123',
      })).toEqual({ ok: true });

      const from = await readRow(sessionId);
      expect(from.status).toBe('stopped');
      expect(from.stoppedAt).not.toBeNull();

      const candidate = await readRow(candidateId);
      expect(candidate.status).toBe('starting');
      expect(candidate.imageDigest).toBe('sha256:new');
      expect(candidate.imageRef).toBe('ghcr.io/poshjosh/herobids-agent:sha-new');
      expect(candidate.runtimeRef).toBe('herobids-agent-agent-1-abc123');
    });
    it('judges the promoted session from the promotion time, not the standby creation time', async () => {
      await setRowStatus(sessionId, 'running');
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });
      const createdLongAgo = new Date(Date.now() - 10 * 60_000);
      await scratch.sql`UPDATE agent_runtime_sessions
        SET started_at = ${createdLongAgo}, last_heartbeat_at = ${createdLongAgo} WHERE id = ${candidateId}`;

      const before = Date.now();
      await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: candidateId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:new',
        runtimeRef: 'ref-new',
      });
      const after = Date.now();

      const [row] = await scratch.sql`SELECT started_at, last_heartbeat_at FROM agent_runtime_sessions WHERE id = ${candidateId}`;
      const startedAtMs = (row.started_at as Date).getTime();
      expect(startedAtMs).toBeGreaterThanOrEqual(before);
      expect(startedAtMs).toBeLessThanOrEqual(after);
      expect(row.last_heartbeat_at).toBeNull();

      // The retired source stops at the same instant the candidate starts.
      const [source] = await scratch.sql`SELECT stopped_at FROM agent_runtime_sessions WHERE id = ${sessionId}`;
      expect((source.stopped_at as Date).getTime()).toBe(startedAtMs);
    });

    it('records a Nomad tag pin by its ref with no digest', async () => {
      await setRowStatus(sessionId, 'running');
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });
      await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: candidateId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-0123abc',
        imageDigest: null,
        runtimeRef: 'agent-agent-1-abcdef12',
      });
      const candidate = await readRow(candidateId);
      expect(candidate.imageRef).toBe('ghcr.io/poshjosh/herobids-agent:sha-0123abc');
      expect(candidate.imageDigest).toBeNull();
    });

    it('keeps standby out of getCurrentSession until promotion, then returns it', async () => {
      await setRowStatus(sessionId, 'running');
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });

      expect((await repo.getCurrentSession('agent-1'))?.id).toBe(sessionId);

      await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: candidateId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:new',
        runtimeRef: 'ref-new',
      });

      expect((await repo.getCurrentSession('agent-1'))?.id).toBe(candidateId);
    });

    it('rejects a stale from-session and leaves both rows unchanged', async () => {
      await setRowStatus(sessionId, 'stopped');
      const currentId = await repo.createSession({ agentId: 'agent-1' });
      await setRowStatus(currentId, 'running');
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });

      expect(await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: candidateId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:new',
        runtimeRef: 'ref-new',
      })).toEqual({ ok: false, reason: 'stale_from_session' });

      expect((await readRow(currentId)).status).toBe('running');
      const candidate = await readRow(candidateId);
      expect(candidate.status).toBe('standby');
      expect(candidate.imageDigest).toBeNull();
      expect(candidate.runtimeRef).toBeNull();
    });

    it('rolls back the from-session stop when the candidate is not standby', async () => {
      await setRowStatus(sessionId, 'running');
      const notStandbyId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });
      await setRowStatus(notStandbyId, 'stopped');

      expect(await repo.promoteStandbySession({
        agentId: 'agent-1',
        fromSessionId: sessionId,
        toSessionId: notStandbyId,
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:new',
        runtimeRef: 'ref-new',
      })).toEqual({ ok: false, reason: 'candidate_not_standby' });

      expect((await readRow(sessionId)).status).toBe('running');
      expect((await readRow(notStandbyId)).status).toBe('stopped');
    });
  });

  describe('aborted candidates', () => {
    it('keeps an aborted candidate out of latestSession, which still resolves to the source', async () => {
      await scratch.sql`UPDATE agent_runtime_sessions SET status = 'stopped', stopped_at = ${T0} WHERE id = ${sessionId}`;
      const candidateId = await repo.createSession({ agentId: 'agent-1', status: 'standby' });
      // The handover's abort path writes crashed with a stop time later than the source's.
      await repo.updateSession(candidateId, { status: 'crashed', stoppedAt: T2 });

      expect(await resolveScope(db, 'agent-1', { type: 'latestSession' })).toEqual({
        type: 'session',
        sessionId,
      });
    });
  });
});
