import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import {
  getRequirementsResolvedFor,
  getStoredFocus,
  setStoredFocusInTx,
  resolveSkillIdsBySlugOrId,
  setRequirementsResolvedForInTx,
  syncAgentSkillAssignments,
  syncAgentSkillAssignmentsInTx,
} from './skill-assignment.js';
import { upsertExternalSkill } from './external-skill-catalog.js';
import * as schema from './schema/index.js';
import { createScratchDatabase, localDatabaseUrl, type ScratchDatabase } from './test-helpers/scratch-database.js';
import { truncate } from './test-helpers/integration-db.js';
import type { Database } from './index.js';

// ── Mock helpers ────────────────────────────────────────────────────────────

/**
 * Builds a mock DB whose `.select().from().where()` chain resolves to the
 * given rows.  Mirrors the Drizzle fluent query pattern used by
 * `resolveSkillIdsBySlugOrId`.
 */
function buildMockDb(rows: Array<{ id: string; slug: string | null }>): Database {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as unknown as Database;
}

// ── resolveSkillIdsBySlugOrId ───────────────────────────────────────────────

describe('resolveSkillIdsBySlugOrId', () => {
  it('returns empty map for empty refs array', async () => {
    const db = buildMockDb([]);
    const result = await resolveSkillIdsBySlugOrId(db, []);
    expect(result).toEqual(new Map());
    // Should short-circuit — no DB call
    expect(db.select).not.toHaveBeenCalled();
  });

  it('resolves a single slug match', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: 'system/programming' },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, ['system/programming']);

    expect(result).toEqual(new Map([
      ['system/programming', 'skill-uuid-1'],
    ]));
  });

  it('resolves a single ID match', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: 'system/programming' },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, ['skill-uuid-1']);

    expect(result).toEqual(new Map([
      ['skill-uuid-1', 'skill-uuid-1'],
    ]));
  });

  it('resolves mixed slugs and IDs in one call', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: 'system/programming' },
      { id: 'skill-uuid-2', slug: 'system/web-access' },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, [
      'system/programming',
      'skill-uuid-2',
    ]);

    expect(result).toEqual(new Map([
      ['system/programming', 'skill-uuid-1'],
      ['skill-uuid-2', 'skill-uuid-2'],
    ]));
  });

  it('omits refs that match nothing', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: 'system/programming' },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, [
      'system/programming',
      'nonexistent-ref',
    ]);

    expect(result).toEqual(new Map([
      ['system/programming', 'skill-uuid-1'],
    ]));
    expect(result.has('nonexistent-ref')).toBe(false);
  });

  it('deduplicates refs so each appears once in the result', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: 'system/programming' },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, [
      'system/programming',
      'system/programming',
      'system/programming',
    ]);

    expect(result).toEqual(new Map([
      ['system/programming', 'skill-uuid-1'],
    ]));
    expect(result.size).toBe(1);
  });

  it('returns empty map when no refs match anything', async () => {
    const db = buildMockDb([]);
    const result = await resolveSkillIdsBySlugOrId(db, ['ghost-1', 'ghost-2']);
    expect(result.size).toBe(0);
  });

  it('resolves via ID only when row has null slug', async () => {
    const db = buildMockDb([
      { id: 'skill-uuid-1', slug: null },
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, ['skill-uuid-1']);

    expect(result).toEqual(new Map([
      ['skill-uuid-1', 'skill-uuid-1'],
    ]));
  });

  it('slug match takes precedence over ID match when a ref matches both', async () => {
    // Scenario: the ref string "ambiguous-ref" is the slug of skill-A
    // AND the ID of skill-B.  The slug match (skill-A) should win.
    const db = buildMockDb([
      { id: 'skill-A-id', slug: 'ambiguous-ref' },   // slug matches the ref
      { id: 'ambiguous-ref', slug: 'other/slug' },    // id matches the ref
    ]);

    const result = await resolveSkillIdsBySlugOrId(db, ['ambiguous-ref']);

    // Slug match wins: key = 'ambiguous-ref', value = skill-A's ID
    expect(result.get('ambiguous-ref')).toBe('skill-A-id');
    expect(result.size).toBe(1);
  });
});

