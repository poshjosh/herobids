// The skill part of the system prompt (ADR 020 §2, §3, §5; plan 003): harness skills in full, an index with one line
// per other skill, and the focus skill in full. Pure: the caller loads an external focus skill's body beforehand.

import {
  getProvidedRequirementWords,
  getSkillClass,
  isHarnessSkill,
  type AssignedSkillView,
  type CapabilityReadiness,
  type ResolvedFocus,
  type SkillDefinition,
} from '@herobids/domain';

/** What the renderer needs to know about the agent's external skills this session. */
export interface ExternalSkillPromptState {
  availability: ReadonlyMap<string, { available: boolean; name: string; description: string; unavailableReason?: string }>;
  /** Plan 001's per-requirement state lines of an external skill, by source ref. */
  requirementLines: ReadonlyMap<string, readonly string[]>;
  /** The installed instructions of the focus skill when it is external, read at the start of the run. */
  focusBody: { ref: string; body: string } | null;
}

export interface SkillPromptInput {
  skills: readonly SkillDefinition[];
  focus: ResolvedFocus | null | undefined;
  externalSkills: ExternalSkillPromptState;
  readinessByFamily: Readonly<Record<string, Pick<CapabilityReadiness, 'effectiveReady'> | undefined>>;
  /** Cut for a description on an index line (operator config). Absent: no cut. */
  descriptionMaxChars?: number;
}

export interface SkillPromptParts {
  /** One block per harness skill, in order. */
  harness: string[];
  /** The `## Skills` index, or null when every other skill is inlined or there are none. */
  index: string | null;
  /** The focus skill's block, or null when the agent has no focus. */
  focus: string | null;
}

const ELLIPSIS = '…';

/** One line of text: every line break and run of whitespace becomes one space, so skill text cannot start a heading. */
function oneLine(text: string): string {
  return text.replace(/[\s\u0085\u2028\u2029]+/g, ' ').trim();
}

function cut(text: string, maxChars: number | undefined): string {
  const line = oneLine(text);
  if (maxChars === undefined || line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(0, maxChars - ELLIPSIS.length)).trimEnd()}${ELLIPSIS}`;
}

/** The ref the agent passes to `read_skill`: an external skill's source ref, else its slug, else its id. */
function refOf(skill: SkillDefinition): string {
  return skill.sourceRef ?? skill.slug ?? skill.id;
}

/** Name and description of a skill; for an external skill the installed frontmatter wins over the catalog row. */
function labelOf(skill: SkillDefinition, externalSkills: ExternalSkillPromptState): { name: string; description: string } {
  const installed = skill.sourceRef ? externalSkills.availability.get(skill.sourceRef) : undefined;
  return { name: installed?.name ?? skill.name, description: installed?.description ?? skill.description };
}

function installedState(skill: SkillDefinition, externalSkills: ExternalSkillPromptState) {
  return skill.sourceRef ? externalSkills.availability.get(skill.sourceRef) : undefined;
}
function statusesOf(skill: SkillDefinition, input: SkillPromptInput): string[] {
  const statuses: string[] = [];
  const installed = installedState(skill, input.externalSkills);
  if (installed && !installed.available) {
    statuses.push('unavailable: its install failed this session, so read_skill cannot load it');
  }
  for (const family of skill.capabilityFamilies ?? []) {
    if (input.readinessByFamily[family]?.effectiveReady === false) statuses.push(`no ready ${family} connection yet`);
  }
  const provided = getProvidedRequirementWords(skill.id);
  if (provided.length > 0) statuses.push(`provides: ${provided.join(', ')}`);
  return statuses;
}

function renderIndexEntry(skill: SkillDefinition, input: SkillPromptInput): string {
  const { name, description } = labelOf(skill, input.externalSkills);
  const label = [cut(name, input.descriptionMaxChars), cut(description, input.descriptionMaxChars)].filter(Boolean).join('. ');
  const statuses = statusesOf(skill, input);
  const head = `- \`${refOf(skill)}\`: ${label}${statuses.length > 0 ? ` [${statuses.join('; ')}]` : ''}`;
  // An unavailable skill shows no requirement state: its guidance cannot be read, so the lines would mislead (plan 001).
  const unavailable = installedState(skill, input.externalSkills)?.available === false;
  const requirementLines = skill.sourceRef && !unavailable ? input.externalSkills.requirementLines.get(skill.sourceRef) ?? [] : [];
  if (requirementLines.length === 0) return head;
  return [head, '  What this skill needs from the platform:', ...requirementLines.map((line) => `  ${line}`)].join('\n');
}

