// Skill requirements in the agent runtime (plan 001). An installed external skill may declare
// `metadata.requires` in its SKILL.md frontmatter: platform-neutral words naming what it needs. This module
// reads the declaration, asks the pure resolver (packages/domain) which platform skills are missing, adds them
// through the broker, and produces the lines the prompt shows the agent. It runs at agent start and in add_skills.
//
// It never throws into its caller: a requirement that cannot be resolved is reported, not fatal, and is retried
// the next time the skill is resolved (start-up or a later add_skills).

import { createHash } from 'node:crypto';
import {
  BROKER_MAX_SKILL_IDS,
  SKILL_REQUIREMENTS,
  SYSTEM_SKILLS,
  SkillRequirementsConfigSchema,
  inferDependsOn,
  normaliseRequirementWords,
  parseSkillRequirementWords,
  resolveSkillRequirements,
  skillRequirementReadinessNote,
} from '@herobids/domain';
import type {
  ParsedSkillRequirementWords,
  SkillRequirementEntry,
  SkillRequirementReadiness,
  SkillRequirementsConfig,
} from '@herobids/domain';
import { createLogger } from './logger.js';
import type { SkillMutationOutcome, SkillMutationRequest } from './tools/skill-broker.js';

const logger = createLogger('skill-requirements');

// ── Reading the declaration ─────────────────────────────────────────────────

export interface SkillMetadataBlock {
  /** `key: value` pairs of the `metadata:` block that have a plain string value. */
  values: Record<string, string>;
  /** True for the unsupported inline form `metadata: { ... }`. */
  inlineForm: boolean;
}

const BLOCK_SCALAR = /^[>|][+-]?$/;

function stripMatchingQuotes(value: string): string {
  const quote = value[0];
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * Read the nested `metadata:` block of a SKILL.md frontmatter into `key: value` strings, as the Agent Skills
 * spec shows it. `parseSkillFrontmatter` is a flat parser and stays that way: it would leak an indented
 * `requires:` as a top-level key, which must never become the contract. Lists (`tags:` with `- item` lines),
 * deeper nesting and non-string values are skipped, so a block that carries both `tags:` and `requires:` still works.
 */
export function parseSkillMetadataBlock(content: string): SkillMetadataBlock {
  const none: SkillMetadataBlock = { values: {}, inlineForm: false };
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatter) return none;
  const lines = frontmatter[1]!.split(/\r?\n/);
  const start = lines.findIndex((line) => /^metadata\s*:/.test(line));
  if (start === -1) return none;

  const rest = lines[start]!.replace(/^metadata\s*:/, '').trim();
  if (rest !== '') return { values: {}, inlineForm: rest.startsWith('{') };

  const values: Record<string, string> = {};
  let childIndent: number | undefined;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    const indent = indentOf(line);
    if (indent === 0) break; // the next top-level key ends the block
    childIndent ??= indent;
    if (indent !== childIndent) continue; // a list item or nested value under an earlier key

    const body = line.trim();
    const colon = body.indexOf(':');
    if (body.startsWith('-') || colon <= 0) continue;
    const key = body.slice(0, colon).trim();
    const value = body.slice(colon + 1).trim();

    if (BLOCK_SCALAR.test(value)) {
      const folded: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.trim() === '' || indentOf(lines[i + 1]!) > childIndent)) {
        i++;
        if (lines[i]!.trim() !== '') folded.push(lines[i]!.trim());
      }
      if (folded.length > 0) values[key] = folded.join(' ');
    } else if (value !== '') {
      values[key] = stripMatchingQuotes(value);
    }
  }
  return { values, inlineForm: false };
}

export interface SkillRequirementsDeclaration extends ParsedSkillRequirementWords {
  inlineForm: boolean;
}

/** The words a SKILL.md declares in `metadata.requires`. Anything else in the file is ignored. */
export function readSkillRequirements(content: string, maxWords: number): SkillRequirementsDeclaration {
  const block = parseSkillMetadataBlock(content);
  const raw = block.values['requires'];
  const parsed = raw === undefined ? { words: [], dropped: [] } : parseSkillRequirementWords(raw, maxWords);
  return { ...parsed, inlineForm: block.inlineForm };
}

