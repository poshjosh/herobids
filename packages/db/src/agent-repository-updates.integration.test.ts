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
