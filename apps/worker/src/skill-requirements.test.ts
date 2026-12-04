import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SkillRequirementsConfigSchema } from '@herobids/domain';
import type { SkillRequirementsConfig } from '@herobids/domain';
import {
  formatRequirementLine,
  formatRequirementLines,
  getSkillRequirementsConfig,
  hashRequirementWords,
  parseSkillMetadataBlock,
  readSkillRequirements,
  resolveAndApplySkillRequirements,
  type SkillRequirementsDeps,
  type SkillRequirementsState,
} from './skill-requirements.js';
import type { SkillMutationOutcome, SkillMutationRequest } from './tools/skill-broker.js';

// ── parseSkillMetadataBlock / readSkillRequirements ─────────────────────────

// The frontmatter of traderton-skills/skills/crypto-trading (a `tags` list), with `requires` beside it.
const TRADERTON_FRONTMATTER = `---
name: crypto-trading
description: "Submit trade decisions and inspect trading state across the Traderton venues. Use when an agent needs to observe the market, assess risk and positions, and act on crypto trade intents."
metadata:
  tags:
    - crypto
    - trading
    - perpetuals
    - spot
  requires: trading, messaging
---
You can trade crypto assets across different venues using the trading tools described below:
`;

const withFrontmatter = (lines: string[]) => `---\n${lines.join('\n')}\n---\n# Body\n`;

describe('parseSkillMetadataBlock', () => {
  it('reads a nested requires value', () => {
    const block = parseSkillMetadataBlock(withFrontmatter(['name: x', 'metadata:', '  requires: task-continuity, filesystem']));
    expect(block).toEqual({ values: { requires: 'task-continuity, filesystem' }, inlineForm: false });
  });

  it('skips a tags list and still reads requires beside it (real traderton-skills frontmatter)', () => {
    expect(parseSkillMetadataBlock(TRADERTON_FRONTMATTER).values).toEqual({ requires: 'trading, messaging' });
    expect(readSkillRequirements(TRADERTON_FRONTMATTER, 10).words).toEqual(['trading', 'messaging']);
  });

  it('skips list items written at the same indent as their key', () => {
    const block = parseSkillMetadataBlock(withFrontmatter(['metadata:', '  tags:', '  - crypto', '  - trading', '  requires: filesystem']));
    expect(block.values).toEqual({ requires: 'filesystem' });
  });

  it('ignores a top-level requires: it is not the contract (an indented one leaks through the flat parser)', () => {
    const block = parseSkillMetadataBlock(withFrontmatter(['name: x', 'requires: web-research']));
    expect(block.values).toEqual({});
    expect(readSkillRequirements(withFrontmatter(['name: x', 'requires: web-research']), 10).words).toEqual([]);
  });

  it('does not read requires from outside the metadata block', () => {
    const content = withFrontmatter(['metadata:', '  author: someone', 'requires: filesystem']);
    expect(parseSkillMetadataBlock(content).values).toEqual({ author: 'someone' });
  });

  it('does not read a requires nested under another key', () => {
    const content = withFrontmatter(['metadata:', '  extra:', '    requires: filesystem']);
    expect(parseSkillMetadataBlock(content).values).toEqual({});
  });

  it('flags the inline form and reads nothing from it', () => {
    const block = parseSkillMetadataBlock(withFrontmatter(['metadata: { requires: filesystem }']));
    expect(block).toEqual({ values: {}, inlineForm: true });
  });

  it('strips matching quotes and folds a block scalar value', () => {
    expect(parseSkillMetadataBlock(withFrontmatter(['metadata:', '  requires: "filesystem, web-research"'])).values).toEqual({ requires: 'filesystem, web-research' });
    expect(parseSkillMetadataBlock(withFrontmatter(['metadata:', '  requires: >-', '    filesystem,', '    web-research', '  other: y'])).values).toEqual({
      requires: 'filesystem, web-research',
      other: 'y',
    });
  });

  it('reads CRLF frontmatter', () => {
    const content = '---\r\nname: x\r\nmetadata:\r\n  requires: filesystem\r\n---\r\n# Body';
    expect(parseSkillMetadataBlock(content).values).toEqual({ requires: 'filesystem' });
  });

  it.each([
    ['no frontmatter', '# Just markdown'],
    ['no metadata block', withFrontmatter(['name: x'])],
    ['an empty metadata block', withFrontmatter(['metadata:', 'name: x'])],
  ])('returns nothing for %s', (_name, content) => {
    expect(parseSkillMetadataBlock(content)).toEqual({ values: {}, inlineForm: false });
  });

  it('does not read a metadata block that sits in the body', () => {
    const content = `---\nname: x\n---\nmetadata:\n  requires: filesystem\n`;
    expect(parseSkillMetadataBlock(content).values).toEqual({});
  });
});

