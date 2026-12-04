# 003: Focus skill and skill index

**Status:** tracked in [000-roadmap.md](./000-roadmap.md) (plan 003); not recorded here. Written in full on 2026-12-04, before coding (roadmap 5.1 step 3).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §2 (one focus skill), §3 (the skill index), §5 (prompt order) and §4 for whole-skill reads.
**Depends on:** [001](./001-skill-requirements.md) (the `dependency` assignment source and the per-skill requirement state), [002](./002-system-skill-classes.md) (`getSkillClass`, `getProvidedRequirementWords`).
**Related:** [skill-authoring.md](../../../../../tech/agents/skill-authoring.md), [skill-requirements.md](../../../../../tech/agents/skill-requirements.md).

## 1. Goal

The system prompt carries the harness skills, a one-line index of every assigned skill that is not inlined, and one focus skill in full. The agent reads any other skill with `read_skill`. The creator chooses the focus skill. The agent can switch it with `set_focus_skill`: for the current run only when the creator chose it, for good otherwise.

## 2. Definition of done (frozen when coding starts)

The roadmap's exit check for plan 003 (its section 6) and the stub's exit check, unchanged. Done is a behaviour of the running system on local docker compose.

**H3, focus rules.** Checked on saved prompts, tool results and visible tools around a switch and a restart.

| # | Behaviour |
|---|-----------|
| H3.1 | The creator's focus is inlined; every other capability skill is an index line. |
| H3.2 | With a creator-set focus, `set_focus_skill` reports scope `run`, and the next tick's prompt shows the creator's focus again. |
| H3.3 | With a default focus, the switch is persistent and survives a restart. |
| H3.4 | Removing the focus skill removes the focus. |
| H3.5 | A skill named in the goal text does not become focus. |
| H3.6 | Switching focus leaves the visible tool set unchanged. |

**H4, whole skills.** `read_skill` reads any assigned skill: system, user and external.

**Plan-specific additions** (they do not replace or weaken the above):