// ── Bug condition exploration: provenance of existing assignments (Property 2) ──

const BASE_URL = localDatabaseUrl();
const T0 = new Date('2026-10-30T10:00:00.000Z');

describe.skipIf(!BASE_URL)('syncAgentSkillAssignmentsInTx provenance (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let db: Database;
  let existingSkill: { skillId: string; skillRevisionId: string };
  let newSkill: { skillId: string; skillRevisionId: string };
  let existingSkillV2: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    db = drizzle(pool, { schema }) as unknown as Database;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_skills', 'skill_usage_events', 'skills', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-U', 'owner', 'Owner', 'owner@example.test'),
      ('user-V', 'other', 'Other', 'other@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-U', 'Momo', 'p', 'active')`;
    existingSkill = await upsertExternalSkill(db, { sourceRef: 'o/r/existing', name: 'existing', description: '' });
    newSkill = await upsertExternalSkill(db, { sourceRef: 'o/r/added', name: 'added', description: '' });
    existingSkillV2 = `${existingSkill.skillId}:external:2`;
    await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions)
      VALUES (${existingSkillV2}, ${existingSkill.skillId}, 2, 'existing', '', '')`;
    await scratch.sql`INSERT INTO agent_skills
      (agent_id, skill_id, skill_revision_id, order_index, assigned_at, assigned_by_user_id, assignment_source)
      VALUES ('agent-1', ${existingSkill.skillId}, ${existingSkill.skillRevisionId}, 5, ${T0}, 'user-U', 'user_select')`;
  });

  async function readAssignments() {
    const rows = await scratch.sql`SELECT skill_id, skill_revision_id, order_index, assigned_at,
      assigned_by_user_id, assignment_source FROM agent_skills WHERE agent_id = 'agent-1'`;
    return new Map(rows.map((row) => [row['skill_id'] as string, row] as const));
  }

  it('keeps assignment_source, assigned_at and assigned_by_user_id of an already-assigned skill', async () => {
    await db.transaction((tx) => syncAgentSkillAssignmentsInTx(
      tx,
      'agent-1',
      'user-V',
      [
        { skillId: existingSkill.skillId, skillRevisionId: existingSkill.skillRevisionId },
        { skillId: newSkill.skillId, skillRevisionId: newSkill.skillRevisionId },
      ],
      'agent_self',
    ));

    const old = (await readAssignments()).get(existingSkill.skillId)!;
    expect(old['assignment_source']).toBe('user_select');
    expect((old['assigned_at'] as Date).toISOString()).toBe(T0.toISOString());
    expect(old['assigned_by_user_id']).toBe('user-U');
  });

  it('applies the passed source only to the newly added skill', async () => {
    await db.transaction((tx) => syncAgentSkillAssignmentsInTx(
      tx,
      'agent-1',
      'user-V',
      [
        { skillId: existingSkill.skillId, skillRevisionId: existingSkill.skillRevisionId },
        { skillId: newSkill.skillId, skillRevisionId: newSkill.skillRevisionId },
      ],
      'agent_self',
    ));

    const added = (await readAssignments()).get(newSkill.skillId)!;
    expect(added['assignment_source']).toBe('agent_self');
    expect(added['assigned_by_user_id']).toBe('user-V');
  });

  it('still updates order_index and skill_revision_id of an already-assigned skill', async () => {
    await db.transaction((tx) => syncAgentSkillAssignmentsInTx(
      tx,
      'agent-1',
      'user-V',
      [
        { skillId: newSkill.skillId, skillRevisionId: newSkill.skillRevisionId },
        { skillId: existingSkill.skillId, skillRevisionId: existingSkillV2 },
      ],
      'agent_self',
    ));

    const old = (await readAssignments()).get(existingSkill.skillId)!;
    expect(old['order_index']).toBe(1);
    expect(old['skill_revision_id']).toBe(existingSkillV2);
  });
});

// ── Skill requirements (plan 001): the dependency source and the requirements marker ──

