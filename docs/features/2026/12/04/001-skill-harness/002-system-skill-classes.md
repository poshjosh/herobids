# 002: System skill classes

**Status:** tracked in [000-roadmap.md](./000-roadmap.md) (plan 002); not recorded here. Written in full on 2026-12-04, before coding (roadmap 5.1 step 3).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §1 (the two classes) and the requirement words of §3 (the skill index). Nothing renders them yet: plan 003 does.
**Related:** [001-skill-requirements.md](./001-skill-requirements.md) owns the vocabulary this plan reads (`packages/domain/src/skill-requirements.ts`).

## 1. Goal

Every system skill carries its class, **harness** or **capability**, in code. For a capability skill, the requirement words it provides can be read from the platform, without a second list that could drift. The prompt an agent receives does not change in any way.

Plan 003 needs exactly two answers per assigned skill: "is it a harness skill?" and, for a system capability skill, "which requirement words does it provide?". This plan makes both answers available and tested, so 003 is only about rendering.

## 2. Definition of done (frozen when coding starts)

The roadmap's exit check for plan 002 (its section 6) and the stub's exit check, unchanged:

- Unit tests:
  - every `SYSTEM_SKILLS` entry has a class
  - the three harness skills are classed harness
  - every requirement word listed exists in plan 001's vocabulary
- `pnpm lint` and `pnpm test` pass.
- The judge system prompt of an agent is unchanged: compare a saved prompt before and after, on the job-search test agent (roadmap section 8.1).

Plan-specific additions (they do not replace or weaken the above):

- `base` is classed harness too (it is not in `SYSTEM_SKILLS`, and ADR 020 §1 lists it among the harness skills).
- The class survives every place that copies or rebuilds a skill definition (section 4), and a skill built from a database row that is not a system skill reads as capability.
- No database change: no migration, no new column, and the system skill sync does not create new revisions because of this plan.

## 3. Non-goals

- No rendering change: no skill index, no focus skill, no harness-first ordering (plan 003).
- No `read_skill` change (plan 004), no skill text change (005, 006).
- No class for user or external skills: they are capability by ADR 020 §1, and are never stored with a class.
- No API, web or blueprint change; the class is not exposed outside the runtime.
- No new requirement word and no change to any word's providers (plan 001 owns the vocabulary).

## 4. Current state (verified in source on 2026-12-04)

`HEAD` was `9d4644d0`. Paths first, symbols second; line numbers drift.

| Fact | Where |
|------|-------|
| `SkillDefinition` has no class field. | `packages/domain/src/skills.ts` |
| `SYSTEM_SKILLS` holds 9 skills in this order: `programming`, `file-management`, `web-access`, `email`, `platform-docs`, `browser`, `long-running-task`, `child-agent-management`, `agent-communication`. `BASE_SKILL` is separate and auto-injected. | `skills.ts` |
| Harness per ADR 020 §1: `base`, `long-running-task`, `agent-communication`. Capability: the other six system skills. `child-agent-management` is the only user-only skill and is capability (ADR 020 Consequences). | ADR 020; `USER_ONLY_SKILL_IDS` |
| The requirement registry names providers in `satisfiedBy` (skills that already provide a word) and `assign` (a bundle to add). `satisfiedBy` already includes `base` for `durable-storage` and `messaging`, and `email` for `messaging`. | `skill-requirements.ts` `SKILL_REQUIREMENTS` |
| `skill-requirements.ts` imports `BASE_SKILL` and `isUserOnlySkill` from `skills.ts`. So `skills.ts` cannot import the registry (circular import), and anything that reads the registry lives in `skill-requirements.ts`. | both files |
| **Copy sites of a full `SkillDefinition`** (a search of `apps/` and `packages/` for `requiredContextBlocks`, `promptRendererHints` and `SkillDefinition` found these and no others): (1) the constants in `skills.ts`; (2) `inferSkillFromRevisionRow` in `packages/db/src/agent-runtime-descriptor.ts`; (3) `backend-tool-visibility.ts` `{ ...skill, ... }` (two places); (4) `ALL_SKILLS_BY_ID` and the fallback descriptor in `apps/worker/src/agent.ts`; (5) test fixtures. | grep |
| (2) returns the **code object itself** for any id in `SYSTEM_SKILLS_BY_ID` (`[BASE_SKILL, ...SYSTEM_SKILLS]`), so a class on the constant reaches the runtime. For any other row (a user or external skill) it builds a new object field by field; a new optional field is simply absent there. | `agent-runtime-descriptor.ts` |
| (3) spreads the whole skill, so a field is kept. (4) holds the code constants. | `backend-tool-visibility.ts`, `agent.ts` |
| System skill sync writes named columns (`name`, `description`, `instructions`, `promptHint`, `promptTemplate`, `requiredTools`, `contextRequirements`, `requiredGuardrails`, `capabilityFamilies`, `suggestedTickIntervalMs`) and hashes the same list. An extra field on `SkillDefinition` is not in the hash, so it creates no new revision. | `apps/api/src/sync-system-skills.ts` |
| `RuntimeDescriptor.resolvedSkills` is typed `SkillDefinition[]`, but runtime values can be narrower and omit fields (bug 2026/10/06/002: `capabilityFamilies` was missing and `.includes` threw). | `docs/bug-reports/2026/10/06/002-derive-has-trading-capability-throws-on-runtime-skill-shape.md`; `apps/worker/src/agent-capabilities.ts` |
| The descriptor reaches the runtime through the database resolver in the same process (`agentRepo.getRuntimeCapabilityDescriptor`), not through a schema or JSON round trip (no `RuntimeDescriptorSchema`, no `JSON.parse` of a descriptor was found). | grep |
| `buildSystemPrompt` renders every resolved skill with `renderSkillPromptBlock` (`## Skill: <name>` plus instructions for system skills). It reads no class. | `apps/worker/src/runtime-composition.ts` |
| `docs/bug-reports/` has nothing about system skill classes; the closest is the bug above (shape of resolved skills). `git log` of `skills.ts`, `agent-runtime-descriptor.ts` and `sync-system-skills.ts` holds no fix that interacts with this change. | searched 2026-12-04 |