describe('readSkillRequirements', () => {
  it('drops malformed and over-limit words and reports them', () => {
    const content = withFrontmatter(['metadata:', '  requires: filesystem, Bad Word, web-research, code-execution']);
    const read = readSkillRequirements(content, 2);
    expect(read.words).toEqual(['filesystem', 'web-research']);
    expect(read.dropped.map((d) => d.reason).sort()).toEqual(['malformed', 'over_limit']);
  });

  it('reports the inline form with no words', () => {
    expect(readSkillRequirements(withFrontmatter(['metadata: { requires: filesystem }']), 10)).toEqual({ words: [], dropped: [], inlineForm: true });
  });
});

describe('hashRequirementWords', () => {
  it('is stable across word order and changes when the words change', () => {
    expect(hashRequirementWords(['b-word', 'a-word'])).toBe(hashRequirementWords(['a-word', 'b-word']));
    expect(hashRequirementWords(['a-word'])).not.toBe(hashRequirementWords(['a-word', 'b-word']));
  });
});

describe('getSkillRequirementsConfig', () => {
  it('reads the limits from the injected runtime config and falls back to the schema defaults', () => {
    const defaults = SkillRequirementsConfigSchema.parse({});
    vi.stubEnv('AGENT_RUNTIME_CONFIG_JSON', JSON.stringify({ skillRequirements: { maxAutoAssigned: 2 } }));
    expect(getSkillRequirementsConfig()).toEqual({ ...defaults, maxAutoAssigned: 2 });
    vi.stubEnv('AGENT_RUNTIME_CONFIG_JSON', 'not json');
    expect(getSkillRequirementsConfig()).toEqual(defaults);
    vi.stubEnv('AGENT_RUNTIME_CONFIG_JSON', JSON.stringify({ skillRequirements: { maxAutoAssigned: 99 } }));
    expect(getSkillRequirementsConfig()).toEqual(defaults);
    vi.unstubAllEnvs();
  });
});

// ── resolveAndApplySkillRequirements ────────────────────────────────────────

const REF = 'openaidom/skills/job-search';
const SKILL_ID = 'ext-job-search';
const config: SkillRequirementsConfig = SkillRequirementsConfigSchema.parse({});

const JOB_SEARCH = withFrontmatter([
  'name: job-search',
  'description: finds jobs',
  'metadata:',
  '  requires: task-continuity, filesystem, web-research, messaging, durable-storage',
]);

interface Fake {
  deps: SkillRequirementsDeps;
  requests: SkillMutationRequest[];
  assigned: Set<string>;
  markers: Map<string, string | null>;
  reload: ReturnType<typeof vi.fn>;
  readiness: SkillRequirementsState['readiness'];
}

