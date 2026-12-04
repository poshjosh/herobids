// read_skill returns the lines of any skill the agent holds (system, user, external), for this run (plan 003), and by
// lines, files and headings (plan 004: see the second half of this file).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_FILE_MAX_LENGTH, SKILL_REF_MAX_LENGTH, type ToolContext } from '@herobids/domain';
import { readSkillTool } from './read-skill.js';
import {
  EXTERNAL_REF,
  EXTERNAL_SKILL,
  SYSTEM_LONG_RUNNING,
  SYSTEM_PROGRAMMING,
  USER_SKILL,
  makeExternalSession,
  makeSkillSession,
} from './skill-session.fixture.js';

const SKILL_DIR = 'crypto-trading';

let workspaceRoot: string;
let agentId: string;

function makeCtx(
  session: ReturnType<typeof makeSkillSession> | undefined,
  options: { external?: ToolContext['externalSkillSession']; installer?: { install: ReturnType<typeof vi.fn> } } = {},
): ToolContext {
  return {
    agentId,
    skillSession: session,
    externalSkillSession: options.external ?? makeExternalSession(),
    externalSkillInstaller: options.installer,
  } as unknown as ToolContext;
}

/** Fake installer: optionally writes SKILL.md into the workspace, or fails. */
function fakeInstaller(options: { writeSkill: boolean; ok?: boolean; error?: string }) {
  const install = vi.fn(async (_ref: string, cwd: string) => {
    if (options.ok === false) return { ok: false as const, error: options.error ?? 'install failed' };
    if (options.writeSkill) {
      const dir = join(cwd, '.agents', 'skills', SKILL_DIR);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), '---\nname: crypto-trading\ndescription: trade\n---\nINSTALLED BODY\n', 'utf-8');
    }
    return { ok: true as const, output: 'Installed' };
  });
  return { install };
}

const skillPath = () => join(workspaceRoot, '.agents', 'skills', SKILL_DIR, 'SKILL.md');

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'read-skill-'));
  agentId = 'agent-under-test';
  // The workspace is resolved with getWorkspacePaths(agentId), which honours AGENT_WORKSPACE_ROOT.
  process.env['AGENT_WORKSPACE_ROOT'] = workspaceRoot;
  const dir = join(workspaceRoot, '.agents', 'skills', SKILL_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(skillPath(), '---\nname: crypto-trading\ndescription: trade\n---\nBODY LINE ONE\nBODY LINE TWO\n', 'utf-8');
});

