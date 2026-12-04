// set_focus_skill: the broker decides the scope; the tool returns the new skill's instructions and applies the focus.
import { describe, expect, it, vi } from 'vitest';
import { BASE_SKILL, PROGRAMMING_SKILL, SKILL_REF_MAX_LENGTH, WEB_ACCESS_SKILL, type ResolvedFocus, type ToolContext } from '@herobids/domain';
import { setFocusSkillTool } from './set-focus-skill.js';
import { getVisibleToolNames, type RuntimeCompositionState } from '../runtime-composition.js';
import { toAssignedSkillViews } from '../skill-prompt.js';
import { DURABLE_TOOL_NAMES } from '../structured-tool-loop.js';
import { makeExternalSession, makeSkillSession, SYSTEM_PROGRAMMING, USER_SKILL, type FakeSkillSession } from './skill-session.fixture.js';

function makeCtx(reply: unknown, session: FakeSkillSession | undefined = makeSkillSession()) {
  const publishToInbound = vi.fn(async () => undefined);
  const blpop = vi.fn(async () => (reply === null ? null : (['key', JSON.stringify(reply)] as [string, string])));
  const ctx = {
    agentId: 'agent-1',
    sessionId: 'session-1',
    phase: 'judge',
    redis: { blpop } as unknown as ToolContext['redis'],
    publishToInbound,
    skillSession: session,
    externalSkillSession: makeExternalSession(),
  } as unknown as ToolContext;
  return { ctx, publishToInbound, blpop, session };
}

const persistent = (skillId: string) => ({ status: 'ok', scope: 'persistent', skillId, focus: { skillId, source: 'agent' } });
const run = (skillId: string, creatorSkillId: string) => ({ status: 'ok', scope: 'run', skillId, focus: { skillId: creatorSkillId, source: 'creator' } });