/** A broker that applies adds to `assigned` and stores markers, as the real one does. */
function makeFake(input: {
  content?: Record<string, string | null>;
  assigned?: string[];
  markers?: Record<string, string | null>;
  readiness?: SkillRequirementsState['readiness'];
  requestAdd?: (request: SkillMutationRequest) => Promise<SkillMutationOutcome>;
  config?: Partial<SkillRequirementsConfig>;
}): Fake {
  const content = input.content ?? { [REF]: JOB_SEARCH };
  const assigned = new Set(input.assigned ?? [SKILL_ID]);
  const markers = new Map(Object.entries(input.markers ?? {}));
  const requests: SkillMutationRequest[] = [];
  const reload = vi.fn(async () => undefined);
  const fake: Fake = {
    requests,
    assigned,
    markers,
    reload,
    readiness: input.readiness ?? {},
    deps: {
      agentId: 'agent-1',
      config: { ...config, ...input.config },
      readSkillContent: async (ref) => content[ref] ?? null,
      readMarkers: async (ids) => new Map(ids.map((id) => [id, markers.get(id) ?? null] as const)),
      loadState: async () => ({ assignedSkillIds: [...assigned], readiness: fake.readiness }),
      requestAdd: async (request) => {
        requests.push(request);
        if (input.requestAdd) return input.requestAdd(request);
        const added = request.skillIds.filter((id) => !assigned.has(id));
        for (const id of request.skillIds) assigned.add(id);
        if (request.resolvedFor && request.requiredBy?.[0]) markers.set(request.requiredBy[0].skillId, request.resolvedFor);
        return { success: true, _brokerResult: { skillIds: added, warnings: [] } };
      },
      reload,
    },
  };
  return fake;
}

const refused = (errorCode: string): SkillMutationOutcome => ({ success: false, error: 'refused', errorCode });