afterEach(async () => {
  delete process.env['AGENT_WORKSPACE_ROOT'];
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe('read_skill', () => {
  it('reads the installed SKILL.md of an external skill, frontmatter stripped', async () => {
    const session = makeSkillSession();
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session));
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.available).toBe(true);
    expect(data.ref).toBe(EXTERNAL_REF);
    expect(String(data.content)).toContain('BODY LINE ONE');
    expect(String(data.content)).not.toContain('name: crypto-trading');
    expect(session._read.has(EXTERNAL_SKILL.id)).toBe(true);
  });

  it('reads a system skill from its definition (H4: system)', async () => {
    const result = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(makeSkillSession()));
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.content).toBe('PROGRAMMING BODY');
    expect(data.skillClass).toBe('capability');
    expect(data.ref).toBe('system/programming');
  });

  it('reads a user skill from its definition (H4: user)', async () => {
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(makeSkillSession()));
    expect((result.data as Record<string, unknown>).content).toBe('WEATHER BODY');
  });

  it('reads a harness skill too, and says it is one', async () => {
    const result = await readSkillTool.execute({ ref: 'system/long-running-task' }, makeCtx(makeSkillSession()));
    const data = result.data as Record<string, unknown>;
    expect(data.content).toBe('LRT BODY');
    expect(data.skillClass).toBe('harness');
  });

  it('accepts the skill id and the owner/repo@skill spelling of an external ref', async () => {
    const byId = await readSkillTool.execute({ ref: 'programming' }, makeCtx(makeSkillSession()));
    expect((byId.data as Record<string, unknown>).content).toBe('PROGRAMMING BODY');
    const bySpelling = await readSkillTool.execute({ ref: 'traderton/skills@crypto-trading' }, makeCtx(makeSkillSession()));
    expect(String((bySpelling.data as Record<string, unknown>).content)).toContain('BODY LINE ONE');
  });

  it('no longer refuses a system skill with skill.not_external', async () => {
    const result = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(makeSkillSession()));
    expect(result.errorCode).not.toBe('skill.not_external');
  });

  it('refuses a skill the agent does not hold', async () => {
    const result = await readSkillTool.execute({ ref: 'someone/else/skill' }, makeCtx(makeSkillSession()));
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('skill.not_assigned');
    expect(String(result.error)).toContain('add_skills');
  });

  it('refuses a system skill that is not assigned', async () => {
    const result = await readSkillTool.execute({ ref: 'system/email' }, makeCtx(makeSkillSession([SYSTEM_PROGRAMMING])));
    expect(result.errorCode).toBe('skill.not_assigned');
  });

  it('refuses a bare name that is not a ref, slug or id of a held skill', async () => {
    const result = await readSkillTool.execute({ ref: 'crypto-trading' }, makeCtx(makeSkillSession()));
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('skill.not_assigned');
  });
  it('still installs a missing SKILL.md when refresh is true on a skill already read', async () => {
    const session = makeSkillSession();
    await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session));
    await rm(join(workspaceRoot, '.agents', 'skills', SKILL_DIR), { recursive: true, force: true });
    const installer = fakeInstaller({ writeSkill: true });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF, refresh: true }, makeCtx(session, { installer }));
    expect(String((result.data as Record<string, unknown>).content)).toContain('INSTALLED BODY');
    expect(installer.install).toHaveBeenCalledTimes(1);
  });
  it('with refresh still refuses an unassigned skill and still reports an unavailable one', async () => {
    const refused = await readSkillTool.execute({ ref: 'someone/else/skill', refresh: true }, makeCtx(makeSkillSession()));
    expect(refused.errorCode).toBe('skill.not_assigned');
    const unavailable = await readSkillTool.execute(
      { ref: EXTERNAL_REF, refresh: true },
      makeCtx(makeSkillSession(), { external: makeExternalSession({ available: false }) }),
    );
    expect((unavailable.data as Record<string, unknown>).available).toBe(false);
  });
  it('says so when there is no skill session', async () => {
    const result = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(undefined));
    expect(result.errorCode).toBe('skill.session_unavailable');
  });

  it('reports temporarily unavailable when this session marked the install failed', async () => {
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { external: makeExternalSession({ available: false }) }));
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.available).toBe(false);
    expect(String(data.message)).toContain('temporarily unavailable');
    expect(data).not.toHaveProperty('content');
  });

  it('reports not-installed when the body file is absent and the install fails', async () => {
    await rm(join(workspaceRoot, '.agents', 'skills', SKILL_DIR), { recursive: true, force: true });
    const installer = fakeInstaller({ writeSkill: false, ok: false, error: 'network down' });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { installer }));
    const data = result.data as Record<string, unknown>;
    expect(data.available).toBe(false);
    expect(String(data.message)).toContain('network down');
  });

  it('installs a missing assigned skill on read, then returns its body', async () => {
    await rm(join(workspaceRoot, '.agents', 'skills', SKILL_DIR), { recursive: true, force: true });
    const installer = fakeInstaller({ writeSkill: true });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { installer }));
    expect(String((result.data as Record<string, unknown>).content)).toContain('INSTALLED BODY');
    expect(installer.install).toHaveBeenCalledTimes(1);
  });

  it('does not run the installer when the body is already present', async () => {
    const installer = fakeInstaller({ writeSkill: true });
    await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { installer }));
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('reports not-written when the install exits 0 but produces no SKILL.md', async () => {
    await rm(join(workspaceRoot, '.agents', 'skills', SKILL_DIR), { recursive: true, force: true });
    const installer = fakeInstaller({ writeSkill: false });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { installer }));
    expect(String((result.data as Record<string, unknown>).message)).toContain('was not written');
  });

  it('lists the tools visible for an external skill and names any tagged tool that was dropped', async () => {
    const external = makeExternalSession({
      toolReport: { outcome: 'tools_exposed', toolNames: ['get_price'], droppedTools: [{ name: 'ghost_tool', reason: 'not_in_local_registry' }] },
    });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { external }));
    const data = result.data as Record<string, unknown>;
    expect(data.tools).toEqual(['get_price']);
    expect(data.droppedTools).toEqual([{ name: 'ghost_tool', reason: 'not_in_local_registry' }]);
    expect(String(data.toolNotice)).toContain('ghost_tool');
  });

  it('says the backend is unreachable when the skill was discovered as unreachable', async () => {
    const external = makeExternalSession({ toolReport: { outcome: 'backend_unreachable', toolNames: [], droppedTools: [] } });
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(makeSkillSession(), { external }));
    expect(String((result.data as Record<string, unknown>).toolNotice)).toContain('backend unreachable');
  });
});

