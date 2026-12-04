import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { SkillIndexConfigSchema, SkillReadConfigSchema, SkillRequirementsConfigSchema } from './schema.js';

describe('agentRuntime.skillRequirements in config/default.yaml', () => {
  it('is set to the schema defaults, so the shipped file documents the effective limits', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const yaml = parse(readFileSync(resolve(here, '../../../../config/default.yaml'), 'utf8')) as {
      agentRuntime: { skillRequirements: unknown };
    };

    expect(yaml.agentRuntime.skillRequirements).toEqual(SkillRequirementsConfigSchema.parse({}));
  });
});

describe('agentRuntime.skillIndex in config/default.yaml', () => {
  it('is set to the schema defaults, so the shipped file documents the effective limit', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const yaml = parse(readFileSync(resolve(here, '../../../../config/default.yaml'), 'utf8')) as {
      agentRuntime: { skillIndex: unknown };
    };
    expect(yaml.agentRuntime.skillIndex).toEqual(SkillIndexConfigSchema.parse({}));
  });
});

describe('agentRuntime.skillRead in config/default.yaml', () => {
  it('is set to the schema defaults, so the shipped file documents the effective limits', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const yaml = parse(readFileSync(resolve(here, '../../../../config/default.yaml'), 'utf8')) as {
      agentRuntime: { skillRead: unknown };
    };
    expect(yaml.agentRuntime.skillRead).toEqual(SkillReadConfigSchema.parse({}));
  });
});