const INDEX_HEADER = 'These skills are assigned to you but their instructions are not in this prompt. Read one with `read_skill` before you rely on it. `set_focus_skill` makes one of them your focus skill.';
const NO_FOCUS_NOTE = 'You have no focus skill yet.';

function renderFocusBlock(skill: SkillDefinition, source: ResolvedFocus['source'], input: SkillPromptInput): string {
  const { name, description } = labelOf(skill, input.externalSkills);
  const note = source === 'creator'
    ? '_Your creator chose this focus skill. `set_focus_skill` changes it for the current run only._'
    : '_`set_focus_skill` changes your focus skill, and the change lasts._';
  const heading = `## Focus Skill: ${oneLine(name)}`;

  if (!skill.sourceRef) return `${heading}\n\n${note}\n\n${skill.instructions}`;

  const installed = installedState(skill, input.externalSkills);
  if (installed && !installed.available) {
    // No requirement lines for an unavailable skill (plan 001): its guidance cannot be read.
    return `${heading}\n\n${note}\n\n${oneLine(description)}\n\n_This skill is temporarily unavailable this session (install failed). Its tools, if any, still work; its guidance cannot be read right now._`;
  }
  const requirementLines = input.externalSkills.requirementLines.get(skill.sourceRef) ?? [];
  const requirements = requirementLines.length > 0
    ? `\n\nWhat this skill needs from the platform:\n${requirementLines.join('\n')}`
    : '';
  const intro = `${heading}\n\n${note}\n\n${oneLine(description)}${requirements}`;
  if (input.externalSkills.focusBody?.ref === skill.sourceRef) return `${intro}\n\n${input.externalSkills.focusBody.body}`;
  return `${intro}\n\n_The instructions of this skill could not be read for this run. Try \`read_skill\` with ref "${skill.sourceRef}"._`;
}

/**
 * The skill blocks of the system prompt, in the order of ADR 020 §5 (the caller joins them: harness, index, focus).
 * The focus is the descriptor's focus when that skill is held and is not a harness skill; otherwise the agent has none.
 */
export function renderSkillPromptParts(input: SkillPromptInput): SkillPromptParts {
  const harnessSkills = input.skills.filter((skill) => isHarnessSkill(skill));
  const focusSkill = input.focus
    ? input.skills.find((skill) => skill.id === input.focus?.skillId && !isHarnessSkill(skill))
    : undefined;
  const indexed = input.skills.filter((skill) => !isHarnessSkill(skill) && skill !== focusSkill);

  return {
    harness: harnessSkills.map((skill) => `## Skill: ${skill.name}\n\n${skill.instructions}`),
    index: indexed.length > 0
      ? `## Skills\n\n${focusSkill ? INDEX_HEADER : `${INDEX_HEADER} ${NO_FOCUS_NOTE}`}\n\n${indexed.map((skill) => renderIndexEntry(skill, input)).join('\n')}`
      : null,
    focus: focusSkill && input.focus ? renderFocusBlock(focusSkill, input.focus.source, input) : null,
  };
}

/** The skills the agent holds as the skill tools see them. An external skill's name and description come from its installed frontmatter when known. */
export function toAssignedSkillViews(
  skills: readonly SkillDefinition[],
  externalSkills: Pick<ExternalSkillPromptState, 'availability'>,
): AssignedSkillView[] {
  return skills.map((skill) => {
    const installed = skill.sourceRef ? externalSkills.availability.get(skill.sourceRef) : undefined;
    return {
      id: skill.id,
      ...(skill.slug ? { slug: skill.slug } : {}),
      ...(skill.sourceRef ? { sourceRef: skill.sourceRef } : {}),
      name: installed?.name ?? skill.name,
      description: installed?.description ?? skill.description,
      skillClass: getSkillClass(skill),
      instructions: skill.instructions,
    };
  });
}
