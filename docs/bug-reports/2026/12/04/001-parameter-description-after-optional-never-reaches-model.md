# Bug 001 — A parameter description written after `.optional()` never reaches the model

- **Status:** Open
- **Severity:** Medium (silent loss of authored documentation; no crash, no wrong result by itself)
- **Date:** 2026-12-04
- **Found by:** skill harness plan 006 (finding F1, [plan 006 section 4](../../../../features/2026/12/04/001-skill-harness/006-tool-usage-in-tool-descriptions.md)); counts re-measured for this report on `HEAD` `65d46761`.
- **Summary:** The tool schemas are converted with `zod-to-json-schema` (`target: 'openAi'`). For an optional parameter the converter drops a description that was written after `.optional()` (`z.string().optional().describe('...')`). It keeps one written before it (`z.string().describe('...').optional()`). Both orderings mean the same in Zod, so authors use the first and never see the loss. The model receives only `name`, `description` and `inputSchema`, so those parameter descriptions are not seen by any agent.

## Impact

- **Who:** every agent that can call an affected tool. The loss is in the tool definition built once at start-up (`createToolRegistry()`), not per agent.
- **What is lost** (verified 2026-12-04 by a throwaway script over `createToolRegistry().list()`, comparing each parameter's `.describe()` text in the Zod schema with the emitted `inputSchema`; walking nested objects and arrays too):
  - **87 tools** are registered; **201 parameters** have a description in source.
  - **90 parameters of 36 tools** (7,360 characters of description text) are lost: **85 top-level parameters of 35 tools** and 5 nested ones (`adjust_bot_config` `config.strategy`, `create_child_agent` `executionDefaults.mode` and `.slippageBps`, `watch_token` `coverage.targetPosition` and `.instrumentId`).
  - All 90 are written `.optional().describe(...)` (the outer wrapper is `ZodOptional`). None is written another way.
  - The earlier figure in roadmap section 10 and plan 006 (83 parameters of 34 tools) came from the first throwaway script of the plan 006 session; this walk finds 85 top-level (35 tools), and it is the number to use. The method differences were not traced; the walk below is the reproducible one (steps below).
- **Examples** (checked in the emitted schema):
  - `browse_interactive`: all 10 parameters except `action` (`url`, `selector`, `file`, `value`, `waitFor`, `option`, `key`, `text`, `ref`, `maxNodes`). The emitted `properties` have a `description` on `action` only.
  - `update_my_prompt` `focusSkill`: emitted as `{"anyOf":[{"type":"string","minLength":1,"maxLength":200},{"type":"null"}]}`, with no description. The text says that the skill becomes the creator's choice and that omitting it leaves the focus as it is.
  - `append_file` `ensureNewline`, `read_file` `offset` and `limit`, `search_files` `regex`, `path` and others, `list_tasks` `status`, `make_http_request` `headers`, `body` and `limit`, `create_child_agent` `skillIds`, `focusSkillId`, `connectionIds`, and the trading tools (`submit_decision` `confidence`, `dryRun`; `create_bot` `config`, `rationale`, `dryRun`; `check_regime`, `search_tokens`, `discover_tokens`).
  - `send_message` `messageClass` and `contextRef` are **not** in the list: plan 006 first gave them parameter descriptions, saw the cost (D12) and put the same facts in the tool `description` instead. They have no parameter description now.
- **Consequence:** a rule an author wrote for the model ("up to 10 MiB", "omit to leave the focus as it is", "defaults to true") is invisible. The model guesses from the parameter name, so the result is wrong calls or a rule that is applied only because the same sentence is in the tool `description` or a skill. Plan 006 had to put every moved fact in the tool `description` for this reason (checklist note on rows B34 and BR21).
- **Not an error source today:** no exception, no failed validation; the schema is still correct. This is why it stayed unseen.

### Affected parameters (verified list, 90 pairs)

Source characters are the length of the lost description text. A tool-level total follows from the row.

| Tool | Parameters whose description is lost (source characters) |
|------|------|
| `adjust_bot_config` | `config.strategy` (39) |
| `append_file` | `ensureNewline` (109) |
| `browse_interactive` | `url` (47), `selector` (137), `file` (121), `value` (59), `waitFor` (59), `option` (62), `key` (99), `text` (41), `ref` (144), `maxNodes` (84) |
| `browse_url` | `limit` (75) |
| `check_regime` | `emaFast` (28), `emaSlow` (28), `emaTrend` (30), `adxMin` (51), `emaAlignment` (32), `marketStructure` (33), `priceAboveVwap` (24), `disableWhenChoppy` (46) |
| `create_bot` | `config` (112), `rationale` (54), `dryRun` (95) |
| `create_child_agent` | `skillIds` (284), `focusSkillId` (335), `connectionIds` (331), `executionDefaults` (116), `executionDefaults.mode` (129), `executionDefaults.slippageBps` (80) |
| `create_task` | `notes` (40), `dueAt` (35) |
| `delete_file` | `recursive` (201) |
| `discover_tokens` | `network` (54), `limit` (42), `minLiquidityUsd` (24) |
| `edit_file` | `replaceAll` (85) |
| `execute_code` | `timeoutMs` (47), `description` (60) |
| `execute_shell` | `timeoutMs` (47), `workingDir` (44), `description` (63) |
| `find_instrument` | `venue` (81), `limit` (33) |
| `get_funding_rates` | `symbols` (78), `venue` (63) |
| `get_market_overview` | `venue` (63), `symbols` (63) |
| `get_thread` | `before` (43), `limit` (39) |
| `list_app_docs` | `kind` (23) |
| `list_bots` | `days` (46) |
| `list_files` | `offset` (71), `limit` (55) |
| `list_tasks` | `status` (60) |
| `load_skill` | `refresh` (105) |
| `make_http_request` | `headers` (40), `body` (70), `limit` (149) |
| `pause_child_agent` | `reason` (50) |
| `read_agent_document` | `offset` (92) |
| `read_file` | `offset` (114), `limit` (135) |
| `read_file_lines` | `startLine` (106), `limit` (75), `maxChars` (133) |
| `resolve_watch` | `note` (62), `symbol` (59) |
| `search_app_docs` | `kind` (23) |
| `search_files` | `path` (87), `regex` (110), `caseInsensitive` (34), `maxMatches` (48), `contextLines` (77) |
| `search_tokens` | `network` (56), `minLiquidityUsd` (43), `minVolume24hUsd` (25), `minTokenAgeHours` (65), `includeBlocked` (57), `limit` (42) |
| `search_web` | `maxResults` (42) |
| `start_bot` | `rationale` (39) |
| `submit_decision` | `confidence` (53), `dryRun` (109) |
| `update_my_prompt` | `focusSkill` (202) |
| `watch_token` | `note` (39), `purpose` (167), `coverage` (120), `coverage.targetPosition` (127), `coverage.targetPosition.instrumentId` (261) |

## Root cause

`convertZodToJsonSchema` (`apps/worker/src/tools/registry.ts`) calls `zodToJsonSchema(schema, { target: 'openAi', $refStrategy: 'none' })` and then only normalises `required` and Draft 4 exclusive bounds. With the `openAi` target `zod-to-json-schema` 3.25.2 (`parsers/object.js`, `parseObjectDef`) rewrites every optional property:

```js
if (propOptional && forceOptionalIntoNullable) {          // target === 'openAi'
  if (propDef._def.typeName === 'ZodOptional') propDef = propDef._def.innerType;   // the wrapper is dropped
  if (!propDef.isNullable()) propDef = propDef.nullable();                         // a new wrapper
```

The description of `.optional().describe(x)` is on the `ZodOptional` wrapper that is discarded here. A description on the inner type (`.describe(x).optional()`) is kept, because it stays on the inner schema that is then made nullable.

Minimal reproduction (`convertZodToJsonSchema` from `registry.ts`, zod 3.25.76, `zod-to-json-schema` 3.25.2):

```ts
z.object({
  a: z.string().optional().describe('A: after optional'),
  b: z.string().describe('B: before optional').optional(),
  c: z.string().min(1).optional().describe('C: after optional, constrained'),
  d: z.string().min(1).describe('D: before optional, constrained').optional(),
  e: z.string().describe('E: required'),
})
```

gives (shortened, `$schema` and `additionalProperties` omitted):

```json
{
  "type": "object",
  "properties": {
    "a": { "type": ["string", "null"] },
    "b": { "type": ["string", "null"], "description": "B: before optional" },
    "c": { "anyOf": [{ "type": "string", "minLength": 1 }, { "type": "null" }] },
    "d": {
      "anyOf": [{ "type": "string", "minLength": 1, "description": "D: before optional, constrained" }, { "type": "null" }],
      "description": "D: before optional, constrained"
    },
    "e": { "type": "string", "description": "E: required" }
  },
  "required": ["e"]
}
```

- `a` and `c` (the `.optional().describe()` form) lose the text.
- `b` keeps it once, because a plain type collapses to `"type": ["string", "null"]`.
- `d` keeps it **twice** (secondary effect below), because a constrained type becomes an `anyOf` and the nullable wrapper copies the description.
- A required parameter (`e`) keeps it.

The model receives only `name`, `description` and `inputSchema` (`apps/worker/src/agent.ts` near lines 4461 and 4590 map `getDefinitions(...)` to those three fields; the scout does the same near 4199). So nothing else carries the text.

## Why it was not noticed

- Tests read descriptions from source (the Zod schema, or `tool.description`), not from the JSON schema the model gets. Nothing compares the two.
- The LLM never errors on a missing description; the schema is valid and the call usually works.
- In Zod `a.optional().describe(x)` and `a.describe(x).optional()` are the same schema for validation, so a review sees nothing wrong, and `.optional().describe(` is the habitual order (a source grep finds 102 uses in 26 non-test `.ts` files, including non-tool schemas, against 3 uses of the other order in 2 files).
- `required` is recomputed by `normalizeRequiredFields` from the Zod shape, so the optional parameters look correct in every test of the schema's structure.

## Secondary effect: description sent twice

When the description is written **before** `.optional()` on a constrained type (anything that becomes an `anyOf`: a string with `.min()`/`.max()` limits as in the reproduction, and other types such as the `documentIds` array, per the 21 cases below), it appears on the `anyOf` item and again on the property. Plain types (`z.string()`, `z.boolean()`) collapse to `"type": [T, "null"]` and carry it once.

Measured on the registry today: **21 parameters** already have a description written in the working order and are sent twice (for example `submit_decision` `stopLoss`, `takeProfit`, `safetyOverrideId`; `send_message`, `send_email`, `message_peer_agent` and `message_child_agent` `documentIds`; `execute_code` `language` and `dependencies`; `check_regime` `benchmarkSymbol`; `create_bot` `connectionId`). The second copy costs 1,867 characters in total. Plan 006 (decision D12) measured the same for `send_message` `messageClass` and `contextRef`: 304 characters as parameter descriptions against about 150 for the same words in the tool description.

## Reproduction

1. `env -i HOME=$HOME PATH=$PATH NODE_ENV=test pnpm build`
2. Run a script (not committed, `tsx` is in the workspace) from `apps/worker` that imports `createToolRegistry` from `apps/worker/dist/tools/index.js`, takes each tool's `parametersSchema` (unwrap `ZodEffects`) and `parameters`, and for every field walks the wrapper chain (`ZodOptional`, `ZodNullable`, `ZodDefault`, `ZodEffects`) for a `_def.description`, then checks that the text occurs in `JSON.stringify(parameters.properties[field])`.
3. Expected: no description in source is missing from the schema. Actual: 90 are missing (85 top-level). Single probe: `createToolRegistry().get('list_tasks').parameters.properties.status` is `{"anyOf":[{"type":"string","enum":["pending","completed","all"]},{"type":"null"}]}` although the source has `.optional().describe(...)` on it.
4. The minimal reproduction above shows the two orderings.

## Fix options

| | Option | For | Against |
|---|--------|-----|---------|
| a | Change `convertZodToJsonSchema` to hoist the description of an optional field: before calling `zodToJsonSchema`, or after it, copy a description found on the `ZodOptional` wrapper to the emitted property (recursively for nested objects and arrays), and drop the duplicate on the `anyOf` item | One place, no call-site change, fixes all 90 and every future one, and can also remove the 21 duplicates | Changes the definition of every affected tool for every agent: prompt size and, more important, behaviour (the model starts to act on text it never saw, for example trading parameters). Needs an evaluation. Nested and union cases need tests |
| b | An author convention plus a guard: write `.describe()` before `.optional()` (or use a small helper, for example `optionalParam(schema, text)`), and add a test that fails when a description in source is missing from the emitted schema. Then fix the call sites per tool | Cheap guard, no surprise change for every tool at once, each tool is reviewed when it is touched | 90 call sites, and the duplicate of option "sent twice" is paid on every constrained type unless the helper avoids it; the guard fails until all call sites are fixed (so it needs a baseline or an allowlist that only shrinks) |
| c | Do (b) first (the guard and the convention, call sites fixed by tool group with an evaluation each), then (a) so the next author cannot reintroduce it | Safe order, the guard defines the target, (a) then becomes a no-op check | Longest route |

**Recommendation: (c), starting with the guard.** The guard test (below) is a small first change that shows the size of the problem and stops it from growing. Then take (a) as one change in `convertZodToJsonSchema`, because it is the only place that fixes every tool and removes the duplicates, and ship it with an evaluation (below), because it changes the input the model sees for 35 tools at once. Doing only (b) leaves 90 sites to edit and a trap for the next author.

### The guard test

A worker test (next to `tool-usage-checklist.test.ts`) that builds `createToolRegistry()`, walks each tool's `parametersSchema` as in the reproduction, and fails when a parameter has a `.describe()` in source and the text is not in the emitted `inputSchema`. Until the call sites or (a) are done it needs a baseline: a list of the 90 `tool.parameter` pairs in the test that may only shrink (a new pair fails; a fixed pair left in the list also fails, so the list is kept honest). With (a) in place the baseline is empty. A second assertion can fail when the same description text occurs twice in one property (the sent-twice effect), after (a).

## Risk and rollout

- **Size.** Lost text is 7,360 characters. Added to the schemas as `"description":"..."` (17 characters of JSON per parameter, 1,530 for 90) the definitions grow by about 8.9k characters, about 2.2k tokens at four characters a token, on 73.3k characters of definitions (name, description and schema JSON) for all 87 tools, so about +12% if an agent holds every tool. No agent holds all of them. For the file and web tools alone (`read_file`, `read_file_lines`, `search_files`, `list_files`, `delete_file`, `edit_file`, `append_file`, `search_web`, `browse_url`, `make_http_request`) the lost text is 20 parameters and 1,816 characters (plus about 340 of JSON), and every agent that holds them pays it on every model call. Removing the 21 duplicates in (a) gives back up to 1,867 characters. The largest single additions: `create_child_agent` 1,275, `browse_interactive` 853, `watch_token` 714, `search_files` 356, `read_file_lines` 314, `search_tokens` 288 characters.
- **Behaviour.** The model will read parameter text it never had; its wording was never checked against how the model would act on it. Some tools repeat a fact already put in the `description` by plan 006 (`browse_interactive`, `update_my_prompt`): after the fix both copies reach the model, so a plan 006 fact would be sent twice. Review those two tools (and the `focusSkill` text, ADR 020 and plan 003 C5) when fixing.
- **Rollout.** Ship (a) as one change in one function, with an evaluation of the job-search test agent (roadmap section 8.1, same model and interval) and one agent that uses the trading and the browser tools, before and after; compare tool errors (eval E4) and input tokens per call (T5, reported). Revert is one function. Rebuild the agent image: the worker code is part of it.
- **Provider limits.** No schema size cap exists in the code, and an OpenAI-direct provider's limit was not checked (as for plan 006 description length).

## Related

- [Plan 006, section 4 finding F1](../../../../features/2026/12/04/001-skill-harness/006-tool-usage-in-tool-descriptions.md), decisions D3, D4, D10 and D12, and the [checklist](../../../../features/2026/12/04/001-skill-harness/006-tool-usage-checklist.md) (D12 decision: a fact about an optional parameter goes in the tool `description`).
- [Skill harness roadmap](../../../../features/2026/12/04/001-skill-harness/000-roadmap.md) section 10, "Unit 006" (F1 item points here).
- [Skill authoring guide](../../../../tech/agents/skill-authoring.md), "Tool usage" (the author-facing fact; update it when this is fixed).
- **Sibling F2 (not filed here):** `promptGuidance` on a tool is never sent to the model (`agent.ts` maps definitions to `name`, `description` and `inputSchema` only); 15 of 87 tools set it. Recorded in roadmap section 10. A guard for F1 could cover it with the same walk.

## Files involved

- `apps/worker/src/tools/registry.ts` (`convertZodToJsonSchema`, the place of option (a))
- `apps/worker/node_modules/zod-to-json-schema/dist/esm/parsers/object.js` (`parseObjectDef`, where the wrapper is dropped; third-party)
- `apps/worker/src/tools/*.ts` (the 90 sites listed above)
- `apps/worker/src/agent.ts` (the three places that map definitions to `name`, `description`, `inputSchema`)
