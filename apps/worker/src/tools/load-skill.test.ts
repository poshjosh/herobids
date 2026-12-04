// load_skill composes add_skills and read_skill: it adds an unassigned skill,
// skips the add when already assigned, and returns the body either way.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext, ToolResult } from '@herobids/domain';

vi.mock('./skills.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./skills.js')>()),
  addSkillsTool: { execute: vi.fn() },
}));

import { addSkillsTool } from './skills.js';
import { loadSkillTool } from './load-skill.js';
import { EXTERNAL_REF, EXTERNAL_SKILL, SYSTEM_PROGRAMMING, makeSkillSession } from './skill-session.fixture.js';
const REF = EXTERNAL_REF;
const SKILL_DIR = 'crypto-trading';
let workspaceRoot: string;
/** Whether the external skill is held. add_skills hot-reloads the assignment into the session; the tests flip this. */
let assigned: boolean;
const addExecute = vi.mocked(addSkillsTool.execute);
function makeCtx(): ToolContext {
  const session = makeSkillSession([]);
  session.assignedSkills = () => (assigned ? [EXTERNAL_SKILL, SYSTEM_PROGRAMMING] : [SYSTEM_PROGRAMMING]);
  return {
    agentId: 'agent-under-test',
    skillSession: session,
    externalSkillSession: { assignedRefs: () => (assigned ? [REF] : []), availabilityFor: () => undefined },
  } as unknown as ToolContext;
}
beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'load-skill-'));
  assigned = false;
  addExecute.mockReset();
  addExecute.mockResolvedValue({ success: true, data: { added: [REF] } } as ToolResult);
  process.env['AGENT_WORKSPACE_ROOT'] = workspaceRoot;
  const dir = join(workspaceRoot, '.agents', 'skills', SKILL_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'SKILL.md'),
    '---\nname: crypto-trading\ndescription: trade\n---\nBODY LINE ONE\n',
    'utf-8',
  );
});

afterEach(async () => {
  delete process.env['AGENT_WORKSPACE_ROOT'];
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe('load_skill', () => {
  it('adds an unassigned external skill and loads its body in one call', async () => {
    // add_skills hot-reloads the assignment into the session; simulate that.
    addExecute.mockImplementationOnce(async () => {
      assigned = true;
      return { success: true, data: { added: [REF] } } as ToolResult;
    });
    const result = await loadSkillTool.execute({ ref: REF }, makeCtx());
    expect(result.success).toBe(true);
    expect(addExecute).toHaveBeenCalledWith({ skillIds: [REF] }, expect.anything());
    const data = result.data as Record<string, unknown>;
    expect(data.available).toBe(true);
    expect(data.added).toBe(true);
    expect(String(data.instructions)).toContain('BODY LINE ONE');
  });

  it('skips the add when the skill is already assigned and only loads the body', async () => {
    assigned = true;
    const result = await loadSkillTool.execute({ ref: REF }, makeCtx());
    expect(result.success).toBe(true);
    expect(addExecute).not.toHaveBeenCalled();
    const data = result.data as Record<string, unknown>;
    expect(data.available).toBe(true);
    expect(data.added).toBe(false);
  });

  it('returns the add_skills failure without attempting to read', async () => {
    addExecute.mockResolvedValue({ success: false, error: 'boom', errorCode: 'skill.mutation_failed' });
    const result = await loadSkillTool.execute({ ref: REF }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('skill.mutation_failed');
  });

  it('reports activation pending when the add succeeded but the assignment is not live yet', async () => {
    // add succeeds but hot-reload has not updated the session's assigned refs
    const result = await loadSkillTool.execute({ ref: REF }, makeCtx());
    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.errorCode).toBe('skill.activation_pending');
  });

  it('returns no instructions when the skill was already read in this run', async () => {
    assigned = true;
    const ctx = makeCtx();
    const first = await loadSkillTool.execute({ ref: REF }, ctx);
    expect(String((first.data as Record<string, unknown>).instructions)).toContain('BODY LINE ONE');

    const second = await loadSkillTool.execute({ ref: REF }, ctx);
    expect(second.success).toBe(true);
    const data = second.data as Record<string, unknown>;
    expect(data.alreadyRead).toBe(true);
    expect(data.added).toBe(false);
    expect(data).not.toHaveProperty('instructions');
    expect(addExecute).not.toHaveBeenCalled();
  });

  it('passes refresh through to read_skill and returns the re-read body', async () => {
    assigned = true;
    const ctx = makeCtx();
    await loadSkillTool.execute({ ref: REF }, ctx);
    await writeFile(
      join(workspaceRoot, '.agents', 'skills', SKILL_DIR, 'SKILL.md'),
      '---\nname: crypto-trading\ndescription: trade\n---\nUPDATED BODY\n',
      'utf-8',
    );

    const result = await loadSkillTool.execute({ ref: REF, refresh: true }, ctx);
    const data = result.data as Record<string, unknown>;
    expect(data).not.toHaveProperty('alreadyRead');
    expect(String(data.instructions)).toContain('UPDATED BODY');
  });

  it('reads a system skill the agent holds, without adding it again', async () => {
    const result = await loadSkillTool.execute({ ref: 'system/programming' }, makeCtx());
    expect(result.success).toBe(true);
    expect(addExecute).not.toHaveBeenCalled();
    const data = result.data as Record<string, unknown>;
    expect(data.instructions).toBe('PROGRAMMING BODY');
    expect(data.added).toBe(false);
  });

  it('adds a system skill the agent does not hold, then reads it', async () => {
    const result = await loadSkillTool.execute({ ref: 'system/email' }, makeCtx());
    expect(addExecute).toHaveBeenCalledWith({ skillIds: ['system/email'] }, expect.anything());
    // The assignment is not live in this fake session, so the read reports the activation as pending.
    expect(result.errorCode).toBe('skill.activation_pending');
  });
});
