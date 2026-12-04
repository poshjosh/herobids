// `read_skill`: read the full instructions of any skill the agent holds (system, user or external). The prompt shows
// harness skills and the focus skill in full and every other skill as one index line, so this is how an agent reads
// the rest (ADR 020 §4). What it reads lives in that run's history only: it is not added to the system prompt, and a
// second read in the same run returns a pointer instead of a second copy (bug 2026/11/15/001).

import { z } from 'zod';
import type { AgentTool, ToolResult, ToolContext } from '@herobids/domain';
import { normalizeSourceRefToSlug } from '@herobids/db';
import { convertZodToJsonSchema } from './registry.js';
import { createLogger } from '../logger.js';
import { findAssignedSkill, readSkillBody, skillRefOf } from './skill-body.js';

const logger = createLogger('tool:read-skill');

/**
 * Which backend tools the skill can call this session, and why a tagged tool is missing. Lets the agent see its real
 * capabilities instead of guessing. Only an external skill has a report.
 */
export function toolReportFields(
  report: { outcome: string; toolNames: string[]; droppedTools: Array<{ name: string; reason: string }> } | undefined,
): Record<string, unknown> {
  if (!report) return {};
  const droppedNames = report.droppedTools.map((tool) => tool.name).join(', ');
  let toolNotice: string | undefined;
  if (report.outcome === 'backend_unreachable') {
    toolNotice = "This skill's backend tools are unavailable this session (backend unreachable). Its guidance is loaded, but its tools will not work until discovery succeeds.";
  } else if (report.toolNames.length === 0) {
    toolNotice = droppedNames
      ? `No backend tools are visible for this skill. Not visible: ${droppedNames}.`
      : 'No backend tools are visible for this skill yet.';
  } else if (report.droppedTools.length > 0) {
    toolNotice = `Some tools for this skill are not visible: ${droppedNames}.`;
  }
  return {
    tools: report.toolNames,
    droppedTools: report.droppedTools,
    ...(toolNotice ? { toolNotice } : {}),
  };
}

const ReadSkillParamsSchema = z.object({
  ref: z.string().min(1).describe('The ref of one of your skills, as shown in your skill index or on your Focus Skill heading: a slug such as "system/web-access" or an external ref such as "traderton/skills/crypto-trading".'),
  refresh: z
    .boolean()
    .optional()
    .describe('Set true to return the instructions again even if you already read this skill in this run. Default false.'),
});

async function executeReadSkill(params: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = ReadSkillParamsSchema.safeParse(params);
  if (!parsed.success) {
    return { success: false, error: 'Invalid parameters', errorCode: 'validation.invalid_params' };
  }
  const session = ctx.skillSession;
  if (!session) {
    return { success: false, error: 'Skills are not available in this context', errorCode: 'skill.session_unavailable' };
  }

  const rawRef = parsed.data.ref.trim();
  const skill = findAssignedSkill(session.assignedSkills(), rawRef);
  if (!skill) {
    return {
      success: false,
      error: `Skill "${rawRef}" is not assigned to this agent. Use list_skills to see your skills, or add_skills to add it. If it was added in this session, it may take effect on the next tick.`,
      errorCode: 'skill.not_assigned',
    };
  }

  const ref = skillRefOf(skill);
  const report = skill.sourceRef !== undefined
    ? toolReportFields(ctx.externalSkillSession?.toolReportFor?.(normalizeSourceRefToSlug(skill.sourceRef)))
    : {};

  // The body is already in this run's history: a second copy would stay there, since read results are never truncated.
  if (session.hasRead(skill.id) && parsed.data.refresh !== true) {
    return {
      success: true,
      data: {
        ref,
        name: skill.name,
        skillClass: skill.skillClass,
        available: true,
        alreadyRead: true,
        message: `You already read "${ref}" in this run; its instructions are earlier in this conversation. Pass refresh: true to return them again.`,
        ...report,
      },
    };
  }

  const body = await readSkillBody(skill, ctx);
  if (!body.available) {
    return {
      success: true,
      data: { ref, name: skill.name, skillClass: skill.skillClass, available: false, message: body.reason },
    };
  }

  session.markRead(skill.id);
  logger.debug({ agentId: ctx.agentId, ref }, 'read_skill returned a skill body');

  return {
    success: true,
    data: {
      ref,
      name: skill.name,
      skillClass: skill.skillClass,
      available: true,
      instructions: body.body,
      ...report,
    },
  };
}

export const readSkillTool: AgentTool = {
  name: 'read_skill',
  description:
    'Read the full instructions of any skill you hold, by its ref (for example "system/web-access" or "traderton/skills/crypto-trading"). ' +
    'Your prompt shows harness skills and your focus skill in full, and every other skill as one line in the skill index; read_skill returns the rest. ' +
    'What you read stays in this run only, so read it again in a later run when you need it. ' +
    'A second read of the same skill in a run returns alreadyRead: true without the instructions; pass refresh: true to get them again.',
  parametersSchema: ReadSkillParamsSchema,
  parameters: convertZodToJsonSchema(ReadSkillParamsSchema),
  category: 'read-filesystem',
  execute: executeReadSkill,
};
