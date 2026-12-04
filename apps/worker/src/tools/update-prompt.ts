import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentTool, ToolContext, ToolResult } from '@herobids/domain';
import { AGENT_MESSAGE_TYPES, FOCUS_CONFLICT_ERROR_CODE, SKILL_REF_MAX_LENGTH, UpdatePromptResultSchema, getSkillClass } from '@herobids/domain';
import { convertZodToJsonSchema } from './registry.js';
import { parseBrokerDenialReply, parseBrokerReplyText } from './tool-errors.js';
import { getBrokerReplyTimeoutSeconds } from './file-limits.js';
import { findAssignedSkill, skillRefOf } from './skill-body.js';


const UpdateMyPromptParamsSchema = z.object({
  prompt: z.string().min(1, 'prompt must not be empty').max(8000, 'prompt must be at most 8000 characters'),
  focusSkill: z.string().min(1).max(SKILL_REF_MAX_LENGTH).optional().describe('The ref of one of your skills, as shown in your skill index, to make your focus skill together with the new job. It becomes your creator\'s choice, so it lasts. Omit it to leave the focus skill as it is.'),
});

export const updateMyPromptTool: AgentTool = {
  name: 'update_my_prompt',
  description: "Replace this agent's standing goal (prompt) with the text given. Use only when the user asks to change what you are for, and use their own words rather than your paraphrase. Pass focusSkill to also make one of your skills the focus skill, when the user wants a different skill to lead the new job. The skill then becomes your creator's choice.",
  parametersSchema: UpdateMyPromptParamsSchema,
  parameters: convertZodToJsonSchema(UpdateMyPromptParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = UpdateMyPromptParamsSchema.safeParse(params);
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message ?? 'Invalid prompt', errorCode: 'validation.invalid_payload', fault: false };
    }

    // The focus is named by the ref the prompt shows; the broker takes the skill id.
    let focusSkillId: string | undefined;
    if (parsed.data.focusSkill !== undefined) {
      const skill = ctx.skillSession ? findAssignedSkill(ctx.skillSession.assignedSkills(), parsed.data.focusSkill) : undefined;
      if (!skill) {
        return { success: false, error: `Skill "${parsed.data.focusSkill}" is not assigned to this agent, so it cannot be your focus skill.`, errorCode: 'focus.not_assigned', fault: false };
      }
      if (getSkillClass(skill) === 'harness') {
        return { success: false, error: `"${skillRefOf(skill)}" is a harness skill. It is always in your prompt and cannot be your focus skill.`, errorCode: 'focus.harness', fault: false };
      }
      focusSkillId = skill.id;
    }

    if (!ctx.publishToInbound || typeof ctx.redis.blpop !== 'function') {
      return { success: false, error: 'Broker communication not available in this context', errorCode: 'prompt.broker_unavailable', fault: false };
    }

    const requestMessageId = randomUUID();
    await ctx.publishToInbound(
      AGENT_MESSAGE_TYPES.UPDATE_PROMPT,
      { prompt: parsed.data.prompt, ...(focusSkillId ? { focusSkillId } : {}), requestMessageId } as Record<string, unknown>,
    );

    const reply = await ctx.redis.blpop(`agent:update-prompt:reply:${requestMessageId}`, getBrokerReplyTimeoutSeconds());
    if (!reply) {
      return { success: false, retryable: true, error: 'Timed out waiting for broker reply', errorCode: 'broker.timeout', fault: false };
    }

    const replyData = parseBrokerReplyText(reply[1]);
    if (!replyData) {
      return { success: false, error: 'Received malformed reply from broker', errorCode: 'broker.malformed_reply', fault: false };
    }
    const denialResult = parseBrokerDenialReply(replyData);
    if (denialResult) return denialResult;

    const parsedReply = UpdatePromptResultSchema.safeParse(replyData);
    if (!parsedReply.success) {
      return { success: false, error: 'Received malformed reply from broker', errorCode: 'broker.malformed_reply', fault: false };
    }

    const result = parsedReply.data;
    if (result.status === 'error') {
      return { success: false, error: result.error, errorCode: result.errorCode, ...(result.errorCode === FOCUS_CONFLICT_ERROR_CODE ? { retryable: true } : {}), fault: false };
    }
    if (result.focus) ctx.skillSession?.applyFocus(result.focus);
    return {
      success: true,
      data: {
        ok: true,
        promptLength: result.promptLength,
        guidance: 'The new goal applies from your next run.',
        ...(result.focus ? { focusSkill: parsed.data.focusSkill, focusGuidance: 'The new focus skill is your creator\'s choice and applies from your next run.' } : {}),
      },
    };
  },
};