describe.skipIf(!BASE_URL)('skill requirements marker and dependency source (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let db: Database;
  let requirer: { skillId: string; skillRevisionId: string };
  let provider: { skillId: string; skillRevisionId: string };
  let other: { skillId: string; skillRevisionId: string };

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    db = drizzle(pool, { schema }) as unknown as Database;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_skills', 'skill_usage_events', 'skills', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-U', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-U', 'Momo', 'p', 'active')`;
    requirer = await upsertExternalSkill(db, { sourceRef: 'o/r/requirer', name: 'requirer', description: '' });
    provider = await upsertExternalSkill(db, { sourceRef: 'o/r/provider', name: 'provider', description: '' });
    other = await upsertExternalSkill(db, { sourceRef: 'o/r/other', name: 'other', description: '' });
    await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source)
      VALUES ('agent-1', ${requirer.skillId}, ${requirer.skillRevisionId}, 0, 'user_select')`;
  });

  const rows = async () => {
    const result = await scratch.sql`SELECT skill_id, assignment_source, requirements_resolved_for FROM agent_skills WHERE agent_id = 'agent-1'`;
    return new Map(result.map((row) => [row['skill_id'] as string, row] as const));
  };

  it('stores the dependency source on a newly added provider and keeps a provider the user chose as the user chose it', async () => {
    await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source)
      VALUES ('agent-1', ${other.skillId}, ${other.skillRevisionId}, 1, 'user_select')`;

    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [requirer, other, provider], 'dependency');

    const stored = await rows();
    expect(stored.get(provider.skillId)?.['assignment_source']).toBe('dependency');
    expect(stored.get(other.skillId)?.['assignment_source']).toBe('user_select');
    expect(stored.get(requirer.skillId)?.['assignment_source']).toBe('user_select');
  });

  it('keeps the dependency label when a later sync (a PATCH-style full replace) lists the skill', async () => {
    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [requirer, provider], 'dependency');
    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [requirer, provider], 'user_select');

    expect((await rows()).get(provider.skillId)?.['assignment_source']).toBe('dependency');
  });

  it('writes the marker on the named row only, and getRequirementsResolvedFor reads it back', async () => {
    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [requirer, provider], 'dependency', {
      requirementsMarker: { skillId: requirer.skillId, resolvedFor: 'hash-1' },
    });

    const stored = await rows();
    expect(stored.get(requirer.skillId)?.['requirements_resolved_for']).toBe('hash-1');
    expect(stored.get(provider.skillId)?.['requirements_resolved_for']).toBeNull();
    expect(await getRequirementsResolvedFor(db, 'agent-1', [requirer.skillId, provider.skillId, 'unknown'])).toEqual(
      new Map([[requirer.skillId, 'hash-1'], [provider.skillId, null]]),
    );
    expect(await getRequirementsResolvedFor(db, 'agent-1', [])).toEqual(new Map());
  });

  it('keeps the marker when a later sync re-lists the skill, reorders it or changes its revision', async () => {
    await db.transaction((tx) => setRequirementsResolvedForInTx(tx, 'agent-1', requirer.skillId, 'hash-1'));
    const v2 = `${requirer.skillId}:external:2`;
    await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions)
      VALUES (${v2}, ${requirer.skillId}, 2, 'requirer', '', '')`;

    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [provider, { skillId: requirer.skillId, skillRevisionId: v2 }]);

    expect((await rows()).get(requirer.skillId)?.['requirements_resolved_for']).toBe('hash-1');
  });

  it('drops the marker with the row, so a skill added again starts unresolved', async () => {
    await db.transaction((tx) => setRequirementsResolvedForInTx(tx, 'agent-1', requirer.skillId, 'hash-1'));
    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [provider]);
    await syncAgentSkillAssignments(db, 'agent-1', 'user-U', [provider, requirer]);

    expect((await rows()).get(requirer.skillId)?.['requirements_resolved_for']).toBeNull();
  });

  it('commits the marker and the assignments together: a failing sync leaves no marker', async () => {
    const bogus = { skillId: provider.skillId, skillRevisionId: 'no-such-revision' };

    await expect(syncAgentSkillAssignments(db, 'agent-1', 'user-U', [requirer, bogus], 'dependency', {
      requirementsMarker: { skillId: requirer.skillId, resolvedFor: 'hash-1' },
    })).rejects.toThrow();

    const stored = await rows();
    expect(stored.get(requirer.skillId)?.['requirements_resolved_for']).toBeNull();
    expect(stored.has(provider.skillId)).toBe(false);
  });

  it('sets nothing when the named skill is not assigned', async () => {
    await db.transaction((tx) => setRequirementsResolvedForInTx(tx, 'agent-1', other.skillId, 'hash-1'));

    expect([...(await rows()).keys()]).toEqual([requirer.skillId]);
  });
});

// ── Preservation (Property 4): syncs without a provenance conflict behave as before ──
// Provenance of already-assigned rows is deliberately NOT asserted here: that is the bug
// condition covered by the exploration tests above.

describe.skipIf(!BASE_URL)('syncAgentSkillAssignmentsInTx without provenance conflict (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let db: Database;
  let a: { skillId: string; skillRevisionId: string };
  let b: { skillId: string; skillRevisionId: string };
  let c: { skillId: string; skillRevisionId: string };
  let aV2: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    db = drizzle(pool, { schema }) as unknown as Database;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_skills', 'skill_usage_events', 'skills', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-U', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-U', 'Momo', 'p', 'active')`;
    a = await upsertExternalSkill(db, { sourceRef: 'o/r/a', name: 'a', description: '' });
    b = await upsertExternalSkill(db, { sourceRef: 'o/r/b', name: 'b', description: '' });
    c = await upsertExternalSkill(db, { sourceRef: 'o/r/c', name: 'c', description: '' });
    aV2 = `${a.skillId}:external:2`;
    await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions)
      VALUES (${aV2}, ${a.skillId}, 2, 'a', '', '')`;
  });

  async function seedAssignments(rows: Array<{ skill: { skillId: string; skillRevisionId: string }; orderIndex: number }>) {
    for (const { skill, orderIndex } of rows) {
      await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source)
        VALUES ('agent-1', ${skill.skillId}, ${skill.skillRevisionId}, ${orderIndex}, 'user_select')`;
    }
  }

  async function readRows() {
    const rows = await scratch.sql`SELECT skill_id, skill_revision_id, order_index
      FROM agent_skills WHERE agent_id = 'agent-1' ORDER BY order_index`;
    return rows.map((row) => ({
      skillId: row['skill_id'] as string,
      skillRevisionId: row['skill_revision_id'] as string,
      orderIndex: row['order_index'] as number,
    }));
  }

  async function readEvents() {
    const rows = await scratch.sql`SELECT skill_id, skill_revision_id, user_id, agent_id, event_type, metadata
      FROM skill_usage_events WHERE agent_id = 'agent-1' ORDER BY skill_id`;
    return rows.map((row) => ({
      skillId: row['skill_id'] as string,
      skillRevisionId: row['skill_revision_id'] as string,
      userId: row['user_id'] as string,
      eventType: row['event_type'] as string,
      metadata: row['metadata'] as unknown,
    }));
  }

  const sync = (assignments: Array<{ skillId: string; skillRevisionId: string }>, source: 'user_select' | 'agent_self' = 'user_select') =>
    db.transaction((tx) => syncAgentSkillAssignmentsInTx(tx, 'agent-1', 'user-U', assignments, source));

  it('inserts only-new assignments with ordered indexes, the passed source and one agent_assigned event each', async () => {
    await sync([a, b], 'agent_self');

    expect(await readRows()).toEqual([
      { skillId: a.skillId, skillRevisionId: a.skillRevisionId, orderIndex: 0 },
      { skillId: b.skillId, skillRevisionId: b.skillRevisionId, orderIndex: 1 },
    ]);
    const provenance = await scratch.sql`SELECT assignment_source, assigned_by_user_id FROM agent_skills WHERE agent_id = 'agent-1'`;
    expect(provenance).toEqual([
      { assignment_source: 'agent_self', assigned_by_user_id: 'user-U' },
      { assignment_source: 'agent_self', assigned_by_user_id: 'user-U' },
    ]);
    const expectedEvents = [a, b]
      .map((skill) => ({
        skillId: skill.skillId,
        skillRevisionId: skill.skillRevisionId,
        userId: 'user-U',
        eventType: 'agent_assigned',
        metadata: { source: 'agent_update' },
      }))
      .sort((x, y) => x.skillId.localeCompare(y.skillId));
    expect(await readEvents()).toEqual(expectedEvents);
  });

  it('deletes assignments missing from the list and emits no event for unchanged revisions', async () => {
    await seedAssignments([
      { skill: a, orderIndex: 0 },
      { skill: b, orderIndex: 1 },
      { skill: c, orderIndex: 2 },
    ]);

    await sync([a, c]);

    expect(await readRows()).toEqual([
      { skillId: a.skillId, skillRevisionId: a.skillRevisionId, orderIndex: 0 },
      { skillId: c.skillId, skillRevisionId: c.skillRevisionId, orderIndex: 1 },
    ]);
    expect(await readEvents()).toEqual([]);
  });

  it('removes every assignment when the list is empty', async () => {
    await seedAssignments([
      { skill: a, orderIndex: 0 },
      { skill: b, orderIndex: 1 },
    ]);

    await sync([]);

    expect(await readRows()).toEqual([]);
    expect(await readEvents()).toEqual([]);
  });

  it('adds one new skill after existing ones, with events only for the new skill', async () => {
    await seedAssignments([
      { skill: a, orderIndex: 0 },
      { skill: b, orderIndex: 1 },
    ]);

    await sync([a, b, c]);

    expect(await readRows()).toEqual([
      { skillId: a.skillId, skillRevisionId: a.skillRevisionId, orderIndex: 0 },
      { skillId: b.skillId, skillRevisionId: b.skillRevisionId, orderIndex: 1 },
      { skillId: c.skillId, skillRevisionId: c.skillRevisionId, orderIndex: 2 },
    ]);
    expect(await readEvents()).toEqual([
      {
        skillId: c.skillId,
        skillRevisionId: c.skillRevisionId,
        userId: 'user-U',
        eventType: 'agent_assigned',
        metadata: { source: 'agent_update' },
      },
    ]);
  });

  it('updates skill_revision_id of an existing row on a revision change and emits agent_assigned for it', async () => {
    await seedAssignments([
      { skill: a, orderIndex: 0 },
      { skill: b, orderIndex: 1 },
    ]);

    await sync([{ skillId: a.skillId, skillRevisionId: aV2 }, b]);

    expect(await readRows()).toEqual([
      { skillId: a.skillId, skillRevisionId: aV2, orderIndex: 0 },
      { skillId: b.skillId, skillRevisionId: b.skillRevisionId, orderIndex: 1 },
    ]);
    expect(await readEvents()).toEqual([
      {
        skillId: a.skillId,
        skillRevisionId: aV2,
        userId: 'user-U',
        eventType: 'agent_assigned',
        metadata: { source: 'agent_update' },
      },
    ]);
  });

  it('re-sequences order_index of surviving rows when the list is reordered', async () => {
    await seedAssignments([
      { skill: a, orderIndex: 0 },
      { skill: b, orderIndex: 1 },
      { skill: c, orderIndex: 2 },
    ]);

    await sync([c, a, b]);

    expect(await readRows()).toEqual([
      { skillId: c.skillId, skillRevisionId: c.skillRevisionId, orderIndex: 0 },
      { skillId: a.skillId, skillRevisionId: a.skillRevisionId, orderIndex: 1 },
      { skillId: b.skillId, skillRevisionId: b.skillRevisionId, orderIndex: 2 },
    ]);
    expect(await readEvents()).toEqual([]);
  });
});

