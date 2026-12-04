import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BASE_SKILL, SYSTEM_SKILLS } from '@herobids/domain';
import { createToolRegistry } from './index.js';

/**
 * Plan 006, roadmap H6 ("no usage lost"): the checklist in the plan folder lists every tool-usage rule that left a system
 * skill. This test reads that table and finds each rule where the model gets it: the tool definition the registry returns
 * (description and input schema JSON, so a parameter description that never reaches the model does not count), or the skill body.
 */
const CHECKLIST_PATH = 'docs/features/2026/12/04/001-skill-harness/006-tool-usage-checklist.md';

/**
 * The checklist only grows. Raise this number when rows are added; lowering it hides a deleted rule, so do that only for a
 * deliberate, documented removal. Current count: 163.
 */
const MIN_ROWS = 163;

/** Walks up from this file to the repository root that holds the checklist, and fails loudly when there is none. */
function readChecklist(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, CHECKLIST_PATH);
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Checklist not found: no "${CHECKLIST_PATH}" in any parent directory of ${fileURLToPath(import.meta.url)}`);
    }
    dir = parent;
  }
}

interface ChecklistRow {
  id: string;
  skill: string;
  gone: string | null;
  foundKind: 'tool' | 'skill';
  foundWhere: string;
  foundPhrase: string;
}

function codeSpan(cell: string): string | null {
  const match = /^`(.*)`$/.exec(cell);
  return match ? (match[1] ?? null) : null;
}

const COLUMNS = 7;

/** Parses every table row under "## Checklist"; a row line that does not parse fails the test instead of being skipped. */
function parseChecklist(markdown: string): ChecklistRow[] {
  const section = markdown.split(/^## Checklist$/m)[1];
  if (section === undefined) throw new Error('The checklist file has no "## Checklist" section');
  const rows: ChecklistRow[] = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('|') || line.startsWith('| ID |') || line.startsWith('|--')) continue;
    const cells = line.slice(1, -1).split('|').map((cell) => cell.trim());
    const [id = '', skill = '', , , , goneCell = '', foundCell = ''] = cells;
    if (cells.length !== COLUMNS || !/^[A-Z]+\d+$/.test(id)) {
      throw new Error(`Malformed checklist row (${cells.length} cells, expected ${COLUMNS}): ${line.slice(0, 120)}`);
    }
    const found = /^(tool|skill):(\S+) :: (.+)$/.exec(codeSpan(foundCell) ?? '');
    if (!found) throw new Error(`${id}: the found check is not "tool:<name> :: <phrase>" or "skill:<id> :: <phrase>"`);
    if (goneCell !== '—' && codeSpan(goneCell) === null) throw new Error(`${id}: the gone check is neither "—" nor a code span`);
    rows.push({
      id,
      skill,
      gone: goneCell === '—' ? null : codeSpan(goneCell),
      foundKind: found[1] as 'tool' | 'skill',
      foundWhere: found[2] ?? '',
      foundPhrase: found[3] ?? '',
    });
  }
  return rows;
}

const registry = createToolRegistry();
const rows = parseChecklist(readChecklist());
const skillBodies = new Map<string, string>(
  [BASE_SKILL, ...SYSTEM_SKILLS].map((skill) => [skill.id, skill.instructions]),
);

function skillBody(id: string): string {
  const body = skillBodies.get(id);
  if (body === undefined) throw new Error(`no system skill "${id}"`);
  return body;
}

/** What the model receives for a tool: its description and its input schema. */
function definitionText(toolName: string): string {
  const [definition] = registry.getDefinitions([toolName]);
  if (!definition) throw new Error(`no tool "${toolName}"`);
  return `${definition.description}\n${JSON.stringify(definition.inputSchema)}`;
}

describe('tool usage checklist (plan 006, H6)', () => {
  it('lists the rules, each row with a gone check or a kept rule, in a skill that exists', () => {
    expect(rows.length).toBeGreaterThanOrEqual(MIN_ROWS);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    for (const row of rows) {
      expect(skillBodies.has(row.skill), `${row.id}: skill ${row.skill}`).toBe(true);
      expect(row.foundPhrase.length, `${row.id}: found phrase`).toBeGreaterThan(5);
    }
  });

  it.each(rows)('$id ($skill): the old text left the skill and the rule is found where the model receives it', (row) => {
    if (row.gone !== null) expect(skillBody(row.skill)).not.toContain(row.gone);
    const text = row.foundKind === 'tool' ? definitionText(row.foundWhere) : skillBody(row.foundWhere);
    expect(text).toContain(row.foundPhrase);
  });
});
