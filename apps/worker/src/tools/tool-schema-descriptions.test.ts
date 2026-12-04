import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { describe, expect, it } from 'vitest';
import { createToolRegistry } from './index.js';
import { convertZodToJsonSchema, finalizeJsonSchema } from './registry.js';

/**
 * Bug report 2026/12/04/001: `zod-to-json-schema` (target "openAi") dropped a `.describe()` written after `.optional()`, and
 * wrote a description written before it twice. The model gets only name, description and the schema JSON, so a parameter
 * description that is not in the emitted schema is invisible to it. These tests read the schema the model receives.
 */

type Json = Record<string, unknown>;

/** The description Zod reports for a field: the outermost wrapper that has one (`.describe()` returns a new outer schema). */
function unwrapOnce(schema: z.ZodTypeAny): z.ZodTypeAny | undefined {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return schema.unwrap();
  if (schema instanceof z.ZodDefault) return schema.removeDefault();
  if (schema instanceof z.ZodEffects) return schema.innerType();
  return undefined;
}

function sourceDescription(schema: z.ZodTypeAny): string | undefined {
  for (let current: z.ZodTypeAny | undefined = schema; current; current = unwrapOnce(current)) {
    if (current.description) return current.description;
  }
  return undefined;
}

function withoutWrappers(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (let next = unwrapOnce(current); next; next = unwrapOnce(current)) current = next;
  return current;
}

/** The description keys on a property node and on its `anyOf` members, not on nested properties or items. */
function descriptionsOf(node: Json): string[] {
  const own = typeof node['description'] === 'string' ? [node['description']] : [];
  const members = Array.isArray(node['anyOf']) ? (node['anyOf'] as Json[]) : [];
  return [...own, ...members.flatMap(descriptionsOf)];
}

/** Finds the object or array schema inside a property node (a nullable one is an `anyOf` of that and `null`). */
function findShape(node: Json, key: 'properties' | 'items'): Json | undefined {
  if (key === 'properties' && node['properties']) return node;
  if (key === 'items' && node['items']) return node['items'] as Json;
  const members = Array.isArray(node['anyOf']) ? (node['anyOf'] as Json[]) : [];
  for (const member of members) {
    const found = findShape(member, key);
    if (found) return found;
  }
  return undefined;
}

interface DescribedParameter {
  path: string;
  text: string;
  /** How often the text occurs on the property node and its `anyOf` members; absent properties count 0. */
  emittedCopies: number;
}

function collect(zodObject: z.ZodObject<z.ZodRawShape>, emitted: Json, prefix: string): DescribedParameter[] {
  const properties = (emitted['properties'] ?? {}) as Record<string, Json>;
  const found: DescribedParameter[] = [];
  for (const [name, field] of Object.entries(zodObject.shape)) {
    const node = properties[name];
    if (!node) continue; // not part of the schema the model receives (platform-injected fields)
    const text = sourceDescription(field);
    const path = `${prefix}${name}`;
    if (text) found.push({ path, text, emittedCopies: descriptionsOf(node).filter((d) => d === text).length });

    const inner = withoutWrappers(field);
    if (inner instanceof z.ZodObject) {
      const nested = findShape(node, 'properties');
      if (nested) found.push(...collect(inner, nested, `${path}.`));
    } else if (inner instanceof z.ZodArray && withoutWrappers(inner.element) instanceof z.ZodObject) {
      const items = findShape(node, 'items');
      const element = withoutWrappers(inner.element) as z.ZodObject<z.ZodRawShape>;
      if (items) found.push(...collect(element, items, `${path}[].`));
    }
  }
  return found;
}

function describedParameters(): DescribedParameter[] {
  const found: DescribedParameter[] = [];
  for (const tool of createToolRegistry().list()) {
    const root = withoutWrappers(tool.parametersSchema);
    if (root instanceof z.ZodObject) found.push(...collect(root, tool.parameters, `${tool.name}.`));
  }
  return found;
}

