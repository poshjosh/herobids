// `load_skill` — one call to add a skill and read its instructions.
// Composes `add_skills` (assign + install) and `read_skill` (return the body for
// this run). The add is skipped when the skill is already assigned, so a repeat
// call only reads the body.

import { z } from 'zod';
import type { AgentTool, ToolResult, ToolContext } from '@herobids/domain';
import { convertZodToJsonSchema } from './registry.js';
import { addSkillsTool } from './skills.js';
import { readSkillTool } from './read-skill.js';
import { findAssignedSkill } from './skill-body.js';

const LoadSkillParamsSchema = z.object({
  ref: z.string().min(1).describe('The skill ref, e.g. "traderton/skills/crypto-trading" or "system/web-access", as listed by search_skills.'),
  refresh: z
    .boolean()
    .optional()
    .describe('Set true to return the instructions again even if you already read this skill in this run. Default false.'),
});

async function executeLoadSkill(params: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = LoadSkillParamsSchema.safeParse(params);
  if (!parsed.success) {
    return { success: false, error: 'Invalid parameters', errorCode: 'validation.invalid_params' };
  }
  const rawRef = parsed.data.ref.trim();
  const session = ctx.skillSession;
  const alreadyAssigned = session
    ? findAssignedSkill(session.assignedSkills(), rawRef) !== undefined
    : false;
  let addData: Record<string, unknown> | undefined;
  if (!alreadyAssigned) {
    const addResult = await addSkillsTool.execute({ skillIds: [rawRef] }, ctx);
    if (!addResult.success) return addResult;
    addData = addResult.data as Record<string, unknown> | undefined;
  }

  const readResult = await readSkillTool.execute({ ref: rawRef, refresh: parsed.data.refresh }, ctx);
  if (!readResult.success) {
    if (readResult.errorCode === 'skill.not_assigned') {
      // The add succeeded but the assignment is not live in this session yet
      // (hot-reload did not run). Tell the agent to retry rather than fail.
      return {
        success: false,
        retryable: true,
        error: `Skill "${rawRef}" was added but is not active yet. Call load_skill again on the next tick.`,
        errorCode: 'skill.activation_pending',
      };
    }
    return readResult;
  }

  const readData = readResult.data as Record<string, unknown>;
  return {
    success: true,
    data: {
      ...readData,
      added: !alreadyAssigned,
      ...(addData ? { add: addData } : {}),
    },
  };
}

export const loadSkillTool: AgentTool = {
  name: 'load_skill',
  description:
    'Add a skill to this agent and read its first page of instructions in one call (same as add_skills then read_skill). ' +
    'Use this when you need a skill now. The lines are for this run only; the result has nextLine and the headings, and read_skill continues from there. ' +
    'If you already read the skill in this run, the lines are not returned again (alreadyRead: true); pass refresh: true to get them again.',
  parametersSchema: LoadSkillParamsSchema,
  parameters: convertZodToJsonSchema(LoadSkillParamsSchema),
  category: 'write-database',
  execute: executeLoadSkill,
};