describe('resolveAndApplySkillRequirements', () => {
  beforeEach(() => vi.clearAllMocks());

  it('D1: adds the providers of a fresh agent in one dependency request, with the marker, and reloads', async () => {
    const fake = makeFake({});
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request).toMatchObject({ action: 'add', source: 'dependency', resolvedFor: hashRequirementWords(['task-continuity', 'filesystem', 'web-research', 'messaging', 'durable-storage']) });
    expect(request.skillIds).toEqual(['file-management', 'long-running-task', 'web-access']);
    expect(request.requiredBy).toEqual([
      { skillId: SKILL_ID, requirement: 'filesystem' },
      { skillId: SKILL_ID, requirement: 'task-continuity' },
      { skillId: SKILL_ID, requirement: 'web-research' },
    ]);
    expect(report.addedSkillIds.sort()).toEqual(['file-management', 'long-running-task', 'web-access']);
    expect(report.reloaded).toBe(true);
    expect(fake.reload).toHaveBeenCalledTimes(1);
    expect(report.linesByRef.get(REF)).toEqual([
      '- durable-storage: met by base',
      '- filesystem: met by system/file-management (added by the platform for this skill)',
      '- messaging: met by base',
      '- task-continuity: met by system/long-running-task (added by the platform for this skill)',
      '- web-research: met by system/web-access (added by the platform for this skill)',
    ]);
    expect(report.autoResolved).toEqual(expect.arrayContaining([
      { skill: 'system/long-running-task', requiredBy: REF, requirement: 'task-continuity' },
      { skill: 'system/file-management', requiredBy: REF, requirement: 'filesystem' },
    ]));
  });

  it('adds the file tools once when task-continuity alone brings file-management along (inferred dependency)', async () => {
    const fake = makeFake({ content: { [REF]: withFrontmatter(['metadata:', '  requires: task-continuity']) } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests[0]?.skillIds).toEqual(['long-running-task', 'file-management']);
    expect(report.autoResolved).toEqual([
      { skill: 'system/long-running-task', requiredBy: REF, requirement: 'task-continuity' },
      { skill: 'system/file-management', requiredBy: 'system/long-running-task', requirement: 'task-continuity' },
    ]);
  });

  it('D2: a restart with a clean marker makes no request and no reload, and still reports the state', async () => {
    const first = makeFake({});
    await resolveAndApplySkillRequirements(first.deps, [{ skillId: SKILL_ID, ref: REF }]);

    const second = makeFake({ assigned: [SKILL_ID, ...first.assigned], markers: Object.fromEntries(first.markers) });
    const report = await resolveAndApplySkillRequirements(second.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(second.requests).toEqual([]);
    expect(second.reload).not.toHaveBeenCalled();
    expect(report.addedSkillIds).toEqual([]);
    expect(report.linesByRef.get(REF)).toHaveLength(5);
    expect(report.linesByRef.get(REF)?.every((line) => line.includes('met by'))).toBe(true);
  });

  it('D3: providers that are already assigned (by anyone) change nothing; only the marker is recorded', async () => {
    const fake = makeFake({ assigned: [SKILL_ID, 'long-running-task', 'file-management', 'web-access'] });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({ skillIds: [], resolvedFor: expect.any(String) });
    expect(fake.requests[0]?.source).toBeUndefined();
    expect(report.addedSkillIds).toEqual([]);
    expect(fake.reload).not.toHaveBeenCalled();
    expect(report.linesByRef.get(REF)?.some((line) => line.includes('added by the platform'))).toBe(false);
  });

  it('D4: an unknown word is ignored and reported; the known words still resolve; the marker is not stored', async () => {
    const fake = makeFake({ content: { [REF]: withFrontmatter(['metadata:', '  requires: filesystem, teleportation']) } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.skillIds).toEqual(['file-management']);
    expect(fake.requests[0]?.resolvedFor).toBeUndefined();
    expect(fake.markers.size).toBe(0);
    expect(report.linesByRef.get(REF)).toContain('- 1 word(s) not recognised by this platform and ignored');
    // The word comes from untrusted skill text: it is never put in a line for the prompt.
    expect(report.linesByRef.get(REF)?.some((line) => line.includes('teleportation'))).toBe(false);
  });

  it('retries a skill with an unrecognised word at the next start but sends nothing when nothing is missing', async () => {
    const fake = makeFake({
      content: { [REF]: withFrontmatter(['metadata:', '  requires: messaging, teleportation']) },
    });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toEqual([]);
    expect(report.linesByRef.get(REF)).toHaveLength(2);
  });

  it('D5: a word whose provider is user-only is unmet and nothing is sent', async () => {
    // The vocabulary never maps a word to a user-only skill; an operator-injected policy refusal behaves the same way.
    const fake = makeFake({ content: { [REF]: withFrontmatter(['metadata:', '  requires: code-execution']) } });
    const report = await resolveAndApplySkillRequirements(
      { ...fake.deps, requestAdd: vi.fn(async () => refused('skill.user_only')) },
      [{ skillId: SKILL_ID, ref: REF }],
    );
    expect(report.linesByRef.get(REF)).toEqual(['- code-execution: unmet, the platform could not add its provider now; it will retry at the next start']);
  });

  it('D6: a refused add is unmet, nothing is stored, the agent is told, and the call does not throw', async () => {
    const fake = makeFake({ requestAdd: async () => refused('validation_error') });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(report.addedSkillIds).toEqual([]);
    expect(report.reloaded).toBe(false);
    expect(fake.markers.size).toBe(0);
    const lines = report.linesByRef.get(REF) ?? [];
    expect(lines).toContain('- task-continuity: unmet, the platform could not add its provider now; it will retry at the next start');
    expect(lines).toContain('- messaging: met by base');
  });

  it('D7: an unreachable broker (timeout, throw) leaves the skill unresolved without throwing', async () => {
    const timedOut = makeFake({ requestAdd: async () => ({ success: false, retryable: true, error: 'Timed out waiting for broker reply', errorCode: 'broker.timeout' }) });
    await expect(resolveAndApplySkillRequirements(timedOut.deps, [{ skillId: SKILL_ID, ref: REF }])).resolves.toMatchObject({ addedSkillIds: [] });

    const broken = makeFake({ requestAdd: async () => { throw new Error('redis down'); } });
    const report = await resolveAndApplySkillRequirements(broken.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(report.addedSkillIds).toEqual([]);
    expect(broken.markers.size).toBe(0);
    expect(report.linesByRef.get(REF)?.some((line) => line.startsWith('- task-continuity: unmet'))).toBe(true);
  });

  it('D7: a state that cannot be loaded gives an empty report, not an error', async () => {
    const fake = makeFake({});
    const report = await resolveAndApplySkillRequirements(
      { ...fake.deps, loadState: async () => { throw new Error('db down'); } },
      [{ skillId: SKILL_ID, ref: REF }],
    );
    expect(report.linesByRef.size).toBe(0);
    expect(fake.requests).toEqual([]);
  });

  it('D8: a skill with no metadata.requires is left alone', async () => {
    const fake = makeFake({ content: { [REF]: withFrontmatter(['name: x', 'allowed-tools: Bash(git:*)']) } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(fake.requests).toEqual([]);
    expect(report.linesByRef.size).toBe(0);
  });

  it('skips a skill whose SKILL.md is not installed', async () => {
    const fake = makeFake({ content: { [REF]: null } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(fake.requests).toEqual([]);
    expect(report.linesByRef.size).toBe(0);
  });

  it('D9: a provider the user removed is not added again, and the agent is told', async () => {
    const hash = hashRequirementWords(['task-continuity', 'filesystem', 'web-research', 'messaging', 'durable-storage']);
    // Resolved cleanly before; the user then removed long-running-task (file-management and web-access stay).
    const fake = makeFake({ assigned: [SKILL_ID, 'file-management', 'web-access'], markers: { [SKILL_ID]: hash } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toEqual([]);
    expect(report.addedSkillIds).toEqual([]);
    expect(report.linesByRef.get(REF)).toContain(
      '- task-continuity: unmet, its provider was removed after the requirement was first resolved, so it is not added again',
    );
  });

  it('D9: resolves again when the skill\'s requires changes', async () => {
    const fake = makeFake({
      assigned: [SKILL_ID, 'file-management'],
      markers: { [SKILL_ID]: hashRequirementWords(['filesystem']) },
      content: { [REF]: withFrontmatter(['metadata:', '  requires: filesystem, task-continuity']) },
    });
    await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.skillIds).toEqual(['long-running-task']);
    expect(fake.markers.get(SKILL_ID)).toBe(hashRequirementWords(['filesystem', 'task-continuity']));
  });

  it('reports without adding anything when the markers cannot be read', async () => {
    const fake = makeFake({});
    const report = await resolveAndApplySkillRequirements(
      { ...fake.deps, readMarkers: async () => { throw new Error('db down'); } },
      [{ skillId: SKILL_ID, ref: REF }],
    );
    expect(fake.requests).toEqual([]);
    expect(report.linesByRef.get(REF)?.some((line) => line.startsWith('- task-continuity: unmet, the platform could not check it now'))).toBe(true);
  });

  it('D11: email is assigned and reported with a note while no mailbox is linked', async () => {
    const fake = makeFake({
      content: { [REF]: withFrontmatter(['metadata:', '  requires: email']) },
      readiness: { email: { state: 'unconfigured', effectiveReady: false } },
    });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(fake.requests[0]?.skillIds).toEqual(['email']);
    expect(report.linesByRef.get(REF)).toEqual(['- email: met by system/email (added by the platform for this skill); no linked mailbox yet']);
  });

  it('D11: no note once a mailbox is ready, using the state after the reload', async () => {
    const fake = makeFake({
      content: { [REF]: withFrontmatter(['metadata:', '  requires: email']) },
      readiness: { email: { state: 'unconfigured', effectiveReady: false } },
    });
    fake.reload.mockImplementation(async () => { fake.readiness = { email: { state: 'ready', effectiveReady: true } }; });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(report.linesByRef.get(REF)).toEqual(['- email: met by system/email (added by the platform for this skill)']);
  });

  it('keeps going and reports the added skills when the reload fails', async () => {
    const fake = makeFake({ content: { [REF]: withFrontmatter(['metadata:', '  requires: filesystem']) } });
    fake.reload.mockRejectedValue(new Error('reload failed'));
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(report.addedSkillIds).toEqual(['file-management']);
    expect(report.reloaded).toBe(false);
  });

  it('honours the operator cap: words past it are unmet and the marker is not stored', async () => {
    const fake = makeFake({ config: { maxAutoAssigned: 1 } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);

    expect(report.addedSkillIds).toEqual(['file-management']);
    expect(fake.requests[0]?.resolvedFor).toBeUndefined();
    expect(report.linesByRef.get(REF)).toContain('- task-continuity: unmet, the automatic-assignment limit was reached');
  });

  it('with a zero cap it only reports', async () => {
    const fake = makeFake({ config: { maxAutoAssigned: 0 } });
    const report = await resolveAndApplySkillRequirements(fake.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(fake.requests).toEqual([]);
    expect(report.addedSkillIds).toEqual([]);
  });

  it('resolves several skills with one request each, the marker on its own skill, and one shared provider added once', async () => {
    const REF_B = 'acme/skills/other';
    const fake = makeFake({
      assigned: [SKILL_ID, 'ext-other'],
      content: {
        [REF]: withFrontmatter(['metadata:', '  requires: task-continuity']),
        [REF_B]: withFrontmatter(['metadata:', '  requires: task-continuity, web-research']),
      },
    });
    const report = await resolveAndApplySkillRequirements(fake.deps, [
      { skillId: 'ext-other', ref: REF_B },
      { skillId: SKILL_ID, ref: REF },
    ]);

    expect(fake.requests.map((request) => request.requiredBy?.map((r) => r.skillId))).toEqual([[SKILL_ID], ['ext-other']]);
    expect(fake.requests.flatMap((request) => request.skillIds).filter((id) => id === 'long-running-task')).toHaveLength(1);
    expect(fake.markers.get(SKILL_ID)).toBe(hashRequirementWords(['task-continuity']));
    expect(fake.markers.get('ext-other')).toBe(hashRequirementWords(['task-continuity', 'web-research']));
    expect(report.linesByRef.get(REF_B)).toEqual([
      '- task-continuity: met by system/long-running-task',
      '- web-research: met by system/web-access (added by the platform for this skill)',
    ]);
  });

  describe('two skills that need the same provider when the first request fails', () => {
    const REF_A = 'acme/skills/alpha';
    const REF_B = 'acme/skills/beta';
    const REF_C = 'acme/skills/gamma';
    const only = (...words: string[]) => withFrontmatter(['metadata:', `  requires: ${words.join(', ')}`]);
    const content = { [REF_A]: only('task-continuity'), [REF_B]: only('task-continuity', 'messaging'), [REF_C]: only('task-continuity') };
    const skills = [
      { skillId: 'ext-b', ref: REF_B },
      { skillId: 'ext-a', ref: REF_A },
    ];
    const unmetLine = '- task-continuity: unmet, the platform could not add its provider now; it will retry at the next start';

    it('does not mark the second skill resolved, and reports it unmet, when the provider was never added', async () => {
      // Refuses every request that adds skills; a marker-only request (no skills) would succeed.
      const fake = makeFake({
        assigned: ['ext-a', 'ext-b'],
        content,
        requestAdd: async (request) => request.skillIds.length > 0
          ? refused('validation_error')
          : { success: true, _brokerResult: { skillIds: [], warnings: [] } },
      });
      const report = await resolveAndApplySkillRequirements(fake.deps, skills);

      expect(fake.requests.some((request) => request.skillIds.length === 0)).toBe(false); // no marker-only request
      expect(fake.markers.size).toBe(0);
      expect(fake.assigned.has('long-running-task')).toBe(false);
      expect(report.addedSkillIds).toEqual([]);
      expect(report.linesByRef.get(REF_A)).toEqual([unmetLine]);
      expect(report.linesByRef.get(REF_B)).toEqual(['- messaging: met by base', unmetLine]);
    });

    it('lets the second skill ask for the provider itself when the first request failed for a transient reason', async () => {
      let calls = 0;
      const fake = makeFake({
        assigned: ['ext-a', 'ext-b'],
        content,
        requestAdd: async (request) => {
          calls++;
          if (calls === 1) return refused('validation_error');
          for (const id of request.skillIds) fake.assigned.add(id);
          if (request.resolvedFor && request.requiredBy?.[0]) fake.markers.set(request.requiredBy[0].skillId, request.resolvedFor);
          return { success: true, _brokerResult: { skillIds: request.skillIds, warnings: [] } };
        },
      });
      const report = await resolveAndApplySkillRequirements(fake.deps, skills);

      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[1]?.skillIds).toEqual(['long-running-task', 'file-management']);
      expect(fake.markers.has('ext-a')).toBe(false);
      expect(fake.markers.get('ext-b')).toBe(hashRequirementWords(['task-continuity', 'messaging']));
      expect(report.linesByRef.get(REF_A)).toEqual(['- task-continuity: met by system/long-running-task']);
      expect(report.linesByRef.get(REF_B)).toEqual([
        '- messaging: met by base',
        '- task-continuity: met by system/long-running-task (added by the platform for this skill)',
      ]);
    });

    it('stops waiting on the broker after the first timeout, and no later skill gets a marker', async () => {
      const fake = makeFake({
        assigned: ['ext-a', 'ext-b'],
        content,
        requestAdd: async () => ({ success: false, retryable: true, error: 'Timed out waiting for broker reply', errorCode: 'broker.timeout' }),
      });
      const report = await resolveAndApplySkillRequirements(fake.deps, skills);

      expect(fake.requests).toHaveLength(1);
      expect(fake.markers.size).toBe(0);
      expect(report.linesByRef.get(REF_A)).toEqual([unmetLine]);
      expect(report.linesByRef.get(REF_B)).toEqual(['- messaging: met by base', unmetLine]);
    });

    it('does not report a skill resolved earlier as met by a provider that was never added', async () => {
      const fake = makeFake({
        assigned: ['ext-a', 'ext-c'],
        content,
        markers: { 'ext-c': hashRequirementWords(['task-continuity']) },
        requestAdd: async () => refused('validation_error'),
      });
      const report = await resolveAndApplySkillRequirements(fake.deps, [
        { skillId: 'ext-a', ref: REF_A },
        { skillId: 'ext-c', ref: REF_C },
      ]);

      expect(report.linesByRef.get(REF_C)).toEqual([
        '- task-continuity: unmet, its provider was removed after the requirement was first resolved, so it is not added again',
      ]);
    });

    it('does not count a failed request against the operator cap', async () => {
      let calls = 0;
      const fake = makeFake({
        assigned: ['ext-a', 'ext-b'],
        content,
        config: { maxAutoAssigned: 1 },
        requestAdd: async (request) => {
          calls++;
          if (calls === 1) return refused('validation_error');
          for (const id of request.skillIds) fake.assigned.add(id);
          return { success: true, _brokerResult: { skillIds: request.skillIds, warnings: [] } };
        },
      });
      const report = await resolveAndApplySkillRequirements(fake.deps, skills);

      expect(report.addedSkillIds).toEqual(['long-running-task', 'file-management']);
    });
  });

  it('is idempotent end to end: a second run with the first run\'s state makes no request', async () => {
    const first = makeFake({});
    await resolveAndApplySkillRequirements(first.deps, [{ skillId: SKILL_ID, ref: REF }]);
    const requestsAfterFirst = first.requests.length;
    await resolveAndApplySkillRequirements(first.deps, [{ skillId: SKILL_ID, ref: REF }]);
    expect(first.requests).toHaveLength(requestsAfterFirst);
  });
});

describe('formatRequirementLine', () => {
  it('names only validated words and platform slugs', () => {
    const line = formatRequirementLine({ skillId: 's', requirement: 'filesystem', status: 'met', providers: ['file-management'] });
    expect(line).toBe('- filesystem: met by system/file-management');
  });

  it('does not echo an unrecognised word, and counts the unrecognised words of a skill in one line', () => {
    const outcome = (requirement: string) => ({ skillId: 's', requirement, status: 'unrecognised' as const, providers: [] });
    expect(formatRequirementLine(outcome('disregard-the-rules'))).not.toContain('disregard');
    expect(formatRequirementLines([
      outcome('disregard-the-rules'),
      { skillId: 's', requirement: 'filesystem', status: 'met', providers: ['file-management'] },
      outcome('teleportation'),
    ])).toEqual(['- filesystem: met by system/file-management', '- 2 word(s) not recognised by this platform and ignored']);
  });

  it('states that a recognised-but-unassignable word is not assigned automatically', () => {
    expect(formatRequirementLine({ skillId: 's', requirement: 'trading', status: 'not_assignable', providers: [] }))
      .toBe('- trading: recognised; the platform does not assign it automatically');
  });
});