describe('tool schema descriptions reach the model (bug report 2026/12/04/001)', () => {
  const parameters = describedParameters();

  it('walks the registry and finds the described parameters (guards against a walker that checks nothing)', () => {
    expect(parameters.length).toBeGreaterThan(150);
  });

  it('delivers every parameter description written in the Zod source, in either order with .optional()', () => {
    const missing = parameters.filter((p) => p.emittedCopies === 0).map((p) => p.path);
    expect(missing).toEqual([]);
  });

  it('delivers each parameter description once, not on the property and again on its anyOf member', () => {
    const repeated = parameters.filter((p) => p.emittedCopies > 1).map((p) => `${p.path} x${p.emittedCopies}`);
    expect(repeated).toEqual([]);
  });
});

describe('convertZodToJsonSchema descriptions', () => {
  const schema = z.object({
    a: z.string().optional().describe('A: after optional'),
    b: z.string().describe('B: before optional').optional(),
    c: z.string().min(1).optional().describe('C: after optional, constrained'),
    d: z.string().min(1).describe('D: before optional, constrained').optional(),
    e: z.string().describe('E: required'),
    f: z.array(z.string().min(1)).optional().describe('F: array'),
    g: z.object({ inner: z.number().int().optional().describe('G.inner: nested') }).optional().describe('G: object'),
    h: z.array(z.object({ n: z.string().optional().describe('H.n: in array item') })),
    i: z.string().min(1).default('x').describe('I: default'),
    j: z.string().optional().describe('J: after').describe('J: replaced'),
  });
  const properties = convertZodToJsonSchema(schema)['properties'] as Record<string, Json>;

  it('puts the description on the property for both orderings, once', () => {
    expect(properties['a']).toEqual({ type: ['string', 'null'], description: 'A: after optional' });
    expect(properties['b']).toEqual({ type: ['string', 'null'], description: 'B: before optional' });
    expect(properties['c']).toEqual({
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
      description: 'C: after optional, constrained',
    });
    expect(properties['d']).toEqual({
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
      description: 'D: before optional, constrained',
    });
    expect(properties['e']).toEqual({ type: 'string', description: 'E: required' });
  });

  it('keeps the nested, array, default and re-described cases to one description each', () => {
    const f = properties['f'] as Json;
    expect(descriptionsOf(f)).toEqual(['F: array']);
    const g = findShape(properties['g'] as Json, 'properties') as Json;
    expect(descriptionsOf(properties['g'] as Json)).toEqual(['G: object']);
    expect(descriptionsOf((g['properties'] as Record<string, Json>)['inner'] as Json)).toEqual(['G.inner: nested']);
    const item = findShape(properties['h'] as Json, 'items') as Json;
    expect(descriptionsOf((item['properties'] as Record<string, Json>)['n'] as Json)).toEqual(['H.n: in array item']);
    expect(descriptionsOf(properties['i'] as Json)).toEqual(['I: default']);
    expect(descriptionsOf(properties['j'] as Json)).toEqual(['J: replaced']);
  });
});

/** Everything except `description` keys: what the schema accepts. */
function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Json)
      .filter(([key, entry]) => key !== 'description' || typeof entry !== 'string')
      .map(([key, entry]) => [key, withoutDescriptions(entry)]),
  );
}

describe('moving descriptions does not change what a tool schema accepts', () => {
  it.each(createToolRegistry().list().map((tool) => [tool.name, tool] as const))(
    '%s: the emitted schema equals the plain zod-to-json-schema one, except for description keys',
    (_name, tool) => {
      const plain = finalizeJsonSchema(zodToJsonSchema(tool.parametersSchema, { target: 'openAi', $refStrategy: 'none' }) as Json, tool.parametersSchema);
      expect(withoutDescriptions(convertZodToJsonSchema(tool.parametersSchema))).toEqual(withoutDescriptions(plain));
    },
  );
});