describe('read_skill read twice in one run (bug 2026/11/15/001)', () => {
  it('returns the body the first time and a pointer the second time', async () => {
    const session = makeSkillSession();
    const first = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(session));
    expect((first.data as Record<string, unknown>).content).toBe('PROGRAMMING BODY');
    const second = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(session));
    const data = second.data as Record<string, unknown>;
    expect(data.alreadyRead).toBe(true);
    expect(data).not.toHaveProperty('content');
    expect(String(data.message)).toContain('refresh: true');
  });

  it('does not touch the disk or the installer on a repeat read of an external skill', async () => {
    const session = makeSkillSession();
    const installer = fakeInstaller({ writeSkill: true });
    await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session, { installer }));
    await rm(skillPath());
    const second = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session, { installer }));
    expect((second.data as Record<string, unknown>).alreadyRead).toBe(true);
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('keeps the tool report on the repeat response', async () => {
    const external = makeExternalSession({
      toolReport: { outcome: 'tools_exposed', toolNames: ['get_price'], droppedTools: [] },
    });
    const session = makeSkillSession();
    await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session, { external }));
    const second = await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session, { external }));
    expect((second.data as Record<string, unknown>).tools).toEqual(['get_price']);
  });

  it('returns the body again when refresh is true, re-reading the file', async () => {
    const session = makeSkillSession();
    await readSkillTool.execute({ ref: EXTERNAL_REF }, makeCtx(session));
    await writeFile(skillPath(), '---\nname: crypto-trading\ndescription: trade\n---\nUPDATED BODY\n', 'utf-8');
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF, refresh: true }, makeCtx(session));
    const data = result.data as Record<string, unknown>;
    expect(data).not.toHaveProperty('alreadyRead');
    expect(String(data.content)).toContain('UPDATED BODY');
  });

  it('reads a different skill even when another was read', async () => {
    const session = makeSkillSession();
    await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(session));
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    expect((result.data as Record<string, unknown>).content).toBe('WEATHER BODY');
  });

  it('is a new read in a new run, because the runtime clears what was read', async () => {
    const session = makeSkillSession([USER_SKILL]);
    await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    session._read.clear();
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    expect((result.data as Record<string, unknown>).content).toBe('WEATHER BODY');
  });

  it('exposes refresh as an optional boolean in the tool JSON schema', () => {
    const parameters = readSkillTool.parameters as { properties: Record<string, { type?: string | string[] }>; required?: string[] };
    // The OpenAI target renders optionals as nullable, e.g. ['boolean', 'null'].
    expect([parameters.properties['refresh']?.type].flat()).toContain('boolean');
    expect(parameters.required ?? []).not.toContain('refresh');
  });
});