**Differences from the stub.** The stub named "system skill sync" as a place that copies a definition. It does not copy the class (it lists columns), and that is what we want: the class is code, not data (ADR 020 §1). The stub's second question named the DB revision inference: it returns the code object for system skills, so no change is needed there, only a test.

## 5. Design

### 5.1 The class

In `packages/domain/src/skills.ts`:

```ts
export type SkillClass = 'harness' | 'capability';

interface SkillDefinition {
  // ...existing fields
  /** Set in code on system skills (ADR 020 §1). Absent means capability. */
  skillClass?: SkillClass;
}

export function getSkillClass(skill: { skillClass?: SkillClass }): SkillClass  // absent -> 'capability'
export function isHarnessSkill(skill: { skillClass?: SkillClass }): boolean
```

- The field is **optional** and read only through `getSkillClass`. Reasons: ADR 020 says new skills default to capability; user and external skills are built from database rows and never carry a class; resolved skills at runtime can be narrower than their type (the bug above).
- Every skill in `SYSTEM_SKILLS`, and `BASE_SKILL`, sets the field **explicitly**. A test fails for a system skill that leaves it out, so adding a system skill is a deliberate choice, while the runtime default still protects skills that are not system skills.
- The set of harness skills is not a second list: it is "the skills whose definition says `harness`". A test pins the three ids.

### 5.2 The words a skill provides

One copy of the fact (roadmap invariant 8): a word is provided by the skills in its registry `satisfiedBy`. In `packages/domain/src/skill-requirements.ts`:

```ts
export function getProvidedRequirementWords(skillId: string, registry = SKILL_REQUIREMENTS): string[]
// the ids of the words whose satisfiedBy includes skillId, in registry order
```

Result today (derived, not stored):

| Skill | Class | Words it provides |
|-------|-------|-------------------|
| `programming` | capability | `code-execution` |
| `file-management` | capability | `filesystem` |
| `web-access` | capability | `web-research` |
| `email` | capability | `messaging`, `email` |
| `browser` | capability | `web-automation` |
| `platform-docs` | capability | none |
| `child-agent-management` | capability | none |
| `long-running-task` | harness | `task-continuity` |
| `agent-communication` | harness | none |
| `base` | harness | `durable-storage`, `messaging` |

Plan 003 shows the words only on index lines, which only capability skills get (ADR 020 §3). The function does not filter by class, so it stays a plain question about the registry.

### 5.3 What does not change

The prompt, the tool set, the database, the sync hash, and every API response. The class is read by nothing until plan 003.

## 6. Phases

Each phase ships on its own. No leftover is deferred without a home.

### Phase 1: the class and the derived words (domain only)

- `SkillClass`, the optional field, `getSkillClass`, `isHarnessSkill`, and the explicit class on `BASE_SKILL` and the nine system skills (`skills.ts`).
- `getProvidedRequirementWords` (`skill-requirements.ts`).
- **Exit:** the domain unit tests of section 7 pass. Nothing else calls the new code.