/** The "resolved for" marker of a requirement set: changes whenever the skill's words change. */
export function hashRequirementWords(words: readonly string[]): string {
  return createHash('sha256').update(normaliseRequirementWords(words)).digest('hex');
}

/**
 * The operator limits for requirement resolution, from the runtime config the worker injects. Missing or unreadable
 * config means the schema defaults apply, as for the file tools.
 */
export function getSkillRequirementsConfig(): SkillRequirementsConfig {
  let section: unknown;
  try {
    const parsed: unknown = JSON.parse(process.env['AGENT_RUNTIME_CONFIG_JSON'] ?? '{}');
    section = typeof parsed === 'object' && parsed !== null ? (parsed as { skillRequirements?: unknown }).skillRequirements : undefined;
  } catch {
    section = undefined;
  }
  const result = SkillRequirementsConfigSchema.safeParse(section);
  return result.success ? result.data : SkillRequirementsConfigSchema.parse({});
}

// ── Resolving and applying ──────────────────────────────────────────────────

export type RequirementReadiness = Readonly<Record<string, SkillRequirementReadiness | undefined>>;

export interface SkillRequirementsState {
  assignedSkillIds: string[];
  readiness: RequirementReadiness;
}

export interface ExternalSkillForRequirements {
  /** Id of the external skill's assignment (its own `agent_skills` row carries the marker). */
  skillId: string;
  /** Canonical `owner/repo/skill` ref: the key of the prompt lines. */
  ref: string;
}

export interface SkillRequirementsDeps {
  agentId: string;
  config: SkillRequirementsConfig;
  /** Raw SKILL.md of an installed skill, or null when it is not installed. */
  readSkillContent(ref: string): Promise<string | null>;
  readMarkers(skillIds: string[]): Promise<Map<string, string | null>>;
  /** The skills assigned now and the connection readiness, read from the database. */
  loadState(): Promise<SkillRequirementsState>;
  requestAdd(request: SkillMutationRequest, timeoutSeconds: number): Promise<SkillMutationOutcome>;
  /** Make the runtime pick up skills that were just added (descriptor refetch). */
  reload(): Promise<void>;
}

export type RequirementOutcomeReason = 'user_only' | 'not_allowed' | 'cap' | 'removed_earlier' | 'not_added' | 'not_checked';

export interface RequirementOutcome extends Omit<SkillRequirementEntry, 'reason'> {
  reason?: RequirementOutcomeReason;
}

export interface SkillRequirementsReport {
  /** One line per requirement for each skill that declared any, keyed by ref. Skills with no words are absent. */
  linesByRef: Map<string, string[]>;
  outcomes: RequirementOutcome[];
  /** Every skill id this run added, dependencies included. */
  addedSkillIds: string[];
  /** For the add_skills response: each added skill and the ref that required it. */
  autoResolved: Array<{ skill: string; requiredBy: string; requirement: string }>;
  /** True when the runtime was reloaded because skills were added. */
  reloaded: boolean;
}

const EMPTY_REPORT = (): SkillRequirementsReport => ({
  linesByRef: new Map(),
  outcomes: [],
  addedSkillIds: [],
  autoResolved: [],
  reloaded: false,
});

function slugOf(skillId: string): string {
  return SYSTEM_SKILLS.find((skill) => skill.id === skillId)?.slug ?? skillId;
}

const UNMET_TEXT: Record<RequirementOutcomeReason, string> = {
  user_only: 'only the user can add the skill that provides it',
  not_allowed: 'the skill that provides it is not allowed for this agent',
  cap: 'the automatic-assignment limit was reached',
  removed_earlier: 'its provider was removed after the requirement was first resolved, so it is not added again',
  not_added: 'the platform could not add its provider now; it will retry at the next start',
  not_checked: 'the platform could not check it now; it will retry at the next start',
};

/**
 * One prompt line for a requirement. Only words of the platform's own vocabulary, platform skill slugs and fixed
 * text appear in it. A word the vocabulary does not know comes from untrusted skill text, so it is never echoed:
 * `formatRequirementLines` summarises those as a count.
 */