describe('set_focus_skill', () => {
  it('asks the broker for the skill by id, whatever ref the agent used', async () => {
    const { ctx, publishToInbound, blpop } = makeCtx(persistent('programming'));
    await setFocusSkillTool.execute({ skill: 'system/programming' }, ctx);
    expect(publishToInbound).toHaveBeenCalledWith('agent.set_focus_skill', expect.objectContaining({ skillId: 'programming', requestMessageId: expect.any(String) }));
    expect(blpop).toHaveBeenCalledWith(expect.stringMatching(/^agent:set-focus-skill:reply:/), 15);
  });

  it('with no creator focus: reports scope persistent, applies the focus and returns the skill\'s instructions (H3.3)', async () => {
    const { ctx, session } = makeCtx(persistent('user-1'));
    const result = await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.scope).toBe('persistent');
    expect(data.focusSkill).toEqual({ ref: 'alice/weather', name: 'Weather' });
    expect(data.instructions).toBe('WEATHER BODY');
    expect(String(data.message)).toContain('stays so');
    expect(data).not.toHaveProperty('creatorFocus');
    expect(session._focus).toEqual({ skillId: 'user-1', source: 'agent' });
    expect(session._read.has('user-1')).toBe(true);
  });

  it('with a creator focus: reports scope run, names the creator\'s focus and keeps it as the focus (H3.2)', async () => {
    const { ctx, session } = makeCtx(run('user-1', 'programming'));
    const result = await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
    const data = result.data as Record<string, unknown>;
    expect(data.scope).toBe('run');
    expect(data.creatorFocus).toEqual({ ref: 'system/programming', name: 'Programming' });
    expect(data.instructions).toBe('WEATHER BODY');
    expect(String(data.message)).toContain('this run only');
    expect(String(data.message)).toContain('Your next run starts with the creator\'s choice again');
    // The runtime keeps the creator's focus, so the next tick's prompt shows it again.
    expect(session._focus).toEqual({ skillId: 'programming', source: 'creator' });
  });

  it('does not repeat the instructions when the skill was already read in this run', async () => {
    const session = makeSkillSession();
    session.markRead('user-1');
    const { ctx } = makeCtx(persistent('user-1'), session);
    const data = (await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx)).data as Record<string, unknown>;
    expect(data.alreadyRead).toBe(true);
    expect(data).not.toHaveProperty('instructions');
  });

  it('reads an external skill\'s instructions from its installed file', async () => {
    const { ctx } = makeCtx(persistent('ext_crypto'));
    // No installed file in this test: the read is reported as unavailable, and the switch still happened.
    ctx.externalSkillSession = makeExternalSession({ available: false });
    const result = await setFocusSkillTool.execute({ skill: 'traderton/skills/crypto-trading' }, ctx);
    const data = result.data as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(data.scope).toBe('persistent');
    expect(String(data.unavailable)).toContain('temporarily unavailable');
  });

  it('refuses a skill the agent does not hold, without contacting the broker', async () => {
    const { ctx, publishToInbound } = makeCtx(persistent('x'));
    const result = await setFocusSkillTool.execute({ skill: 'someone/else/skill' }, ctx);
    expect(result).toMatchObject({ success: false, errorCode: 'focus.not_assigned' });
    expect(publishToInbound).not.toHaveBeenCalled();
  });

  it('refuses a harness skill, without contacting the broker', async () => {
    const { ctx, publishToInbound } = makeCtx(persistent('x'));
    const result = await setFocusSkillTool.execute({ skill: 'system/long-running-task' }, ctx);
    expect(result).toMatchObject({ success: false, errorCode: 'focus.harness' });
    expect(publishToInbound).not.toHaveBeenCalled();
  });

  it('returns a broker refusal with its code and leaves the focus alone', async () => {
    const session = makeSkillSession([SYSTEM_PROGRAMMING, USER_SKILL], { skillId: 'programming', source: 'default' });
    const { ctx } = makeCtx({ status: 'error', error: 'The focus skill must be one of the agent\'s skills.', errorCode: 'focus.not_assigned' }, session);
    const result = await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
    expect(result).toMatchObject({ success: false, errorCode: 'focus.not_assigned' });
    expect(session._focus).toEqual({ skillId: 'programming', source: 'default' });
  });

  it('reports a broker timeout as retryable', async () => {
    const { ctx } = makeCtx(null);
    const result = await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
    expect(result).toMatchObject({ success: false, retryable: true, errorCode: 'broker.timeout' });
  });

  it('rejects a malformed broker reply', async () => {
    const { ctx } = makeCtx({ status: 'ok', scope: 'forever' });
    expect(await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx)).toMatchObject({ success: false, errorCode: 'broker.malformed_reply' });
  });

  it.each([['text that is not JSON', 'not json'], ['JSON that is not an object', 'null'], ['a JSON array', '[]']])('returns a malformed-reply error for %s instead of throwing', async (_label, text) => {
    const { ctx, blpop } = makeCtx(persistent('x'));
    blpop.mockResolvedValueOnce(['key', text]);
    await expect(setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx)).resolves.toMatchObject({ success: false, errorCode: 'broker.malformed_reply', fault: false });
  });
  it('waits for the broker as long as the operator configured', async () => {
    const saved = process.env['AGENT_RUNTIME_CONFIG_JSON'];
    process.env['AGENT_RUNTIME_CONFIG_JSON'] = JSON.stringify({ brokerReplyTimeoutSeconds: 40 });
    try {
      const { ctx, blpop } = makeCtx(persistent('user-1'));
      await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
      expect(blpop).toHaveBeenCalledWith(expect.stringMatching(/^agent:set-focus-skill:reply:/), 40);
    } finally {
      if (saved === undefined) delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
      else process.env['AGENT_RUNTIME_CONFIG_JSON'] = saved;
    }
  });
  it('says so when there is no skill session', async () => {
    const { ctx } = makeCtx(persistent('x'));
    ctx.skillSession = undefined;
    expect(await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx)).toMatchObject({ success: false, errorCode: 'skill.session_unavailable' });
  });

  it('does not repeat the instructions when the skill is already the focus skill', async () => {
    const session = makeSkillSession([SYSTEM_PROGRAMMING, USER_SKILL], { skillId: 'user-1', source: 'default' });
    const { ctx } = makeCtx(persistent('user-1'), session);
    const result = await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx);
    const data = result.data as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(data.scope).toBe('persistent');
    expect(data).not.toHaveProperty('instructions');
    expect(String(data.note)).toContain('already your focus skill');
    expect(session._read.has('user-1')).toBe(false);
  });
  it('reports a lost race with another focus write as retryable', async () => {
    const { ctx } = makeCtx({ status: 'error', error: 'Another focus change for this agent was in progress. Try again.', errorCode: 'focus.conflict' });
    expect(await setFocusSkillTool.execute({ skill: 'alice/weather' }, ctx)).toMatchObject({ success: false, retryable: true, errorCode: 'focus.conflict' });
  });
  it('refuses a skill reference longer than the bound before it reaches the broker', async () => {
    const { ctx, publishToInbound } = makeCtx(persistent('x'));
    const result = await setFocusSkillTool.execute({ skill: 'x'.repeat(SKILL_REF_MAX_LENGTH + 1) }, ctx);
    expect(result).toMatchObject({ success: false, errorCode: 'validation.invalid_params' });
    expect(publishToInbound).not.toHaveBeenCalled();
  });
  it('leaves the visible tool set and the skills\' tool lists as they were across a switch (H3.6)', async () => {
    // The session is wired like the runtime's: it reads and writes the live descriptor, and applyFocus changes it in place.
    const skills = [BASE_SKILL, WEB_ACCESS_SKILL, PROGRAMMING_SKILL].map((skill) => ({ ...skill, requiredTools: [...skill.requiredTools] }));
    const state = {
      runtimeDescriptor: {
        resolvedSkills: skills,
        budgets: { maxVisibleToolSchemas: 1000 },
        focus: { skillId: WEB_ACCESS_SKILL.id, source: 'default' } as ResolvedFocus,
      },
    } as unknown as RuntimeCompositionState;
    const session = {
      ...makeSkillSession(),
      assignedSkills: () => toAssignedSkillViews(state.runtimeDescriptor.resolvedSkills, { availability: new Map() }),
      focus: () => state.runtimeDescriptor.focus ?? null,
      applyFocus: (focus: ResolvedFocus) => { state.runtimeDescriptor.focus = focus; },
    };
    const { ctx } = makeCtx(persistent(PROGRAMMING_SKILL.id), session as unknown as FakeSkillSession);
    const toolsBefore = getVisibleToolNames(state);
    const toolListsBefore = skills.map((skill) => [...skill.requiredTools]);
    const result = await setFocusSkillTool.execute({ skill: PROGRAMMING_SKILL.slug ?? PROGRAMMING_SKILL.id }, ctx);
    expect(result.success).toBe(true);
    expect(state.runtimeDescriptor.focus).toEqual({ skillId: PROGRAMMING_SKILL.id, source: 'agent' });
    expect(getVisibleToolNames(state)).toEqual(toolsBefore);
    expect(skills.map((skill) => skill.requiredTools)).toEqual(toolListsBefore);
    expect(state.runtimeDescriptor.resolvedSkills).toBe(skills);
  });
  it('is never truncated within a run, and takes no tool-related parameter', () => {
    expect(DURABLE_TOOL_NAMES.has('set_focus_skill')).toBe(true);
    const parameters = setFocusSkillTool.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(parameters.properties)).toEqual(['skill']);
  });
});