### Phase 2: the class survives every copy

- A database resolver test (`agent-runtime-descriptor.test.ts`): a system skill row resolves to a skill with its class, `base` stays harness, and a user or external row reads as capability.
- A worker prompt test (`runtime-composition.test.ts`): the system prompt over the real system skills is the same with and without the class on every skill. This is the unit-test proxy for "no prompt change".
- **Exit:** both tests pass. Nothing in `apps/api` or `apps/worker` production code changes.

### Phase 3: documents

- `docs/tech/agents/skill-authoring.md`: the sentence that asks authors to list the words "in their definition" is replaced: the words come from the registry (`satisfiedBy`). The class is documented as the optional `skillClass` field.
- `CHANGELOG.md` `[Unreleased]`: one line.
- A note under roadmap 8.2 that the prompt is unchanged, with the evidence of Phase 4.
- **Exit:** links resolve; no document restates the word table.

### Phase 4: verify

- `pnpm lint`, `pnpm test`.
- Prompt comparison, both ways (section 7): a rendered prompt before and after, and the saved judge prompt of the job-search test agent before and after on the running stack.
- **Exit:** the definition of done, section 2.

## 7. Tests

| Layer | Test | Pattern |
|-------|------|---------|
| domain | Every entry of `[BASE_SKILL, ...SYSTEM_SKILLS]` sets `skillClass` explicitly to `harness` or `capability`. | `skills.test.ts` |
| domain | The harness skills are exactly `base`, `long-running-task` and `agent-communication`; every other system skill is capability. | same |
| domain | A user-only skill is capability (a harness skill is always inlined, so a user-only one could be forced on an agent). | same |
| domain | `getSkillClass` returns capability for a definition without the field; `isHarnessSkill` agrees. | same |
| domain | For every system skill, every word `getProvidedRequirementWords` returns is in the vocabulary, and each skill provides the words of section 5.2 (pins the mapping, so a change to a provider list is a visible decision). | `skill-requirements.test.ts` |
| domain | Every word with providers has at least one provider that is a real skill; a word with no providers (`trading`) is provided by none. | same |
| db | System skill rows resolve to the code definition with its class; an external row has no class and reads as capability. | `agent-runtime-descriptor.test.ts` |
| worker | The system prompt over `BASE_SKILL`, every system skill and an external skill is byte-identical with and without `skillClass` on the definitions. | `runtime-composition.test.ts` |

`pnpm test:integration` is not needed: no database code, schema, migration or query changes (the only database-package change is a unit test).

## 8. Risks

| Risk | Mitigation |
|------|------------|
| A copy site drops the class, so plan 003 would index a harness skill. | The three copy kinds are checked above; the db and worker tests pin them; plan 003 reads only through `getSkillClass`. |
| A runtime-shaped skill without the field makes a reader throw (bug 2026/10/06/002). | The field is optional and `getSkillClass` never throws. |
| The words drift from what a skill provides. | There is one copy: `satisfiedBy`. The plan 001 consistency test already checks the tools each provider owns; the mapping test here pins the result. |
| Someone adds a system skill and forgets the class. | A test fails until the class is set (explicitly), while the runtime default stays capability for everything else. |
| `skills.ts` and `skill-requirements.ts` import each other. | The class helpers stay in `skills.ts`, the registry reader stays in `skill-requirements.ts`, which already imports `skills.ts`. |

## 9. Decisions (roadmap 5.2)

| # | Decision | Options and reason | Reversible |
|---|----------|--------------------|------------|
| S1 | The words a system skill provides are **derived** from `SKILL_REQUIREMENTS.satisfiedBy`, not stored on `SkillDefinition`. | A `providesRequirements` field would be a second copy of what `satisfiedBy` already says (invariant 8; lessons rule 6) and could disagree with it. The cost of deriving is one function. | Yes |
| S2 | The class is an **optional** `skillClass` field with a `getSkillClass` default of capability, and system skills set it **explicitly**. | A required field would break every fixture and the database-built skills, and would contradict "new skills default to capability" (ADR 020 §1). An optional field with a test that every system skill sets it keeps the default and still forces a decision. | Yes |
| S3 | The field is named `skillClass`. | `class` is a reserved word as an identifier; `kind` is easily confused with `SourceKind`. | Yes |
| S4 | The class is **not stored**: no column, no migration, not in the sync hash. | ADR 020 §1: set in code, not data. A stored class could disagree with the code after a deploy. | Yes |
| S5 | The prompt-unchanged check uses **both** a unit test and a live comparison. | The unit test is a sound proxy (the renderer reads no class), runs on every build and covers every system skill. The live comparison covers the real descriptor path. | n/a |
| S6 | The roadmap row, ADR 020 status and `skill-authoring.md` status note stay as they are. | ADR 020 is not implemented until plan 003 onwards; the roadmap status is the owner's (section 6). | n/a |
| S7 | The agent image is not rebuilt for the live check except as the roadmap 2.4 procedure allows. | The check needs the changed domain code inside the image, so it is rebuilt once, with the boundary already up. The stack default (`herobids-agent:latest`) is kept. | n/a |
| S8 | No feature flag. | This plan changes no behaviour, so the rollout guide's dark-ship rule (its scope is runtime placement and capabilities) has nothing to guard. | n/a |

