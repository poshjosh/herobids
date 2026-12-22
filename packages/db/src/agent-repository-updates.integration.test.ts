import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { AgentRepository } from './agent-repository.js';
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

describe.skipIf(!BASE_URL)('AgentRepository.isSessionRetainedByUpdate (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_updates', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    // One agent per row: the single-flight index allows one non-terminal update per agent.
    for (const id of ['agent-a', 'agent-b', 'agent-c', 'agent-d']) {
      await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES (${id}, 'user-1', ${id}, 'p', 'active')`;
    }
  });

  async function insertUpdate(
    agentId: string,
    state: string,
    sessions: { source?: string; rollback?: string },
  ) {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state, source_session_id, rollback_session_id)
      VALUES (${`upd-${agentId}`}, ${agentId}, ${state}, ${sessions.source ?? null}, ${sessions.rollback ?? null})`;
  }

  it('retains the source session of a non-terminal update', async () => {
    await insertUpdate('agent-a', 'transferring', { source: 'sess-source' });
    expect(await repo.isSessionRetainedByUpdate('sess-source')).toBe(true);
  });

  it('retains the rollback session of a non-terminal update', async () => {
    await insertUpdate('agent-a', 'retiring', { rollback: 'sess-rollback' });
    expect(await repo.isSessionRetainedByUpdate('sess-rollback')).toBe(true);
  });

  it('retains the source and rollback sessions of an update_failed update', async () => {
    await insertUpdate('agent-b', 'update_failed', { source: 'sess-held', rollback: 'sess-held-rollback' });
    expect(await repo.isSessionRetainedByUpdate('sess-held')).toBe(true);
    expect(await repo.isSessionRetainedByUpdate('sess-held-rollback')).toBe(true);
  });

  it('does not retain the sessions of a done update, even with a future rollback_until left in the column', async () => {
    await insertUpdate('agent-c', 'done', { source: 'sess-done-source', rollback: 'sess-done-rollback' });
    await scratch.sql`UPDATE agent_updates SET rollback_until = now() + interval '1 day' WHERE agent_id = 'agent-c'`;
    expect(await repo.isSessionRetainedByUpdate('sess-done-source')).toBe(false);
    expect(await repo.isSessionRetainedByUpdate('sess-done-rollback')).toBe(false);
  });

  it('does not retain the sessions of failed or cancelled updates', async () => {
    await insertUpdate('agent-c', 'failed', { source: 'sess-failed-source' });
    await insertUpdate('agent-d', 'cancelled', { source: 'sess-cancelled-source' });
    expect(await repo.isSessionRetainedByUpdate('sess-failed-source')).toBe(false);
    expect(await repo.isSessionRetainedByUpdate('sess-cancelled-source')).toBe(false);
  });

  it('does not retain a session no update references', async () => {
    await insertUpdate('agent-a', 'transferring', { source: 'sess-source' });
    expect(await repo.isSessionRetainedByUpdate('sess-unrelated')).toBe(false);
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.getSessionsByRuntimeRef (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-a', 'user-1', 'a', 'p', 'active')`;
    await scratch.sql`INSERT INTO agent_runtime_sessions (id, agent_id, status, runtime_ref) VALUES
      ('sess-live', 'agent-a', 'running', 'agent-a-abcdef12'),
      ('sess-ended', 'agent-a', 'stopped', 'agent-a-abcdef12'),
      ('sess-other', 'agent-a', 'standby', 'agent-a-0badc0de'),
      ('sess-no-ref', 'agent-a', 'stopped', NULL)`;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  it('returns every session that records the ref, whatever its status, and no other session', async () => {
    const rows = await repo.getSessionsByRuntimeRef('agent-a-abcdef12');
    expect(rows.map((row) => row.id).sort()).toEqual(['sess-ended', 'sess-live']);
  });

  it('returns nothing for a ref no session records', async () => {
    expect(await repo.getSessionsByRuntimeRef('agent-a-ffffffff')).toEqual([]);
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.markStandbySessionCrashed (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;
  const STOPPED_AT = new Date('2026-12-02T12:00:00.000Z');

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-a', 'user-1', 'a', 'p', 'active')`;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  async function readSession(id: string) {
    const [row] = await scratch.sql`SELECT status, stopped_at FROM agent_runtime_sessions WHERE id = ${id}`;
    return row as { status: string; stopped_at: Date | null };
  }

  it('ends a standby session as crashed with its stop time', async () => {
    await scratch.sql`INSERT INTO agent_runtime_sessions (id, agent_id, status) VALUES ('sess-standby', 'agent-a', 'standby')`;

    expect(await repo.markStandbySessionCrashed('sess-standby', STOPPED_AT)).toBe(true);

    const row = await readSession('sess-standby');
    expect(row.status).toBe('crashed');
    expect(row.stopped_at?.toISOString()).toBe(STOPPED_AT.toISOString());
  });

  it.each(['starting', 'running', 'stopped', 'crashed'])('leaves a %s session untouched, so a promoted session is never ended', async (status) => {
    const id = `sess-${status}`;
    // Only one active session per agent, so each row goes under its own agent.
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES (${`agent-${status}`}, 'user-1', ${status}, 'p', 'active')`;
    await scratch.sql`INSERT INTO agent_runtime_sessions (id, agent_id, status) VALUES (${id}, ${`agent-${status}`}, ${status})`;

    expect(await repo.markStandbySessionCrashed(id, STOPPED_AT)).toBe(false);

    const row = await readSession(id);
    expect(row.status).toBe(status);
    expect(row.stopped_at).toBeNull();
  });

  it('does nothing for an unknown session', async () => {
    expect(await repo.markStandbySessionCrashed('sess-missing', STOPPED_AT)).toBe(false);
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.getActiveOrLatestAgentUpdate (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_updates', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    for (const id of ['agent-a', 'agent-b']) {
      await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES (${id}, 'user-1', ${id}, 'p', 'active')`;
    }
  });

  async function insertUpdate(id: string, agentId: string, state: string, createdAt: string) {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state, created_at)
      VALUES (${id}, ${agentId}, ${state}, ${createdAt}::timestamptz)`;
  }

  it('returns null for an agent that has never been updated', async () => {
    expect(await repo.getActiveOrLatestAgentUpdate('agent-a')).toBeNull();
  });

  it('returns the in-flight update', async () => {
    await insertUpdate('upd-active', 'agent-a', 'transferring', '2026-12-03T10:00:00Z');
    expect((await repo.getActiveOrLatestAgentUpdate('agent-a'))?.id).toBe('upd-active');
  });

  it('prefers the in-flight update over a terminal one created later (clock skew between replicas)', async () => {
    await insertUpdate('upd-skewed-done', 'agent-a', 'done', '2026-12-03T11:00:00Z');
    await insertUpdate('upd-active', 'agent-a', 'verifying', '2026-12-03T10:00:00Z');
    expect((await repo.getActiveOrLatestAgentUpdate('agent-a'))?.id).toBe('upd-active');
  });

  it.each(['done', 'failed', 'cancelled', 'update_failed'])('returns the newest update when every update is terminal (%s)', async (state) => {
    await insertUpdate('upd-old', 'agent-a', 'failed', '2026-12-01T10:00:00Z');
    await insertUpdate('upd-new', 'agent-a', state, '2026-12-02T10:00:00Z');
    expect((await repo.getActiveOrLatestAgentUpdate('agent-a'))?.id).toBe('upd-new');
  });

  it("never returns another agent's update", async () => {
    await insertUpdate('upd-other', 'agent-b', 'requested', '2026-12-03T10:00:00Z');
    expect(await repo.getActiveOrLatestAgentUpdate('agent-a')).toBeNull();
  });
});

describe.skipIf(!BASE_URL)('AgentRepository update pause and resume (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-1', 'Momo', 'p', 'active')`;
  });

  async function readAgent() {
    const [row] = await scratch.sql`SELECT status, pause_state FROM agents WHERE id = 'agent-1'`;
    return { status: row!.status as string, pauseState: row!.pause_state as Record<string, string> | null };
  }

  async function setAgent(status: string, pauseState: Record<string, string> | null) {
    await scratch.sql`UPDATE agents SET status = ${status},
      pause_state = ${pauseState === null ? null : scratch.sql.json(pauseState)} WHERE id = 'agent-1'`;
  }

  const userPause = { reason: 'user', requestedBy: 'user-1', pausedAt: '2026-12-01T10:00:00.000Z' };

  it('pauses an active agent with the software_update reason requested by system', async () => {
    expect(await repo.pauseAgentForUpdate('agent-1')).toBe(true);

    const agent = await readAgent();
    expect(agent.status).toBe('paused');
    expect(agent.pauseState).toMatchObject({ reason: 'software_update', requestedBy: 'system' });
    expect(typeof agent.pauseState?.pausedAt).toBe('string');
  });

  it.each(['stopped', 'paused', 'error'])('does not pause a %s agent', async (status) => {
    await setAgent(status, status === 'paused' ? userPause : null);

    expect(await repo.pauseAgentForUpdate('agent-1')).toBe(false);

    const agent = await readAgent();
    expect(agent.status).toBe(status);
    expect(agent.pauseState?.reason).toBe(status === 'paused' ? 'user' : undefined);
  });

  it('does not pause a missing agent', async () => {
    expect(await repo.pauseAgentForUpdate('no-such-agent')).toBe(false);
  });

  it('a second pause does not change the first pause record', async () => {
    expect(await repo.pauseAgentForUpdate('agent-1')).toBe(true);
    const first = await readAgent();

    expect(await repo.pauseAgentForUpdate('agent-1')).toBe(false);
    expect(await readAgent()).toEqual(first);
  });

  it('resumes the pause it placed and clears the pause record', async () => {
    await repo.pauseAgentForUpdate('agent-1');

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(true);
    expect(await readAgent()).toEqual({ status: 'active', pauseState: null });
  });

  it('a second resume changes nothing', async () => {
    await repo.pauseAgentForUpdate('agent-1');
    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(true);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect(await readAgent()).toEqual({ status: 'active', pauseState: null });
  });

  it('does not resume a user pause', async () => {
    await setAgent('paused', userPause);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    const agent = await readAgent();
    expect(agent.status).toBe('paused');
    expect(agent.pauseState?.reason).toBe('user');
  });

  it('does not resume a user pause that copies the software_update reason', async () => {
    await setAgent('paused', { ...userPause, reason: 'software_update' });

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect((await readAgent()).status).toBe('paused');
  });

  it('does not resume a paused agent that has no pause record', async () => {
    await setAgent('paused', null);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect((await readAgent()).status).toBe('paused');
  });

  it('does not resurrect a stopped agent', async () => {
    await setAgent('stopped', null);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect((await readAgent()).status).toBe('stopped');
  });

  const staleUpdatePause = { reason: 'software_update', requestedBy: 'system', pausedAt: '2026-12-01T10:00:00.000Z' };

  it.each(['crashed', 'stopped'])('does not resurrect a %s agent whose pause record is the stale update pause', async (status) => {
    await setAgent(status, staleUpdatePause);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect(await readAgent()).toEqual({ status, pauseState: staleUpdatePause });
  });

  it('does not resume a system pause with another reason', async () => {
    const guardrailPause = { reason: 'guardrail_triggered', requestedBy: 'system', pausedAt: '2026-12-01T10:00:00.000Z' };
    await setAgent('paused', guardrailPause);

    expect(await repo.resumeAgentAfterUpdate('agent-1')).toBe(false);
    expect(await readAgent()).toEqual({ status: 'paused', pauseState: guardrailPause });
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.completeApplyEditsUpdate (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_updates', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status, pause_state) VALUES
      ('agent-1', 'user-1', 'Momo', 'p', 'paused', ${scratch.sql.json(userPause)})`;
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state) VALUES ('upd-1', 'agent-1', 'retiring')`;
  });

  const userPause = { reason: 'user', requestedBy: 'user-1', pausedAt: '2026-12-01T10:00:00.000Z' };
  const donePatch = { promotedAt: new Date('2026-12-22T10:00:00Z'), meta: { sourceRetired: true } };

  async function readAgent() {
    const [row] = await scratch.sql`SELECT status, pause_state FROM agents WHERE id = 'agent-1'`;
    return { status: row!.status as string, pauseState: row!.pause_state as Record<string, string> | null };
  }

  async function readUpdateState() {
    const [row] = await scratch.sql`SELECT state FROM agent_updates WHERE id = 'upd-1'`;
    return row!.state as string;
  }

  it('closes the row as done and lifts the user pause it snapshotted', async () => {
    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'done', lift: 'lifted' });
    expect(await readUpdateState()).toBe('done');
    expect(await readAgent()).toEqual({ status: 'active', pauseState: null });
  });

  it('leaves the pause in place and still closes the row when the pause changed', async () => {
    const other = { reason: 'user', requestedBy: 'user-2', pausedAt: '2026-12-01T11:00:00.000Z' };
    await scratch.sql`UPDATE agents SET pause_state = ${scratch.sql.json(other)} WHERE id = 'agent-1'`;

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'done', lift: 'pause_changed' });
    expect(await readUpdateState()).toBe('done');
    expect(await readAgent()).toEqual({ status: 'paused', pauseState: other });
  });

  it('reports not_paused when a user already resumed the agent, and still closes the row', async () => {
    await scratch.sql`UPDATE agents SET status = 'active', pause_state = NULL WHERE id = 'agent-1'`;

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'done', lift: 'not_paused' });
    expect(await readUpdateState()).toBe('done');
    expect(await readAgent()).toEqual({ status: 'active', pauseState: null });
  });

  it('writes nothing when the row is no longer in the expected state', async () => {
    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'transferring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'lost' });
    expect(await readUpdateState()).toBe('retiring');
    expect(await readAgent()).toEqual({ status: 'paused', pauseState: userPause });
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.completeApplyEditsUpdate publishes the applied baseline (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  const userPause = { reason: 'user', requestedBy: 'user-1', pausedAt: '2026-12-01T10:00:00.000Z' };
  const oldSnapshot = { connectionIds: [], notificationPolicy: null, permissionLevel: 'standard' };
  const newSnapshot = { connectionIds: ['conn-a'], notificationPolicy: null, permissionLevel: 'full' };
  const facets = { name: 'Momo', description: '', tags: [], strategyType: null, style: null, venueType: null };
  const donePatch = { promotedAt: new Date('2026-12-22T10:00:00Z'), meta: { sourceRetired: true } };

  function baseline(overrides: Record<string, unknown> = {}) {
    return {
      appliedBaseline: {
        userId: 'user-1',
        blueprintId: 'bp-1',
        payload: { kind: 'agent', name: 'Momo', prompt: 'edited prompt' },
        facets,
        skillRefs: [],
        startedConfigSnapshot: newSnapshot,
        ...overrides,
      },
    };
  }

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_updates', 'agents', 'blueprints', 'blueprint_revisions', 'skills', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO blueprints (id, author_id, publication_status, kind, name)
      VALUES ('bp-1', 'user-1', 'draft', 'agent', 'Momo')`;
    await scratch.sql`INSERT INTO blueprint_revisions (id, blueprint_id, version, kind, name, payload)
      VALUES ('rev-1', 'bp-1', 1, 'agent', 'Momo', ${scratch.sql.json({ kind: 'agent', name: 'Momo', prompt: 'p' })})`;
    await scratch.sql`UPDATE blueprints SET current_revision_id = 'rev-1', publication_status = 'published',
      published_revision_id = 'rev-1', published_at = now() WHERE id = 'bp-1'`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status, pause_state, blueprint_id, blueprint_revision_id, started_config_snapshot)
      VALUES ('agent-1', 'user-1', 'Momo', 'edited prompt', 'paused', ${scratch.sql.json(userPause)}, 'bp-1', 'rev-1', ${scratch.sql.json(oldSnapshot)})`;
  });

  async function insertApplyingUpdate(meta: Record<string, unknown>) {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state, meta) VALUES ('upd-1', 'agent-1', 'retiring', ${scratch.sql.json(meta)})`;
  }

  async function readAgentBaseline() {
    const [row] = await scratch.sql`SELECT blueprint_id, blueprint_revision_id, started_config_snapshot, status
      FROM agents WHERE id = 'agent-1'`;
    return {
      blueprintId: row!.blueprint_id as string | null,
      revisionId: row!.blueprint_revision_id as string | null,
      snapshot: row!.started_config_snapshot as Record<string, unknown> | null,
      status: row!.status as string,
    };
  }

  it('publishes a new revision and the snapshot in the done transaction, then lifts the pause', async () => {
    await insertApplyingUpdate(baseline());

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'done', lift: 'lifted' });
    const agent = await readAgentBaseline();
    expect(agent.status).toBe('active');
    expect(agent.snapshot).toEqual(newSnapshot);
    expect(agent.revisionId).not.toBe('rev-1');
    const [revision] = await scratch.sql`SELECT version, payload FROM blueprint_revisions WHERE id = ${agent.revisionId}`;
    expect(revision).toMatchObject({ version: 2, payload: { prompt: 'edited prompt' } });
    const [bp] = await scratch.sql`SELECT current_revision_id, publication_status FROM blueprints WHERE id = 'bp-1'`;
    expect(bp).toMatchObject({ current_revision_id: agent.revisionId, publication_status: 'published' });
  });

  it('creates the blueprint when the agent had none at request time', async () => {
    await scratch.sql`UPDATE agents SET blueprint_id = NULL, blueprint_revision_id = NULL WHERE id = 'agent-1'`;
    await insertApplyingUpdate(baseline({ blueprintId: null }));

    await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    const agent = await readAgentBaseline();
    expect(agent.blueprintId).not.toBeNull();
    expect(agent.blueprintId).not.toBe('bp-1');
    const [bp] = await scratch.sql`SELECT kind, publication_status, author_id, current_revision_id FROM blueprints WHERE id = ${agent.blueprintId}`;
    expect(bp).toMatchObject({ kind: 'agent', publication_status: 'published', author_id: 'user-1', current_revision_id: agent.revisionId });
    expect(agent.snapshot).toEqual(newSnapshot);
  });

  /** Skill `skill-a` with revisions 1 and 2, assigned to agent-1 at `liveRevision`. */
  async function assignSkillA(liveRevision: string) {
    await scratch.sql`INSERT INTO skills (id, author_id, slug, name, description, instructions)
      VALUES ('skill-a', NULL, 'slug/skill-a', 'skill-a', 'd', 'i')`;
    for (const version of [1, 2]) {
      await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions)
        VALUES (${`skill-a:${version}`}, 'skill-a', ${version}, 'skill-a', 'd', 'i')`;
    }
    await scratch.sql`UPDATE skills SET current_revision_id = 'skill-a:2' WHERE id = 'skill-a'`;
    await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source, focus_source)
      VALUES ('agent-1', 'skill-a', ${liveRevision}, 0, 'user_select', NULL)`;
  }

  const capturedSkillA = [{ skillId: 'skill-a', skillRevisionId: 'skill-a:1', focus: false }];
  const repinSkillA = { skillId: 'skill-a', fromRevisionId: 'skill-a:1', toRevisionId: 'skill-a:2' };

  async function readUpdate() {
    const [row] = await scratch.sql`SELECT state, failure_reason FROM agent_updates WHERE id = 'upd-1'`;
    return { state: row!.state as string, failureReason: row!.failure_reason as string | null };
  }

  async function readAgentPause() {
    const [row] = await scratch.sql`SELECT status, pause_state FROM agents WHERE id = 'agent-1'`;
    return { status: row!.status as string, pauseState: row!.pause_state as Record<string, string> | null };
  }

  it('publishes the live revision of a skill whose pin the system repin moved, as recorded on the update', async () => {
    await assignSkillA('skill-a:2');
    await insertApplyingUpdate({ ...baseline({ skillRefs: capturedSkillA }), skillPinMoves: [repinSkillA] });

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'done', lift: 'lifted' });
    expect(await readUpdate()).toEqual({ state: 'done', failureReason: null });
    const agent = await readAgentBaseline();
    expect(agent.status).toBe('active');
    const skills = await scratch.sql`SELECT skill_id, skill_revision_id FROM blueprint_revision_skills WHERE blueprint_revision_id = ${agent.revisionId}`;
    expect(skills).toEqual([{ skill_id: 'skill-a', skill_revision_id: 'skill-a:2' }]);
  });

  it('holds the update and keeps the pause when a skill revision changed without a recorded repin move', async () => {
    await assignSkillA('skill-a:2');
    await insertApplyingUpdate(baseline({ skillRefs: capturedSkillA }));

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'held', failureReason: 'baseline_unpublished' });
    expect(await readUpdate()).toEqual({ state: 'update_failed', failureReason: 'baseline_unpublished' });
    expect(await readAgentPause()).toEqual({ status: 'paused', pauseState: userPause });
    const [count] = await scratch.sql`SELECT count(*)::int AS n FROM blueprint_revisions WHERE blueprint_id = 'bp-1'`;
    expect(count!.n).toBe(1);
  });

  it('holds the update when the recorded repin move does not start from the captured revision', async () => {
    await assignSkillA('skill-a:2');
    await insertApplyingUpdate({ ...baseline({ skillRefs: capturedSkillA }), skillPinMoves: [{ ...repinSkillA, fromRevisionId: 'skill-a:9' }] });

    const outcome = await repo.completeApplyEditsUpdate('upd-1', 'agent-1', 'retiring', donePatch, userPause);

    expect(outcome).toEqual({ outcome: 'held', failureReason: 'baseline_unpublished' });
    expect(await readAgentPause()).toEqual({ status: 'paused', pauseState: userPause });
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.repinSystemSkillAssignments (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'skill_usage_events', 'agent_skills', 'skill_revisions', 'skills', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-a', 'user-1', 'a', 'p', 'active')`;
  });

  /** A skill with revisions v1..vN; the current pointer is set to the last. */
  async function insertSkill(id: string, revisions: number, authorId: string | null = null) {
    await scratch.sql`INSERT INTO skills (id, author_id, slug, name, description, instructions)
      VALUES (${id}, ${authorId}, ${`slug/${id}`}, ${id}, 'd', 'i')`;
    for (let version = 1; version <= revisions; version++) {
      await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions)
        VALUES (${`${id}:${version}`}, ${id}, ${version}, ${id}, 'd', 'i')`;
    }
    await scratch.sql`UPDATE skills SET current_revision_id = ${`${id}:${revisions}`} WHERE id = ${id}`;
  }

  async function assign(skillId: string, revision: number, extra: { source?: string; focus?: string | null; order?: number } = {}) {
    await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source, focus_source)
      VALUES ('agent-a', ${skillId}, ${`${skillId}:${revision}`}, ${extra.order ?? 0}, ${extra.source ?? 'user_select'}, ${extra.focus ?? null})`;
  }

  async function pinnedRevision(skillId: string): Promise<string | undefined> {
    const rows = await scratch.sql`SELECT skill_revision_id FROM agent_skills WHERE agent_id = 'agent-a' AND skill_id = ${skillId}`;
    return rows[0]?.skill_revision_id as string | undefined;
  }

  it('moves a stale system skill pin to the current revision and records a usage event', async () => {
    await insertSkill('file-management', 2);
    await assign('file-management', 1);

    const moved = await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

    expect(moved).toEqual([{ skillId: 'file-management', fromRevisionId: 'file-management:1', toRevisionId: 'file-management:2' }]);
    expect(await pinnedRevision('file-management')).toBe('file-management:2');
    const events = await scratch.sql`SELECT user_id, skill_revision_id, event_type, metadata FROM skill_usage_events WHERE agent_id = 'agent-a'`;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      user_id: 'user-1',
      skill_revision_id: 'file-management:2',
      event_type: 'agent_repinned',
      metadata: { source: 'agent_image_update' },
    });
  });

  it('leaves a skill that is not in the system list pinned', async () => {
    await insertSkill('system-skill', 2);
    await insertSkill('user-skill', 2, 'user-1');
    await assign('system-skill', 1, { order: 0 });
    await assign('user-skill', 1, { order: 1 });

    const moved = await repo.repinSystemSkillAssignments('agent-a', ['system-skill']);

    expect(moved.map((row) => row.skillId)).toEqual(['system-skill']);
    expect(await pinnedRevision('user-skill')).toBe('user-skill:1');
  });

  it('leaves an up-to-date pin alone and records no event', async () => {
    await insertSkill('file-management', 2);
    await assign('file-management', 2);

    const moved = await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

    expect(moved).toEqual([]);
    expect(await pinnedRevision('file-management')).toBe('file-management:2');
    expect(await scratch.sql`SELECT 1 FROM skill_usage_events`).toHaveLength(0);
  });

  it('keeps assignment source, order and focus when it moves a pin', async () => {
    await insertSkill('file-management', 2);
    await assign('file-management', 1, { source: 'agent_self', focus: 'creator', order: 3 });

    await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

    const [row] = await scratch.sql`SELECT assignment_source, focus_source, order_index FROM agent_skills WHERE agent_id = 'agent-a'`;
    expect(row).toMatchObject({ assignment_source: 'agent_self', focus_source: 'creator', order_index: 3 });
  });

  it("does not touch another agent's pins", async () => {
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-b', 'user-1', 'b', 'p', 'active')`;
    await insertSkill('file-management', 2);
    await assign('file-management', 1);
    await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source)
      VALUES ('agent-b', 'file-management', 'file-management:1', 0, 'user_select')`;

    await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

    const [other] = await scratch.sql`SELECT skill_revision_id FROM agent_skills WHERE agent_id = 'agent-b'`;
    expect(other?.skill_revision_id).toBe('file-management:1');
  });

  it('skips a skill whose current revision is NULL', async () => {
    await insertSkill('file-management', 2);
    await assign('file-management', 1);
    await scratch.sql`UPDATE skills SET current_revision_id = NULL WHERE id = 'file-management'`;

    const moved = await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

    expect(moved).toEqual([]);
    expect(await pinnedRevision('file-management')).toBe('file-management:1');
  });

  it('moves several stale skills in one call', async () => {
    await insertSkill('skill-one', 2);
    await insertSkill('skill-two', 3);
    await assign('skill-one', 1, { order: 0 });
    await assign('skill-two', 1, { order: 1 });

    const moved = await repo.repinSystemSkillAssignments('agent-a', ['skill-one', 'skill-two']);

    expect(moved.map((row) => row.skillId).sort()).toEqual(['skill-one', 'skill-two']);
    expect(await pinnedRevision('skill-one')).toBe('skill-one:2');
    expect(await pinnedRevision('skill-two')).toBe('skill-two:3');
  });

  describe('restoreSkillAssignments', () => {
    it('moves the pins back and records a restore event', async () => {
      await insertSkill('file-management', 2);
      await assign('file-management', 1);
      const moved = await repo.repinSystemSkillAssignments('agent-a', ['file-management']);

      const restored = await repo.restoreSkillAssignments('agent-a', moved);

      expect(restored).toEqual(moved);
      expect(await pinnedRevision('file-management')).toBe('file-management:1');
      const events = await scratch.sql`SELECT skill_revision_id, event_type FROM skill_usage_events
        WHERE metadata->>'source' = 'agent_image_update_restore'`;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ skill_revision_id: 'file-management:1', event_type: 'agent_repin_restored' });
    });

    it('leaves a row whose pin changed since the re-pin and records no event for it', async () => {
      await insertSkill('file-management', 3);
      await assign('file-management', 1);
      const moved = await repo.repinSystemSkillAssignments('agent-a', ['file-management']);
      // The pin was moved to another revision after the re-pin.
      await scratch.sql`UPDATE agent_skills SET skill_revision_id = 'file-management:1' WHERE agent_id = 'agent-a'`;
      await scratch.sql`UPDATE agent_skills SET skill_revision_id = 'file-management:2' WHERE agent_id = 'agent-a'`;

      const restored = await repo.restoreSkillAssignments('agent-a', moved);

      expect(restored).toEqual([]);
      expect(await pinnedRevision('file-management')).toBe('file-management:2');
      const events = await scratch.sql`SELECT 1 FROM skill_usage_events WHERE metadata->>'source' = 'agent_image_update_restore'`;
      expect(events).toHaveLength(0);
    });
  });
});

describe.skipIf(!BASE_URL)('AgentRepository.recordSkillPinMoves (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let repo: AgentRepository;
  const MOVE = { skillId: 'file-management', fromRevisionId: 'file-management:1', toRevisionId: 'file-management:2' };
  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, ALL_MIGRATIONS);
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    repo = new AgentRepository(drizzle(pool, { schema }));
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });
  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_updates', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-1', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-a', 'user-1', 'a', 'p', 'active')`;
  });
  async function readMeta(id: string): Promise<Record<string, unknown>> {
    const rows = await scratch.sql`SELECT meta FROM agent_updates WHERE id = ${id}`;
    return rows[0]?.meta as Record<string, unknown>;
  }

  it('merges the moves into the meta without dropping existing keys', async () => {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state, meta)
      VALUES ('upd-1', 'agent-a', 'starting_candidate', ${scratch.sql.json({ claimedAt: '2026-01-01T00:00:00.000Z' })})`;
    expect(await repo.recordSkillPinMoves('upd-1', [MOVE])).toBe(true);
    expect(await readMeta('upd-1')).toEqual({ claimedAt: '2026-01-01T00:00:00.000Z', skillPinMoves: [MOVE] });
  });

  it('records the moves on a row that has no meta yet', async () => {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state) VALUES ('upd-1', 'agent-a', 'requested')`;
    expect(await repo.recordSkillPinMoves('upd-1', [MOVE])).toBe(true);
    expect(await readMeta('upd-1')).toEqual({ skillPinMoves: [MOVE] });
  });

  it('keeps the recorded moves when a later meta merge stamps the restore', async () => {
    await scratch.sql`INSERT INTO agent_updates (id, agent_id, state) VALUES ('upd-1', 'agent-a', 'requested')`;
    await repo.recordSkillPinMoves('upd-1', [MOVE]);
    await repo.mergeAgentUpdateMeta('upd-1', { skillPinsRestoredAt: '2026-01-01T00:00:00.000Z' });
    expect(await readMeta('upd-1')).toEqual({ skillPinMoves: [MOVE], skillPinsRestoredAt: '2026-01-01T00:00:00.000Z' });
  });

  it('reports false for an unknown update', async () => {
    expect(await repo.recordSkillPinMoves('missing', [MOVE])).toBe(false);
  });
});
