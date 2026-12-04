// Skill requirements at agent start (plan 001). A real workspace with an installed SKILL.md, the real broker
// wire format (validated against the protocol schema) and an in-memory broker, so what the agent sends at start
// is checked against what the broker accepts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_MESSAGE_TYPES, MESSAGE_PAYLOAD_SCHEMAS, SkillRequirementsConfigSchema } from '@herobids/domain';
import type { Database } from '@herobids/db';
import { applySkillRequirementsAtStart, type StartupCapabilityDescriptor } from './external-skill-startup.js';
import { hashRequirementWords } from './skill-requirements.js';

const readMarkers = vi.fn();
vi.mock('@herobids/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@herobids/db')>()),
  getRequirementsResolvedFor: (...args: unknown[]) => readMarkers(...args),
}));

const REF = 'openaidom/skills/job-search';
const SKILL_ID = 'ext-job-search';
const config = SkillRequirementsConfigSchema.parse({});
const SKILL_MD = '---\nname: job-search\ndescription: finds jobs\nmetadata:\n  requires: task-continuity, filesystem, messaging\n---\n# Body\n';

interface Capability extends StartupCapabilityDescriptor {
  resolvedSkills: Array<{ id: string }>;
}

let workspaceRoot: string;

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'hb-req-start-'));
  const dir = join(workspaceRoot, '.agents', 'skills', 'job-search');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), SKILL_MD, 'utf-8');
  readMarkers.mockReset();
  readMarkers.mockResolvedValue(new Map([[SKILL_ID, null]]));
});

afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

/** An in-memory broker: validates each request against the protocol schema, then applies it. */
function makeBroker(assigned: Set<string>, options: { failWith?: string; unreachable?: boolean } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const replies = new Map<string, string>();
  const markers = new Map<string, string>();
  return {
    sent,
    markers,
    channel: {
      publishToInbound: vi.fn(async (type: string, payload: Record<string, unknown>) => {
        expect(type).toBe(AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS);
        const parsed = MESSAGE_PAYLOAD_SCHEMAS[type]!.safeParse(payload);
        expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
        sent.push(payload);
        if (options.unreachable) return;
        const skillIds = payload['skillIds'] as string[];
        const added = skillIds.filter((id) => !assigned.has(id));
        const reply = options.failWith
          ? { status: 'error', action: 'add', skillIds: [], warnings: [], error: options.failWith, errorCode: 'validation_error' }
          : { status: 'ok', action: 'add', skillIds: added, warnings: [] };
        if (!options.failWith) {
          for (const id of skillIds) assigned.add(id);
          const marker = payload['resolvedFor'];
          const by = (payload['requiredBy'] as Array<{ skillId: string }> | undefined)?.[0];
          if (typeof marker === 'string' && by) markers.set(by.skillId, marker);
        }
        replies.set(`agent:skills:reply:${String(payload['requestMessageId'])}`, JSON.stringify(reply));
      }),
      blpop: vi.fn(async (key: string): Promise<[string, string] | null> => {
        const reply = replies.get(key);
        return reply ? [key, reply] : null;
      }),
    },
  };
}

function startInput(overrides: Partial<Parameters<typeof applySkillRequirementsAtStart<Capability>>[0]> & { assigned: Set<string>; broker: ReturnType<typeof makeBroker> }) {
  const applied: Capability[] = [];
  const lines = new Map<string, string[]>();
  const getCapabilityDescriptor = vi.fn(async (): Promise<Capability> => ({
    resolvedSkills: [...overrides.assigned].map((id) => ({ id })),
    readinessByFamily: {},
  }));
  const input = {
    agentId: 'agent-1',
    config,
    workspaceRoot,
    skills: [{ skillId: SKILL_ID, ref: REF }],
    db: {} as Database,
    channel: overrides.broker.channel,
    getCapabilityDescriptor,
    applyCapabilityDescriptor: (descriptor: Capability) => { applied.push(descriptor); },
    setRequirementLines: (ref: string, value: string[]) => { lines.set(ref, value); },
    ...overrides,
  };
  return { input, applied, lines, getCapabilityDescriptor };
}

