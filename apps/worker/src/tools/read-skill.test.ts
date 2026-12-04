// read_skill returns the full instructions of any skill the agent holds (system, user, external), for this run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from '@herobids/domain';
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
    expect(String(data.instructions)).toContain('BODY LINE ONE');
    expect(String(data.instructions)).not.toContain('name: crypto-trading');
    expect(session._read.has(EXTERNAL_SKILL.id)).toBe(true);
  });

  it('reads a system skill from its definition (H4: system)', async () => {
    const result = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(makeSkillSession()));
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.instructions).toBe('PROGRAMMING BODY');
    expect(data.skillClass).toBe('capability');
    expect(data.ref).toBe('system/programming');
  });

  it('reads a user skill from its definition (H4: user)', async () => {
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(makeSkillSession()));
    expect((result.data as Record<string, unknown>).instructions).toBe('WEATHER BODY');
  });

  it('reads a harness skill too, and says it is one', async () => {
    const result = await readSkillTool.execute({ ref: 'system/long-running-task' }, makeCtx(makeSkillSession()));
    const data = result.data as Record<string, unknown>;
    expect(data.instructions).toBe('LRT BODY');
    expect(data.skillClass).toBe('harness');
  });

  it('accepts the skill id and the owner/repo@skill spelling of an external ref', async () => {
    const byId = await readSkillTool.execute({ ref: 'programming' }, makeCtx(makeSkillSession()));
    expect((byId.data as Record<string, unknown>).instructions).toBe('PROGRAMMING BODY');
    const bySpelling = await readSkillTool.execute({ ref: 'traderton/skills@crypto-trading' }, makeCtx(makeSkillSession()));
    expect(String((bySpelling.data as Record<string, unknown>).instructions)).toContain('BODY LINE ONE');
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
    expect(String((result.data as Record<string, unknown>).instructions)).toContain('INSTALLED BODY');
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
    expect(data).not.toHaveProperty('instructions');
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
    expect(String((result.data as Record<string, unknown>).instructions)).toContain('INSTALLED BODY');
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
    expect((first.data as Record<string, unknown>).instructions).toBe('PROGRAMMING BODY');
    const second = await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(session));
    const data = second.data as Record<string, unknown>;
    expect(data.alreadyRead).toBe(true);
    expect(data).not.toHaveProperty('instructions');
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
    expect(String(data.instructions)).toContain('UPDATED BODY');
  });

  it('reads a different skill even when another was read', async () => {
    const session = makeSkillSession();
    await readSkillTool.execute({ ref: 'system/programming' }, makeCtx(session));
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    expect((result.data as Record<string, unknown>).instructions).toBe('WEATHER BODY');
  });

  it('is a new read in a new run, because the runtime clears what was read', async () => {
    const session = makeSkillSession([USER_SKILL]);
    await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    session._read.clear();
    const result = await readSkillTool.execute({ ref: 'alice/weather' }, makeCtx(session));
    expect((result.data as Record<string, unknown>).instructions).toBe('WEATHER BODY');
  });

  it('exposes refresh as an optional boolean in the tool JSON schema', () => {
    const parameters = readSkillTool.parameters as { properties: Record<string, { type?: string | string[] }>; required?: string[] };
    // The OpenAI target renders optionals as nullable, e.g. ['boolean', 'null'].
    expect([parameters.properties['refresh']?.type].flat()).toContain('boolean');
    expect(parameters.required ?? []).not.toContain('refresh');
  });
});
