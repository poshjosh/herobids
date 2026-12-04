// `read_skill`: read any skill the agent holds (system, user or external), or a file in its folder, in pages of whole
// lines (ADR 020 §4, plan 004). The prompt shows harness skills and the focus skill in full and every other skill as
// one index line, so this is how an agent reads the rest. Every read returns the file's headings with line numbers
// and the last line of each section, so one section is read by its heading's line number. What it reads lives in that
// run's history only: it is not added to the system prompt, and the same read made twice in a run returns a pointer
// instead of a second copy (bug 2026/11/15/001).

import { posix } from 'node:path';
import { z } from 'zod';
import { SKILL_FILE_MAX_LENGTH, SKILL_REF_MAX_LENGTH, type AgentTool, type ToolResult, type ToolContext } from '@herobids/domain';
import { normalizeSourceRefToSlug } from '@herobids/db';
import { convertZodToJsonSchema } from './registry.js';
import { createLogger } from '../logger.js';
import { findAssignedSkill, readSkillBody, readSkillFile, skillRefOf } from './skill-body.js';
import { getFileToolLimits, getSkillReadLimits } from './file-limits.js';
import { linesOfText, readLinePageFrom, streamLines, type LineInfo, type LinePage } from './file-text.js';
import { createHeadingScanner } from './skill-headings.js';

const logger = createLogger('tool:read-skill');

/** `file` value that means the skill body, the same text as leaving `file` out. */
const BODY_FILE_NAME = 'SKILL.md';

/** True when `file` names the skill body under another spelling: `./SKILL.md`, `references/../SKILL.md`, `skill.md`. */
export function isBodyFileName(file: string): boolean {
  return posix.normalize(file).toLowerCase() === BODY_FILE_NAME.toLowerCase();
}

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

/** Models often fill unused optional fields with `""` or `null`. Treat both as "not provided". */
function blankToUndefined(value: unknown): unknown {
  return value === '' || value === null ? undefined : value;
}

const ReadSkillParamsSchema = z.object({
  ref: z.string().min(1).max(SKILL_REF_MAX_LENGTH).describe('The ref of one of your skills, as shown in your skill index or on your Focus Skill heading: a slug such as "system/web-access" or an external ref such as "traderton/skills/crypto-trading".'),
  file: z.preprocess(
    blankToUndefined,
    z.string().min(1).max(SKILL_FILE_MAX_LENGTH).optional().describe('A file in the skill folder, for example "references/discovering-sources.md". Omit it to read the skill instructions. Only an external skill has files.'),
  ),
  startLine: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).optional().describe('First line to return, counting from 1. Default 1. Pass nextLine from the previous result to continue, or the line of a heading from the headings list to read its section.'),
  ),
  limit: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).optional().describe('Number of lines to return. Default: as many whole lines as fit in one page. To read one section, pass its endLine minus its line, plus 1.'),
  ),
  refresh: z.preprocess(
    blankToUndefined,
    z.boolean().optional().describe('Set true to return the lines again even if you already read exactly this in this run. Default false.'),
  ),
});

type ReadSkillParams = z.infer<typeof ReadSkillParamsSchema>;

/** One request, as the repeat-read pointer sees it: the same skill, file, start and limit. */
function readKey(skillId: string, file: string | undefined, startLine: number, limit: number | undefined): string {
  return [skillId, file ?? '', startLine, limit ?? ''].join('\u0000');
}

function continuationHint(page: LinePage, limit: number | undefined, what: string): string | undefined {
  if (page.startLine > page.totalLines && page.totalLines > 0) {
    return `startLine ${page.startLine} is past the last line (${what} has ${page.totalLines} lines).`;
  }
  const { nextLine } = page;
  if (page.lineCut && page.endLine !== null) {
    const cut = `Line ${page.endLine} is longer than one page and was cut; the rest of that line cannot be read with read_skill.`;
    return nextLine === null ? cut : `${cut} Continue with startLine: ${nextLine}.`;
  }
  if (nextLine === null) return undefined;
  const remaining = limit === undefined ? 0 : page.startLine + limit - nextLine;
  return remaining > 0
    ? `The page ended before your limit. Continue with startLine: ${nextLine}, limit: ${remaining}. ${what} has ${page.totalLines} lines.`
    : `More lines follow. Continue with startLine: ${nextLine}. ${what} has ${page.totalLines} lines.`;
}

