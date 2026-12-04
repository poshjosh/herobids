/**
 * The broker's focus skill handlers (plan 003, ADR 020 §2) against a real Postgres: `set_focus_skill` decides the scope
 * from the stored focus, `update_my_prompt` can set the creator's focus with the new goal, and an agent's
 * `remove_skills` cannot drop the skill its creator chose as focus (plan 004 owner decision).
 *
 * Runs in a scratch database it creates and drops, and only against a local Postgres (DATABASE_URL on localhost).
 * Skipped otherwise.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Redis } from 'ioredis';
import { closeDatabase, createDatabase, upsertExternalSkill, type AgentRepository, type Database } from '@herobids/db';
import type { SetFocusSkillResult, UpdatePromptResult } from '@herobids/domain';
import {
  createScratchDatabase,
  localDatabaseUrl,
  type ScratchDatabase,
} from '../../../../packages/db/src/test-helpers/scratch-database.js';
import { AgentMessageBroker } from './agent-message-broker.js';
import type { InstanceEventPublisher } from './instance-event-publisher.js';

const BASE_URL = localDatabaseUrl();

type SkillsReply = Parameters<InstanceEventPublisher['publishSkillsReply']>[1];

function envelope(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 'v1',
    messageId: `msg-${Math.random()}`,
    correlationId: 'session-1',
    initiatorType: 'agent',
    initiatorId: 'agent-1',
    agentId: 'agent-1',
    type,
    createdAt: new Date().toISOString(),
    payload,
  };
}

describe.skipIf(!BASE_URL)('focus skill broker handlers (integration)', () => {
  let scratch: ScratchDatabase;
  let db: Database;
  let a: { skillId: string; skillRevisionId: string };
  let b: { skillId: string; skillRevisionId: string };
  let harness: { skillId: string; skillRevisionId: string };
  let broker: AgentMessageBroker;
  const publishSetFocusSkillReply = vi.fn<(id: string, result: SetFocusSkillResult) => Promise<void>>(async () => undefined);
  const publishUpdatePromptReply = vi.fn<(id: string, result: UpdatePromptResult) => Promise<void>>(async () => undefined);
  const publishSkillsReply = vi.fn<(id: string, result: SkillsReply) => Promise<void>>(async () => undefined);
  const updateAgent = vi.fn(async () => undefined);

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const scratchUrl = new URL(BASE_URL!);
    scratchUrl.pathname = `/${scratch.sql.options.database}`;
    db = createDatabase(scratchUrl.toString(), { max: 4 });
  }, 120_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
    await scratch?.drop();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await scratch.sql`TRUNCATE agent_skills, skill_usage_events, agents, sessions, users CASCADE`;
    await scratch.sql`DELETE FROM skills WHERE source_ref IS NOT NULL`;
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES ('user-1', 'owner', 'Owner', 'owner@focus.test')`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status) VALUES ('agent-1', 'user-1', 'Momo', 'p', 'active')`;
    a = await upsertExternalSkill(db, { sourceRef: 'o/r/a', name: 'a', description: '' });
    b = await upsertExternalSkill(db, { sourceRef: 'o/r/b', name: 'b', description: '' });
    // A harness system skill is held by id, so its row is a plain skill row with the system skill's id.
    await scratch.sql`INSERT INTO skills (id, slug, name, description, instructions, source_ref) VALUES ('long-running-task', 'system/long-running-task', 'Long running task', '', '', NULL) ON CONFLICT DO NOTHING`;
    await scratch.sql`INSERT INTO skill_revisions (id, skill_id, version, name, description, instructions) VALUES ('long-running-task:1', 'long-running-task', 1, 'x', '', '') ON CONFLICT DO NOTHING`;
    harness = { skillId: 'long-running-task', skillRevisionId: 'long-running-task:1' };
    const agentRepo = {
      getAgent: vi.fn(async () => ({ id: 'agent-1', userId: 'user-1', toolPolicy: null })),
      isMessageDuplicate: vi.fn(async () => false),
      isActiveSession: vi.fn(async () => true),
      getActiveSession: vi.fn(async () => ({ id: 'session-1' })),
      insertMessage: vi.fn(async () => undefined),
      markMessageProcessed: vi.fn(async () => undefined),
      updateAgent,
    } as unknown as AgentRepository;
    broker = new AgentMessageBroker(
      {} as Redis,
      agentRepo,
      {} as never,
      {} as never,
      { publishSetFocusSkillReply, publishUpdatePromptReply, publishSkillsReply } as unknown as InstanceEventPublisher,
      undefined, undefined, undefined, undefined, undefined, undefined,
      db,
    );
  });

  async function assign(rows: Array<{ skill: { skillId: string; skillRevisionId: string }; order: number; source?: string; focus?: 'creator' | 'agent' | null }>) {
    for (const { skill, order, source = 'user_select', focus = null } of rows) {
      await scratch.sql`INSERT INTO agent_skills (agent_id, skill_id, skill_revision_id, order_index, assignment_source, focus_source)
        VALUES ('agent-1', ${skill.skillId}, ${skill.skillRevisionId}, ${order}, ${source}, ${focus})`;
    }
  }

  async function stored() {
    const rows = await scratch.sql`SELECT skill_id, focus_source FROM agent_skills WHERE agent_id = 'agent-1' AND focus_source IS NOT NULL`;
    return rows.map((row) => ({ skillId: row['skill_id'] as string, source: row['focus_source'] as string }));
  }

  async function promptOf() {
    const [row] = await scratch.sql`SELECT prompt FROM agents WHERE id = 'agent-1'`;
    return row?.['prompt'] as string;
  }
  describe('set_focus_skill', () => {
    it('with a default focus, stores the switch for good and says so (H3.3)', async () => {
      await assign([{ skill: a, order: 0 }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-1' }));
      expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-1', {
        status: 'ok', scope: 'persistent', skillId: b.skillId, focus: { skillId: b.skillId, source: 'agent' },
      });
      expect(await stored()).toEqual([{ skillId: b.skillId, source: 'agent' }]);
    });

    it('with an agent-set focus, replaces it', async () => {
      await assign([{ skill: a, order: 0, focus: 'agent' }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-2' }));
      expect(await stored()).toEqual([{ skillId: b.skillId, source: 'agent' }]);
    });

    it('with a creator-set focus, reports scope run, names the creator\'s focus and writes nothing (H3.2)', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-3' }));
      expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-3', {
        status: 'ok', scope: 'run', skillId: b.skillId, focus: { skillId: a.skillId, source: 'creator' },
      });
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('refuses a skill the agent does not hold and writes nothing', async () => {
      await assign([{ skill: a, order: 0 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-4' }));
      expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-4', expect.objectContaining({ status: 'error', errorCode: 'focus.not_assigned' }));
      expect(await stored()).toEqual([]);
    });

    it('refuses a harness skill', async () => {
      await assign([{ skill: a, order: 0 }, { skill: harness, order: 1 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: harness.skillId, requestMessageId: 'req-5' }));
      expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-5', expect.objectContaining({ status: 'error', errorCode: 'focus.harness' }));
      expect(await stored()).toEqual([]);
    });

    it('reads the stored focus every time: a creator focus set after the agent started is not overridden', async () => {
      await assign([{ skill: a, order: 0 }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-6a' }));
      // The creator picks a, in the database, while the agent runs.
      await scratch.sql`UPDATE agent_skills SET focus_source = NULL WHERE agent_id = 'agent-1'`;
      await scratch.sql`UPDATE agent_skills SET focus_source = 'creator' WHERE agent_id = 'agent-1' AND skill_id = ${a.skillId}`;
      await broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-6b' }));
      expect(publishSetFocusSkillReply).toHaveBeenLastCalledWith('req-6b', expect.objectContaining({ scope: 'run', focus: { skillId: a.skillId, source: 'creator' } }));
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('keeps a creator focus that is stored while the switch is in flight (the user\'s write commits first)', async () => {
      await assign([{ skill: a, order: 0 }, { skill: b, order: 1 }]);
      let pending: Promise<unknown> | undefined;
      // The user's PATCH, in its own transaction: it has stored a as the creator's focus and has not committed yet.
      await scratch.sql.begin(async (userTx) => {
        await userTx`UPDATE agent_skills SET focus_source = NULL WHERE agent_id = 'agent-1' AND focus_source IS NOT NULL`;
        await userTx`UPDATE agent_skills SET focus_source = 'creator' WHERE agent_id = 'agent-1' AND skill_id = ${a.skillId}`;
        // The agent's switch reads the default focus (the PATCH is not visible), then has to wait for the PATCH's row locks.
        pending = broker.processInbound(envelope('agent.set_focus_skill', { skillId: b.skillId, requestMessageId: 'req-race' }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(publishSetFocusSkillReply).not.toHaveBeenCalled();
      });
      await pending;
      expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-race', {
        status: 'ok', scope: 'run', skillId: b.skillId, focus: { skillId: a.skillId, source: 'creator' },
      });
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });
  });

  describe('remove_skills by the agent', () => {
    const remove = (skillIds: string[], requestMessageId: string) =>
      broker.processInbound(envelope('agent.manage_skills', { action: 'remove', skillIds, requestMessageId }));
    async function heldSkills() {
      const rows = await scratch.sql`SELECT skill_id FROM agent_skills WHERE agent_id = 'agent-1' ORDER BY skill_id`;
      return rows.map((row) => row['skill_id'] as string).sort();
    }

    it('refuses to remove the creator-set focus skill and leaves every assignment and the focus as they were', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }, { skill: b, order: 1 }]);
      await remove([a.skillId], 'req-rm-1');
      expect(publishSkillsReply).toHaveBeenCalledWith('req-rm-1', expect.objectContaining({
        status: 'error', action: 'remove', errorCode: 'focus.creator_protected', error: expect.stringContaining('creator'),
      }));
      expect(await heldSkills()).toEqual([a.skillId, b.skillId].sort());
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('refuses the whole request when the creator-set focus skill is one of several named', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }, { skill: b, order: 1 }]);
      await remove([b.skillId, a.skillId], 'req-rm-2');
      expect(publishSkillsReply).toHaveBeenCalledWith('req-rm-2', expect.objectContaining({ status: 'error', errorCode: 'focus.creator_protected' }));
      expect(await heldSkills()).toEqual([a.skillId, b.skillId].sort());
    });

    it('keeps the skill when the creator stores it as focus while the removal is in flight (the user\'s write commits first)', async () => {
      await assign([{ skill: a, order: 0 }, { skill: b, order: 1 }]);
      let pending: Promise<unknown> | undefined;
      // The user's PATCH, in its own transaction: it has stored a as the creator's focus and has not committed yet.
      await scratch.sql.begin(async (userTx) => {
        await userTx`UPDATE agent_skills SET focus_source = 'creator' WHERE agent_id = 'agent-1' AND skill_id = ${a.skillId}`;
        // The agent's removal reads no creator focus (the PATCH is not visible), then waits for the PATCH's row locks.
        pending = remove([a.skillId], 'req-rm-race');
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(publishSkillsReply).not.toHaveBeenCalled();
      });
      await pending;
      expect(publishSkillsReply).toHaveBeenCalledWith('req-rm-race', expect.objectContaining({ status: 'error', errorCode: 'focus.creator_protected' }));
      expect(await heldSkills()).toEqual([a.skillId, b.skillId].sort());
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('still removes a skill that is not the creator focus', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }, { skill: b, order: 1 }]);
      await remove([b.skillId], 'req-rm-3');
      expect(publishSkillsReply).toHaveBeenCalledWith('req-rm-3', expect.objectContaining({ status: 'ok', action: 'remove', skillIds: [b.skillId] }));
      expect(await heldSkills()).toEqual([a.skillId]);
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('still removes the agent-set focus skill, and the focus goes with it', async () => {
      await assign([{ skill: a, order: 0 }, { skill: b, order: 1, focus: 'agent' }]);
      await remove([b.skillId], 'req-rm-4');
      expect(publishSkillsReply).toHaveBeenCalledWith('req-rm-4', expect.objectContaining({ status: 'ok', skillIds: [b.skillId] }));
      expect(await heldSkills()).toEqual([a.skillId]);
      expect(await stored()).toEqual([]);
    });
  });

  describe('update_my_prompt with a focus skill', () => {
    it('writes the goal and stores the focus as the creator\'s choice, replacing an agent-set one', async () => {
      await assign([{ skill: a, order: 0, focus: 'agent' }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.update_prompt', { prompt: 'New job.', focusSkillId: b.skillId, requestMessageId: 'req-up-1' }));
      expect(await promptOf()).toBe('New job.');
      expect(publishUpdatePromptReply).toHaveBeenCalledWith('req-up-1', { status: 'ok', promptLength: 8, focus: { skillId: b.skillId, source: 'creator' } });
      expect(await stored()).toEqual([{ skillId: b.skillId, source: 'creator' }]);
    });

    it('writes neither the goal nor the focus when the focus cannot be stored (one transaction)', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }]);
      // The skill was removed after the pre-check: the pre-check is bypassed to reach the write.
      vi.spyOn(broker as unknown as { checkFocusSkillChoice: () => Promise<null> }, 'checkFocusSkillChoice').mockResolvedValue(null);
      await broker.processInbound(envelope('agent.update_prompt', { prompt: 'New job.', focusSkillId: b.skillId, requestMessageId: 'req-up-4' }));
      expect(publishUpdatePromptReply).toHaveBeenCalledWith('req-up-4', expect.objectContaining({ status: 'error', errorCode: 'focus.not_assigned' }));
      expect(await promptOf()).toBe('p');
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });
    it('leaves the focus alone when none is named', async () => {
      await assign([{ skill: a, order: 0, focus: 'creator' }, { skill: b, order: 1 }]);
      await broker.processInbound(envelope('agent.update_prompt', { prompt: 'New job.', requestMessageId: 'req-up-2' }));
      expect(publishUpdatePromptReply).toHaveBeenCalledWith('req-up-2', { status: 'ok', promptLength: 8 });
      expect(await stored()).toEqual([{ skillId: a.skillId, source: 'creator' }]);
    });

    it('refuses a focus the agent cannot have before it writes the goal', async () => {
      await assign([{ skill: a, order: 0 }, { skill: harness, order: 1 }]);
      await broker.processInbound(envelope('agent.update_prompt', { prompt: 'New job.', focusSkillId: harness.skillId, requestMessageId: 'req-up-3' }));
      expect(updateAgent).not.toHaveBeenCalled();
      expect(publishUpdatePromptReply).toHaveBeenCalledWith('req-up-3', expect.objectContaining({ status: 'error', errorCode: 'focus.harness' }));
      expect(await stored()).toEqual([]);
    });
  });
});
