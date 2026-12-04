// add_skills and skill requirements (plan 001): the real add tool and the fixture installer run; only the
// catalogue lookups, the broker and the runtime hooks are stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ToolContext } from '@herobids/domain';
import { AGENT_MESSAGE_TYPES, MESSAGE_PAYLOAD_SCHEMAS } from '@herobids/domain';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalSkillIdForRef, getRequirementsResolvedFor, resolveSkillIdsBySlugOrId, findExternalSourceRefs } from '@herobids/db';
import { skillTools } from './skills.js';
import { LocalDirectorySkillInstaller } from './local-directory-skill-installer.js';
import { hashRequirementWords } from '../skill-requirements.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    throw new Error('skills CLI must not be spawned');
  }),
}));

vi.mock('@herobids/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@herobids/db')>()),
  resolveSkillIdsBySlugOrId: vi.fn(async () => new Map<string, string>()),
  findExternalSourceRefs: vi.fn(async () => new Set<string>()),
  getRequirementsResolvedFor: vi.fn(async () => new Map<string, string | null>()),
  upsertExternalSkill: vi.fn(async (_db: unknown, input: { sourceRef: string }) => ({
    skillId: externalSkillIdForRef(input.sourceRef),
  })),
}));

const mockedResolve = vi.mocked(resolveSkillIdsBySlugOrId);
const mockedFindExternal = vi.mocked(findExternalSourceRefs);
const mockedMarkers = vi.mocked(getRequirementsResolvedFor);

const FIXTURE_SOURCE_ROOT = fileURLToPath(new URL('./__fixtures__/external-skill-source/', import.meta.url));
const REQUIRES_REF = 'example/skills/echo-requires';
const REQUIRES_ID = externalSkillIdForRef(REQUIRES_REF);
const SHELL_REF = 'example/skills/echo-shell';
const SHELL_ID = externalSkillIdForRef(SHELL_REF);
const CLEAN_REF = 'example/skills/echo-requires-clean';
const CLEAN_ID = externalSkillIdForRef(CLEAN_REF);

const addSkills = skillTools.find((t) => t.name === 'add_skills');
if (!addSkills) throw new Error('add_skills tool not registered');

let workspaceRoot: string;

/** An in-memory broker that validates each request with the protocol schema and records the assignments. */
function makeBroker(assigned: Set<string>, options: { failRequirementAdds?: boolean; refuseExternalAssign?: boolean } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const replies = new Map<string, string>();
  return {
    sent,
    publishToInbound: vi.fn(async (type: string, payload: Record<string, unknown>) => {
      expect(type).toBe(AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS);
      expect(MESSAGE_PAYLOAD_SCHEMAS[type]!.safeParse(payload).success).toBe(true);
      sent.push(payload);
      const skillIds = payload['skillIds'] as string[];
      const added = skillIds.filter((id) => !assigned.has(id));
      const failing = (options.failRequirementAdds && payload['source'] === 'dependency')
        || (options.refuseExternalAssign && payload['source'] !== 'dependency');
      if (!failing) for (const id of skillIds) assigned.add(id);
      replies.set(
        `agent:skills:reply:${String(payload['requestMessageId'])}`,
        JSON.stringify(failing
          ? { status: 'error', action: 'add', skillIds: [], warnings: [], error: 'not selectable', errorCode: 'validation_error' }
          : { status: 'ok', action: 'add', skillIds: added, warnings: [] }),
      );
    }),
    redis: {
      hset: vi.fn(async () => 1),
      hget: vi.fn(async () => null),
      hgetall: vi.fn(async () => null),
      hdel: vi.fn(async () => 0),
      publish: vi.fn(async () => 0),
      blpop: vi.fn(async (key: string): Promise<[string, string] | null> => {
        const reply = replies.get(key);
        return reply ? [key, reply] : null;
      }),
      smembers: vi.fn(async () => []),
      sadd: vi.fn(async () => 0),
      srem: vi.fn(async () => 0),
      expire: vi.fn(async () => 0),
    } satisfies ToolContext['redis'],
  };
}