async function executeReadSkill(params: unknown, ctx: ToolContext): Promise<ToolResult> {
  const parsed = ReadSkillParamsSchema.safeParse(params);
  if (!parsed.success) {
    return { success: false, error: 'Invalid parameters', errorCode: 'validation.invalid_params' };
  }
  const session = ctx.skillSession;
  if (!session) {
    return { success: false, error: 'Skills are not available in this context', errorCode: 'skill.session_unavailable' };
  }
  const { file: requestedFile, startLine = 1, limit, refresh }: ReadSkillParams = parsed.data;

  const rawRef = parsed.data.ref.trim();
  const skill = findAssignedSkill(session.assignedSkills(), rawRef);
  if (!skill) {
    const held = session.assignedSkills().map(skillRefOf).join(', ');
    return {
      success: false,
      error: `Skill "${rawRef}" is not assigned to this agent. Pass the ref exactly as your skill index shows it. Your skills: ${held || 'none'}. Use add_skills to add another one (it may take effect on the next tick).`,
      errorCode: 'skill.not_assigned',
    };
  }

  const ref = skillRefOf(skill);
  const file = requestedFile === undefined || isBodyFileName(requestedFile) ? undefined : requestedFile;
  const report = skill.sourceRef !== undefined && file === undefined && startLine === 1
    ? toolReportFields(ctx.externalSkillSession?.toolReportFor?.(normalizeSourceRefToSlug(skill.sourceRef)))
    : {};
  const identity = { ref, name: skill.name, skillClass: skill.skillClass };

  // The same lines are already in this run's history: a second copy would stay there, since read results are never truncated.
  const wholeBodyRequest = file === undefined && startLine === 1 && limit === undefined;
  const key = readKey(skill.id, file, startLine, limit);
  if (refresh !== true && (session.hasRead(key) || (wholeBodyRequest && session.hasRead(skill.id)))) {
    return {
      success: true,
      data: {
        ...identity,
        available: true,
        alreadyRead: true,
        ...(file !== undefined ? { file } : {}),
        startLine,
        message: `You already read exactly this from "${ref}" in this run; the lines are earlier in this conversation. Pass refresh: true to return them again, or read another startLine or file.`,
        ...report,
      },
    };
  }

  let lines: Iterable<LineInfo> | AsyncIterable<LineInfo>;
  if (file === undefined) {
    const body = await readSkillBody(skill, ctx);
    if (!body.available) {
      return { success: true, data: { ...identity, available: false, message: body.reason } };
    }
    lines = linesOfText(body.body);
  } else {
    const located = await readSkillFile(skill, ctx, file);
    if (located.status === 'unavailable') {
      return { success: true, data: { ...identity, available: false, message: located.reason } };
    }
    if (located.status === 'refused') {
      return { success: false, error: located.error, errorCode: located.errorCode };
    }
    lines = streamLines(located.absolutePath);
  }

  // The schema keeps readDefaultChars at or below readMaxChars, so the operator's ceiling already holds.
  const { readDefaultChars } = getFileToolLimits();
  const scanner = createHeadingScanner(getSkillReadLimits());
  let page: LinePage;
  try {
    page = await readLinePageFrom(lines, {
      startLine,
      maxChars: readDefaultChars,
      onLine: scanner.push,
      ...(limit !== undefined ? { limit } : {}),
    });
  } catch (error) {
    logger.warn({ agentId: ctx.agentId, ref, file, err: error instanceof Error ? error.message : String(error) }, 'read_skill could not read the file');
    return { success: false, error: `"${file ?? ref}" could not be read.`, errorCode: 'skill.file_read_failed' };
  }
  const headings = scanner.finish(page.totalLines);

  if (page.endLine !== null) {
    session.markRead(key);
    // A whole-body read is also what `set_focus_skill` checks, so it does not repeat a body this run already returned.
    // A body whose last line was cut was not returned whole.
    if (file === undefined && page.startLine === 1 && page.nextLine === null && !page.lineCut) session.markRead(skill.id);
  }
  logger.debug({ agentId: ctx.agentId, ref, file, startLine: page.startLine, endLine: page.endLine }, 'read_skill returned lines');

  const hint = continuationHint(page, limit, file ?? 'The skill');
  return {
    success: true,
    data: {
      ...identity,
      available: true,
      ...(file !== undefined ? { file } : {}),
      startLine: page.startLine,
      endLine: page.endLine,
      totalLines: page.totalLines,
      nextLine: page.nextLine,
      truncated: page.nextLine !== null || page.lineCut,
      ...(page.lineCut ? { lineCut: true } : {}),
      ...(hint !== undefined ? { hint } : {}),
      headings: headings.headings,
      ...(headings.truncated ? { headingsTruncated: true } : {}),
      content: page.content,
      ...report,
    },
  };
}

export const readSkillTool: AgentTool = {
  name: 'read_skill',
  description:
    'Read a skill you hold, by its ref (for example "system/web-access" or "traderton/skills/crypto-trading"), or a file in its folder (file: "references/<name>.md"). ' +
    'Your prompt shows harness skills and your focus skill in full, and every other skill as one line in the skill index; read_skill returns the rest. ' +
    'It returns whole lines, a page at a time: use nextLine as startLine to continue until nextLine is null. ' +
    'Every result lists the headings of what you read with their line numbers (line) and the last line of their section (endLine); ' +
    'to read one section, pass its line as startLine and endLine - line + 1 as limit. ' +
    'What you read stays in this run only, so read it again in a later run when you need it. ' +
    'Reading exactly the same thing twice in a run returns alreadyRead: true without the lines; pass refresh: true to get them again.',
  parametersSchema: ReadSkillParamsSchema,
  parameters: convertZodToJsonSchema(ReadSkillParamsSchema),
  category: 'read-filesystem',
  execute: executeReadSkill,
};
