// `set_focus_skill`: switch which of the agent's skills is its focus skill (ADR 020 §2). The broker decides the scope
// from the stored focus: a creator-set focus is never changed (the switch lasts for this run, nothing is written, and
// the next run starts with the creator's choice), anything else is stored. The result carries the new skill's
// instructions, so the switch works in this run without rewriting the system prompt, and it names the scope.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentTool, ToolContext, ToolResult } from '@herobids/domain';
import { AGENT_MESSAGE_TYPES, FOCUS_CONFLICT_ERROR_CODE, SKILL_REF_MAX_LENGTH, SetFocusSkillResultSchema, getSkillClass } from '@herobids/domain';
import { convertZodToJsonSchema } from './registry.js';
import { parseBrokerDenialReply, parseBrokerReplyText } from './tool-errors.js';
import { getBrokerReplyTimeoutSeconds } from './file-limits.js';
import { findAssignedSkill, readSkillBody, skillRefOf } from './skill-body.js';


const SetFocusSkillParamsSchema = z.object({
  skill: z.string().min(1).max(SKILL_REF_MAX_LENGTH).describe('The ref of one of your skills, as shown in your skill index or on your Focus Skill heading: a slug such as "system/web-access" or an external ref such as "traderton/skills/crypto-trading". A harness skill cannot be the focus.'),
});

export const setFocusSkillTool: AgentTool = {
  name: 'set_focus_skill',
  description:
    'Switch which skill you hold is your focus skill: the one whose full instructions are in your prompt, next to your job. ' +
    'The result returns the skill\'s instructions and says how long the switch lasts (scope). ' +
    'If your creator chose your focus skill, the switch lasts for this run only (scope "run") and your next run starts with the creator\'s choice again. ' +
    'Otherwise the switch lasts (scope "persistent") and your prompt shows it from the next run. ' +
    'It never changes which tools you have.',
  parametersSchema: SetFocusSkillParamsSchema,
  parameters: convertZodToJsonSchema(SetFocusSkillParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = SetFocusSkillParamsSchema.safeParse(params);
    if (!parsed.success) {
      return { success: false, error: 'Invalid parameters', errorCode: 'validation.invalid_params', fault: false };
    }
    const session = ctx.skillSession;
    if (!session) {
      return { success: false, error: 'Skills are not available in this context', errorCode: 'skill.session_unavailable', fault: false };
    }

    const rawRef = parsed.data.skill.trim();
    const skills = session.assignedSkills();
    const skill = findAssignedSkill(skills, rawRef);
    if (!skill) {
      return {
        success: false,
        error: `Skill "${rawRef}" is not assigned to this agent. Use list_skills to see your skills, or add_skills to add it.`,
        errorCode: 'focus.not_assigned',
        fault: false,
      };
    }
    if (getSkillClass(skill) === 'harness') {
      return {
        success: false,
        error: `"${skillRefOf(skill)}" is a harness skill. It is always in your prompt and cannot be your focus skill.`,
        errorCode: 'focus.harness',
        fault: false,
      };
    }

    if (!ctx.publishToInbound || typeof ctx.redis.blpop !== 'function') {
      return { success: false, error: 'Broker communication not available in this context', errorCode: 'focus.broker_unavailable', fault: false };
    }
    const requestMessageId = randomUUID();
    await ctx.publishToInbound(
      AGENT_MESSAGE_TYPES.SET_FOCUS_SKILL,
      { skillId: skill.id, requestMessageId } as Record<string, unknown>,
    );
    const reply = await ctx.redis.blpop(`agent:set-focus-skill:reply:${requestMessageId}`, getBrokerReplyTimeoutSeconds());
    if (!reply) {
      return { success: false, retryable: true, error: 'Timed out waiting for broker reply', errorCode: 'broker.timeout', fault: false };
    }
    const replyData = parseBrokerReplyText(reply[1]);
    if (!replyData) {
      return { success: false, error: 'Received malformed reply from broker', errorCode: 'broker.malformed_reply', fault: false };
    }
    const denial = parseBrokerDenialReply(replyData);
    if (denial) return denial;
    const parsedReply = SetFocusSkillResultSchema.safeParse(replyData);
    if (!parsedReply.success) {
      return { success: false, error: 'Received malformed reply from broker', errorCode: 'broker.malformed_reply', fault: false };
    }
    const result = parsedReply.data;
    if (result.status === 'error') {
      return { success: false, error: result.error, errorCode: result.errorCode, ...(result.errorCode === FOCUS_CONFLICT_ERROR_CODE ? { retryable: true } : {}), fault: false };
    }

    // The prompt of this run shows the focus it was built with in full, so a switch to that skill needs no second copy.
    const wasFocus = session.focus()?.skillId === skill.id;
    // What the next run will use. The prompt of this run is not rebuilt (ADR 020 §2), so this is for the next one.
    session.applyFocus(result.focus);
    const creatorFocus = result.scope === 'run' ? skills.find((candidate) => candidate.id === result.focus.skillId) : undefined;

    const alreadyRead = session.hasRead(skill.id);
    const body = alreadyRead || wasFocus ? undefined : await readSkillBody(skill, ctx);
    if (body?.available) session.markRead(skill.id);

    return {
      success: true,
      data: {
        ok: true,
        scope: result.scope,
        focusSkill: { ref: skillRefOf(skill), name: skill.name },
        ...(creatorFocus ? { creatorFocus: { ref: skillRefOf(creatorFocus), name: creatorFocus.name } } : {}),
        message: result.scope === 'run'
          ? `Your creator chose ${creatorFocus ? `"${skillRefOf(creatorFocus)}"` : 'another skill'} as your focus skill, so this switch lasts for this run only. Your next run starts with the creator's choice again. Your prompt still shows that skill in full; follow "${skillRefOf(skill)}" for the rest of this run. Your tools are unchanged.`
          : `"${skillRefOf(skill)}" is now your focus skill and stays so. Your prompt shows it in full from your next run; follow it for the rest of this run. Your tools are unchanged.`,
        ...(alreadyRead
          ? { alreadyRead: true, note: 'You already read this skill in this run; its instructions are earlier in this conversation.' }
          : wasFocus
            ? { note: 'This skill is already your focus skill, so its instructions are not repeated. They are in your system prompt (from your next run, if you changed your focus in this run; call read_skill to read them now).' }
            : body?.available
            ? { instructions: body.body }
            : { unavailable: body?.reason }),
      },
    };
  },
};
