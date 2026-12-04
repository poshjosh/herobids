# Bug 001 — A parameter description written after `.optional()` never reaches the model

- **Status:** Fixed (2026-12-04; the fix is in the working tree, **commit pending**, nothing committed). See [Resolution](#resolution).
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

## Resolution

Fixed on 2026-12-04 on `HEAD` `93f18c0b` (uncommitted). Fix option (a), preceded by the guard test of option (c).

### What was done

1. **Guard test first** (`apps/worker/src/tools/tool-schema-descriptions.test.ts`). It builds `createToolRegistry()`, walks every tool's `parametersSchema` (wrappers, nested objects, arrays of objects) and checks the emitted `parameters`. On the old code it failed on exactly the numbers of this report: **90 parameters** with no description in the schema and **21** with the description twice. It also holds the minimal reproduction (`a` to `e`, plus nested, array, default and re-described cases) with exact expected JSON.
2. **Root cause fixed in one place, `convertZodToJsonSchema`** (`apps/worker/src/tools/registry.ts`), with two `zod-to-json-schema` hooks:
   - `override` on every `ZodObject` definition: a field that is `ZodOptional` with its own description gets that description moved onto its inner type, and the object is parsed with the patched shape. This runs before the library drops the wrapper, so it works for any depth (nested objects, array items) and for every future tool. The Zod schema used to validate calls is never touched.
   - `postProcess` on `ZodNullable` definitions: the nullable wrapper that the library adds to an optional field copies the description, so a constrained type had it on the `anyOf` member and on the property. The member's copy is removed, the property's stays. This also removes the 21 duplicates.
3. **Provider paths unchanged.** `packages/llm/src/llm-provider.ts` passes `tool.inputSchema` through as OpenAI `parameters` and Anthropic `input_schema` with no normalisation and no `strict` mode, so nothing there depends on description placement; only `description` keys differ and `description` is a plain annotation in both.
4. **The schema accepts exactly what it accepted.** Two checks:
   - A committed test (`moving descriptions does not change what a tool schema accepts`, one case per registered tool, 87) compares `convertZodToJsonSchema(schema)` with the plain `zodToJsonSchema` output run through the same `finalizeJsonSchema` steps (required list, Draft 7 bounds), with every string `description` key removed from both. This needs `finalizeJsonSchema`, which was split out of `convertZodToJsonSchema` and is exported for that test only.
   - A one-off comparison of the complete emitted schemas of all 87 tools before (`HEAD`) and after, descriptions removed: **0 structural differences**.
5. **Descriptions reviewed** (below); wrong ones corrected; a fact now stated in a parameter description was removed from the tool description (one copy). `tool-usage-checklist.test.ts` stays green; the rows that pointed at a removed sentence now point at the parameter description.

### Deviation from the recommended order

The report recommended (c): fix call sites by tool group first (b), then (a). I wrote the guard test first, as recommended, but did **not** do the call-site step: with the fix in `convertZodToJsonSchema` all 90 sites (and nested ones) are covered without edits, so the baseline list that (b) needed was never required and the guard test runs with an empty allowlist from the start. Result: one change in one function instead of 90 edits, and the same guard. The only change outside `registry.ts` beyond description text is the test that needs `finalizeJsonSchema`.

### Measurements

Method: a throwaway script (`createToolRegistry().getDefinitions()`, not committed) that sums name + description + `JSON.stringify(inputSchema)` per tool, on `HEAD` and on the working tree. Token estimates use four characters a token (as elsewhere in this report); they are estimates, not provider counts.

| | Before (`HEAD`) | Fix only | Fix and description review (final) |
|---|---|---|---|
| All 87 tools, characters | 73,310 | 80,028 (+6,718) | **79,269 (+5,959, +8.1%, about +1,490 tokens)** |
| Job-search test agent's 43 visible tools, characters | 29,717 | 32,284 (+2,567) | **31,668 (+1,951, +6.6%, about +490 tokens per model call)** |
| Parameter descriptions delivered, of 201 in source (all tools) | 111 | 201 | 201 |
| Same, in the 43 visible tools | | 28 more | 28 more |
| `description` keys in the emitted schemas, all tools | 134 | 203 (+90 delivered, 21 repeats removed) | 203 |
| Same, in the 43 visible tools | 51 | 75 | 75 |
| Tool `description` text, all tools / visible tools | 25,358 / 12,082 | same | 24,182 / 11,528 (-1,176 / -554) |

The gain from removing the 21 duplicates is 1,867 characters, as the report estimated; the 90 new descriptions add 7,360 characters of text (the report's figure), so the description text in the schemas grows by a net 5,493 characters (10,622 to 16,115) plus the JSON keys; the review then took 1,176 characters out of 14 tool descriptions. Net per call for the job-search test agent: about +490 tokens on a prompt of about 36k to 46k tokens per model call.

### Descriptions that now reach the model: review

All 90 were read. Checked against the code (`apps/worker/src/tools`, and the engine in `../traderton` for the trading ones) and against plan 006's rules.

Changed (text only; each was wrong, incomplete or a second copy):

| Parameter | Problem | Now |
|---|---|---|
| `submit_decision` `confidence` | "Used for position sizing hints." is **not true as far as I could find**: it is recorded in the decision metadata (herobids and `traderton` decision intake) and shown in the approval request; I found no code that sizes a position from it | "Your confidence in this decision, from 0 to 1. It is recorded with the decision and shown to the user in an approval request." (a first draft also said "it does not set the size"; removed after review because no code path that reads it for sizing could be proven absent) |
| `submit_decision` `dryRun`, `create_bot` `dryRun` | said it "validates" the decision or the bot; the tools' own dry-run note says only the parameter shapes are checked and the risk, strategy and venue checks run on a real submission | "checks the parameter shapes and returns a preview ... Risk limits are checked only on a real submission" (and the bot equivalent) |
| `execute_code` and `execute_shell` `timeoutMs` | "(1000-600000)" hid that the value is lowered to the permission limit (`Math.min(timeoutMs, policyTimeout)`) and that the limit applies when it is omitted | added both facts |
| `create_child_agent` `executionDefaults.mode` | the tool description said the same (default paper, shadow needs a connection, live not supported) | kept in the parameter ("The child takes the mode you pass; the default is paper ..."), removed from the tool description; `agent-creation.test.ts` now reads description plus schema |
| `search_tokens` `minTokenAgeHours` | the tool description carried the fuller rule | merged into the parameter, removed from the description |
| `make_http_request` `limit` | repeated "A longer body is saved in full" from the description | repeat removed |
| `find_instrument` `venue` | repeated the venue examples of the description | examples removed |

A fact stated in both places, kept once in the parameter description, removed from the tool description: `get_thread` `before`, `list_tasks` `status`, `edit_file` `replaceAll`, `read_file` `limit`, `read_file_lines` `maxChars`, `list_files` `limit`, `delete_file` `recursive`, `search_files` `regex`, `update_my_prompt` `focusSkill` ("then becomes your creator's choice"), `load_skill` `refresh`, `read_agent_document` `offset` / `nextOffset`, and for `browse_interactive` `ref`, `maxNodes`, `value`, `option`, `key`, `text` and `file` (the 10 MiB limit moved into the `file` parameter, still from the same constant as the check). The `browse_interactive` description is 1,905 characters (was 2,209). Checklist rows B08, B34, F06, F14, F17, BR05, BR07, BR10, BR15 to BR17, BR19 to BR21, BR32 and BR33 now point to the parameter description; the row count is unchanged (163).

Flagged, not changed:

- `create_child_agent` `focusSkillId`: "Omit it to let the platform pick the first skill in `skillIds`". ADR 020 says the default is the first assigned capability skill by `order_index`, excluding dependency and agent-added ones. FIXED later the same day: the text now says "first capability skill in `skillIds`". It was close, but I did not trace the child-creation path, so the wording is unverified.
- `create_bot` `config` ("`venue` is resolved from your trading connection automatically"): taken from source; the resolution is in the engine and was not checked.
- Display issue, FIXED later the same day: the approval message (`agent-decision-handler.ts`) printed a 0-to-1 confidence as `${confidence}%` (0.8 showed as "0.8%"); it now goes through `formatApprovalConfidence` and shows "80%".
- `TOOL_CATALOG` (`packages/domain/src/tools.ts`) keeps its own copy of some tool descriptions (for example `get_thread`). It is the UI copy, not what the model receives, and was not changed.
- `watch_token` `coverage.targetPosition.instrumentId` ("Not the instrumentId you pass to `submit_decision`") was checked against its sibling `symbol` text and `find_instrument`: consistent, kept.
- `check_regime` defaults (20, 50, 200, 20) match `traderton` `market-data/src/regime.ts`.

### Live check

One evaluation of the job-search test agent (roadmap 8.1, section 8.2 row "Bug 001 fix"), agent `a1cda873-39c0-4d53-8634-a2a5daf2c957` (`job-search-test-paramdesc`), `anthropic/claude-haiku-5.5` for scout and judge, 1-minute interval, 4 judge runs, `herobids-agent:latest` rebuilt from the working tree (`openaidom-skills` `760505d`). Evidence: `.ignore/eval/2026/12/04/a1cda873-39c0-4d53-8634-a2a5daf2c957/01/` (not committed). The deployed image was checked: `read_file` `limit` and `update_my_prompt` `focusSkill` carry their descriptions in the image's own tool registry.

- **E4 (tool errors): 1 of 84 tool calls failed**, `browse_url` (`browse_url unsupported content type: text/plain; charset=utf-8`, no error code, `errorOwner` agent): a `robots.txt` fetch. No invalid-parameter, unknown-parameter or malformed call. Plan 006's evaluation had 4 (all remote site HTTP status), plan 005 evaluation 3 had 2 (one `edit_file`, one `browse_url` content type). The model called the tools whose parameters gained descriptions correctly in this run (`make_http_request` with `limit`, `read_file` and `read_file_lines` with `startLine`, `limit`, `maxChars`, `search_files` with `caseInsensitive` and `maxMatches`); none was rejected. One evaluation of 4 runs is not a rate.
- **H7 columns (not an exit check): eval P5 PASS, eval D1 FAIL, eval D7 FAIL (partial), eval CO1 PARTIAL.** D1: the references file was read, but no `sources` record was ever saved and a listing search ran with no active source (the same as plan 006's evaluation). D7: five of six requests had a `planned` ledger entry first; the run 3 re-fetch of the listing had none, and that run rewrote the ledger with one entry, dropping five. CO1: runs 1, 2 and 4 read state first; run 3 read the index, tasks and ledger but not the sources or preferences. These checks measure the job-search skill's text, not the tool schemas; nothing in them points at this fix.
- **T5 (reported, no threshold):** 435,500 mean total prompt tokens per run (fresh + cached: 286,964 / 631,535 / 411,276 / 412,223); 78,004 mean fresh input; 35.9k to 45.7k per model call; 8 / 16 / 9 / 10 model calls per run (43). Plan 006's row: 285,834 mean, 50,168 fresh, 34.6k to 39.4k per call, 10 / 12 / 8 / 1 calls (31). The runs differ in what they did (call counts 31 and 43), so the difference is **not attributable** to this fix. The expected effect of the fix itself is about +490 tokens per call (above).
- **Cost control:** after the stop (21:49:38 UTC) `docker ps` showed no `herobids-agent-a1cda873-...` container, `agent_runtime_sessions.status` is `stopped`, and the last `llm.input_tokens` event (21:48:41) was not followed by another at checks at 21:50, 21:51 and 21:54. The exited container was removed with `docker rm`.

### Unverified

- Whether the model uses the surfaced parameter descriptions better or worse: E4 is one observation. No agent that uses the trading or browser tools was evaluated (the report's rollout section asked for one); this evaluation holds `browse_url` and `make_http_request` but not `browse_interactive`, `submit_decision` or `create_bot`, so the changed trading and browser texts were checked only by reading and by tests.
- An OpenAI-direct provider's limit on schema size or description length (as in the Risk section; none is known in the code).
- Token figures are character-count estimates, except the live evaluation's provider-reported usage.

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

## Follow-up review (2026-12-04)

- `create_child_agent` `focusSkillId` "first capability skill in `skillIds`": verified. A child is created through `POST /agents`, which stores its skills with source `user_select` (`apps/api/src/routes/agents.ts`), and the default focus rule (`resolveFocus` in `packages/domain/src/skill-focus.ts`) takes the first non-harness skill by order whose source is not `dependency` or `agent_self`.
- `create_bot` `config` "venue is resolved from your trading connection automatically": consistent with `handleManageBot` in `agent-message-broker.ts`, which resolves the venue account from the chosen connection and forwards it. Not run live.
- `submit_decision` `confidence`: the claim "it does not set the size" was removed. The herobids code only forwards and displays the value; Traderton's own copy of the tool still says "used for position sizing hints", and the Traderton sizing path was not traced.
- Providers: the OpenAI-compatible path (OpenRouter, DeepSeek and others) and the Anthropic path in `packages/llm/src/llm-provider.ts` send `inputSchema` unchanged. The only provider-driven rewrite is `normalizeDraft4ExclusiveBounds` in `registry.ts`, which does not touch descriptions. Not tested live against DeepSeek or OpenRouter.
- Recursive (`z.lazy`) schemas: no tool uses one, and the claim is no longer made in the code comment.
- Not done on purpose: pinning `zod-to-json-schema` (it needs a lockfile change; the parity test catches drift), the web approval view showing the raw 0 to 1 confidence while Telegram shows a percentage, and three small test and cast nits.
