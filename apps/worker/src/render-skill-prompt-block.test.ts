// Phase 4 T7 — progressive-disclosure rendering of a skill's prompt block.
import { describe, it, expect } from 'vitest';
import type { SkillDefinition } from '@herobids/domain';
import { renderSkillPromptBlock, type ExternalSkillSessionState } from './runtime-composition.js';

function skill(partial: Partial<SkillDefinition>): SkillDefinition {
  return {
    id: 'x',
    name: 'X',
    description: 'desc',
    instructions: 'FULL INSTRUCTIONS',
    requiredTools: [],
    capabilityFamilies: [],
    bindingRequirements: {},
    contextRequirements: [],
    requiredContextBlocks: [],
    promptRendererHints: [],
    requiredGuardrails: [],
    suggestedTickIntervalMs: 900_000,
    visibility: 'public',
    ...partial,
  };
}

function emptySession(): ExternalSkillSessionState {
  return { availability: new Map(), loadedBodies: new Map(), toolReport: new Map(), requirementLines: new Map() };
}

describe('renderSkillPromptBlock', () => {
  it('renders a system skill with its full instructions, unchanged', () => {
    const block = renderSkillPromptBlock(skill({ name: 'Programming', instructions: 'FULL INSTRUCTIONS' }), emptySession());
    expect(block).toBe('## Skill: Programming\n\nFULL INSTRUCTIONS');
  });

  it('lists an unloaded external skill by name + description + read_skill hint, NOT its body', () => {
    const ref = 'traderton/skills/crypto-trading';
    const block = renderSkillPromptBlock(
      skill({ name: 'Crypto Trading', description: 'trade crypto', instructions: '', sourceRef: ref }),
      emptySession(),
    );
    expect(block).toContain('## Skill: Crypto Trading');
    expect(block).toContain('trade crypto');
    expect(block).toContain('read_skill');
    expect(block).toContain(ref);
    expect(block).not.toContain('FULL INSTRUCTIONS');
  });

  it('injects the loaded body for an external skill once loaded this session', () => {
    const ref = 'traderton/skills/crypto-trading';
    const session = emptySession();
    session.loadedBodies.set(ref, 'LOADED BODY TEXT');
    const block = renderSkillPromptBlock(
      skill({ name: 'Crypto Trading', description: 'trade crypto', instructions: '', sourceRef: ref }),
      session,
    );
    expect(block).toContain('LOADED BODY TEXT');
    expect(block).not.toContain('read_skill');
  });

  it('marks an external skill temporarily unavailable when this session install failed', () => {
    const ref = 'traderton/skills/crypto-trading';
    const session = emptySession();
    session.availability.set(ref, { available: false, name: 'Crypto Trading', description: 'trade crypto', unavailableReason: 'github down' });
    const block = renderSkillPromptBlock(
      skill({ name: 'Crypto Trading', description: 'trade crypto', instructions: '', sourceRef: ref }),
      session,
    );
    expect(block).toContain('temporarily unavailable');
  });
  describe('requirement lines (plan 001)', () => {
    const ref = 'openaidom/skills/job-search';
    const externalSkill = () => skill({ name: 'Job Search', description: 'finds jobs', instructions: '', sourceRef: ref });
    const lines = ['- task-continuity: met by system/long-running-task (added by the platform for this skill)', '- 1 word(s) not recognised by this platform and ignored'];
    const heading = 'What this skill needs from the platform:';

    it('puts the lines after the description and before the read_skill hint in the index form', () => {
      const session = emptySession();
      session.requirementLines.set(ref, lines);
      expect(renderSkillPromptBlock(externalSkill(), session)).toBe(
        `## Skill: Job Search\n\nfinds jobs\n\n${heading}\n${lines.join('\n')}\n\nUse \`read_skill\` with ref "${ref}" to load this skill's full instructions.`,
      );
    });

    it('puts the lines between the description and the body in the loaded form', () => {
      const session = emptySession();
      session.requirementLines.set(ref, lines);
      session.loadedBodies.set(ref, 'LOADED BODY TEXT');
      expect(renderSkillPromptBlock(externalSkill(), session)).toBe(
        `## Skill: Job Search\n\nfinds jobs\n\n${heading}\n${lines.join('\n')}\n\nLOADED BODY TEXT`,
      );
    });

    it('omits the heading when the skill has no requirement lines', () => {
      expect(renderSkillPromptBlock(externalSkill(), emptySession())).not.toContain(heading);
    });

    it('omits the lines for an unavailable skill', () => {
      const session = emptySession();
      session.requirementLines.set(ref, lines);
      session.availability.set(ref, { available: false, name: 'Job Search', description: 'finds jobs', unavailableReason: 'github down' });
      const block = renderSkillPromptBlock(externalSkill(), session);
      expect(block).toContain('temporarily unavailable');
      expect(block).not.toContain(heading);
      expect(block).not.toContain('task-continuity');
    });
  });
});