## 10. Unverified at planning time

- Whether the live saved prompt of two different agents on the same stack is comparable, given the prompt holds the time, the agent name and agent memory. Phase 4 compares the parts that do not depend on those (the skill blocks, the tool list, the instructions) and states what differs. Resolved in section 11: only the name, the times and the agent id differ.
- External skill text is installed from GitHub at every start, so two agents started at different times could differ if the skill repository changed in between. Phase 4 records the commit. Resolved in section 11: both agents installed the same default-branch `job-search`, and the prompt blocks are identical.
- `docs/tech/agents/skill-authoring.md` is a shared document that plans 003 to 006 also edit; this plan changes one sentence.

## 11. Result of the checks (2026-12-04)

| Check | Result | Evidence |
|-------|--------|----------|
| Every `SYSTEM_SKILLS` entry (and `base`) has a class | PASS | `skills.test.ts`, "skill classes": one test per built-in skill |
| The three harness skills are harness, the other system skills capability | PASS | `skills.test.ts`: exactly `agent-communication`, `base`, `long-running-task` are harness; a user-only skill is capability |
| Every requirement word a skill provides exists in the vocabulary | PASS | `skill-requirements.test.ts`, "getProvidedRequirementWords": one test per skill, plus the pinned mapping of section 5.2 |
| The class survives the database resolver | PASS | `agent-runtime-descriptor.test.ts`: system rows keep their class, an external row reads as capability |
| `pnpm lint` | PASS | `tsc --noEmit`, no output |
| `pnpm test` | PASS | `NODE_ENV=test pnpm test`: 510 files passed, 10,810 tests passed, 911 skipped (before this plan: 10,771 passed) |
| `pnpm test:integration` | NOT RUN, not needed | No database code, schema, migration or query changed (section 7) |
| Judge system prompt unchanged, rendered proxy | PASS | A throwaway test rendered `buildSystemPrompt` over `base`, every system skill and an external skill, before and after the change: 36,236 characters, SHA-256 `626dcfad...94845` both times, `cmp` identical. The permanent test "renders the same system prompt whether or not the skills carry a class" keeps the guarantee |
| Judge system prompt unchanged, live | PASS | Job-search test agent created with only `openaidom/skills/job-search`, `herobids-agent:latest` before the change (built from `8241d765`, 14,347 characters) and rebuilt after it (`build-and-run.sh`, image built 13:40 CET, contains `skillClass`; 14,346 characters). `diff` of the two Redis `agent:prompt:<id>` values shows exactly three changed lines: the agent name in the identity line, the current time and expected next tick, and the agent id. The skill blocks, tool list and instructions are identical. External skill commit: the installed `job-search` came from the GitHub default branch in both runs; no `metadata.requires` is published there, so both agents had only `base` and `job-search` |

**Cost of the live check.** The roadmap allows 4 judge runs per evaluation. This check needed only the first prompt of each agent, and each agent was stopped right after it was saved. The first agent (`job-search-test-s002-before`) did not stop: `POST /agents/:id/stop` returned 200 but the agent kept ticking every minute until about 12:35 UTC (44 ticks, 93 judge calls, 2.1M input tokens plus 1.5M cached, 30k output tokens, 43 minutes of runtime, all `anthropic/claude-haiku-5.5`), which is well beyond the evaluation limit. I did not verify that the stop had taken effect, and I deleted both test agents before reading their sessions, so the cause is not established. The second agent made 2 calls. Recorded in the roadmap's section 10 as a gap.

## 12. Follow-ups, each with a home

- Rendering the class and the words (index line, harness first): plan 003.
- Reading system skills with `read_skill`: plan 004.
- Whether `child-agent-management`'s "check your children every run" duty needs a harness home once it stops being inlined: plan 003 (ADR 020 Consequences leaves it to the implementation plan).
