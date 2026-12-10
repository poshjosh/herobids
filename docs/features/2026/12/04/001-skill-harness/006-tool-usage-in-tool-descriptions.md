# 006: Tool usage in tool descriptions

**Status:** tracked in [000-roadmap.md](./000-roadmap.md) (plan 006); not recorded here. The owner gave explicit permission on 2026-12-04. Written in full on 2026-12-04, before any skill text or tool description was changed (roadmap 5.1 step 3).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §6 (tool usage in tool descriptions: last, reversible, with the owner's permission).
**Depends on:** plans 003 to 005 (DONE). Nothing else.
**Evidence for H6:** [006-tool-usage-checklist.md](./006-tool-usage-checklist.md) (one row per rule, with old text, new location and what was done). A test reads that file (section 7).

## 1. Goal

Tool names, parameters, limits and call examples live in the tool definitions the model receives (`description` and parameter `description`s), not repeated in the bodies of system skills. A skill body keeps when and why to use a tool, and its rules. Every rule that moves is still reachable (roadmap H6): in a tool description, in a skill body read with `read_skill`, or in a harness skill.

## 2. Definition of done (frozen when the first skill text or tool description is changed)

The roadmap's check for plan 006 (its section 6, H6) and the stub's exit checks, unchanged. Done is a behaviour of the running system on local docker compose.

**H6, no usage lost.** Every tool-usage rule that this plan moves out of a system skill is still reachable: in a tool description, in the skill body read by `read_skill`, or in a harness skill. Evidence: the checklist, and a test that finds each rule at its new location.

Stub exit checks:

| # | Check |
|---|-------|
| X1 | **H6 checklist complete, each rule found at its new location.** One row per rule: skill, old text, new location, and whether it was moved verbatim, condensed, already there, or kept. Checked mechanically (section 7), against the tool definitions the model receives. |
| X2 | **No increase in tool errors (eval E4).** One evaluation of the job-search test agent (roadmap 8.1: `anthropic/claude-haiku-5.5`, 1-minute interval, `create-job-search-test-agent.sh` with a fresh `AGENT_NAME`, 4 judge runs, `evaluate-job-search-agent`) against the previous row of roadmap section 8.2 (plan 005 evaluation 3: 2 tool errors in 4 runs, one `edit_file` ledger error and one `browse_url` content-type error). |
| X3 | **The revert is checked,** without committing: the whole change as one patch applies to a clone of `HEAD` and reverses to a tree equal to `HEAD`, and the unit tests of the touched packages pass on the patched clone and on the reverted clone. |

Plan-specific additions (they do not replace or weaken the above):

| # | Behaviour |
|---|-----------|
| X4 | **One revertable change.** Everything (skill text, tool descriptions, tests, checklist, plan, roadmap row and 8.2, `skill-authoring.md`, `CHANGELOG.md`) stays in the working tree, uncommitted, with no unrelated change. No commit, push, stash or branch. |
| X5 | **No change in tool behaviour:** no schema, parameter, limit or result changes. Only `description` strings and parameter `description`s change. A parameter `description` is added only where the text reaches the model (section 4, finding F1). |
| X6 | **Prompt size is reported, not decided.** System prompt characters and tool definition characters per model call for the job-search test agent's visible tool set, before and after (section 11). |
| X7 | **The row 006 is not set to DONE and ADR 020's status is not edited** (the coordinator or the owner does). |

## 3. Non-goals

- External skills (`openaidom-skills`, `traderton-skills`): not touched. Their tool usage text is out of scope (stub).
- Tool behaviour: schemas, parameters, limits, results.
- Fixing finding F1 (parameter descriptions after `.optional()` never reach the model) or F2 (`promptGuidance` is never sent). Both are recorded in roadmap section 10, not fixed here.
- Rewording policy, safety or workflow text. A rule that is not tool usage stays where it is.
- Making skill bodies smaller for its own sake. The aim is one copy of each fact (roadmap invariant 8), and a size effect that is reported.

## 4. Current state (verified on 2026-12-04, `HEAD` `1a6ba809`)

### How tool descriptions are authored and limited

| Fact | Where |
|------|-------|
| A tool is an `AgentTool` object with `name`, `description` (a string), `parametersSchema` (Zod), `parameters` (`convertZodToJsonSchema(schema)`) and `category`. Many descriptions interpolate limits from config (`${fileLimits.writeMaxChars}`), so a limit is not a literal in two places. | `apps/worker/src/tools/*.ts` |
| `toolRegistry.getDefinitions(filter)` returns `{ name, description, inputSchema }` and `promptGuidance` when set. | `apps/worker/src/tools/registry.ts` |
| **The model receives only `name`, `description` and `inputSchema`.** The judge maps `getDefinitions([...allowedTools()])` to those three fields before the call (`agent.ts` near line 4461 and the `getTools` callback near line 4590); the scout does the same for the read-only tools. **`promptGuidance` is never sent** (F2). Its text exists only in tool files and tests. | `apps/worker/src/agent.ts`, `packages/llm/src/llm-provider.ts` (`description` passes through unchanged on the OpenAI-style and Anthropic paths) |
| **No length cap on tool descriptions** in the registry, the agent or the provider layer. Existing descriptions run to 1,423 characters (`browse_interactive`). `maxVisibleToolSchemas` (128 default, ceiling in `RUNTIME_POLICY_CEILINGS`) caps the number of visible tools, not their size. | `config/default.yaml`, `packages/domain/src/config/schema.ts`, `runtime-composition.ts` `formatVisibleTools` / `getVisibleToolNames` |
| **F1: a parameter `.describe()` written after `.optional()` is dropped from the JSON schema the model receives.** `zod-to-json-schema` with `target: 'openAi'` turns an optional field into `type: [T, "null"]` and keeps the description only when `.describe()` comes before `.optional()` (checked on a probe schema, 2026-12-04). Required parameters and `.describe(...).optional()` keep it. Example: every `browse_interactive` parameter except `action` is written `.optional().describe(...)` and none of them reaches the model; the same for `update_my_prompt` `focusSkill` and `append_file` `ensureNewline`. | `apps/worker/src/tools/registry.ts` `convertZodToJsonSchema`, `browser.ts`, `update-prompt.ts` |
| Reading of tool definitions in tests: `createToolRegistry()` from `apps/worker/src/tools/index.ts` builds every tool; `getDefinitions()` gives what the model sees. `TOOL_CATALOG` in `packages/domain/src/tools.ts` is a separate catalog of descriptions for the catalog UI. It is not sent to the model and is not changed. | `apps/worker/src/tools/index.ts` |

**Follow-up (2026-12-04, bug report 001):** finding F1 is fixed in `convertZodToJsonSchema`. A parameter description written before or after `.optional()` now reaches the model once, so the rows above that say "dropped" describe the state when this plan was written. The facts this plan put in tool descriptions because of F1 were reviewed again: where a parameter description now carries the same fact, the tool description lost its copy (checklist rows B08, B34, F06, F14, F17 and the `browse_interactive` rows point to the parameter description). Section 11, "Follow-up: F1 fixed".

### How skill text reaches the model, and which tools are visible

| Fact | Where |
|------|-------|
| **Tool visibility is the union of every assigned skill's `requiredTools`** (base always), whatever is the focus. A visible tool is sent with its full definition on every model call. A skill that is only an index line costs its tool definitions on every call and its body only when read. A harness skill body (`base`, `long-running-task`, `agent-communication`) and the focus skill body are inlined on every call. | `runtime-composition.ts` `getVisibleToolNames`, `skill-prompt.ts` |
| So no tool can be callable while its definition is missing: whenever a tool is callable (`allowedTools()` in `agent.ts`), its `description` and `inputSchema` are in the request. Tool usage text moved into a description is therefore always in front of the model when the tool can be called. The scout gets only read-only tools, with their descriptions, and no skill blocks. | `agent.ts` `executeToolCall`, `getVisibleToolNames` |
| A tool shared by several skills (`send_message`, `publish_artifact`, the nine file tools shared by `file-management` and `long-running-task`) has one definition: one description change reaches every skill. | `packages/domain/src/skills.ts` `requiredTools` |
| **System skills other than `base` are read from the revision pinned on the agent's assignment** (`agent_skills.skill_revision_id`), not from code. `syncSystemSkills` appends a new revision when the text changes. An agent keeps the revision it was assigned until its skill list is saved again or an in-place image update moves its system skills to their current revisions. `BASE_SKILL` is not stored and always comes from code. | `packages/db/src/agent-runtime-descriptor.ts`, `packages/db/src/skill-assignment.ts`, `apps/api/src/sync-system-skills.ts` |

### How much skill text restates tool definitions today

Measured with a throwaway script over `createToolRegistry().getDefinitions()` and `SYSTEM_SKILLS`, 2026-12-04 (`/tmp/hb006`, not committed). Characters of the skill body, then the characters of the definitions (`description` / `inputSchema` JSON) of the tools it names:

| Skill (class) | Body | Tool bullets that restate a description | What is not in any description today |
|---------------|------|------------------------------------------|---------------------------------------|
| `base` (harness) | 9,969 | `set_memory`, `get_memory`, `list_memory_keys`, `delete_memory`, `create_task`, `list_tasks`, `resolve_task`, `complete_task`, `schedule_reminder`, `list_reminders`, `cancel_reminder`, `list_skills`, `read_skill` (835-char description), `set_focus_skill`, `search_skills`, `load_skill`, `remove_skills`, `list_providers`, `publish_artifact`, `message_peer_agent` (first sentence), `get_schema` | `send_message` `messageClass` and `contextRef`; `add_skills` `includeDependencies` and that external skills are installed and listed in the index; that `update_my_prompt` `focusSkill` becomes the creator's choice (its parameter description is dropped, F1); `list_tasks` order |
| `file-management` (capability) | 1,659 | all nine file tools, the web-cache note | nothing: the workspace durability rules are policy |
| `web-access` (capability) | 778 | `search_web`, `browse_url`, `read_document`, `make_http_request` | that `make_http_request` suits REST and GraphQL with custom headers and authentication |
| `programming` (capability) | 677 | `execute_shell` (the sentence is verbatim in its description), runtimes, stdout and stderr | that code can reach the public internet |
| `platform-docs` (capability) | 506 | the three docs tools | nothing |
| `email` (capability) | 753 | `send_email` signature, cc and bcc | how `fromConnectionId` is chosen (the "Email Connections" context block, the `[DEFAULT]` mark) |
| `browser` (capability) | 3,590 | the action list, refs, the form actions, results | which parameter each action takes (`value`, `option`, `key`, `text`, `file`; their descriptions are dropped, F1), when `fill` should give way to `type`, the 10 MiB upload limit, the read-back and retry rules of `type`, the results of `select`, `check`, `uncheck` and `upload` |
| `child-agent-management` (capability) | 3,920 | `start: false`, `duplicate: true`, `list_owner_connections`, `delete_child_agent` details, direct-children rule | nothing: the rest is policy |
| `long-running-task` (harness) | 7,186 | none, except that `list_tasks` returns tasks in creation order | `list_tasks` order |
| `agent-communication` (harness) | 2,023 | none: it is a procedure that names parameter values | nothing |

Most of the skill bodies' tool text is already in a description, because plan 004 and earlier work put it there. So most rows of the checklist are "already there", not moves, and only a few facts need adding to a description. That is the finding of the investigation the stub asked for.

### Where else the old text is asserted

Tests that read skill text and name tools in it (to be changed with the text, section 7): `packages/domain/src/skills.test.ts` (base text: `list_skills`, `add_skills`, `Skills are identified by their slug`, `includeDependencies`, `traderton/skills/crypto-trading`, plan 004 `nextLine` and `endLine`, `add skills by slug`, `repeatEveryMinutes`; `PROGRAMMING_SKILL` `execute_shell`), `packages/domain/src/browser-pool-feature.test.ts` (browser text), `apps/worker/src/tools/tool-signature.test.ts` (file-management and long-running-task text free of unknown parameters). `docs/bug-reports/` has nothing on skill text or tool descriptions (searched 2026-12-04).

## 5. Design

### 5.1 The rule for each sentence

For every sentence of a system skill body that names a tool, a parameter, a limit or a result field, one of four outcomes:

| Outcome | When | Effect on size |
|---------|------|----------------|
| **already there** | The same fact is in the tool's description or a parameter description the model receives. The sentence is removed from the skill. | Skill body smaller. Definitions unchanged. |
| **moved verbatim / condensed** | The fact is missing from the definitions. It is added to the description (or to a parameter description that survives F1), and removed from the skill. | Body smaller, definition larger. |
| **kept** | The sentence is when or why to use a tool, a policy, a safety rule, a workflow step or a limit that matters for judgment (for example "never submit a form unless the user has confirmed", "upload only files the user approved", "workspace files do not survive a restart", rate limits that change what the agent decides). | None. |
| **not movable** | The text is not about a registered tool (the `agent-browser` CLI is run through `execute_shell`; moving it into `execute_shell` would add it to every agent that has the programming skill). | None. |

A sentence that mixes a rule and its usage is split: the usage moves, the rule stays.

### 5.2 Prompt size: what the options do

Tool definitions are sent on every call for every visible tool. A skill body is sent on every call only for a harness skill and the focus skill.

| Source of the text | Moving it into a description changes the per-call size by |
|--------------------|----------------------------------------------------------|
| Harness skill (`base`, `long-running-task`) | about zero (the text moves from the system prompt to the tool list); minus the part that was a duplicate |
| Focus skill that is a system skill | smaller (the text leaves the prompt) |
| Index-only capability skill (`file-management`, `web-access`, `browser` when not focus) | **larger** by the added text, because the tool is visible whether or not the skill is read; a removed duplicate costs nothing |

So the plan deletes duplicates freely (no size cost) and adds to a description only a fact that a model needs to call the tool correctly and that exists nowhere in the definitions. The `browser` is the one real trade-off: its parameter facts are added to the `browse_interactive` description (decision D3). The measured effect on the job-search test agent's visible tool set is in section 11.

### 5.3 What changes, by skill

| Skill | Skill text | Tool definitions |
|-------|------------|------------------|
| `base` | The tool-listing bullets that restate a description are removed (memory, tasks, reminders, skills, providers, publish, schema, `message_peer_agent` first sentence). WHEN and WHY text, the preference rule, the connection rules, the error-owner rule, the peer-reply rules, the conversation rules and the user-communication rules stay. The two `read_skill` rules that are not in its description stay ("read an index-only skill before relying on it", "do not read a skill that is already in the prompt"). | `send_message` (`messageClass`, `contextRef`), `add_skills`, `update_my_prompt`, `list_tasks` |
| `file-management` | Tool bullets and the web-cache and sandbox lines removed; the two durability rules stay. | none |
| `web-access` | Four tool bullets removed; when to `send_message` and `publish_artifact` stay. | `make_http_request` |
| `programming` | `execute_shell` bullet, runtimes and stdout lines removed; when to use `execute_code` and the permission fallback stay. | `execute_code`, `execute_shell` (public internet, D13) |
| `platform-docs` | Three tool bullets removed; the purpose line stays. | none |
| `email` | The `send_email` signature and the two `fromConnectionId` bullets removed; the tool-choice examples and rule stay. | `send_email` |
| `browser` | Refs, form actions, results and call examples removed; "never submit a form unless the user has confirmed", "upload only approved files", the strengths and limits that decide between the two options, and the whole `agent-browser` CLI section stay. | `browse_interactive` |
| `child-agent-management` | Bullets that restate descriptions removed (start, duplicate, owner connections, delete details, direct children); policy stays. | none |
| `long-running-task` | One sentence ("`list_tasks` returns them in the order they were created") removed. Every other sentence is workflow, ordering or a key convention and stays. | `list_tasks` |
| `agent-communication` | None. Its steps give parameter values that make a workflow work (`await--<id>`, delay 300, "attempt N of 3"); they are a procedure, not generic usage. | none |

### 5.4 The checklist and its test

`006-tool-usage-checklist.md` holds one table row per rule. A row has an id, the skill, the old text, the new location, how it moved, and two machine-readable cells: a phrase that must be gone from the skill, and a phrase that must be present at the new location. The new location is read from the definition the model receives, not from the source: `createToolRegistry().getDefinitions()` (description and the whole `inputSchema` JSON, so a dropped parameter description fails the check, F1), or a skill body from `SYSTEM_SKILLS` and `BASE_SKILL`. A short test in `apps/worker/src/tools/tool-usage-checklist.test.ts` parses the table and checks each row. Section 7.

## 6. Phases

### Phase 1: tool descriptions (additions only)

The facts missing from the definitions (section 5.3, last column). Exit check: `createToolRegistry().getDefinitions()` carries each new fact; tool behaviour tests pass unchanged.

### Phase 2: skill text

Remove the "already there" and moved text from the skill bodies, in `packages/domain/src/skills.ts`. Keep the tool lists of `requiredTools` untouched. Exit check: the checklist test passes; the tests that asserted the old text are updated to assert the new location.

### Phase 3: documents

The checklist, `skill-authoring.md` (writing style: describe what was done; the "pending the owner's approval" wording was removed once the owner accepted the result, 2026-12-04), `CHANGELOG.md`, roadmap row 006 (stays IN PROGRESS), 8.2 and section 10.

### Phase 4: verify

`pnpm build`, `pnpm lint`, `pnpm test` in a clean environment; the revert check (X3); sizes (X6).

### Phase 5: measure

Rebuild the agent image (`build-and-run.sh`), one evaluation of the job-search test agent (X2), stop-checks after every stop.

## 7. Tests

| Test | What it proves |
|------|----------------|
| `tool-usage-checklist.test.ts` (new, worker) | For every checklist row: the "gone" phrase is not in the named skill body, and the "found" phrase is in the named definition (description, or description plus input schema for a parameter), or in the named skill body for a kept row. Also: every system skill named in the table exists, and the table has no row without both cells. This is H6 checked on what the model receives. |
| `skills.test.ts`, `browser-pool-feature.test.ts` (domain), `tool-signature.test.ts` (worker) | Assertions that required tool text in the skill bodies are changed to assert what remains (WHEN and policy text), or, where the fact moved, to assert the description. A behaviour no longer asserted is covered by the checklist test. |
| Existing tool tests | Unchanged: behaviour is not changed. Any failure is a defect of this change. |

Not tested by a unit test: that the model uses the descriptions. That is measured by X2.

## 8. Risks

| Risk | Handling |
|------|----------|
| A rule that mixes policy and usage is split wrongly and a policy is lost. | Policy and workflow sentences stay verbatim. Every removed sentence has a checklist row, and a case that is not clear is kept (section 5.1). |
| A moved fact never reaches the model (F1). | The checklist test reads the `inputSchema` JSON the model receives; a fact is placed in the tool `description`, or in a parameter description written before `.optional()`. |
| Per-call size rises for an agent whose skill is only an index line. | Only facts missing from the definitions are added (decision D3 for `browser`). Section 11 reports the numbers. Tool definitions are sent on every model call and the code has no description length budget, so the per-call cost of the grown `browse_interactive` description (about +934 characters when the browser skill is only an index line) falls on every agent that holds the tool. |
| **Revert is not exact for agents that pinned the new revision.** Reverting the commit restores `BASE_SKILL`, the code of every system skill and the tool descriptions. System skills other than `base` are read from the revision an agent has pinned. An agent assigned or saved while the change was deployed keeps the shorter body after a revert (the sync appends a revision with the old text, but the agent's assignment points at the new one) and has lost the usage text that the revert removes from the descriptions. | Reported to the owner (section 10, decision for the owner). Mitigation if it matters: re-save the skill list of affected agents after a revert, or run the revert together with a re-pin. Not changed here (no DB or sync change in this unit). |
| An existing agent that pinned the old revision gets new descriptions and the old body. | Harmless: the old body repeats text the descriptions now also carry. |
| A description over a provider's limit. | No limit is set in the code (section 4). The longest description is `browse_interactive`, 1,423 characters before and 2,209 after (the next longest is 910). The live evaluation runs on Anthropic through OpenRouter, which accepted it; a limit of an OpenAI-direct provider is not verified. |
| Eval E4 is one observation of four runs. | Report the counts by tool and error code and say that one evaluation is not a rate. |

## 9. Decisions (roadmap 5.2)

| ID | Options | Choice | Reason | Reversible |
|----|---------|--------|--------|------------|
| D1 | (a) Move every tool bullet and add its text to the descriptions. (b) Delete the bullets that restate a description, and add only the missing facts. (c) Only report. | **(b)** | Most of the text is already in the definitions (section 4). Copying it again would add per-call size for no gain and keep two copies (invariant 8). | Yes, with the change |
| D2 | Where a checklist row says "already there": (a) count it as a move. (b) a separate outcome. | **(b), "already there"** | It is not a move, and the reviewer should see that nothing was added to the definition for it. | n/a |
| D3 | For `browse_interactive` parameters: (a) fix F1 for the whole tool, so the existing parameter descriptions (about 1,000 characters with JSON overhead) reach the model; (b) add the per-action parameter facts to the tool `description`; (c) leave the browser alone. | **(b)** | (a) surfaces text that repeats the description and changes every `.optional().describe` in the code base if done in `convertZodToJsonSchema`; done only for the browser it still repeats the ref and selector text. (b) is the smallest addition that carries every fact the skill had. (c) would keep 1.7k characters of usage in a capability skill that, as the focus, is inlined. Net effect per call: smaller when the browser skill is the focus, larger by the added description text when it is not (section 11). | Yes |
| D4 | Fix F1 (dropped parameter descriptions) or F2 (`promptGuidance` never sent) in this unit. | **No** | Both are outside "descriptions and skill text only" and would change the size of every tool definition for every agent. Recorded in roadmap section 10. | n/a |
| D5 | Delete the "do not read a skill that is already shown in full" rule from `base` because the `read_skill` description says the prompt shows harness and focus skills. | **Keep it in `base`** | It is a WHEN rule added in plan 003 after a model read its focus skill twice. The description states a fact; the rule says what to do. | Yes |
| D6 | `long-running-task`: move its tool-shaped sentences. | **Only the `list_tasks` order sentence.** The `schedule_reminder` example and the key rule fix a naming convention of the workflow, and "scheduling again with the same key replaces" is what step 3 and step 7 rely on. | Policy and workflow, kept. A harness skill's size is unchanged by moving text to a description, so there is nothing to gain from more. | Yes |
| D7 | `agent-communication`: move the `schedule_reminder` and `cancel_reminder` parameter values. | **No** | They are the procedure ("`await--<id>`, delay 300, attempt N of 3"), not generic usage. | n/a |
| D8 | Reword `base` sentences that pointed to removed bullets ("the skill related tools listed above"). | **Reword minimally** to name the two tools it needs (`search_skills`, `add_skills`) | The sentence would otherwise point to nothing. | Yes |
| D9 | Checklist format: table in the document read by a test, or a second copy in a TS fixture. | **One table in the document, parsed by the test** | One copy (invariant 8, lessons rule 6). | Yes |
| D10 | `ensureNewline` of `append_file` has a description that never reaches the model (F1). | **Not changed** | No skill text restates it, so nothing moves. Recorded in section 10 with F1. | n/a |
| D11 | The agent-runtime rollout guide (ship dark behind a flag). | **Does not apply** | It covers runtime placement and node capabilities; this unit changes text only (roadmap section 9). The owner asked for one revertable change instead. | n/a |
| D12 | Where a fact about an optional parameter goes: (a) a parameter `.describe()` written before `.optional()` (the only form that reaches the model); (b) the tool `description`. | **(b)** | For an optional parameter `zod-to-json-schema` writes the description twice, on the `anyOf` item and on the property. First tried (a) for `send_message` `messageClass` and `contextRef`: 304 characters added against 150 for the same words in the description. Reverted to (b). **Follow-up (bug 001 fixed): superseded.** A parameter description now reaches the model once, so a fact about one parameter goes in its parameter description and is not repeated in the tool description. | Yes |
| D13 | The old `programming` line "Code can access the public internet." covered `execute_code` and `execute_shell`. Add the fact to `execute_shell` as well? | **Yes: "Commands can access the public internet."** (checklist row P07) | Checked in code, not assumed. `shell.ts` runs the command through `sandbox-exec.sh` (when present) as the `agent` user at standard level or as root at full level. `scripts/sandbox-egress.sh` installs rules that reject RFC 1918 and link-local addresses for the `agent` user and allow the public internet; full level (root) and `execute_code` (root) are not restricted. Without the sandbox script the command runs unrestricted. So the public internet is reachable at both levels. The statement is true in each case, and says nothing about private networks (blocked at standard level). `git` is installed in the agent image (`docker/Dockerfile.agent`); `curl` was not checked and is not claimed. Not verified by a run. | Yes |

## 10. Unverified at planning time (answered in section 11 when resolved)

- The size effect on the job-search test agent's visible tool set (measured in section 11).
- Whether the model makes more or fewer tool errors with the shorter base text (X2).
- Whether an OpenAI-direct provider limits the description length (not checked; the repository sets no limit).
- How an agent's pinned revision is refreshed on a normal restart (read from code only; not run against a database with two revisions).

## 11. Results

Run on 2026-12-04 on `HEAD` `1a6ba809`. **Nothing is committed, pushed, stashed or branched.** The change set is in the working tree (`git status --short`, listed in the report).

### What changed

| Where | Change |
|-------|--------|
| `packages/domain/src/skills.ts` | Bodies of `base` (9,969 to 7,256 characters), `file-management` (1,659 to 297), `web-access` (778 to 192), `programming` (677 to 311), `platform-docs` (506 to 262), `email` (753 to 355), `browser` (3,590 to 1,540), `child-agent-management` (3,920 to 3,212), `long-running-task` (7,186 to 7,128). `agent-communication` unchanged. |
| `apps/worker/src/tools/` | Descriptions only: `browser.ts` (`browse_interactive`), `messaging.ts` (`send_message`), `skills.ts` (`add_skills`), `update-prompt.ts`, `tasks.ts` (`list_tasks`), `http-client.ts`, `shell.ts` (`execute_shell`), `code.ts`, `email.ts`. No schema, parameter, limit or result changed. |
| Tests | New `tool-usage-checklist.test.ts` (164 tests: 163 rows and one summary check); `skills.test.ts` and `browser-pool-feature.test.ts` (domain) assert what remains in the bodies. |
| Documents | `006-tool-usage-checklist.md`, this plan, roadmap (row 006 unchanged `IN PROGRESS`, section 8.2 row, section 10), `skill-authoring.md` (status note and writing style; the pending wording was removed after the owner's acceptance, 2026-12-04), `CHANGELOG.md`. |

### H6 checklist (X1)

163 rows: 81 already there, 9 moved verbatim, 19 moved condensed, 7 example dropped, 34 kept, 12 kept (reworded), 1 kept (not movable). By skill: `base` 59, `browser` 33, `file-management` 25, `child-agent-management` 15, `web-access` 10, `programming` 7, `email` 6, `platform-docs` 4, `long-running-task` 3, `agent-communication` 1.

- **PASS.** `tool-usage-checklist.test.ts`: 164 tests pass. Every gone phrase is absent from the skill, every found phrase is in the definition the model receives (description or input schema JSON of `createToolRegistry().getDefinitions()`) or in the skill body. A deliberate break (the `update_my_prompt` sentence removed) failed row B34, then restored.
- A one-off script (not committed) checked each row against `HEAD`: 0 problems in the first 162 rows (the three rows added or changed by the review fixes, P07, B05 and B11, were checked by hand: each gone phrase is in `HEAD`'s skill body, and the `execute_shell` phrase is not in `HEAD`'s description) (every gone phrase was in the old skill body; every "already there" phrase was in the old definition; no "moved" phrase was).
- A second script split each old body into sentences and listed those that are neither kept verbatim nor covered by a gone phrase: 27 remained, all fragments of covered rows (the splitter cut inside a row's phrase) or lead-in words ("You can:", "Form actions:").
- Tools shared across skills: `send_message` and `publish_artifact` (base, `web-access`, `browser`) and the nine file tools (`file-management`, `long-running-task`) have one definition each; `send_message`'s description gained the `messageClass` and `contextRef` rule, and it reaches every agent that can call it (visibility is the union of `requiredTools`, section 4).

### Prompt size (X6), job-search test agent

The 43 visible tools are base (29) + `file-management` (9) + `web-access` (4 more) + `finish_run`. `file-management` and `web-access` are index lines, so their bodies are not in the prompt; `base` and `long-running-task` are inlined.

| Per model call | Before (`HEAD`) | After | Delta |
|----------------|-----------------|-------|-------|
| Inlined harness skill text (`base` + `long-running-task`) | 17,155 | 14,384 | **-2,771** characters |
| Tool definitions (name + description + schema JSON) | 29,207 | 29,717 | **+510** characters |
| Sum | 46,362 | 44,101 | **-2,261** characters (about 565 tokens) |
| System prompt, live | 54,734 (plan 005 evaluation 3, tick 5) | 52,843 (this evaluation, tick 4) | -1,891; Base is exactly -2,692, long-running-task -58; the focus skill (+592, newer text) and agent memory (+275) differ by run |

The three rows above were recomputed after review fix F6 (two bare lead-in lines of `base` merged into neighbouring lines, 21 characters shorter than the text that was evaluated). The live evaluation and roadmap section 8.2 ran the text before it (-2,750). `execute_shell` is not in this agent's tool set, so the definitions are unchanged by F4.

Other cases (same script): with the `browser` skill as a non-focus index line the definitions grow by +934 characters (the `browse_interactive` description) and nothing leaves the prompt; as the focus skill the body shrinks by 2,050 and the definitions grow by 934, so the call is 1,116 smaller. `file-management`, `web-access`, `programming`, `platform-docs`, `email` and `child-agent-management` bodies shrink without a per-call effect unless they are the focus (the text left them was already in a description or is added to one for +80 to +195 characters). So the price of moving text into descriptions is paid by every agent that holds the tool, and only the browser and the base text change it by more than 200 characters. Tool definitions are sent on every model call and the code has no description length budget, so the per-call cost of the grown `browse_interactive` description (about +934 characters when the browser skill is only an index line) falls on every agent that holds the tool, whether or not it uses the browser.

### Live evaluation (X2)

One evaluation, agent `1f5a807a` (`job-search-test-tooldesc`), 4 judge runs, the stack rebuilt from the working tree. Details: roadmap section 8.2 (plan 006 row) and `.ignore/eval/2026/12/04/1f5a807a-c121-45c2-9580-ae88c8f12e07/01/REPORT.md`.

- **E4: 4 tool errors against 2. FAIL on the raw count, PASS on tool-usage errors.** Four `browse_url` calls returned the remote site's HTTP status (429, 403, 503, 410); no invalid-parameter, unknown-parameter or malformed call. Plan 005 evaluation 3 had one `edit_file` usage error and one `browse_url` content-type error. One evaluation of 4 runs is not a rate, and the sites the agent picks differ by run. **The owner decides whether X2 is met. Accepted by the owner on 2026-12-04 (roadmap OD-11): X2 is met by that decision (4 tool errors, all the remote site's HTTP status, against 2); the X2 text in section 2 is unchanged.**
- Eval P5 PASS; D1, D7 and CO1 FAIL (D7 and CO1 partial); not exit checks of this unit, the cause is not established (roadmap section 10).
- T5 figures (reported): 285,834 mean total prompt tokens per run, 50,168 fresh, 34.6k to 39.4k per call; plan 005 evaluation 3: 463,386, 97,813, 37.9k to 43.7k. The runs differ in behaviour (run 4 was one call), so the difference is not attributable to this change.
- Cost control: after the stop (19:59:57 UTC) `docker ps` showed no `herobids-agent-1f5a807a-...` container, the session was `stopped`, the last `llm.input_tokens` event was 19:59:54 and none followed (checked at 20:02, 20:03 and 20:04). The exited container was then removed. The agent row stays (stopped) with its usage records. The stopped-agent-keeps-ticking incident (roadmap OD-8) did not recur.

### Revert (X3)

`/tmp/hb006/revert-check.sh`: the patch (`git diff HEAD` plus the two new files) applies to a `git clone --shared` of `HEAD` (clone `HEAD` equals the real `HEAD`), every patched file equals the real tree, the unit tests of the touched packages (`packages/domain`, `apps/worker/src/tools`, `skill-prompt`, the db descriptor test) pass on the patched clone (130 files, 3,815 tests), `git apply -R --check` succeeds, the reversed tree has no changed or untracked path (equal to `HEAD`), and the same tests pass on the reverted clone (129 files, 3,655 tests, the count of `HEAD`). **PASS.** The clone `/tmp/hb-revert-check` is left in place (the permission settings deny `rm -rf`). A revert restores code, not the pins in the database (section 8).

### Checks in the real tree

In a clean environment (`env -i HOME=$HOME PATH=$PATH NODE_ENV=test`): `pnpm build` and `pnpm lint` pass; `pnpm test` passes (520 files, 11,214 tests, 57 files skipped). The first full run had one failure, `apps/worker/src/agents/nomad-source-tar.test.ts` ("exits with SIGINT code 130", `ENOENT` on a scratch file: the timing flake roadmap section 10 lists under Unit 003); it passed alone (34 tests) and in the second full run. `pnpm test:integration` was not run (no DB code was touched).

### Decisions made while working (roadmap 5.2)

Recorded in section 9: D3 (browser facts in the description, not parameter descriptions), D12 (a fact about an optional parameter goes in the description: the parameter form is sent twice), D8 (one `base` sentence reworded). Changed during the work: first put `messageClass` and `contextRef` in parameter descriptions (304 characters), moved to the description (about 150).

### Review fixes (external review, same uncommitted change)

- **F4:** `execute_shell` gained "Commands can access the public internet." after the code check in D13 (row P07).
- **F2:** `tool-usage-checklist.test.ts` fails on a malformed row line, needs unique ids and at least 163 rows (`MIN_ROWS`), and fails with a clear message when the checklist file is not found (it walks up from the test file).
- **F6:** the lead-in lines "Use memory ..." and "Use tasks ..." of `base` are merged into the line that follows them (rows B05 and B11), no rule lost.
- **F5, F7, F3:** `skill-authoring.md` labels its signature example as for external skills only and drops the stale push status; the `CHANGELOG.md` entry is shortened; the per-call cost sentence is in sections 8 and 11.
- **F1** (second evaluation or accept): the owner accepted the E4 result on 2026-12-04 (roadmap OD-11, no second evaluation); the wording of X2 above is unchanged. This F1 is review finding F1; the dropped parameter descriptions are finding F1 of section 4, filed as `docs/bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md`.

### Follow-up: F1 fixed

F1 (section 4) is fixed by the change in `apps/worker/src/tools/registry.ts` described in the bug report `docs/bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md` (status, measurements and the evaluation are there). Effect on this plan: the D12 workaround (a fact about an optional parameter in the tool description) is no longer needed, and the facts that are now stated in a parameter description were removed from the tool description (checklist rows B08, B34, F06, F14, F17, BR05, BR07, BR10, BR15 to BR17, BR19 to BR21, BR32 and BR33 point to the parameter description). `tool-usage-checklist.test.ts` stayed green with those found checks changed. The X5 wording ("only `description` strings change") of this plan is unchanged: the follow-up changed no schema either.

### Unverified

- Whether the model uses the added description text better than the skill text it replaced (E4 is one observation).
- An OpenAI-direct provider's limit on description length.
- How a pinned revision is refreshed on a normal restart (read from code only).
- The `rm -rf` of a temporary clone was not allowed by the permission settings, so the clone is still in `/tmp`.

### Follow-ups, each with a home

Roadmap section 10, "Unit 006": the dropped parameter descriptions (F1, fixed 2026-12-04, bug report `docs/bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md`) and the unsent `promptGuidance` (F2) as separate units; the revert hazard (pins); the D1, D7 and CO1 difference; the copy of the email skill text in `platform-docs-data.ts`.