| # | Behaviour |
|---|-----------|
| F1 | The focus is stored with the assignment, at most one per agent (a database constraint, not a convention). A full-replace PATCH that omits the focus keeps it. Removing the skill removes the stored focus with its row. |
| F2 | The creator chooses the focus through the agent API (create and PATCH), the agent form (create and edit), blueprints (carried and applied on instantiate) and `create_child_agent`. A focus that is not among the granted skills, or is a harness skill, is refused. |
| F3 | The default rule: the first assigned capability skill by order, excluding `dependency` and `agent_self` assignments. No such skill means no focus. |
| F4 | `update_my_prompt` can set the focus together with a job change. |
| F5 | The prompt order is ADR 020 §5: identity, harness skills, `## Skills` index (with plan 001's requirement state), the focus skill, `## Your Job`. Index description length is operator config with a ceiling. |
| F6 | `loadedBodies` no longer feeds rendering. A skill read in a run is in that run's history only. A repeat read in the same run does not repeat the body (bug 2026/11/15/001 stays fixed). |
| F7 | The "check your children every run" duty still reaches an agent that has children, whichever skill is the focus. |
| F8 | The base skill text, `skill-authoring.md`, the evaluator and `CHANGELOG.md` describe the new model. |

## 3. Non-goals

- Reads by lines and files (plan 004). `read_skill` here returns a whole body, as today.
- Skill content in other repositories (005), tool usage moved into tool descriptions (006).
- No summary, outline or size bound of the focus skill (owner, 2026-12-04: ADR 020, OD-1).
- No change to which tools are visible (invariant 2).
- No change to how `dependency` assignments are made (plan 001).
- No web UI for blueprint skills: the web has no blueprint authoring form with skills today (section 4). The blueprint API and storage carry the focus.

## 4. Current state (verified in source on 2026-12-04)

`HEAD` was `0055b6b5`. Paths first, symbols second; line numbers drift.

| Fact | Where |
|------|-------|
| `buildSystemPrompt` renders identity, then **every** skill block in descriptor order (`BASE_SKILL` first), then `## Your Job`. System and user skills are inlined; an external skill is name, description and a `read_skill` hint until loaded. A loaded body comes from `externalSkills.loadedBodies` (memory, lost on restart). The prompt is built once per tick by `composeSystemPrompt` (`agent.ts`). | `apps/worker/src/runtime-composition.ts` `renderSkillPromptBlock`, `buildSystemPrompt`; `agent.ts` |
| `loadedBodies` readers: `renderSkillPromptBlock`, `externalSkillSession.markLoaded` / `isLoaded` (`agent.ts`), `read-skill.ts`, tests. `ExternalSkillSessionState` is built in `createRuntimeCompositionState`. The `ToolContext.externalSkillSession` type is in `packages/domain/src/tools.ts`. | grep |
| `read_skill` refuses `system/*` (`skill.not_external`) and anything unassigned; for an external skill it reads the installed `SKILL.md` (installing it if missing), calls `markLoaded` and returns `instructions`. A repeat call returns `alreadyLoaded` (bug 2026/11/15/001). `load_skill` composes `add_skills` and `read_skill` and shares `checkSkillRefForRead`. `read_skill` and `load_skill` are in `DURABLE_TOOL_NAMES`. | `apps/worker/src/tools/read-skill.ts`, `load-skill.ts`; `structured-tool-loop.ts` |
| `agent_skills` has `order_index`, `assignment_source` (free text) and `requirements_resolved_for`. `syncAgentSkillAssignmentsInTx` deletes rows not in the new set, upserts the rest and, **on conflict, updates only `skill_revision_id` and `order_index`**, so a new column survives a PATCH unless the delete removes its row. It is called by: POST and PATCH `/agents`, `agent-interactivity.ts`, the broker's add and remove. `agent-instantiation-service.ts` inserts fresh rows (blueprint and go-live). | `packages/db/src/skill-assignment.ts`; `apps/api/src/routes/agents.ts`; `apps/worker/src/agents/agent-message-broker.ts` |
| `blueprint_revision_skills` has `order_index` and a composite FK to `skill_revisions`. It is written by `blueprints.ts` (create, new revision, fork), `agents.ts` (publish an agent as a blueprint), `agent-blueprint-sync-service.ts` (two places) and `blueprint-repository.ts`. `BlueprintSkillRefSchema` is `{ skillId, skillRevisionId }`. | files named |
| The agent API takes `skillIds` (slugs or ids, resolved by `resolveSkillSlugs`) on POST and PATCH, and returns `skillIds` on GET. `create_child_agent` posts to the same `POST /agents` route (the API derives lineage from the agent key). A child create checks grants of `skillIds`. | `apps/api/src/routes/agents.ts`; `apps/worker/src/tools/agent-creation.ts` |
| The web form holds `skillIds: string[]` in `AgentFormState`, picks skills with `SkillPicker` (checkbox list of `Skill` rows from `GET /skills`) and sends them in `agent-payloads.ts`. The web has **no** blueprint form with skills; `BlueprintSkillRef` is only a type. | `apps/web/src/features/agents/*`; `apps/web/src/lib/blueprint-types.ts` |
| The descriptor reaches the agent twice: in `AGENT_CONFIG` (`agentConfig.runtimeDescriptor`, JSON) at start, and through `agent.runtime.config_update` (`updateRuntimeDescriptor` replaces the whole descriptor). Inside the runtime `onSkillsChanged`, start-up requirements and `applyCapabilityDescriptor` replace the capability fields one by one. A new descriptor field must be copied at each of those sites. | `agent.ts`; `agent-runtime-refresh.ts`; `agent-session-manager.ts` |
| The visible tool set is the union of the assigned skills' `requiredTools` (`formatVisibleTools`, `runtime-tool-visibility.ts`). `read_skill`, `load_skill` and `update_my_prompt` are in `BASE_SKILL.requiredTools`. The runtime-authorised set also needs a `KNOWN_AGENT_TOOL_NAMES` entry and a tool metadata entry (`packages/domain/src/tools.ts`), a registration (`apps/worker/src/tools/index.ts`) and, for a brokered tool, a message type, payload schema, `CAPABILITY_BY_MESSAGE_TYPE` entry and capability grant. | grep of `update_my_prompt` |
| The worker never writes `agent_skills` itself: an agent write goes through the broker (`manage_agent_skills`, `update_prompt`). The broker is the authority. | `agent-message-broker.ts` |
| `child-agent-management` is the only user-only skill, now a capability skill (plan 002). Its text says "Each tick/session check the child agents you have". The runtime reads the child count every tick (`refreshAgentPlatformToolExposure`, `getOwnAllowance`) but keeps only the tool exposure, not the count. | `skills.ts`; `agent.ts` |
| `docs/bug-reports/` holds one report this change interacts with: **2026/11/15/001** (repeat `read_skill` duplicated the body in history; fixed by the `alreadyLoaded` short-circuit, which relies on the body being in the system prompt). With `loadedBodies` gone, that short-circuit must become "already read in this run". The other hits (2026/11/14/002 durable results, 2026/11/14/003 `ext:` refs, 2026/10/05/004 baseline) are kept: `set_focus_skill` joins `DURABLE_TOOL_NAMES`; refs are still normalised with `normalizeSourceRefToSlug`; the descriptor is still changed without a tool visibility pass (in place, see 5.5 step 4). | searched 2026-12-04 |
| `git log` of `runtime-composition.ts`, `read-skill.ts` and `skill-assignment.ts` holds no fix that interacts with this change beyond plans 001 and 002 (`8241d765`, `0055b6b5`). | `git log` |

**Differences from the stub.** (1) The stub says `loadedBodies` has "readers": it has two production readers and both go. (2) "How the web form sends skills": ids only; there is no blueprint skill UI, so "blueprint UI" is storage, API and types only. (3) The stub asks whether a run-scoped focus needs more than a durable tool result and one line: it does not (section 5.5).

## 5. Design

### 5.1 Storage

One migration, generated with `drizzle-kit generate` (journal consistent):

- `agent_skills.focus_source text NULL`, a check constraint `focus_source IN ('creator','agent')`, and a **partial unique index** `uq_agent_skills_one_focus` on `(agent_id) WHERE focus_source IS NOT NULL`. At most one per agent is a database fact. `creator`: chosen by the creator. `agent`: set by the agent with `set_focus_skill` while no creator focus existed.
- `blueprint_revision_skills.is_focus boolean NOT NULL DEFAULT false` and a partial unique index on `(blueprint_revision_id) WHERE is_focus`.

The default focus is **not stored**: it is computed (5.2), so it follows the assignment order and needs no write.

`syncAgentSkillAssignmentsInTx` is unchanged in what it keeps (the conflict `set` does not touch `focus_source`), and gains an optional `options.focusSkillId` (`undefined`: leave as is; `null`: clear; id: set `creator`, clearing any other first, in the same transaction). A focus that is not in the assignments throws: callers validate first and return a 400.

### 5.2 Choosing the focus (pure, domain)

New `packages/domain/src/skill-focus.ts`:

```ts
type FocusSource = 'creator' | 'agent' | 'default';
interface FocusCandidate { skillId; orderIndex; assignmentSource; storedFocus: 'creator' | 'agent' | null; skillClass }
function resolveFocus(candidates): { skillId: string; source: FocusSource } | null
function checkFocusChoice(skillId, assigned: { id; skillClass? }[]): { ok: true } | { ok: false; code: 'focus.not_assigned' | 'focus.harness' }
```

Rule: a stored focus on a capability skill wins; else the first capability candidate, by `orderIndex` then skill id, whose `assignmentSource` is not `dependency` or `agent_self`; else none. A stored focus on a harness skill is ignored (it cannot be written, but a class change must not break an agent). The class is read through `getSkillClass`.

`resolveRuntimeCapabilityDescriptor` selects `order_index`, `assignment_source`, `focus_source` and the skill slug, and adds `focus` to the `RuntimeCapabilityDescriptor`. `RuntimeDescriptor.focus` carries it to the runtime (optional field, so an older descriptor means "no focus": see risks). The API computes the same value for `GET /agents/:id` (`focusSkillId`, `focusSource`) with the same function.

### 5.3 Creator choice

| Surface | Change |
|---------|--------|
| `POST /agents` | `focusSkillId?: string` (slug or id). Resolved like `skillIds`; must be among the resolved skills and not a harness skill, else 400 `validation_error`. Stored as `creator`. Absent: no stored focus, the default rule applies. |
| `PATCH /agents/:id` | `focusSkillId?: string \| null`. Omitted: unchanged (survives the full replace). `null`: clear the stored focus (back to the default rule). A value: validated against the merged skill set, stored as `creator`. |
| `GET /agents`, `GET /agents/:id` | `focusSkillId: string \| null`, `focusSource: 'creator' \| 'agent' \| 'default' \| null`. |
| `GET /skills` | Each row gets `skillClass` (`harness` for the three harness system skills, else `capability`), so the form can offer only capability skills. |
| `create_child_agent` | `focusSkillId?: string` (`skillIds` entry). Passed to `POST /agents`; the existing grant check on `skillIds` is unchanged, and the API refuses a focus outside the granted set. |
| Blueprints | `BlueprintSkillRefSchema` gains `focus?: boolean`. At most one per revision (400 otherwise); the pinned skill must be a capability skill. Stored in `is_focus` by every writer (create, new revision, fork, publish an agent, agent sync). Instantiate and go-live write the agent's `focus_source = 'creator'` for it. A blueprint's focus is the creator's choice for the agent that adopts it. |
| Agent form | A focus selector in the skills section. It lists the selected capability skills, pre-selects the first one the user picked and submits it (ADR 020 §2: "submitting the form counts as the creator's choice"). **Create** always sends it when a capability skill is selected. **Edit** pre-selects the agent's effective focus and sends `focusSkillId` only when the user changed it, so saving an unrelated edit does not turn an agent-chosen or default focus into a creator-set one. |

### 5.4 Rendering

`buildSystemPrompt` order (ADR 020 §5): identity, harness skill blocks, `## Skills` index, the focus block, `## Your Job`, then the rest unchanged.

- **Harness skills** (`isHarnessSkill`, includes `base`): `## Skill: <name>` and the instructions, in descriptor order, exactly as today.
- **Index:** one entry per assigned capability skill that is not the focus, in descriptor order. Entry: `` - `<ref>`: <name>. <description> `` with the description cut at `agentRuntime.skillIndex.descriptionMaxChars` (a `…` marks a cut). Then, on the same entry: a status when something is wrong (`unavailable: install failed this session`; `no ready <family> connection yet` for a skill whose capability family is not ready), `provides: <words>` for a system skill (`getProvidedRequirementWords`), and under it plan 001's requirement lines for an external skill. `<ref>` is what `read_skill` takes: the source ref, else the slug, else the id. A header line says that the skills are not shown in full and are read with `read_skill`. The section is absent when there is nothing to list.
- **Focus block:** `## Focus Skill: <name>`, one line saying who chose it and what `set_focus_skill` does (creator: current run only; agent or default: lasting), then the body. An external skill's body is read from the installed `SKILL.md` before each prompt build (a failed read is stated in place of the body, never skipped). With no focus and at least one capability skill the index header says so.
- The per-run override is not in the system prompt (5.5).

### 5.5 `set_focus_skill`

Brokered, like `update_my_prompt`: message type `agent.set_focus_skill`, payload `{ skill, requestMessageId }`, reply on a Redis list, capability `set_focus_skill` (enabled, brokered, **no new limit** (invariant 4: a literal limit would need config)).

1. The tool resolves the ref against the assigned skills (source ref, slug, id), refusing an unassigned or harness skill.
2. The broker re-reads the stored focus (authority; the runtime's view can be stale). **Creator focus stored:** nothing is written; reply scope `run`. **Otherwise:** it writes `focus_source = 'agent'` on that skill (clearing the old one) and replies scope `persistent`. The reply carries `focus` (what the next run will use).
3. The tool returns, as a durable result: `scope`, `focus`, `creatorFocus`, the new skill's body, and a sentence saying when it takes effect. `set_focus_skill` joins `DURABLE_TOOL_NAMES`.
4. On `persistent` or `run` alike the runtime sets `runtimeDescriptor.focus` to the reply's `focus`. The descriptor is mutated in place, on purpose: a new descriptor object would make tool visibility re-baseline, and the focus never changes tools (ADR 020 §2). No database read. The prompt is not rebuilt mid-run (ADR 020 §2), so the current run's prompt keeps the old focus block and the result is the one line the agent sees.

**Answer to the stub's question:** a run-scoped focus needs nothing beyond that durable result. No per-run state is kept: the next tick builds the prompt from `descriptor.focus`, which for a creator focus is the creator's choice by construction (H3.2). The reply's `focus` also corrects a stale runtime view when the creator changed the focus after the agent started.

**`update_my_prompt`** gains `focusSkill?: string`. The broker validates it (assigned, capability) and stores `creator` in the same step as the prompt. The tool description already says to use it only when the user asks, which is the "creator-approved job change".

### 5.6 `read_skill` for every assigned skill

`read_skill({ ref, refresh? })` resolves the ref against the assigned skills (any kind, harness included). The `skill.not_external` refusal goes. Body: an external skill from its installed `SKILL.md` (install if missing, as today); a system or user skill from the resolved definition. The result adds `name`, `skillClass` and `inSystemPrompt` (true for a harness skill and the focus). `loadedBodies`, `markLoaded` and `isLoaded` are removed.

A repeat read of the same skill **in the same run** returns a pointer instead of the body (bug 2026/11/15/001); `refresh: true` returns it again. "Same run" is a per-tick set cleared at tick start (`ToolContext.skillSession`). `load_skill` follows `read_skill` and accepts any ref.

`ToolContext` gains `skillSession` (`assignedSkills()`, `focus()`, `applyFocus()`, `markRead()`/`hasRead()`), wired in `agent.ts` to the live runtime state. `externalSkillSession` keeps its external-only members.

### 5.7 The children-check duty (decision C1)

A context provider `children` in `RUNTIME_CONTEXT_PROVIDERS` (static section, so it lands in `## Runtime Context`). It renders when `state.context.childCount > 0`, the agent holds `child-agent-management`, and that skill is not the focus (its body already says it). Text: how many children, and "Check them at the start of each run with `list_child_agents`; `read_skill` `system/child-agent-management` for how to manage them." The runtime stores `childCount` in `state.context` from the allowance it already reads every tick; a failed read stores nothing and the block is absent (fail closed, as the tools are).

### 5.8 Configuration

One limit: `agentRuntime.skillIndex.descriptionMaxChars` (default 300, ceiling 1000), schema default plus `config/default.yaml`, passed to `buildSystemPrompt` as an optional argument (absent: no cut, only for callers that pass no config, such as tests). No environment variable, so no `.example` change. Third-party descriptions are untrusted text (invariant 6), so the cut is a bound, and a cut is marked.

## 6. Phases

Each phase ships on its own and leaves the system working (invariant 7). Phases 1 to 3 add no behaviour a user can see.

### Phase 1: domain and storage (no behaviour change)

- `skill-focus.ts` and tests; `RuntimeDescriptor.focus`, `RuntimeCapabilityDescriptor.focus`.
- Schema, migration (`drizzle-kit generate`), `syncAgentSkillAssignmentsInTx` option, descriptor resolver, slug on resolved user skills.
- **Exit:** unit and db tests pass; PATCH keeps the focus; nothing reads it yet.

### Phase 2: creator choice (API, create_child_agent, blueprints, form)

- Agent API fields, `GET /skills` `skillClass`, validation; blueprint schema, writers and instantiate; `create_child_agent` parameter and port.
- Web: focus selector in create and edit, payloads, types, component tests.
- **Exit:** api integration and component tests pass. The prompt is still unchanged.

### Phase 3: rendering and tools

- Renderer (5.4) and config (5.8); `set_focus_skill` tool, message type, payload, broker handler, capability grant, tool metadata, base `requiredTools`; `update_my_prompt` focus; `read_skill`, `load_skill` (5.6); `skillSession`; descriptor copy sites; children block (5.7).
- Base skill text rewritten for the new model (`skills.ts`).
- **Exit:** worker and domain tests pass.

### Phase 4: documents and checks

- `skill-authoring.md` (status note, how focus is chosen), `skill-requirements.md` (index line), `CHANGELOG.md`, the evaluator (focus checks), a runbook line if one lists tools.
- **Exit:** links resolve; no document restates a rule it can link to.

### Phase 5: verify

- `pnpm lint`, `pnpm build`, `NODE_ENV=test pnpm test`, `pnpm test:integration` (throwaway Postgres and Redis).
- Live H3 and H4 on local docker compose (section 7.2), then the measurement row (roadmap 5.1 step 7).

## 7. Tests

### 7.1 Automated

| Layer | Test |
|-------|------|
| domain | `resolveFocus`: stored creator wins; stored agent used; default skips `dependency` and `agent_self`; default skips harness; default uses `order_index` then id; none when no candidate; a stored focus on a harness skill is ignored. `checkFocusChoice`: not assigned, harness, ok. |
| domain | Blueprint schema: at most one `focus`; `focus` optional. Tool metadata for `set_focus_skill`; it is in `BASE_SKILL.requiredTools`. Config schema default and ceiling of `skillIndex`. |
| db | A second focus on the same agent is rejected by the index; `syncAgentSkillAssignmentsInTx` keeps `focus_source` on conflict, clears it with `focusSkillId: null`, replaces it with a new id, deletes it with its row, and throws for a skill outside the set. The resolver returns `focus` (creator, agent, default, none) and the slug. |
| api (integration) | POST with and without `focusSkillId` (stored `creator` or none); 400 for a skill that is not granted and for a harness skill; PATCH omitted keeps, `null` clears, a value replaces; PATCH removing the focus skill removes the focus; GET returns `focusSkillId` and `focusSource` (default included). Child create passes the focus through. Blueprint create, revision and fork keep `is_focus`; instantiate stores `creator`. `GET /skills` has `skillClass`. |
| worker: render | Order is identity, harness, index, focus, job. Harness skills are inlined, a non-focus capability skill is an index line (system, user, external), the focus is inlined (a system skill and an external body from disk), the focus is not in the index, no focus gives the stated hint, an unavailable external focus says so, a long description is cut at the limit with a mark, requirement lines sit on the index entry, a system skill shows its words, a skill with a not-ready family shows the status, a skill named in the goal text is not the focus (H3.5). **Replaces** "renders the same system prompt whether or not the skills carry a class": the class now changes the prompt, and the test asserts how. |
| worker: tools | `set_focus_skill`: creator focus gives scope `run` and the creator's focus in the result, the body is returned, nothing is written; default gives `persistent`; refuses an unassigned or harness skill; sets `descriptor.focus`; leaves the visible tool set unchanged (H3.6); repeat call in a run does not repeat the body. `read_skill`: system, user and external skills, harness included; unassigned refused; repeat in a run returns a pointer; `refresh` returns the body; `inSystemPrompt`. `load_skill` with a system ref. `update_my_prompt` with and without `focusSkill`. |
| worker: broker | `set_focus_skill`: creator focus stored gives `run` and no write; none gives `persistent` and a write; a harness or unassigned skill is refused; a capability denial path. `update_prompt` with a focus. |
| worker: children | The block appears with children and the skill, not without children, not without the skill, not when the skill is the focus. |
| web (component) | The selector lists only the selected capability skills, pre-selects the first picked, follows unselecting the focus skill, sends `focusSkillId` on create; on edit it sends it only after a change. |

### 7.2 Live checks (H3, H4), on the running system

Boundary on 8080 first, rebuild with `build-and-run.sh` (it rebuilds the agent image), a fresh `AGENT_NAME` per test agent. The skills repositories' `metadata.requires` commits were not pushed when this was written; the owner pushed them on 2026-12-04 (`origin/main` is now `0fc06d5` in `openaidom-skills` and `2cdb637` in `traderton-skills`), so a check that needs an external skill's requirements installs from GitHub. `build-local-skills-agent-image.sh build` then `apply` (and `restore` afterwards) is for skills commits that are not pushed (today only `openaidom-skills` `760505d`).

Agent A (creator-set): created through the API with two capability skills, `focusSkillId` the second. Agent B (default): created through the API with the same skills and no focus. Evidence per step: `GET /agents/:id`, the saved system prompt (`agent:prompt:<id>`), the tool results (`agent.tool.result` and the agent log), and the visible tool list in the prompt.

| Check | How |
|-------|-----|
| H3.1 | Prompt of A: focus block holds the creator's skill, the other skill is an index line. |
| H3.2 | A asks to call `set_focus_skill` for the other skill: result scope `run`, creator focus named; next tick's prompt again shows the creator's skill. |
| H3.3 | B calls `set_focus_skill`: scope `persistent`; `GET` shows `agent`; next tick's prompt shows the new focus; stop and start: still the new focus. |
| H3.4 | Remove the focus skill by PATCH: `focus_source` row gone, the skill absent from the prompt, the default rule applies. |
| H3.5 | A goal naming a skill that is not first: the prompt's focus is unchanged. |
| H3.6 | The tool list in the prompt before and after a switch is identical. |
| H4 | `read_skill` on a system skill, a user skill and an external skill each return a body. |

Cost control (roadmap 8.1 and the Unit 002 lesson): after **every** stop, `docker ps` shows no `herobids-agent-<id>`, `agent_runtime_sessions.status` is `stopped`, and no new `llm.input_tokens` events appear in `billing_usage_events`, before the next step or any delete. Models: `anthropic/claude-haiku-5.5`, 1-minute interval. To keep spend low, A and B are driven with a goal that makes the agent call the tool in its first run; the evidence is the first two ticks, then stop.

## 8. Risks

| Risk | Mitigation |
|------|------------|
| An agent started from an older descriptor (no `focus`) renders no focus block and indexes everything. | The renderer treats a missing `focus` as "no focus" and says so; the worker and the agent image ship together (`build-and-run.sh` rebuilds the image). |
| A new descriptor field is dropped at one of the copy sites. | Section 4 lists them; a worker test builds the prompt after each of: `onSkillsChanged`, `config_update`, start-up requirements. |
| The user edits the focus in the form while the agent runs; a PATCH does not signal the runtime. | Same as for skills (plan 001 6.4): it lands at the next start. The broker re-reads the stored focus at every `set_focus_skill`, so an agent never overrides a newer creator focus for longer than one run (invariant 1). |
| The focus skill's body is large. | Accepted (ADR 020: no bound). |
| `focusSkillId` on edit silently converts an agent-chosen focus into a creator one. | The edit form sends it only on a change (5.3). |
| A model stops reading skills because everything but the focus is an index line. | The base text and the index header say how to read; measured in the Phase 5 evaluation (H7 belongs to plan 005, not this plan). |
| The prompt cache prefix changes when the focus changes. | Accepted: the stable-prefix work was removed (OD-1, H2). |

## 9. Decisions (roadmap 5.2)

| # | Decision | Options and reason | Reversible |
|---|----------|--------------------|------------|
| C1 | The children-check duty lives in a **context block shown when children exist**, not in harness text. | Harness text puts a sentence in every agent's prompt, most of which have no children, and it would name tools they cannot see. The block shows only when it is true (children, the skill assigned, the skill not already inlined). The skill text keeps the full guidance; the block is a pointer. | Yes |
| C2 | The stored focus has two sources, `creator` and `agent`; the default is computed, never stored. | A single boolean cannot tell whether a switch is run-scoped. Storing the default would make the "first by order" rule go stale when skills are reordered. | Yes (migration) |
| C3 | When the focus skill is removed, the default rule applies afterwards. | Alternative: no focus until the creator picks one. ADR 020 §2 says the default applies "when the creator did not choose one", and the removed choice no longer exists. H3.4 is checked as "the focus row is gone and the skill is not rendered". **Flagged in the report as an interpretation.** | Yes |
| C4 | A blueprint's focus is the adopting agent's creator-set focus. | ADR 020 §2 lets blueprints carry a focus; the user who instantiates accepts the blueprint's configuration. | Yes |
| C5 | `update_my_prompt` with a focus stores `creator`. | ADR 020 §2 names it the lasting, creator-approved path. The tool already says "only when the user asks". | Yes |
| C6 | `set_focus_skill` is brokered with a capability grant that has **no limits**. | A rate limit is a literal; none is needed for a write that replaces one row. A limit can be added through config later. | Yes |
| C7 | No per-run focus state in the runtime; the run override lives in the durable tool result. | Answers the stub's question (5.5). Fewer states to go stale. | Yes |
| C8 | A repeat `read_skill` in the same run returns a pointer; `refresh: true` returns the body. `refresh` keeps its name and now means "even if already read this run". | Keeps bug 2026/11/15/001 fixed after `loadedBodies` goes. | Yes |
| C9 | `load_skill` accepts any ref (system too), through the same resolver. | `checkSkillRefForRead`'s only job was the `not_external` refusal that ADR 020 §4 removes. | Yes |
| C10 | The focus block heading is `## Focus Skill: <name>`; harness blocks keep `## Skill: <name>`. | A different heading makes "which one is the focus" unambiguous to the model and to the evaluator. | Yes |
| C11 | The description cut is operator config (`agentRuntime.skillIndex.descriptionMaxChars`, 300, ceiling 1000). | Invariants 4 and 6: a limit is config; third-party text is bounded. | Yes |
| C12 | The agent form's edit mode sends `focusSkillId` only on a change. | Keeps "submit counts as the creator's choice" for create, without relabelling an agent-chosen focus on an unrelated save. | Yes |
| C13 | The rollout guide's dark-ship rule does not apply, as for plans 001 and 002: it covers runtime placement and capabilities, and the roadmap records no flag for this program. | n/a | n/a |
| C14 | The agent-set focus (`agent`) is also the focus a default-focus agent keeps after a restart (H3.3), because it is stored. | H3.3 requires the switch to survive a restart. | n/a |
| C15 | The broker refuses an agent's `remove_skills` of the skill that holds a creator-set focus (`focus.creator_protected`). A user's removal is unaffected. `update_my_prompt`'s focus path is not changed. | Owner decision 2026-12-04: one simple guard. The agent keeps full authority over its other skills (agent mode purity: a creator-set focus is explicit creator configuration, not a hidden constraint). The check reads the stored focus in the same request, so a focus the creator set after the agent started is honoured. | Yes |

## 10. Unverified at planning time

- **Accepted limits of the creator's focus (owner decision 2026-12-04).** ADR 020 §2 says the agent cannot permanently replace a creator-set focus, and says removing the focus skill removes the focus. It does not say whether the agent may remove its own focus skill. The owner decided on one simple guard (decision C15): the broker refuses an agent's `remove_skills` of the skill that holds a creator-set focus (`focus.creator_protected`; the message tells the agent to ask its creator, for example with `send_message`). A user's removal through the API or a PATCH is unaffected, so H3.4 holds: removing the focus skill removes the focus. **Accepted, documented, not changed:** `update_my_prompt` with `focusSkill` stores a creator focus and the broker cannot check that the user asked for it (the tool description says to use it only when the user asks), so the agent can still replace the creator's focus that way. The creator's focus is therefore a guarantee against removal and against `set_focus_skill`, and a default the agent honours against `update_my_prompt`. Both limits are in [skill-authoring.md](../../../../../tech/agents/skill-authoring.md). **Closed (plan 004 review):** the guard first reads the stored focus for a fast refusal, and the removal then checks again inside the sync transaction on the agent's skill rows read with a lock, in `orderIndex` order (`SyncAssignmentOptions.protectCreatorFocus`), so a creator focus stored in between is honoured.
- Whether `update_my_prompt` reaches the running agent's `goal` before a restart: the descriptor's `goal` is set at start and by `config_update`, and the broker writes only the database. The focus set by the same call does not depend on it: the tool applies the reply's `focus` to the runtime itself (5.5). Recorded as an observation; not changed here.
- Whether a 1-minute test agent calls `set_focus_skill` in its first run when the goal asks for it (model behaviour). The check only needs one call; if the model declines, the tool is driven by a second message.
- The index line length on a real `job-search` description (about 300 characters).
- `drizzle-kit generate` output for partial unique indexes and check constraints on this schema version: read the generated SQL before applying.

## 11. Result of the checks

Run on 2026-12-04. Build under test: `herobids` HEAD `0055b6b5` plus this unit's uncommitted tree. Stack rebuilt with `build-and-run.sh` (web on 8090, boundary on 8080), migration `0097` applied, worker on the local-skills image for the agent runs and restored to `herobids-agent:latest` afterwards.

### Phases

| Phase | State |
|-------|-------|
| 1 domain and storage | Done. `skill-focus.ts`, migration `0097_loose_tempest` (journal consistent; `drizzle-kit generate` reports no schema changes), `syncAgentSkillAssignmentsInTx` option, resolver, descriptor `focus` |
| 2 creator choice | Done. Agent API, `GET /skills` `skillClass`, blueprint `focus` and instantiate, `create_child_agent`, agent form (create and edit) |
| 3 rendering and tools | Done. Renderer, `agentRuntime.skillIndex.descriptionMaxChars`, `set_focus_skill`, `update_my_prompt` `focusSkill`, `read_skill` and `load_skill` for every skill, `skillSession`, copy sites, `## Child Agents` block |
| 4 documents and checks | Done. `skill-authoring.md`, `skill-requirements.md`, base text, evaluator P7 and P8, `CHANGELOG.md` |
| 5 verify | Done, see below. One change after the first live evaluation: a sentence of the base text (see "Measurement") |

### Automated

- `pnpm build`, `pnpm lint`: pass.
- `NODE_ENV=test pnpm test`: 515 files passed, 10,899 tests passed, 948 skipped. One file (`nomad-source-tar.test.ts`) failed once in a loaded full run and passed alone and in the repeat full run (timing; not this unit).
- `pnpm test:integration` against the throwaway Postgres (`hb-throwaway-pg`, port 55432) and Redis (56379), not the dev database: 20 files, 273 tests passed, including `agent-focus-skill.integration.test.ts` (17) and `agent-message-broker-focus.integration.test.ts` (9).
- Web component tests run in the full suite (`CreateAgentFlow.focusSkill.dom.test.tsx`, `EditAgentModal.focusSkill.dom.test.tsx`, `focus-skill.test.ts`).

### Live checks (local docker compose, `anthropic/claude-haiku-5.5`, 1 minute tick)

Agent A `h3-creator-153207` (`8ec68a0d`): skills file-management, web-access, a user skill, `openaidom/skills/job-search`; creator focus `web-access`. Agent B `h3-default-153207` (`57722b58`): file-management, web-access, job-search; no focus. After every stop: no `herobids-agent-<id>` container, session `stopped`, `llm.input_tokens` unchanged 40 s later.

| Check | Result | Evidence |
|-------|--------|----------|
| H3.1 | PASS | A, tick 1 prompt: `## Focus Skill: Web Access` with "Your creator chose this focus skill"; `file-management`, the user skill and `job-search` are lines of `## Skills` |
| H3.2 | PASS | A called `set_focus_skill` for the user skill: result `scope: run`, `creatorFocus` `system/web-access`, "lasts for this run only"; stored rows unchanged (`web-access:creator`); tick 2 prompt shows `Focus Skill: Web Access` again |
| H3.3 | PASS | B (default focus `file-management`, `focusSource: default`): `set_focus_skill` `system/web-access` gave `scope: persistent`; row `web-access:agent`; tick 2 prompt `Focus Skill: Web Access`; stop, start: tick 1 prompt of the new session `Focus Skill: Web Access` |
| H3.4 | PASS | A: PATCH without `web-access`: `focus_source` rows 0, `focusSource` `default` (`file-management`), the new prompt has no `web-access` skill and `## Focus Skill: File Management` |
| H3.5 | PASS | B's goal names `openaidom/skills/job-search`; the focus stays `file-management` (default rule), job-search is an index line |
| H3.6 | PASS | B: the `## Available Tools` section of the tick 1 and tick 2 prompts (before and after the persistent switch) is identical |
| H4 | PASS | A, one run: `read_skill` returned `ok` with `instructions` for `system/file-management` (system), `herobids/focus-check-weather` (user, marker text) and `openaidom/skills/job-search` (external) |
| F1 | PASS | db tests: second focus rejected by the index, conflict update keeps `focus_source`, delete removes it. Live: B's focus `web-access:agent` survived a full-replace PATCH |
| F2 | PASS | live `POST /agents` with a harness focus and with a focus not among the skills: 400 `validation_error`, no agent created; creation with `focusSkillId` stored `creator`. Blueprint paths covered by the api integration tests. `create_child_agent`: the worker tool, port and client sent `focusSkillId`, but the API's agent-key allowlist (`AGENT_CHILD_CREATE_FIELDS`) refused it with `agent.create.field_not_allowed` until the review fix (section 11.1, item 1); the worker tests mock the API and did not see it. Now covered by `agent-child-create.integration.test.ts` (agent key: focus among the granted skills stored `creator`; outside the grant 400; harness 400) |
| F3 | PASS | live: B's default focus is `file-management` (first capability skill by order); `dependency` rows (job-search test agent) are not chosen: its focus is `job-search`, `focusSource` `default` |
| F4, F7 | PASS (unit and broker tests only) | `update_my_prompt` with `focusSkill` and the `## Child Agents` block are covered by tests; not exercised live |
| F5 | PASS | prompt order identity, harness, `## Skills`, `## Focus Skill`, `## Your Job` in every saved prompt; index description cut is config (`skillIndex.descriptionMaxChars`) |
| F6 | PASS | `loadedBodies`, `markLoaded`, `isLoaded` removed; a skill read in a run is not in the next run's prompt (A tick 2); repeat in a run returns `alreadyRead` (unit tests) |
| F8 | PASS | documents above |
| Web | PASS | browser on `http://localhost:8090`: create form shows a "Focus skill" select; with web-access then file-management picked it pre-selects the first picked, lists only capability skills (the harness `long-running-task`, ticked, is not offered), follows a changed choice and falls back when the focus skill is unticked. Edit form of B pre-selects the stored focus (`web-access`); "Save changes" without touching it sends a PATCH with no `focusSkillId` key |

### Measurement (roadmap 8.2, plan 003 row)

Two evaluations of the job-search test agent (scoped: P5, P7, P8, D1, D7, CO1, T5), reports in `.ignore/eval/2026/12/04/f11398b1-.../01/` and `.ignore/eval/2026/12/04/eb6ec584-.../01/`.

- Evaluation 1 showed that the model called `load_skill` on the focus skill that was already in its prompt (twice, about 22k characters each) and, once, `read_skill` with the skill's name instead of its ref, got `skill.not_assigned` and told the user the skill could not be loaded. The base text said "Read a skill before you rely on it". Decision: one sentence changed (read only skills that are an index line, by the exact ref; skills shown in full need no read), agent image rebuilt, evaluation 2 run. No such read happened in evaluation 2.
- Result: eval P5 PASS, eval D1 FAIL, eval D7 FAIL, eval CO1 FAIL (partial) in both. T5: mean total prompt tokens per run 193,146 (evaluation 2) and 292,582 (evaluation 1) against the baseline 45,683 and the plan 001 row 309,945. **H7's inputs did not move; H7 itself is plan 005's.** Details in the roadmap's section 8.2 row.
- A third evaluation was not run (the failures were the same in both).

### Decisions made in this continuation (roadmap 5.2)

| # | Decision | Reason | Reversible |
|---|----------|--------|------------|
| C15 | The base text tells the agent not to read a skill that is already shown in full, and to use the exact ref. | The first evaluation showed it re-reading its focus skill. Text only; no behaviour of the tools changed. | Yes |
| C16 | `read_skill` still returns the body of a skill already in the prompt (section 5.6 as written). | A pointer for in-prompt skills is a tool behaviour change; recorded in the roadmap's section 10 for plan 004. | Yes |

### Not verified

- F4 (`update_my_prompt` with `focusSkill`) and F7 (the `## Child Agents` block) on a running agent.
- The blueprint instantiate and go-live paths on a running stack (integration tests only).
- The `skills` commits (`metadata.requires`) were local and unpushed when these runs were made, so the agent runs used the local-skills image. The owner pushed them on 2026-12-04; plan 001 section 14.1 re-verified the GitHub install.
- Interaction of the focus with a stale runtime view after a PATCH while an agent runs (section 8, risk 3): by design lands at the next start.

### 11.1 Review fixes (2026-12-04, after the code review of this unit)

| # | Finding | Fix |
|---|---------|-----|
| 1 | `create_child_agent` with a focus was refused by the API (allowlist) | `focusSkillId` added to `AGENT_CHILD_CREATE_FIELDS`; integration tests in `agent-child-create.integration.test.ts` |
| 2 | 39 unrelated tests dropped from `runtime-composition.test.ts` | Restored from `HEAD`; the two plan 002 tests that plan 003 makes false by design stay replaced. `skill-prompt.test.ts` and `read-skill.test.ts` gained the cases of the deleted `render-skill-prompt-block.test.ts` and old `read-skill` tests that had no counterpart (no requirement heading without lines, no lines for an unavailable skill, bare name refused, refresh with a missing install, refresh with an unassigned or unavailable skill). The renderer showed requirement lines for an unavailable skill; plan 001 hides them, so it does again |
| 3 | The read set was shared by the hybrid scout and the judge | `skill-read-tracker.ts`; cleared at tick start and again before the judge conversation |
| 4 | `update_my_prompt` with a focus was not atomic; `setStoredFocusInTx` cleared the old focus before checking the new one | Goal and focus in one transaction; a focus that cannot be stored rolls the goal back (`focus.not_assigned`); `setStoredFocusInTx` checks the assignment first; the same for `set_focus_skill` |
| 5 | An agent can remove and re-add the creator-focus skill | Owner decision 2026-12-04: the broker refuses an agent's `remove_skills` of the creator-focus skill (C15). `update_my_prompt` with a focus is an accepted limit (section 10) |
| 14 | `handleSetFocusSkill` decided the scope outside its transaction, so a creator focus the user stored in between could be replaced by the agent | The stored focus is read again inside the transaction with `FOR UPDATE` on the agent's skill rows; a creator focus found there wins (`scope: run`). Integration test with a PATCH-shaped transaction that commits while the switch waits (2026-12-04, plan 004 session) |
| 6 | `resolveFocusChoice` created catalog rows before validating; no length bounds | Looks the choice up without creating rows; `SKILL_REF_MAX_LENGTH` (200, `packages/domain/src/skills.ts`) on `focusSkillId` (API, broker payloads, `create_child_agent`, `update_my_prompt`) and the `set_focus_skill` parameter |
| 10 | H3.6 tool test near-tautological | Asserts the visible tools and each skill's tool list are unchanged across a real switch on a runtime-shaped state |
| 12 | `set_focus_skill` for the current focus returned the whole body again | Returns a short note |
| 13 | Concurrent `set_focus_skill` could surface a raw error at the one-focus index | `focus.conflict`, retryable, from the broker (both handlers) and the tools |
| 9, 11 | Not done | Roadmap section 10 (Low) |

## 12. Follow-ups, each with a home

- Reads by lines and files, section addressing: plan 004.
- Rewriting the focus skill as a hub (job-search): plan 005.
- A blueprint form with a skill picker (and so a focus selector): not planned. Home: when the web gets a blueprint editor.
- Making a creator's focus change reach a running agent without a restart: with the general "PATCH does not signal the runtime" gap (plan 001 section 13.1), not here.