// --- plan 004: lines, files and headings ---

const DOC = [
  '# Guide',          // 1
  'intro line',       // 2
  '',                 // 3
  '## Setup',         // 4
  'step one',         // 5
  '```bash',          // 6
  '# not a heading',  // 7
  '```',              // 8
  '### Detail',       // 9
  'deep text',        // 10
  '## Run',           // 11
  'run text',         // 12
  '# Appendix',       // 13
  'tail',             // 14
].join('\n') + '\n';

type Data = Record<string, unknown> & {
  content?: string;
  nextLine: number | null;
  headings: Array<{ line: number; level: number; text: string; endLine: number }>;
};

const read = async (params: Record<string, unknown>, session: ReturnType<typeof makeSkillSession>) => {
  const result = await readSkillTool.execute(params, makeCtx(session));
  return { result, data: result.data as Data };
};

/** Read a skill (or one of its files) to the end, one page after another, as the agent does. */
async function readToTheEnd(
  params: Record<string, unknown>,
  session: ReturnType<typeof makeSkillSession>,
  firstStart = 1,
): Promise<{ text: string; pages: number }> {
  let startLine: number | null = firstStart;
  let text = '';
  let pages = 0;
  while (startLine !== null) {
    const { result, data } = await read({ ...params, startLine }, session);
    expect(result.success).toBe(true);
    text += data.content ?? '';
    pages++;
    startLine = data.nextLine;
  }
  return { text, pages };
}

function withLimits(files: Record<string, number>, skillRead?: Record<string, number>): void {
  process.env['AGENT_RUNTIME_CONFIG_JSON'] = JSON.stringify({ tools: { files }, ...(skillRead ? { skillRead } : {}) });
}

