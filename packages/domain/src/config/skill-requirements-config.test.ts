import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { BrokerReplyTimeoutSecondsSchema, SkillIndexConfigSchema, SkillReadConfigSchema, SkillRequirementsConfigSchema } from './schema.js';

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

describe('agentRuntime.brokerReplyTimeoutSeconds', () => {
  it('is set to the schema default in config/default.yaml', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const yaml = parse(readFileSync(resolve(here, '../../../../config/default.yaml'), 'utf8')) as {
      agentRuntime: { brokerReplyTimeoutSeconds: unknown };
    };
    expect(yaml.agentRuntime.brokerReplyTimeoutSeconds).toBe(BrokerReplyTimeoutSecondsSchema.parse(undefined));
  });

  it('has a ceiling of 60 seconds and a floor of 1', () => {
    expect(BrokerReplyTimeoutSecondsSchema.safeParse(60).success).toBe(true);
    expect(BrokerReplyTimeoutSecondsSchema.safeParse(61).success).toBe(false);
    expect(BrokerReplyTimeoutSecondsSchema.safeParse(0).success).toBe(false);
  });
});