// ── Focus skill (plan 003): one per agent, survives a full replace ──

describe.skipIf(!BASE_URL)('focus skill storage (integration)', () => {
  let scratch: ScratchDatabase;
  let pool: postgres.Sql;
  let db: Database;
  let a: { skillId: string; skillRevisionId: string };
  let b: { skillId: string; skillRevisionId: string };

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const { host, port, user, pass, database } = scratch.sql.options;
    pool = postgres({ host: host[0], port: port[0], user, pass: pass ?? undefined, database }, { max: 1 });
    db = drizzle(pool, { schema }) as unknown as Database;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await scratch?.drop();
  });

  beforeEach(async () => {
    await truncate(scratch.sql, 'agent_skills', 'skill_usage_events', 'skills', 'agents', 'users');
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES
      ('user-U', 'owner', 'Owner', 'owner@example.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES
      ('agent-1', 'user-U', 'Momo', 'p', 'active')`;
    a = await upsertExternalSkill(db, { sourceRef: 'o/r/a', name: 'a', description: '' });
    b = await upsertExternalSkill(db, { sourceRef: 'o/r/b', name: 'b', description: '' });
  });

  const sync = (
    assignments: Array<{ skillId: string; skillRevisionId: string }>,
    options?: { focusSkillId?: string | null },
  ) => db.transaction((tx) => syncAgentSkillAssignmentsInTx(tx, 'agent-1', 'user-U', assignments, 'user_select', options));

  async function focusRows() {
    const rows = await scratch.sql`SELECT skill_id, focus_source FROM agent_skills
      WHERE agent_id = 'agent-1' AND focus_source IS NOT NULL`;
    return rows.map((row) => ({ skillId: row['skill_id'] as string, source: row['focus_source'] as string }));
  }

  it('stores the creator\'s focus with the assignment', async () => {
    await sync([a, b], { focusSkillId: b.skillId });
    expect(await focusRows()).toEqual([{ skillId: b.skillId, source: 'creator' }]);
  });

  it('keeps the focus through a full replace that omits it', async () => {
    await sync([a, b], { focusSkillId: b.skillId });
    await sync([b, a]);
    expect(await focusRows()).toEqual([{ skillId: b.skillId, source: 'creator' }]);
  });

  it('keeps an agent-set focus through a full replace', async () => {
    await sync([a, b]);
    await db.transaction((tx) => setStoredFocusInTx(tx, 'agent-1', a.skillId, 'agent'));
    await sync([a, b]);
    expect(await focusRows()).toEqual([{ skillId: a.skillId, source: 'agent' }]);
  });

  it('replaces the focus when the creator picks another skill, leaving exactly one', async () => {
    await sync([a, b], { focusSkillId: a.skillId });
    await sync([a, b], { focusSkillId: b.skillId });
    expect(await focusRows()).toEqual([{ skillId: b.skillId, source: 'creator' }]);
  });

  it('clears the focus when asked to with null', async () => {
    await sync([a, b], { focusSkillId: a.skillId });
    await sync([a, b], { focusSkillId: null });
    expect(await focusRows()).toEqual([]);
  });

  it('removes the focus together with its skill', async () => {
    await sync([a, b], { focusSkillId: b.skillId });
    await sync([a]);
    expect(await focusRows()).toEqual([]);
  });

  it('refuses a focus that is not one of the assignments', async () => {
    await expect(sync([a], { focusSkillId: b.skillId })).rejects.toThrow(/not one of the agent's assignments/);
    expect(await focusRows()).toEqual([]);
  });

  it('refuses a second focus on the same agent at the database', async () => {
    await sync([a, b]);
    await expect(scratch.sql`UPDATE agent_skills SET focus_source = 'creator' WHERE agent_id = 'agent-1'`).rejects.toThrow();
  });

  it('refuses a focus source other than creator or agent', async () => {
    await sync([a]);
    await expect(scratch.sql`UPDATE agent_skills SET focus_source = 'default' WHERE agent_id = 'agent-1'`).rejects.toThrow();
  });

  it('reads back the stored focus', async () => {
    await sync([a, b]);
    expect(await getStoredFocus(db, 'agent-1')).toBeNull();
    await db.transaction((tx) => setStoredFocusInTx(tx, 'agent-1', b.skillId, 'agent'));
    expect(await getStoredFocus(db, 'agent-1')).toEqual({ skillId: b.skillId, source: 'agent' });
  });

  it('reports false when the skill to focus is not assigned', async () => {
    await sync([a]);
    expect(await db.transaction((tx) => setStoredFocusInTx(tx, 'agent-1', b.skillId, 'agent'))).toBe(false);
  });
  it('keeps the old focus when the new skill is not assigned', async () => {
    await sync([a], { focusSkillId: a.skillId });
    expect(await db.transaction((tx) => setStoredFocusInTx(tx, 'agent-1', b.skillId, 'agent'))).toBe(false);
    expect(await focusRows()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
  });
});