describe('read_skill by lines (H4, plan 004)', () => {
  beforeEach(() => {
    withLimits({ readDefaultChars: 60, readMaxChars: 500 });
  });
  afterEach(() => {
    delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
  });

  const userSkill = (instructions: string) => ({ ...USER_SKILL, instructions });
  const sessionWith = (instructions: string) => makeSkillSession([userSkill(instructions)]);

  it('pages a system, a user and an external skill to the end, and the pages add up to the text', async () => {
    const system = { ...SYSTEM_PROGRAMMING, instructions: DOC.repeat(2) };
    const external = await (async () => {
      await writeFile(skillPath(), `---\nname: crypto-trading\ndescription: trade\n---\n${DOC}`, 'utf-8');
      return DOC;
    })();
    const cases: Array<[string, ReturnType<typeof makeSkillSession>, string]> = [
      ['system/programming', makeSkillSession([system]), DOC.repeat(2)],
      ['alice/weather', sessionWith(DOC), DOC],
      [EXTERNAL_REF, makeSkillSession([EXTERNAL_SKILL]), external],
    ];
    for (const [ref, session, expected] of cases) {
      const { text, pages } = await readToTheEnd({ ref }, session);
      expect(text).toBe(expected);
      expect(pages).toBeGreaterThan(1);
    }
  });

  it('returns whole lines, no page over the cap, and a nextLine that continues exactly where it stopped', async () => {
    const { data } = await read({ ref: 'alice/weather' }, sessionWith(DOC));
    expect(data.startLine).toBe(1);
    expect(String(data.content).endsWith('\n')).toBe(true);
    expect(String(data.content).length).toBeLessThanOrEqual(60);
    expect(data.truncated).toBe(true);
    expect(data.totalLines).toBe(14);
    const next = data.nextLine as number;
    expect(DOC.split('\n').slice(0, next - 1).join('\n') + '\n').toBe(data.content);
    expect(String(data.hint)).toContain(`startLine: ${next}`);
  });

  it('uses the existing file read limit as the page size, and a bigger limit gives a whole skill in one page', async () => {
    withLimits({ readDefaultChars: 100, readMaxChars: 500 });
    const { data } = await read({ ref: 'alice/weather' }, sessionWith(DOC));
    expect(String(data.content).length).toBeLessThanOrEqual(100);
    expect(data.nextLine).not.toBeNull();
    withLimits({ readDefaultChars: 100_000, readMaxChars: 500_000 });
    const whole = await read({ ref: 'alice/weather' }, sessionWith(DOC));
    expect(whole.data.content).toBe(DOC);
    expect(whole.data.nextLine).toBeNull();
    expect(whole.data.truncated).toBe(false);
    expect(whole.data).not.toHaveProperty('hint');
  });

  it('returns the headings on every page, with line, level, text and the end of the section', async () => {
    const session = sessionWith(DOC);
    const first = await read({ ref: 'alice/weather' }, session);
    const second = await read({ ref: 'alice/weather', startLine: first.data.nextLine as number }, session);
    const expected = [
      { line: 1, level: 1, text: 'Guide', endLine: 12 },
      { line: 4, level: 2, text: 'Setup', endLine: 10 },
      { line: 9, level: 3, text: 'Detail', endLine: 10 },
      { line: 11, level: 2, text: 'Run', endLine: 12 },
      { line: 13, level: 1, text: 'Appendix', endLine: 14 },
    ];
    expect(first.data.headings).toEqual(expected);
    expect(second.data.headings).toEqual(expected);
  });

  it('reads one section by its heading line and limit, exactly the section', async () => {
    withLimits({ readDefaultChars: 5000, readMaxChars: 5000 });
    const session = sessionWith(DOC);
    const { data } = await read({ ref: 'alice/weather' }, session);
    const setup = data.headings.find((heading) => heading.text === 'Setup');
    expect(setup).toBeDefined();
    const { data: section } = await read(
      { ref: 'alice/weather', startLine: setup?.line, limit: (setup?.endLine ?? 0) - (setup?.line ?? 0) + 1 },
      session,
    );
    const lines = DOC.split('\n');
    expect(section.content).toBe(`${lines.slice(3, 10).join('\n')}\n`);
    expect(section.content).toContain('### Detail');
    expect(section.content).not.toContain('## Run');
  });

  it('reads a section longer than a page to its end, following the hint', async () => {
    const long = ['# Big', ...Array.from({ length: 30 }, (_, i) => `row ${i + 1}`), '# After', 'z'].join('\n') + '\n';
    const session = sessionWith(long);
    const { data } = await read({ ref: 'alice/weather' }, session);
    const big = data.headings[0];
    expect(big).toMatchObject({ line: 1, endLine: 31 });
    let params: Record<string, unknown> = { ref: 'alice/weather', startLine: big?.line, limit: (big?.endLine ?? 0) - (big?.line ?? 0) + 1 };
    let text = '';
    let pages = 0;
    // Follow only what the hint says: its startLine and limit.
    for (; pages < 50; pages++) {
      const page = (await read(params, session)).data;
      text += page.content ?? '';
      const hint = /startLine: (\d+), limit: (\d+)/.exec(String(page.hint ?? ''));
      if (!hint) break;
      params = { ref: 'alice/weather', startLine: Number(hint[1]), limit: Number(hint[2]) };
    }
    expect(pages).toBeGreaterThan(1);
    expect(text).toBe(`${long.split('\n').slice(0, 31).join('\n')}\n`);
  });

  it('tells the agent when startLine is past the end', async () => {
    const { result, data } = await read({ ref: 'alice/weather', startLine: 99 }, sessionWith(DOC));
    expect(result.success).toBe(true);
    expect(data.content).toBe('');
    expect(data.endLine).toBeNull();
    expect(String(data.hint)).toContain('past the last line');
  });

  it('accepts null and empty strings for unused optional fields, as models send them', async () => {
    const { result, data } = await read(
      { ref: 'alice/weather', file: null, startLine: null, limit: '', refresh: null },
      sessionWith(DOC),
    );
    expect(result.success).toBe(true);
    expect(data.startLine).toBe(1);
  });

  it('accepts numbers sent as strings', async () => {
    const { data } = await read({ ref: 'alice/weather', startLine: '4', limit: '2' }, sessionWith(DOC));
    expect(data.content).toBe('## Setup\nstep one\n');
  });

  it('rejects a startLine or limit below 1', async () => {
    expect((await read({ ref: 'alice/weather', startLine: 0 }, sessionWith(DOC))).result.errorCode).toBe('validation.invalid_params');
    expect((await read({ ref: 'alice/weather', limit: 0 }, sessionWith(DOC))).result.errorCode).toBe('validation.invalid_params');
  });

  it('bounds the heading list by operator config and says so', async () => {
    withLimits({ readDefaultChars: 5000, readMaxChars: 5000 }, { maxHeadings: 2, headingMaxChars: 20 });
    const { data } = await read({ ref: 'alice/weather' }, sessionWith(DOC));
    expect(data.headings).toHaveLength(2);
    expect(data.headingsTruncated).toBe(true);
  });

  it('keeps the body of an external skill numbered as the prompt shows it, frontmatter removed', async () => {
    await writeFile(skillPath(), '---\nname: crypto-trading\ndescription: trade\n---\n# Title\nbody\n', 'utf-8');
    const { data } = await read({ ref: EXTERNAL_REF }, makeSkillSession([EXTERNAL_SKILL]));
    expect(data.headings).toEqual([{ line: 1, level: 1, text: 'Title', endLine: 2 }]);
    const same = await read({ ref: EXTERNAL_REF, file: 'SKILL.md', refresh: true }, makeSkillSession([EXTERNAL_SKILL]));
    expect(same.data.content).toBe(data.content);
  });
});