function makeCtx(assigned: Set<string>, broker: ReturnType<typeof makeBroker>, overrides: Partial<ToolContext> = {}) {
  const setRequirementLines = vi.fn();
  const onSkillsChanged = vi.fn(async () => [...assigned]);
  const ctx = {
    agentId: 'agent-1',
    sessionId: 'session-1',
    phase: 'scout',
    permissionLevel: 'standard',
    executionMode: 'paper',
    authorizationMode: 'direct',
    db: {} as never,
    publishToInbound: broker.publishToInbound,
    redis: broker.redis,
    externalSkillInstaller: new LocalDirectorySkillInstaller({ sourceRoot: FIXTURE_SOURCE_ROOT }),
    skillOps: {
      listAssigned: vi.fn(async () => [...assigned].map((id) => ({ id, slug: id, name: id, description: '', dependsOn: [] }))),
      listAvailable: vi.fn(async () => []),
      search: vi.fn(async () => []),
    },
    onSkillsChanged,
    externalSkillSession: {
      assignedRefs: () => [],
      availabilityFor: () => undefined,
      markLoaded: () => undefined,
      isLoaded: () => false,
      familyReadiness: () => ({}),
      setRequirementLines,
    },
    ...overrides,
  } as unknown as ToolContext;
  return { ctx, setRequirementLines, onSkillsChanged };
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockedResolve.mockResolvedValue(new Map<string, string>());
  mockedFindExternal.mockResolvedValue(new Set<string>());
  mockedMarkers.mockResolvedValue(new Map<string, string | null>());
  workspaceRoot = await mkdtemp(join(tmpdir(), 'hb-skills-requirements-'));
  vi.stubEnv('AGENT_WORKSPACE_ROOT', workspaceRoot);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe('add_skills with an external skill that declares metadata.requires', () => {
  it('adds the providers as dependency assignments, reports them in autoResolved and tells the agent the state', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx, setRequirementLines, onSkillsChanged } = makeCtx(assigned, broker);

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(result.success).toBe(true);
    // 1: the external skill itself; 2: its requirements, as dependency assignments with the requirer named.
    expect(broker.sent).toHaveLength(2);
    expect(broker.sent[1]).toMatchObject({
      action: 'add',
      source: 'dependency',
      skillIds: ['programming', 'file-management'],
      requiredBy: [
        { skillId: REQUIRES_ID, requirement: 'code-execution' },
        { skillId: REQUIRES_ID, requirement: 'filesystem' },
      ],
    });
    // `teleportation` is not in the vocabulary, so the resolution is not clean: no marker yet (retried later).
    expect(broker.sent[1]?.['resolvedFor']).toBeUndefined();

    const data = result.data as { added: string[]; autoResolved: Array<Record<string, string>>; warnings: string[] };
    expect(data.added).toEqual(expect.arrayContaining(['system/programming', 'system/file-management', REQUIRES_REF]));
    expect(data.autoResolved).toEqual(expect.arrayContaining([
      { skill: 'system/programming', requiredBy: REQUIRES_REF, requirement: 'code-execution' },
      { skill: 'system/file-management', requiredBy: REQUIRES_REF, requirement: 'filesystem' },
    ]));
    // The unrecognised word is counted, never echoed, in the warning and in the prompt lines.
    expect(data.warnings).toEqual([`Requirement of ${REQUIRES_REF}: 1 word(s) not recognised by this platform and ignored`]);

    expect(setRequirementLines).toHaveBeenCalledWith(REQUIRES_REF, [
      '- code-execution: met by system/programming (added by the platform for this skill)',
      '- filesystem: met by system/file-management (added by the platform for this skill)',
      '- 1 word(s) not recognised by this platform and ignored',
    ]);
    expect(onSkillsChanged).toHaveBeenCalledTimes(1);
  });

  it('stores the marker in the same request when every word resolved (a clean resolution)', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx } = makeCtx(assigned, broker);

    await addSkills.execute({ skillIds: [CLEAN_REF] }, ctx);

    expect(broker.sent).toHaveLength(2);
    expect(broker.sent[1]).toMatchObject({
      skillIds: ['file-management'],
      source: 'dependency',
      resolvedFor: hashRequirementWords(['filesystem', 'messaging']),
      requiredBy: [{ skillId: CLEAN_ID, requirement: 'filesystem' }],
    });
  });

  it('does not add a provider again once the requirements were resolved for these words (sticky removal), but tells the agent', async () => {
    mockedMarkers.mockResolvedValue(new Map([[CLEAN_ID, hashRequirementWords(['filesystem', 'messaging'])]]));
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    await addSkills.execute({ skillIds: [CLEAN_REF] }, ctx);

    expect(broker.sent).toHaveLength(1); // only the external skill's own assignment
    expect(setRequirementLines).toHaveBeenCalledWith(CLEAN_REF, [
      '- filesystem: unmet, its provider was removed after the requirement was first resolved, so it is not added again',
      '- messaging: met by base',
    ]);
  });

  it('D12: allowed-tools: Bash does not assign programming, even with a database and the skill list available', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    const result = await addSkills.execute({ skillIds: [SHELL_REF] }, ctx);

    expect(result.success).toBe(true);
    expect(broker.sent).toHaveLength(1);
    expect(broker.sent[0]?.['skillIds']).toEqual([SHELL_ID]);
    expect(assigned.has('programming')).toBe(false);
    expect((result.data as Record<string, unknown>)['autoResolved']).toBeUndefined();
    expect(setRequirementLines).not.toHaveBeenCalled();
  });

  it('does not resolve requirements when includeDependencies is false', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF], includeDependencies: false }, ctx);

    expect(result.success).toBe(true);
    expect(broker.sent).toHaveLength(1);
    expect(setRequirementLines).not.toHaveBeenCalled();
    expect((result.data as Record<string, unknown>)['autoResolved']).toBeUndefined();
  });

  it('still adds the skill and reports the requirement as unmet when the broker refuses the providers (D6)', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned, { failRequirementAdds: true });
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(result.success).toBe(true);
    const data = result.data as { added: string[]; warnings: string[]; autoResolved?: unknown };
    expect(data.added).toContain(REQUIRES_REF);
    expect(data.autoResolved).toBeUndefined();
    expect(data.warnings.some((warning) => warning.includes('code-execution: unmet'))).toBe(true);
    expect(setRequirementLines).toHaveBeenCalledWith(REQUIRES_REF, expect.arrayContaining([
      expect.stringContaining('- code-execution: unmet'),
    ]));
  });

  it('does not resolve requirements for an external skill the broker refused to assign', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned, { refuseExternalAssign: true });
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(result.success).toBe(true);
    expect(broker.sent).toHaveLength(1); // the refused assignment; no dependency request for a skill that is not on the agent
    expect(assigned.size).toBe(0);
    expect(setRequirementLines).not.toHaveBeenCalled();
    const data = result.data as { autoResolved?: unknown; warnings?: string[] };
    expect(data.autoResolved).toBeUndefined();
    expect((data.warnings ?? []).some((warning) => warning.startsWith('Requirement of'))).toBe(false);
  });

  it('still resolves requirements for an external skill that was already assigned when its re-assignment is refused', async () => {
    const assigned = new Set<string>([REQUIRES_ID]);
    const broker = makeBroker(assigned, { refuseExternalAssign: true });
    const { ctx, setRequirementLines } = makeCtx(assigned, broker);

    await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(broker.sent.some((payload) => payload['source'] === 'dependency')).toBe(true);
    expect(setRequirementLines).toHaveBeenCalledWith(REQUIRES_REF, expect.any(Array));
  });

  it('skips requirement resolution quietly when the context has no skill list', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx } = makeCtx(assigned, broker, { skillOps: undefined });

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(result.success).toBe(true);
    expect(broker.sent).toHaveLength(1);
  });

  it('answers with a normal add when the runtime cannot reload after the providers are added', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { ctx } = makeCtx(assigned, broker, { onSkillsChanged: undefined });

    const result = await addSkills.execute({ skillIds: [REQUIRES_REF] }, ctx);

    expect(result.success).toBe(true);
    expect((result.data as { added: string[] }).added).toEqual(expect.arrayContaining(['system/programming']));
  });
});
