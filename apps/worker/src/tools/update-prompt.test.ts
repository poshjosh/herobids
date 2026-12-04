import { describe, it, expect, vi } from 'vitest';
import type { ToolContext } from '@herobids/domain';
import { updateMyPromptTool } from './update-prompt.js';
import { makeSkillSession, type FakeSkillSession } from './skill-session.fixture.js';

function makeCtx(blpopReply: [string, string] | null, skillSession?: FakeSkillSession) {
  const publishToInbound = vi.fn(async () => undefined);
  const blpop = vi.fn(async () => blpopReply);
  const ctx = {
    agentId: 'agent-1',
    sessionId: 'session-1',
    phase: 'scout',
    executionMode: 'paper',
    redis: { blpop } as unknown as ToolContext['redis'],
    publishToInbound,
    skillSession,
  } as unknown as ToolContext;
  return { ctx, publishToInbound, blpop };
}

describe('update_my_prompt tool', () => {
  it('rejects an empty prompt without contacting the broker', async () => {
    const { ctx, publishToInbound } = makeCtx(null);
    const result = await updateMyPromptTool.execute({ prompt: '' }, ctx);

    expect(result).toMatchObject({ success: false, errorCode: 'validation.invalid_payload' });
    expect(publishToInbound).not.toHaveBeenCalled();
  });

  it('sends agent.update_prompt and confirms the new goal applies next run', async () => {
    const { ctx, publishToInbound, blpop } = makeCtx(['key', JSON.stringify({ status: 'ok', promptLength: 12 })]);
    const result = await updateMyPromptTool.execute({ prompt: 'Watch ETH.' }, ctx);

    expect(publishToInbound).toHaveBeenCalledWith(
      'agent.update_prompt',
      expect.objectContaining({ prompt: 'Watch ETH.', requestMessageId: expect.any(String) }),
    );
    expect(blpop).toHaveBeenCalledWith(expect.stringMatching(/^agent:update-prompt:reply:/), 15);
    expect(result).toMatchObject({ success: true, data: { ok: true, promptLength: 12 } });
  });

  it.each([['text that is not JSON', 'not json'], ['JSON that is not an object', 'null'], ['a JSON array', '[]']])('returns a malformed-reply error for %s instead of throwing', async (_label, text) => {
    const { ctx } = makeCtx(['key', text]);
    await expect(updateMyPromptTool.execute({ prompt: 'Watch ETH.' }, ctx)).resolves.toMatchObject({ success: false, errorCode: 'broker.malformed_reply', fault: false });
  });
  it('waits for the broker as long as the operator configured', async () => {
    const saved = process.env['AGENT_RUNTIME_CONFIG_JSON'];
    process.env['AGENT_RUNTIME_CONFIG_JSON'] = JSON.stringify({ brokerReplyTimeoutSeconds: 40 });
    try {
      const { ctx, blpop } = makeCtx(['key', JSON.stringify({ status: 'ok', promptLength: 12 })]);
      await updateMyPromptTool.execute({ prompt: 'Watch ETH.' }, ctx);
      expect(blpop).toHaveBeenCalledWith(expect.stringMatching(/^agent:update-prompt:reply:/), 40);
    } finally {
      if (saved === undefined) delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
      else process.env['AGENT_RUNTIME_CONFIG_JSON'] = saved;
    }
  });
  it('returns a broker error with its code', async () => {
    const { ctx } = makeCtx(['key', JSON.stringify({ status: 'error', error: 'Agent not found', errorCode: 'agent.not_found' })]);
    const result = await updateMyPromptTool.execute({ prompt: 'Watch ETH.' }, ctx);

    expect(result).toEqual({ success: false, error: 'Agent not found', errorCode: 'agent.not_found', fault: false });
  });

  describe('focusSkill (plan 003)', () => {
    it('sends the skill id of the named focus skill with the new goal and applies the reply\'s focus', async () => {
      const session = makeSkillSession();
      const { ctx, publishToInbound } = makeCtx(['key', JSON.stringify({ status: 'ok', promptLength: 10, focus: { skillId: 'user-1', source: 'creator' } })], session);
      const result = await updateMyPromptTool.execute({ prompt: 'Watch the weather.', focusSkill: 'alice/weather' }, ctx);
      expect(publishToInbound).toHaveBeenCalledWith(
        'agent.update_prompt',
        expect.objectContaining({ prompt: 'Watch the weather.', focusSkillId: 'user-1' }),
      );
      expect(session._focus).toEqual({ skillId: 'user-1', source: 'creator' });
      expect(result).toMatchObject({ success: true, data: { ok: true, focusSkill: 'alice/weather' } });
    });

    it('sends no focus when none is named, and leaves the focus alone', async () => {
      const session = makeSkillSession([], { skillId: 'programming', source: 'creator' });
      const { ctx, publishToInbound } = makeCtx(['key', JSON.stringify({ status: 'ok', promptLength: 5 })], session);
      await updateMyPromptTool.execute({ prompt: 'Watch ETH.' }, ctx);
      const payload = (publishToInbound.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
      expect(payload).not.toHaveProperty('focusSkillId');
      expect(session._focus).toEqual({ skillId: 'programming', source: 'creator' });
    });

    it('refuses a focus skill the agent does not hold, without contacting the broker', async () => {
      const { ctx, publishToInbound } = makeCtx(null, makeSkillSession());
      const result = await updateMyPromptTool.execute({ prompt: 'Watch ETH.', focusSkill: 'someone/else/skill' }, ctx);
      expect(result).toMatchObject({ success: false, errorCode: 'focus.not_assigned' });
      expect(publishToInbound).not.toHaveBeenCalled();
    });

    it('refuses a harness skill as the focus, without contacting the broker', async () => {
      const { ctx, publishToInbound } = makeCtx(null, makeSkillSession());
      const result = await updateMyPromptTool.execute({ prompt: 'Watch ETH.', focusSkill: 'system/long-running-task' }, ctx);
      expect(result).toMatchObject({ success: false, errorCode: 'focus.harness' });
      expect(publishToInbound).not.toHaveBeenCalled();
    });

    it('refuses a focus skill when there is no skill session', async () => {
      const { ctx } = makeCtx(null);
      const result = await updateMyPromptTool.execute({ prompt: 'Watch ETH.', focusSkill: 'system/programming' }, ctx);
      expect(result).toMatchObject({ success: false, errorCode: 'focus.not_assigned' });
    });
  });
});