describe('read_skill reads a file in the skill folder (H4, plan 004)', () => {
  const REFERENCE = ['# Sources', 'one', '## Rules', 'two', 'three', '```', '# nope', '```', '## End', 'four'].join('\n') + '\n';
  const folder = () => join(workspaceRoot, '.agents', 'skills', SKILL_DIR);

  beforeEach(async () => {
    withLimits({ readDefaultChars: 40, readMaxChars: 500 });
    await mkdir(join(folder(), 'references'), { recursive: true });
    await writeFile(join(folder(), 'references', 'sources.md'), REFERENCE, 'utf-8');
  });
  afterEach(() => {
    delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
  });

  it('pages a references file to the end and lists its headings, not the skill body headings', async () => {
    const session = makeSkillSession([EXTERNAL_SKILL]);
    const { text, pages } = await readToTheEnd({ ref: EXTERNAL_REF, file: 'references/sources.md' }, session);
    expect(text).toBe(REFERENCE);
    expect(pages).toBeGreaterThan(1);
    const { data } = await read({ ref: EXTERNAL_REF, file: 'references/sources.md', refresh: true }, session);
    expect(data.file).toBe('references/sources.md');
    expect(data.headings.map((heading) => `${heading.line}:${heading.text}:${heading.endLine}`)).toEqual(['1:Sources:10', '3:Rules:8', '9:End:10']);
  });

  it('reads one section of a file by its heading line', async () => {
    const session = makeSkillSession([EXTERNAL_SKILL]);
    const { data } = await read({ ref: EXTERNAL_REF, file: 'references/sources.md', startLine: 3, limit: 6 }, session);
    expect(data.content).toBe('## Rules\ntwo\nthree\n```\n# nope\n```\n');
  });

  it('treats another file as a new read, not as a repeat of the body or of another file', async () => {
    const session = makeSkillSession([EXTERNAL_SKILL]);
    await read({ ref: EXTERNAL_REF }, session);
    const other = await read({ ref: EXTERNAL_REF, file: 'references/sources.md' }, session);
    expect(other.data).not.toHaveProperty('alreadyRead');
    expect(other.data.content).toBeDefined();
    const again = await read({ ref: EXTERNAL_REF, file: 'references/sources.md' }, session);
    expect(again.data.alreadyRead).toBe(true);
  });

  it.each(['./SKILL.md', 'references/../SKILL.md', 'skill.md', 'Skill.MD', './references/../SKILL.md'])(
    'reads %s as the skill body: same lines, line numbers and pointer as leaving file out',
    async (file) => {
      await writeFile(skillPath(), '---\nname: crypto-trading\ndescription: trade\n---\n# Title\nbody\n', 'utf-8');
      const session = makeSkillSession([EXTERNAL_SKILL]);
      const viaFile = await read({ ref: EXTERNAL_REF, file }, session);
      expect(viaFile.data.content).toBe('# Title\nbody\n');
      expect(viaFile.data).not.toHaveProperty('file');
      expect(viaFile.data.headings).toEqual([{ line: 1, level: 1, text: 'Title', endLine: 2 }]);
      const plain = await read({ ref: EXTERNAL_REF }, session);
      expect(plain.data.alreadyRead).toBe(true);
    },
  );

  it.each(['../SKILL.md', 'references/../../../etc/passwd', '/etc/passwd'])('refuses %s', async (file) => {
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF, file }, makeCtx(makeSkillSession([EXTERNAL_SKILL])));
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('skill.file_invalid_path');
    expect(JSON.stringify(result)).not.toContain('root:');
  });

  it('refuses a symlink in the folder that points outside it', async () => {
    const secret = join(workspaceRoot, 'secret.txt');
    await writeFile(secret, 'TOP SECRET', 'utf-8');
    await symlink(secret, join(folder(), 'references', 'leak.md'));
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF, file: 'references/leak.md' }, makeCtx(makeSkillSession([EXTERNAL_SKILL])));
    expect(result.errorCode).toBe('skill.file_invalid_path');
    expect(JSON.stringify(result)).not.toContain('TOP SECRET');
  });

  it('says a missing file is missing', async () => {
    const result = await readSkillTool.execute({ ref: EXTERNAL_REF, file: 'references/none.md' }, makeCtx(makeSkillSession([EXTERNAL_SKILL])));
    expect(result.errorCode).toBe('skill.file_not_found');
  });

  it('refuses a file for a system or a user skill, which have no folder', async () => {
    const system = await readSkillTool.execute({ ref: 'system/programming', file: 'references/x.md' }, makeCtx(makeSkillSession()));
    expect(system.success).toBe(false);
    expect(system.errorCode).toBe('skill.no_files');
    expect(String(system.error)).toContain('no files');
    const user = await readSkillTool.execute({ ref: 'alice/weather', file: 'references/x.md' }, makeCtx(makeSkillSession()));
    expect(user.errorCode).toBe('skill.no_files');
  });

  it('installs a missing external skill before reading its file, and reports a failed install', async () => {
    await rm(folder(), { recursive: true, force: true });
    const installer = fakeInstaller({ writeSkill: false, ok: false, error: 'network down' });
    const result = await readSkillTool.execute(
      { ref: EXTERNAL_REF, file: 'references/sources.md' },
      makeCtx(makeSkillSession([EXTERNAL_SKILL]), { installer }),
    );
    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).available).toBe(false);
    expect(String((result.data as Record<string, unknown>).message)).toContain('network down');
  });

  it('reports an unavailable skill for a file read, as for a body read', async () => {
    const result = await readSkillTool.execute(
      { ref: EXTERNAL_REF, file: 'references/sources.md' },
      makeCtx(makeSkillSession([EXTERNAL_SKILL]), { external: makeExternalSession({ available: false }) }),
    );
    expect((result.data as Record<string, unknown>).available).toBe(false);
  });
});