export function formatRequirementLine(outcome: RequirementOutcome): string {
  const word = outcome.requirement;
  const providers = outcome.providers.map(slugOf).join(', ');
  const note = outcome.note ? `; ${outcome.note}` : '';
  switch (outcome.status) {
    case 'met':
      return `- ${word}: met by ${providers}${note}`;
    case 'added':
      return `- ${word}: met by ${providers} (added by the platform for this skill)${note}`;
    case 'unmet':
      return `- ${word}: unmet, ${UNMET_TEXT[outcome.reason ?? 'not_added']}`;
    case 'not_assignable':
      return `- ${word}: recognised; the platform does not assign it automatically`;
    case 'unrecognised':
      return '- 1 word(s) not recognised by this platform and ignored';
  }
}

/** The lines for one skill's outcomes: unrecognised words collapse into one line that carries a count, not the words. */
export function formatRequirementLines(outcomes: readonly RequirementOutcome[]): string[] {
  const lines = outcomes.filter((outcome) => outcome.status !== 'unrecognised').map(formatRequirementLine);
  const unrecognised = outcomes.filter((outcome) => outcome.status === 'unrecognised').length;
  if (unrecognised > 0) lines.push(`- ${unrecognised} word(s) not recognised by this platform and ignored`);
  return lines;
}

function dependenciesOf(skillId: string): string[] {
  const skill = SYSTEM_SKILLS.find((candidate) => candidate.id === skillId);
  return skill ? inferDependsOn(skill.requiredTools, skillId) : [];
}

function logOutcome(agentId: string, ref: string, outcome: RequirementOutcome): void {
  const fields = { agentId, skill: ref, requirement: outcome.requirement, providers: outcome.providers, reason: outcome.reason };
  if (outcome.status === 'unrecognised') logger.warn(fields, 'skill_requirement_unrecognised');
  else if (outcome.status === 'unmet') logger.warn(fields, 'skill_requirement_unmet');
  else if (outcome.status === 'not_assignable') logger.info(fields, 'skill_requirement_recognised_not_assignable');
  else logger.info(fields, 'skill_requirement_resolved');
}

interface DeclaredSkill extends ExternalSkillForRequirements {
  words: string[];
  hash: string;
}

async function readDeclarations(deps: SkillRequirementsDeps, skills: readonly ExternalSkillForRequirements[]): Promise<DeclaredSkill[]> {
  const declared: DeclaredSkill[] = [];
  for (const skill of skills) {
    let content: string | null = null;
    try {
      content = await deps.readSkillContent(skill.ref);
    } catch (err) {
      logger.warn({ err, agentId: deps.agentId, skill: skill.ref }, 'Could not read SKILL.md to resolve its requirements');
    }
    if (content === null) continue; // not installed: the existing "unavailable" handling covers it

    const read = readSkillRequirements(content, deps.config.maxWordsPerSkill);
    if (read.inlineForm) {
      logger.warn({ agentId: deps.agentId, skill: skill.ref }, 'metadata.requires is not read from the inline "metadata: { ... }" form; use the nested block');
    }
    for (const dropped of read.dropped) {
      logger.warn({ agentId: deps.agentId, skill: skill.ref, token: dropped.token, reason: dropped.reason }, 'Ignored a metadata.requires word');
    }
    if (read.words.length > 0) declared.push({ ...skill, words: read.words, hash: hashRequirementWords(read.words) });
  }
  return declared;
}

/**
 * Resolve the requirements of the given external skills and add the missing providers.
 *
 * A skill whose stored marker equals the hash of its current words was resolved cleanly before: its providers are
 * not added again (a provider the user removed stays removed), but its state is still reported.
 */
export async function resolveAndApplySkillRequirements(
  deps: SkillRequirementsDeps,
  skills: readonly ExternalSkillForRequirements[],
): Promise<SkillRequirementsReport> {
  try {
    return await resolveAndApply(deps, skills);
  } catch (err) {
    logger.warn({ err, agentId: deps.agentId }, 'Resolving skill requirements failed; continuing without it');
    return EMPTY_REPORT();
  }
}

