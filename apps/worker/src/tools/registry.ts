import { z } from 'zod';
import type { AgentTool, ToolDefinition } from '@herobids/domain';
import { ignoreOverride, parseDef, zodToJsonSchema } from 'zod-to-json-schema';
import type { OverrideCallback, PostProcessCallback } from 'zod-to-json-schema';

function normalizeRequiredFields(
  schema: Record<string, unknown>,
  zodSchema: AgentTool['parametersSchema'],
): Record<string, unknown> {
  if (!(zodSchema instanceof z.ZodObject)) {
    return schema;
  }

  const shape = zodSchema.shape as Record<string, z.ZodTypeAny>;
  const normalizedRequired = Object.entries(shape)
    .filter(([, fieldSchema]) => !fieldSchema.isOptional())
    .map(([fieldName]) => fieldName);

  return {
    ...schema,
    required: normalizedRequired,
  };
}

/** Tool registry — maps tool names to implementations. */
export class ToolRegistry {
  private tools = new Map<string, AgentTool>();

  register(tool: AgentTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate tool registration: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  /** Get tools filtered by category predicate */
  filterByCategory(predicate: (category: string) => boolean): AgentTool[] {
    return this.list().filter((tool) => predicate(tool.category));
  }

  /** Get provider-neutral tool definitions for LLM tool calling. */
  getDefinitions(filter?: string[]): ToolDefinition[] {
    const tools = filter
      ? this.list().filter((t) => filter.includes(t.name))
      : this.list();

    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters,
      ...(t.promptGuidance ? { promptGuidance: t.promptGuidance } : {}),
    }));
  }

  /** Get all read-only tool names (categories starting with 'read-') */
  getReadOnlyToolNames(): string[] {
    return this.list()
      .filter((tool) => tool.category.startsWith('read-'))
      .map((tool) => tool.name);
  }
}

/**
 * Recursively convert JSON Schema Draft 4 exclusive min/max boolean flags to
 * Draft 7 numeric form. `zod-to-json-schema` with `target: 'openAi'` emits
 * the Draft 4 pattern `{ minimum: 0, exclusiveMinimum: true }` for
 * `z.number().positive()`. Many providers (e.g. DeepSeek) expect Draft 7 where
 * `exclusiveMinimum` is a number, not a boolean, and reject the boolean form
 * with a 400 error.
 *
 * Draft 4 → Draft 7:
 *   { minimum: N, exclusiveMinimum: true }  →  { exclusiveMinimum: N }
 *   { maximum: N, exclusiveMaximum: true }  →  { exclusiveMaximum: N }
 */
function normalizeDraft4ExclusiveBounds(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(schema)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = normalizeDraft4ExclusiveBounds(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) =>
        item !== null && typeof item === 'object'
          ? normalizeDraft4ExclusiveBounds(item as Record<string, unknown>)
          : item,
      );
    } else {
      result[key] = value;
    }
  }

  // Convert Draft 4 boolean exclusiveMinimum → Draft 7 numeric exclusiveMinimum
  if (result['exclusiveMinimum'] === true && 'minimum' in result) {
    result['exclusiveMinimum'] = result['minimum'];
    delete result['minimum'];
  }

  // Convert Draft 4 boolean exclusiveMaximum → Draft 7 numeric exclusiveMaximum
  if (result['exclusiveMaximum'] === true && 'maximum' in result) {
    result['exclusiveMaximum'] = result['maximum'];
    delete result['maximum'];
  }

  return result;
}

/**
 * The steps that follow `zodToJsonSchema`. Exported so the schema-parity test can run the same steps over the plain
 * converter output.
 */
export function finalizeJsonSchema(
  schema: Record<string, unknown>,
  zodSchema: AgentTool['parametersSchema'],
): Record<string, unknown> {
  // The OpenAI-target JSON schema can over-mark top-level optional properties as
  // required. Normalize the required list from the Zod object shape so plain
  // optionals and effect-wrapped optionals preserve their intended contract.
  const normalized = normalizeRequiredFields(schema, zodSchema);

  // Convert Draft 4 boolean exclusiveMinimum/Maximum → Draft 7 numeric form so
  // providers that reject boolean exclusive bounds (e.g. DeepSeek) accept the schema.
  return normalizeDraft4ExclusiveBounds(normalized);
}

/**
 * With `target: 'openAi'` `zod-to-json-schema` replaces every optional object field by its inner type made nullable, so
 * the description of `z.string().optional().describe('x')` (which sits on the discarded `ZodOptional` wrapper) is lost,
 * while `z.string().describe('x').optional()` keeps it. Both mean the same in Zod. Move the wrapper's description onto
 * the inner type before the field is parsed. Only description text moves; the parsed type does not change.
 */
function describeInnerOfOptional(field: z.ZodTypeAny): z.ZodTypeAny {
  if (!(field instanceof z.ZodOptional)) return field;
  const inner = field.unwrap() as z.ZodTypeAny;
  const description = field.description;
  if (!description || description === inner.description) return field;
  return z.ZodOptional.create(inner.describe(description));
}

/** Patched object definitions, so an object reached twice in one schema is patched once and `seen` still matches. Recursive (`z.lazy`) schemas are not covered by a test: no tool uses one. */
const patchedObjectDefs = new WeakMap<z.ZodTypeDef, z.ZodObjectDef>();

const hoistOptionalDescriptions: OverrideCallback = (def, refs, _seen, forceResolution) => {
  if ((def as { typeName?: unknown }).typeName !== z.ZodFirstPartyTypeKind.ZodObject) return ignoreOverride;
  const objectDef = def as z.ZodObjectDef;
  const fields = Object.entries(objectDef.shape());
  if (!fields.some(([, field]) => describeInnerOfOptional(field) !== field)) return ignoreOverride;

  let patched = patchedObjectDefs.get(def);
  if (!patched) {
    patched = {
      ...objectDef,
      shape: () => Object.fromEntries(fields.map(([name, field]) => [name, describeInnerOfOptional(field)])),
    } satisfies z.ZodObjectDef;
    patchedObjectDefs.set(def, patched);
  }
  return parseDef(patched, refs, forceResolution);
};

/**
 * The nullable wrapper that `zod-to-json-schema` adds to an optional field copies the field's description, so a
 * constrained type (`anyOf: [type, null]`) carries the text on the member and again on the property. Keep the property's.
 */
const dropRepeatedNullableDescription: PostProcessCallback = (jsonSchema, def) => {
  const { typeName, description } = def as { typeName?: unknown; description?: string };
  if (typeName !== z.ZodFirstPartyTypeKind.ZodNullable || !description || !jsonSchema) return jsonSchema;
  const [first] = (jsonSchema as { anyOf?: Array<{ description?: string }> }).anyOf ?? [];
  if (first?.description === description) delete first.description;
  return jsonSchema;
};

/** Helper to convert Zod schema to JSON Schema for LLM function calling */
export function convertZodToJsonSchema(
  zodSchema: AgentTool['parametersSchema'],
): Record<string, unknown> {
  const schema = zodToJsonSchema(zodSchema, {
    target: 'openAi',
    $refStrategy: 'none',
    override: hoistOptionalDescriptions,
    postProcess: dropRepeatedNullableDescription,
  }) as Record<string, unknown>;

  return finalizeJsonSchema(schema, zodSchema);
}