describe('read_skill repeat reads with pages (bug 2026/11/15/001, plan 004)', () => {
  beforeEach(() => {
    withLimits({ readDefaultChars: 60, readMaxChars: 500 });
  });
  afterEach(() => {
    delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
  });
  const session = () => makeSkillSession([{ ...USER_SKILL, instructions: DOC }]);

  it('answers exactly the same request again with a pointer and no lines', async () => {
    const s = session();
    await read({ ref: 'alice/weather', startLine: 4, limit: 3 }, s);
    const { data } = await read({ ref: 'alice/weather', startLine: 4, limit: 3 }, s);
    expect(data.alreadyRead).toBe(true);
    expect(data).not.toHaveProperty('content');
    expect(data).not.toHaveProperty('headings');
  });

  it('treats another page, another section or another file of the same skill as a new read', async () => {
    const s = session();
    const first = await read({ ref: 'alice/weather' }, s);
    const next = await read({ ref: 'alice/weather', startLine: first.data.nextLine as number }, s);
    expect(next.data).not.toHaveProperty('alreadyRead');
    const section = await read({ ref: 'alice/weather', startLine: 4, limit: 3 }, s);
    expect(section.data).not.toHaveProperty('alreadyRead');
  });

  it('returns the lines again with refresh', async () => {
    const s = session();
    await read({ ref: 'alice/weather', startLine: 4, limit: 3 }, s);
    const { data } = await read({ ref: 'alice/weather', startLine: 4, limit: 3, refresh: true }, s);
    expect(data).not.toHaveProperty('alreadyRead');
    expect(data.content).toBe('## Setup\nstep one\n```bash\n');
  });

  it('marks the skill id only when the whole body was returned, which set_focus_skill reads', async () => {
    withLimits({ readDefaultChars: 100_000, readMaxChars: 500_000 });
    const partial = session();
    await read({ ref: 'alice/weather', startLine: 4, limit: 3 }, partial);
    expect(partial._read.has(USER_SKILL.id)).toBe(false);
    const whole = session();
    await read({ ref: 'alice/weather' }, whole);
    expect(whole._read.has(USER_SKILL.id)).toBe(true);
  });

  it('does not mark the skill id when the whole body is one line that was cut', async () => {
    withLimits({ readDefaultChars: 20, readMaxChars: 500 });
    const s = makeSkillSession([{ ...USER_SKILL, instructions: 'x'.repeat(100) }]);
    const { data } = await read({ ref: 'alice/weather' }, s);
    expect(data.nextLine).toBeNull();
    expect(data.lineCut).toBe(true);
    expect(s._read.has(USER_SKILL.id)).toBe(false);
  });

  it('answers a whole-body request with a pointer when set_focus_skill already returned that body', async () => {
    const s = session();
    s.markRead(USER_SKILL.id);
    const { data } = await read({ ref: 'alice/weather' }, s);
    expect(data.alreadyRead).toBe(true);
    const section = await read({ ref: 'alice/weather', startLine: 4, limit: 2 }, s);
    expect(section.data.content).toBe('## Setup\nstep one\n');
  });
});

describe('read_skill parameter bounds', () => {
  it('refuses a ref or a file longer than the bound', async () => {
    const longRef = await readSkillTool.execute({ ref: 'x'.repeat(SKILL_REF_MAX_LENGTH + 1) }, makeCtx(makeSkillSession()));
    expect(longRef.errorCode).toBe('validation.invalid_params');
    const longFile = await readSkillTool.execute(
      { ref: EXTERNAL_REF, file: 'x'.repeat(SKILL_FILE_MAX_LENGTH + 1) },
      makeCtx(makeSkillSession()),
    );
    expect(longFile.errorCode).toBe('validation.invalid_params');
  });
});

describe('read_skill not_assigned error (plan 004, decision S2)', () => {
  it('lists the refs the agent holds, so a name can be corrected in one call', async () => {
    const result = await readSkillTool.execute({ ref: 'job-search' }, makeCtx(makeSkillSession()));
    expect(result.errorCode).toBe('skill.not_assigned');
    const message = String(result.error);
    for (const held of ['system/programming', 'system/long-running-task', 'alice/weather', EXTERNAL_REF]) {
      expect(message).toContain(held);
    }
  });
});