async function resolveAndApply(deps: SkillRequirementsDeps, skills: readonly ExternalSkillForRequirements[]): Promise<SkillRequirementsReport> {
  const declared = await readDeclarations(deps, skills);
  if (declared.length === 0) return EMPTY_REPORT();

  let markers: Map<string, string | null> | null = null;
  try {
    markers = await deps.readMarkers(declared.map((skill) => skill.skillId));
  } catch (err) {
    logger.warn({ err, agentId: deps.agentId }, 'Could not read the requirements markers; reporting without adding skills');
  }
  const resolvedBefore = (skill: DeclaredSkill): boolean => markers === null || markers.get(skill.skillId) === skill.hash;
  const toResolve = declared.filter((skill) => !resolvedBefore(skill));
  const resolvedAlready = declared.filter(resolvedBefore);

  const state = await deps.loadState();
  // What is really assigned: the start state plus only what the broker confirmed. A provider that was merely planned
  // (a failed or skipped request) never counts, so a later skill is not told it is met by something that is absent.
  const actuallyAssigned = new Set(state.assignedSkillIds);

  const addedSkillIds = new Set<string>();
  const autoResolved: SkillRequirementsReport['autoResolved'] = [];
  const outcomesBySkill = new Map<string, RequirementOutcome[]>();
  let providersAdded = 0;
  let brokerUnreachable = false;

  const resolveFor = (skill: DeclaredSkill, cap: number) => resolveSkillRequirements({
    assignedSkillIds: actuallyAssigned,
    skills: [{ skillId: skill.skillId, requires: skill.words }],
    maxAutoAssigned: cap,
    readiness: state.readiness,
  });
  // Skills whose providers were not confirmed added, and why. Their outcomes are recomputed against reality below.
  const unconfirmed = new Map<string, 'cap' | 'not_added'>();

  // One skill at a time, each resolved against the real assigned set: a skill that shares a provider with an earlier
  // skill whose request failed asks for that provider itself.
  for (const skill of [...toResolve].sort((a, b) => a.skillId.localeCompare(b.skillId))) {
    const pass = resolveFor(skill, Math.max(0, deps.config.maxAutoAssigned - providersAdded));
    const mine: RequirementOutcome[] = pass.entries.map((entry) => ({ ...entry }));
    outcomesBySkill.set(skill.skillId, mine);
    const additions = pass.additions;
    const clean = mine.every((outcome) => outcome.status !== 'unmet' && outcome.status !== 'unrecognised');
    if (additions.length === 0 && !clean) continue; // nothing to add and not clean: it is retried next time

    // The providers, then what each one depends on (long-running-task brings file-management).
    const skillIds: string[] = [];
    const response: SkillRequirementsReport['autoResolved'] = [];
    const seen = new Set(actuallyAssigned);
    for (const addition of additions) {
      for (const id of addition.skillIds) {
        if (!seen.has(id)) {
          seen.add(id);
          skillIds.push(id);
          response.push({ skill: slugOf(id), requiredBy: skill.ref, requirement: addition.requirement });
        }
        for (const dependency of dependenciesOf(id)) {
          if (seen.has(dependency)) continue;
          seen.add(dependency);
          skillIds.push(dependency);
          response.push({ skill: slugOf(dependency), requiredBy: slugOf(id), requirement: addition.requirement });
        }
      }
    }

    if (skillIds.length > BROKER_MAX_SKILL_IDS) {
      unconfirmed.set(skill.skillId, 'cap');
      continue;
    }
    if (brokerUnreachable) {
      // A timeout or a broken channel earlier in this run: do not wait out another timeout for every remaining skill.
      unconfirmed.set(skill.skillId, 'not_added');
      continue;
    }
    const request: SkillMutationRequest = additions.length === 0
      // Every provider is already there: only record that the requirements were resolved.
      ? { action: 'add', skillIds: [], requiredBy: [{ skillId: skill.skillId, requirement: mine[0]?.requirement ?? skill.words[0]! }], resolvedFor: skill.hash }
      : {
        action: 'add',
        skillIds,
        source: 'dependency',
        requiredBy: additions.map((addition) => ({ skillId: skill.skillId, requirement: addition.requirement })),
        ...(clean ? { resolvedFor: skill.hash } : {}),
      };

    const sent = await sendAdd(deps, request);
    if (!sent.ok) {
      brokerUnreachable = sent.unreachable;
      unconfirmed.set(skill.skillId, 'not_added');
      continue;
    }
    for (const id of sent.added) addedSkillIds.add(id);
    for (const id of skillIds) actuallyAssigned.add(id);
    providersAdded += additions.reduce((count, addition) => count + addition.skillIds.length, 0);
    autoResolved.push(...response);
  }

  // Not added means not assigned: every outcome that leaned on the planned providers is recomputed against what is
  // really assigned now (a provider another skill's request did add counts; one that was never added does not).
  for (const skill of toResolve) {
    const reason = unconfirmed.get(skill.skillId);
    const planned = outcomesBySkill.get(skill.skillId);
    if (!reason || !planned) continue;
    const actual = new Map(resolveFor(skill, 0).entries.map((entry) => [entry.requirement, entry] as const));
    outcomesBySkill.set(skill.skillId, planned.map((outcome) => {
      const entry = actual.get(outcome.requirement);
      if (outcome.status === 'unmet' || !entry) return outcome;
      const { reason: entryReason, ...rest } = entry;
      const shown = entry.status === 'unmet' && entryReason === 'cap' ? reason : entryReason;
      return { ...rest, ...(shown ? { reason: shown } : {}) };
    }));
  }

  // Skills resolved before: report what the resolver sees, but never add (a zero cap turns every addition into "cap").
  const reportOnly = resolveSkillRequirements({
    assignedSkillIds: actuallyAssigned,
    skills: resolvedAlready.map((skill) => ({ skillId: skill.skillId, requires: skill.words })),
    maxAutoAssigned: 0,
    readiness: state.readiness,
  });
  const outcomes: RequirementOutcome[] = [...outcomesBySkill.values()].flat();
  for (const { reason, ...entry } of reportOnly.entries) {
    const wouldAdd = entry.status === 'unmet' && reason === 'cap';
    const shown = wouldAdd ? (markers === null ? 'not_checked' : 'removed_earlier') : reason;
    outcomes.push({ ...entry, ...(shown ? { reason: shown } : {}) });
  }

  let readiness = state.readiness;
  let reloaded = false;
  if (addedSkillIds.size > 0) {
    try {
      await deps.reload();
      reloaded = true;
      readiness = (await deps.loadState()).readiness;
    } catch (err) {
      logger.warn({ err, agentId: deps.agentId }, 'Could not refresh the runtime after adding required skills; they appear at the next reload or start');
    }
  }

  // The readiness note belongs to the final state (a mailbox is looked up after the email skill is assigned).
  for (const outcome of outcomes) {
    if (outcome.status !== 'met' && outcome.status !== 'added') continue;
    const definition = SKILL_REQUIREMENTS.find((candidate) => candidate.id === outcome.requirement);
    const note = definition ? skillRequirementReadinessNote(definition, readiness) : undefined;
    if (note) outcome.note = note;
    else delete outcome.note;
  }

  const refBySkillId = new Map(declared.map((skill) => [skill.skillId, skill.ref] as const));
  const sorted = outcomes.sort((a, b) => a.skillId.localeCompare(b.skillId) || a.requirement.localeCompare(b.requirement));
  const outcomesByRef = new Map<string, RequirementOutcome[]>();
  for (const outcome of sorted) {
    const ref = refBySkillId.get(outcome.skillId);
    if (!ref) continue;
    logOutcome(deps.agentId, ref, outcome);
    outcomesByRef.set(ref, [...(outcomesByRef.get(ref) ?? []), outcome]);
  }
  const linesByRef = new Map([...outcomesByRef].map(([ref, group]) => [ref, formatRequirementLines(group)] as const));

  return { linesByRef, outcomes, addedSkillIds: [...addedSkillIds], autoResolved, reloaded };
}

/**
 * One broker add. Never throws; a refusal, a timeout and a broken channel are all "not added". `unreachable` marks
 * the last two (the broker did not answer), so the caller stops waiting on it for the rest of the run.
 */
async function sendAdd(
  deps: SkillRequirementsDeps,
  request: SkillMutationRequest,
): Promise<{ ok: true; added: string[] } | { ok: false; unreachable: boolean }> {
  try {
    const result = await deps.requestAdd(request, deps.config.brokerTimeoutSeconds);
    if (result.success && result._brokerResult) return { ok: true, added: result._brokerResult.skillIds };
    logger.warn(
      { agentId: deps.agentId, errorCode: result.errorCode, error: result.error, skillIds: request.skillIds },
      'The broker did not add the skills a requirement needs',
    );
    return { ok: false, unreachable: result.errorCode === 'broker.timeout' };
  } catch (err) {
    logger.warn({ err, agentId: deps.agentId, skillIds: request.skillIds }, 'Broker round trip for a skill requirement failed');
    return { ok: false, unreachable: true };
  }
}