describe('applySkillRequirementsAtStart', () => {
  it('D1: adds long-running-task and its file tools before the first tick, labelled dependency, and swaps in the new descriptor', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned);
    const { input, applied, lines } = startInput({ assigned, broker });

    const report = await applySkillRequirementsAtStart(input);

    expect(broker.sent).toHaveLength(1);
    expect(broker.sent[0]).toMatchObject({
      action: 'add',
      source: 'dependency',
      skillIds: ['file-management', 'long-running-task'],
      resolvedFor: hashRequirementWords(['task-continuity', 'filesystem', 'messaging']),
    });
    expect(report?.addedSkillIds.sort()).toEqual(['file-management', 'long-running-task']);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.resolvedSkills.map((skill) => skill.id)).toEqual(expect.arrayContaining(['long-running-task', 'file-management']));
    expect(lines.get(REF)).toEqual([
      '- filesystem: met by system/file-management (added by the platform for this skill)',
      '- messaging: met by base',
      '- task-continuity: met by system/long-running-task (added by the platform for this skill)',
    ]);
    expect(broker.markers.get(SKILL_ID)).toBe(hashRequirementWords(['task-continuity', 'filesystem', 'messaging']));
  });

  it('D2: a second start with the stored marker sends nothing and does not swap the descriptor', async () => {
    const assigned = new Set([SKILL_ID, 'long-running-task', 'file-management']);
    readMarkers.mockResolvedValue(new Map([[SKILL_ID, hashRequirementWords(['task-continuity', 'filesystem', 'messaging'])]]));
    const broker = makeBroker(assigned);
    const { input, applied, lines } = startInput({ assigned, broker });

    await applySkillRequirementsAtStart(input);

    expect(broker.sent).toEqual([]);
    expect(applied).toEqual([]);
    expect(lines.get(REF)).toHaveLength(3);
  });

  it('D7: an unreachable broker times out, the agent keeps going, and the skill is unmet until the next start', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned, { unreachable: true });
    const { input, applied, lines } = startInput({ assigned, broker, config: { ...config, brokerTimeoutSeconds: 1 } });

    const report = await applySkillRequirementsAtStart(input);

    expect(broker.channel.blpop).toHaveBeenCalledWith(expect.stringMatching(/^agent:skills:reply:/), 1);
    expect(report?.addedSkillIds).toEqual([]);
    expect(applied).toEqual([]);
    expect(lines.get(REF)?.some((line) => line.startsWith('- task-continuity: unmet'))).toBe(true);
  });

  it('D6: a broker refusal is reported as unmet and stores no marker', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned, { failWith: 'Some selected skills are not selectable for this user' });
    const { input, lines } = startInput({ assigned, broker });

    await applySkillRequirementsAtStart(input);

    expect(broker.markers.size).toBe(0);
    expect(lines.get(REF)?.some((line) => line.startsWith('- task-continuity: unmet'))).toBe(true);
    expect(lines.get(REF)).toContain('- messaging: met by base');
  });

  it('never throws when the database cannot be read', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned);
    const { input, lines } = startInput({ assigned, broker, getCapabilityDescriptor: async () => { throw new Error('db down'); } });

    await expect(applySkillRequirementsAtStart(input)).resolves.toBeDefined();
    expect(broker.sent).toEqual([]);
    expect(lines.size).toBe(0);
  });

  it('does nothing for an agent with no external skills', async () => {
    const assigned = new Set<string>();
    const broker = makeBroker(assigned);
    const { input, getCapabilityDescriptor } = startInput({ assigned, broker, skills: [] });

    await expect(applySkillRequirementsAtStart(input)).resolves.toBeUndefined();
    expect(getCapabilityDescriptor).not.toHaveBeenCalled();
  });

  it('skips a skill that is not installed in the workspace', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned);
    const { input, lines } = startInput({ assigned, broker, skills: [{ skillId: SKILL_ID, ref: 'acme/skills/missing' }] });

    await applySkillRequirementsAtStart(input);

    expect(broker.sent).toEqual([]);
    expect(lines.size).toBe(0);
  });
  it('sends heartbeats while it waits on the broker, and stops once it is done', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned, { unreachable: true });
    // The reply never comes: the broker wait lasts 120 ms, several heartbeat intervals.
    broker.channel.blpop.mockImplementation(() => new Promise<null>((resolve) => setTimeout(() => resolve(null), 120)));
    const beat = vi.fn(async () => undefined);
    const { input } = startInput({ assigned, broker, heartbeat: { beat, intervalMs: 20 } });

    await applySkillRequirementsAtStart(input);
    const beatsWhileWaiting = beat.mock.calls.length;
    expect(beatsWhileWaiting).toBeGreaterThanOrEqual(3);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(beat).toHaveBeenCalledTimes(beatsWhileWaiting);
  });

  it('survives a failing heartbeat', async () => {
    const assigned = new Set([SKILL_ID]);
    const broker = makeBroker(assigned, { unreachable: true });
    broker.channel.blpop.mockImplementation(() => new Promise<null>((resolve) => setTimeout(() => resolve(null), 60)));
    const beat = vi.fn(async () => { throw new Error('redis down'); });
    const { input } = startInput({ assigned, broker, heartbeat: { beat, intervalMs: 10 } });

    await expect(applySkillRequirementsAtStart(input)).resolves.toBeDefined();
    expect(beat).toHaveBeenCalled();
  });
});
