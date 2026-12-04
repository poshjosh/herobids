# Skill harness roadmap

**Created:** 2026-12-04. **Owner:** the product owner (the human who assigns work).
**Decision record:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) (skill prompt tiers, one focus skill per agent), which amends [ADR 017](../../../../../tech/architecture/adrs/2026/10/017-uniform-skills-sh-skills-and-mcp-tool-discovery.md) §2.
**This file is the only place where the status of the plans in this folder is recorded** (section 6).
**Closed 2026-12-04:** rows 0 to 006 are DONE, the closing steps of section 6 are done (ADR 020 is Implemented), and the owner accepted the plan 006 evaluation (OD-11).

## 1. Start here (executing agent)

You can run this roadmap without prior context. Work autonomously inside one plan (or Step 0) and stop at its end (section 5).

1. Read, in this order:
   1. this file
   2. [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md)
   3. [skill-authoring.md](../../../../../tech/agents/skill-authoring.md)
   4. [lessons: definition of done](../../../../../lessons/definition-of-done-and-goalpost-drift.md)
   5. [lessons from the previous project](../../../../../lessons/lessons-from-previous-project.md)
   6. [best practices index](../../../../../best-practices/README.md), and the best-practice docs for the areas your plan touches
2. Read `AGENTS.md` at the repository root. Its rules apply on top of this file.
3. Check section 7 (open owner decisions). Do not start work that a decision there blocks.
4. Run `git status` and `git log -10` in `herobids`. If your plan touches `openaidom-skills` or `traderton-skills`, run them there too. This file can be behind the repository; trust the repository and correct this file.
5. Pick your unit of work: the one the owner assigned, or else the first row in section 6 that is TODO and whose dependencies are DONE. If nothing is ready, report what each row is waiting for and stop.
6. Follow section 5.

## 2. Background

### 2.1 The system

Herobids is an agent host. A user creates an agent with a goal (the "job", free text) and a set of skills. Paths below are relative to the herobids repository root and were verified on 2026-12-04; line numbers drift.

- **Ticks and runs.**
  - The agent runtime wakes on a tick (schedule, reminder or message). It then builds a prompt and runs a tool loop with an LLM until the model calls `finish_run` or a limit is hit.
  - One tick is one run.
  - The main LLM call is the **judge** (`apps/worker/src/agent.ts`). A separate **scout** prompt exists (`buildScoutSystemPrompt`, `apps/worker/src/scout-dispatch.ts`) and carries no skill blocks.
- **Where the runtime runs.**
  - Each agent runs in its own container, `herobids-agent-<agent-id>`, from the image `herobids-agent:latest` (`docker/Dockerfile.agent`).
  - The image is **not** rebuilt by `docker compose up --build`. After changing `apps/worker/src/agent.ts` or anything it imports, rebuild the image, then stop and start the agent (README, "agent runtime" section).
- **Skills.** A skill has a name, description, instructions (body) and `requiredTools`. There are three kinds, described in [skill-authoring.md](../../../../../tech/agents/skill-authoring.md):
  - **system:** code, `SYSTEM_SKILLS` in `packages/domain/src/skills.ts`
  - **user:** DB rows, `skills` and `skill_revisions`
  - **external:** a skills.sh ref such as `openaidom/skills/job-search`, installed into the agent workspace by `npx skills add` at every agent start, from the skill repository on GitHub ([ADR 017](../../../../../tech/architecture/adrs/2026/10/017-uniform-skills-sh-skills-and-mcp-tool-discovery.md))
- **Assignment.**
  - `agent_skills` (`packages/db/src/schema/agent-skills.ts`) links an agent to a pinned skill revision.
  - It records `order_index` and `assignment_source` (`user_select`, `guided_setup`, `blueprint_instantiate`, `agent_self`; plan 001 adds `dependency`).
  - Resolution into `resolvedSkills` is `resolveRuntimeCapabilityDescriptor` (`packages/db/src/agent-runtime-descriptor.ts`). It always prepends `BASE_SKILL`.
- **Prompt assembly today** (since plans 003 and 004).
  - `buildSystemPrompt` (`apps/worker/src/runtime-composition.ts`) and `renderSkillPromptParts` (`apps/worker/src/skill-prompt.ts`) build the system prompt every tick.
  - Order: identity line, the harness skills in full, the `## Skills` index (one line per assigned skill that is not inlined), `## Focus Skill: <name>` (the one focus skill in full), `## Your Job`, `## Operating Context` (current time), `## Available Tools`, guardrails, `## Runtime Context` (includes agent memory), instructions.
  - **Harness skills** (`base`, `long-running-task`, `agent-communication`) and the **focus skill** are inlined in full. Every other assigned skill, whatever its kind, is an index line.
  - `read_skill` reads any assigned skill (system, user or external; harness included), or a file in its folder, in pages of whole lines, and lists the headings with line numbers so a section can be read by `startLine` and `limit` (`apps/worker/src/tools/read-skill.ts`). What it reads stays in that run's history, not in the system prompt.
  - History: before plan 003 every system and user skill was inlined in full, an external skill was a name and description until `read_skill` loaded it (then its body stayed in the prompt for the session in `ExternalSkillSessionState.loadedBodies`, lost on restart), and `read_skill` refused system skills (`skill.not_external`). None of that holds any more.
- **Tools.**
  - The visible tool set is the union of the assigned skills' `requiredTools` (`runtime-composition.ts` `formatVisibleTools`, `apps/worker/src/runtime-tool-visibility.ts`).
  - Tool schemas are sent as native tool definitions (`apps/worker/src/tools/registry.ts` `getDefinitions`).
  - Results of tools in `DURABLE_TOOL_NAMES` (`apps/worker/src/structured-tool-loop.ts`, including `read_skill`) are never truncated within a run.
- **Limits** are runtime policy budgets:
  - schema, ceilings and profiles in `packages/domain/src/config/schema.ts`
  - defaults in `config/default.yaml` `defaultBudgets`
  - examples: `maxVisibleToolSchemas`, `maxToolResultChars`, `toolResultMaxStaleChars`
- **Prompt caching:** `packages/llm/src/llm-provider.ts` sets `cache_control: ephemeral` on the Anthropic and OpenRouter paths.

### 2.2 Why this roadmap exists

Evidence: the saved judge prompt and user context of job-search agent `da94c8e1`, 2026-12-04 08:00 UTC tick, at `.ignore/product/prompts/job-searcher/judge-system-prompt-1.md` and `judge-user-context-1.md`. `.ignore/` is not committed; if it is missing, rely on the numbers in ADR 020's Context section.

- The system prompt was 60.7k characters, of which about 51k were skill blocks.
- The user asked the agent whether it was following the job-search skill. The agent replied that it had not read the skill's reference files and had run ad-hoc web searches instead.
- Whether the skill body was in the prompt on ticks before 07:52 UTC is not known. The loaded state is held in memory and not logged.

ADR 020 records the owner's decision in response. Its Context section lists the facts it relies on.

### 2.3 Terms

| Term | Meaning (ADR 020) |
|------|-------------------|
| Executing agent | You: the coding agent carrying out this roadmap |
| Agent (platform agent) | An agent hosted by herobids. Everywhere else in this roadmap, "agent" means a platform agent |
| Job-search test agent | The platform agent created by the Step 0 script and evaluated at every measurement (section 8.1). It is evaluated; it does not evaluate |
| Harness skill | System skill inlined in full in every run while assigned: `base`, `long-running-task`, `agent-communication` |
| Capability skill | Every other skill (system, user, external) |
| Focus skill | The one capability skill inlined in full, next to `## Your Job` |
| Skill index | One line per assigned skill that is not inlined |
| Creator | The user, or the parent agent of a child agent |
| Section | The lines from a heading (one to six `#` and a space, outside code fences) up to the next heading of the same or a higher level |

### 2.4 Working locally

Facts, verified 2026-12-04. Read the scripts before running them.

| Task | How |
|------|-----|
| Prerequisites | `.env` from `.env.example` (an LLM provider key is required, or the worker and agent containers exit), and `.env.ops.dev` from `.env.ops.dev.example` (login and setup credentials used by the scripts). A GitHub token with `read:packages` (README). |
| Build and start the stack | `scripts/shell/run/build-and-run.sh` runs `pnpm build`, `pnpm lint`, builds `herobids-agent:latest`, then `docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up -d --build`. API on `http://localhost:3000`. **The API also needs the traderton boundary on `localhost:8080`**: without it the API crashes at start in a restart loop (`failed to fetch preset catalog from traderton`), even for non-trading agents. Verified 2026-12-04. Start it first, non-destructively, with `ROOT=$PWD TRADERTON_DIR=$PWD/../traderton bash -c 'source scripts/shell/run/boundary.sh && ensure_boundary_up'`. Then run `WEB_PORT=8090 EXTRA_COMPOSE_FILES="-f docker/xstack.override.yml" scripts/shell/run/build-and-run.sh` (8080 is taken by the boundary; the overlay points api and worker at it). `.env` and traderton's `.env` must carry matching boundary credentials. |
| Full reset | `scripts/shell/run/reset-and-run.sh`. **Destroys all local volumes** (`down -v`, `docker system prune -f`), then rebuilds and runs `quick-setup.sh` and `create-agents.sh`. Use it only when a clean database is needed. |
| Create an agent | `POST /agents` (`apps/api/src/routes/agents.ts`) with `name`, `prompt` (at most 8000 characters) and `skillIds`. Slugs and external refs are accepted, for example `"skillIds":["openaidom/skills/job-search"]`. Authenticate as in `scripts/shell/ops/quick-setup.sh`. |
| Start and stop | `POST /agents/:id/start`, `POST /agents/:id/stop` (no restart route; restart is stop then start). Stop and start discard workspace files. |
| Read the prompt the judge received | `docker exec herobids-redis-1 redis-cli GET agent:prompt:<agent-id>` for the system prompt, and `agent:prompt:judge-user-context:<agent-id>` for the user context. Both expire after 1 hour. `GET /agents/:id/prompt` exists but needs a plan with `canViewOwnPrompts` (false in `config/default.yaml`). |
| Token usage | `billing_usage_events` (meter keys `llm.input_tokens`, `llm.output_tokens`, ...). The evaluator's check T5 describes how input tokens per judge run are read. |
| Tests | `pnpm test` (unit), `pnpm lint` (typecheck), `pnpm test:integration` (needs Postgres). Full: `scripts/shell/tests/run-all-tests.sh` (starts Postgres and Redis if needed; `--e2e` adds Playwright). Extra tiers: `scripts/shell/tests/run-extra-tests.sh`. |
| Migrations | `pnpm --filter @herobids/db run db:generate` (drizzle-kit); files go to `packages/db/drizzle/` with `meta/_journal.json`. Never hand-write SQL without a journal entry (lessons from the previous project). Compose applies migrations on start. |
| External skills locally | No runtime switch installs from a local checkout, and `LocalDirectorySkillInstaller` (`apps/worker/src/tools/local-directory-skill-installer.ts`) is test-only. A platform agent installs external skills from the skill repository's default branch on GitHub. **Since 2026-12-04 the owner has pushed the `metadata.requires` commits** (`openaidom-skills` `9eb75ae`, `traderton-skills` `2fea524` on `origin/main`), so a stack with the default `herobids-agent:latest` installs them from GitHub and plan 001 D1 and D10 hold on it (re-verified, plan 001 section 14). **Plan 005's skills commits are pushed:** the owner pushed both skills repositories on 2026-12-04 (`openaidom-skills` `origin/main` = `0fc06d5`, `traderton-skills` `origin/main` = `2cdb637`, checked with `git fetch` and `git log`) (`openaidom-skills` `ec56ee2` to `99f4623`, then `0fc06d5`; `traderton-skills` `afb6d4e`, `f052479`, then `2cdb637`), so a stack with the default `herobids-agent:latest` installs them from GitHub. The last two commits (`0fc06d5`, `2cdb637`) came after evaluation 3, which ran `99f4623`, and were checked statically only (the C4 sentence comparison and the heading scan); no agent ran them. **The `job-search` wording fixes (Unit 005, section 10) are pushed too: `openaidom-skills` `760505d` (on top of `0fc06d5`) is `origin/main`, checked with `git fetch` and `git log` on 2026-12-04; the plan 006 evaluation (section 8.2) is the first run of them.** The local-only route below is only for testing skills edits that are not pushed yet (found 2026-12-04, plan 001 section 14): build a derived agent image `FROM herobids-agent:latest` that holds bare clones of the skills repos and sets a system git config `url.<local clone>.insteadOf https://github.com/<owner>/<repo>.git`, then start the worker with `AGENT_IMAGE` pointing at it (a compose overlay). `npx skills add` then runs unchanged and clones the local commit. Nothing is pushed and no shared service is touched; the CLI still reads the npm registry and skills.sh audit data as it does for every agent. Reproduce with `scripts/shell/run/build-local-skills-agent-image.sh build`, then `apply`; `restore` returns the worker to `herobids-agent:latest` (`--help` lists the steps and overrides). Only committed state of `../openaidom-skills` and `../traderton-skills` is cloned. |
| CHANGELOG | `CHANGELOG.md`, Keep a Changelog 1.1.0, entries under `## [Unreleased]`. |

## 3. Goal

Agents work towards their job with clarity and focus over long periods. To get there, the prompt carries:
- the harness
- one focus skill
- an index of everything else

Everything else is read on demand.

Done is a behaviour of the running system on local docker compose ([lessons](../../../../../lessons/definition-of-done-and-goalpost-drift.md) rule 1). Only the owner may change these checks. Confirmed by the owner on 2026-12-04 (OD-1). H1 (bounded prompt), H2 (stable prefix) and H5 (outline of oversized skills) were removed by the owner the same day.

| # | Behaviour | How it is checked |
|---|-----------|-------------------|
| H3 | **Focus rules.** <ul><li>The creator's focus is inlined; other capability skills are index lines.</li><li>With a creator-set focus, `set_focus_skill` reports scope `run`, and the next tick's prompt shows the creator's focus again.</li><li>With a default focus, the switch is persistent and survives a restart.</li><li>Removing the focus skill removes the focus.</li><li>A skill named in the goal text does not become focus.</li><li>Switching focus leaves the visible tool set unchanged.</li></ul> | Saved prompts, tool results and visible tools around a switch and a restart |
| H4 | **Reading on demand, by lines.** `read_skill` reads, in pages of whole lines that reach the end:<ul><li>any assigned skill (system, user, external)</li><li>a file in its folder (`references/*.md`)</li><li>one section, located through the heading list it returns</li></ul>A heading is a line of one to six `#` and a space, outside code fences. A section runs from its heading to the next heading of the same or a higher level (ADR 020 §4). | Tool results |
| H6 | **No usage lost.** Every tool-usage rule that plan 006 moves out of a system skill is still reachable: in a tool description, in the skill body read by `read_skill`, or in a harness skill. Applies only to plan 006, which needs the owner's permission. | The checklist produced by plan 006 |
| H7 | **The evaluated failure is fixed.** On the job-search test agent (created with only `job-search` selected, no manual skill assignment), `evaluate-job-search-agent` checks P5, D1, D7 and CO1 PASS, and judge input tokens per run (check T5) are below the baseline. | Evaluator report |

**Owner-approved interpretation of H7 (OD-7, section 7, 2026-12-04):** eval P5, D1, D7 and CO1 are the pass criteria; judge input tokens (eval T5) are figures that are reported, not a threshold, so H7's token clause is satisfied by reporting them. The H3, H4, H6 and H7 text above is unchanged.

## 4. Invariants

These must hold after every plan, not only at the end.

1. **User intent is supreme.** A creator-set focus is never overridden for longer than one run. A skill the user removed stays removed (plan 001 D9). **Accepted exception (owner, 2026-12-04):** `update_my_prompt` with `focusSkill` replaces a creator-set focus without the broker checking that the user asked; it relies on the tool description (plan 003 section 10, decision C5).
2. **Focus never changes tools.** Tool visibility comes from all assigned skills' `requiredTools`.
3. **Nothing disappears silently.** A skill that is not inlined is an index line. Unavailable or unmet states are stated in the prompt.
4. **No literals.** Any limit a plan adds is operator config, with a ceiling. See [configuration best practices](../../../../../best-practices/configuration.md).
5. **No LLM-written skill text.** Skill text is never summarised or rewritten by a model at runtime.
6. **Third-party skill text is untrusted data:** bounded, parsed, and never used to decide permissions beyond the reviewed vocabulary (plan 001 §6.9).
7. **Each plan ships on its own** and leaves the system working. No plan relies on a later plan to be correct.
8. **One copy of each fact.** Status lives in this file. Rules live in ADR 020 and skill-authoring.md. Plans link to them instead of restating them (lessons rule 6).

## 5. How to execute a unit of work

### 5.1 Steps

1. **Mark it started.** Set the row in section 6 to `IN PROGRESS (<date>)`.
2. **Investigate.**
   - Re-verify every "current state" fact in the plan against the source.
   - Search `docs/bug-reports/` for the files and functions you will touch.
   - Read `git log` for those files.
   - Record what differs from the plan in the plan, under "Current state".
3. **If the plan is a stub, write it in full first,** in the same file, using the structure of [001-skill-requirements.md](./001-skill-requirements.md):
   - goal
   - definition of done
   - non-goals
   - current state (verified, with paths)
   - design
   - phases with exit checks
   - tests
   - risks
   - decisions
   - unverified items

   Rules for the definition of done:
   - It contains the roadmap checks listed for the plan in section 6, unchanged.
   - Plan-specific checks may be added. They must not replace or weaken a roadmap check.
   - Once you start coding, the definition of done is frozen. Changing it needs the owner.
4. **Implement** phase by phase. Run focused tests as you go.
5. **Verify.**
   - `pnpm lint` and `pnpm test` pass.
   - `pnpm test:integration` passes when DB code changed.
   - For runtime changes, rebuild the stack (`build-and-run.sh`, which rebuilds the agent image), restart the affected agent, and check the plan's exit check on the running system.
   - Partially met means not done (lessons rule 3).
6. **Update the documents** the plan changes, in the same change:
   - skill-authoring.md
   - the base skill text
   - `.github/skills/evaluate-job-search-agent/SKILL.md` if checks or markers change
   - `CHANGELOG.md` `[Unreleased]`
   - the `.example` env twins if env vars change (AGENTS.md)
7. **Measure.** Evaluate the job-search test agent as section 8.1 describes, and add a row to section 8.2.
8. **Finish.** Set the row to `DONE (<date>)`, or `BLOCKED (<what, who>)`. Then stop and write the report (5.4).

### 5.2 Decisions you may make

- Lightweight decisions inside the plan's scope that ADR 020, the invariants and the plan do not settle (names, file layout, internal structure, test layout, wording).
- Record each one in the plan's "Decisions" section: the options, the choice, the reason, and whether it is reversible.

### 5.3 Stop and ask the owner (do not work around)

Stop when any of these apply:
- The work would contradict ADR 020, an invariant, or a frozen exit check, or an exit check cannot be met as written.
- A product or policy choice is needed that ADR 020 and the plan do not settle. For example: user-visible behaviour, permissions, what a creator may or may not do.
- A new dependency, a new external service, or LLM spend beyond the evaluation limits in section 8.1.
- Changes to staging, production or other shared infrastructure (deploys, Terraform, DNS). Local docker compose is not shared infrastructure.
- An open decision in section 7 blocks the next step.
- A gap outside the plan's scope that is not small. Record it in the plan with a proposed home, then stop if it blocks the exit check.

When you stop for one of these, set the row to `BLOCKED (<reason>)`, write the report, and wait.

### 5.4 Report at the end of every unit of work

- What was done, with file paths.
- Exit check results, each PASS, FAIL or UNVERIFIED, with evidence (command output, prompt excerpt, evaluator report path).
- Decisions made (5.2) and gaps recorded with their homes.
- Files changed.
- The next unit of work and whether it is ready.

## 6. Plans

Numbers give the default order. "Depends on" shows what can run in parallel: plan 002 can run alongside plan 001 once 001's Phase 1 (the vocabulary) is done. Status values: TODO, IN PROGRESS (date), BLOCKED (what, who), DONE (date).

| # | Unit of work | Depends on | Exit check | Blocked by (section 7) | Status |
|---|--------------|-----------|------------|------------------------|--------|
| 0 | Step 0: job-search test agent and baseline (section 8.1) | none | Section 8.2 baseline row filled from evaluator reports | none | DONE (2026-12-04) |
| 001 | [Skill requirements](./001-skill-requirements.md): external skills declare needs (`metadata.requires`), the platform assigns providers | 0 | Its §2 D1 to D12 | none | DONE (2026-12-04; skills commits pushed by the owner and D1 and D10 re-verified on the GitHub install, plan 001 section 14) |
| 002 | [System skill classes](./002-system-skill-classes.md): harness or capability, and the requirement words each capability skill provides | 0, and 001 Phase 1 | Its exit check (plan 002 §2); no prompt change | none | DONE (2026-12-04) |
| 003 | [Focus skill and skill index](./003-focus-skill-and-index.md) | 001, 002 | H3, and H4 for whole skills | none | DONE (2026-12-04) |
| 004 | [Read skills by lines and files](./004-read-skill-by-lines-and-files.md) | 003 | H4 | none | DONE (2026-12-04) |
| 005 | [Skill content restructure](./005-skill-content-restructure.md) | 003, 004 | H7 | none | DONE (2026-12-04; H7 pass criteria PASS in one evaluation, fit-to-test-agent caveat, owner evaluating on staging) |
| 006 | [Tool usage in tool descriptions](./006-tool-usage-in-tool-descriptions.md): reversible, in its own change | 0 to 005 DONE and tested | H6 | **The owner's explicit permission (given 2026-12-04)**, asked for only after 005 is DONE. Do not start it otherwise. | DONE (2026-12-04; E4 accepted by the owner: 4 site-HTTP tool errors vs 2) |

Rows 0 to 005 were DONE on 2026-12-04; the executing agent stopped, reported and asked the owner, who gave permission to start 006 the same day (section 6, row 006).

Every row is DONE (2026-12-04), so the closing steps are completed:
- ADR 020's status is Implemented (done 2026-12-04)
- the status note in skill-authoring.md is removed (done 2026-12-04)
- the ADR 020 and skill-authoring.md links needed no update: this folder has not moved (checked 2026-12-04)

## 7. Open owner decisions

The executing agent does not decide these. Record the owner's answer here, with the date, and the blocked rows become workable.

| ID | Question | Blocks | Answer |
|----|----------|--------|--------|
| OD-1 | Confirm goal checks H1 to H7 (section 3) as the frozen definition of done. | 001 to 006 | **Answered 2026-12-04.** <ul><li>H3 and H7 confirmed.</li><li>H4 confirmed, provided a section is determinable: reads go by line numbers, with a heading list.</li><li>H6 confirmed, as the last plan (006), started only with the owner's permission after everything else is tested, and reversible.</li><li>H1, H2 and H5 removed: no prompt size bound, no stable-prefix work, no outline of the focus skill, no creator warning for the MVP.</li></ul> |
| OD-2 | Plan 001 open items: <ul><li>§10 lists O13 (add the `code-execution` word) as "Proposed, awaiting the owner's OK" but also says "Nothing is open".</li><li>Phase 4 has rows marked **Ask**: `lost-or-stolen-item-finder`, `raw-text-to-bitwarden-csv-converter`, `crypto-trading`, `crypto-bot-management`, `crypto-risk-monitoring`.</li><li>`traderton-skills/skills/crypto-ict-swing-trading` exists but is not in the Phase 4 table.</li></ul> | 001 | **Answered 2026-12-04.** O13 approved. The Ask rows were decided as recorded in plan 001's Phase 4 table: `lost-or-stolen-item-finder` adds `web-automation`; `raw-text-to-bitwarden-csv-converter` declares `messaging`; `crypto-trading` and `crypto-bot-management` declare `trading, messaging`; `crypto-risk-monitoring` declares `trading, messaging, task-continuity`; `crypto-ict-swing-trading` declares `trading`. |
| OD-6 | `openaidom-skills/skills/job-application` exists but is not in plan 001's Phase 4 table. Its text uses "browser, web and document capabilities", "save progress" and "saved records", status lines to the user, and "task-continuity capabilities" for ongoing work. What does it declare? | 001 (Phase 4 only) | **Answered 2026-12-04:** `web-automation, web-research, filesystem, durable-storage, task-continuity, messaging` (recorded in plan 001's Phase 4 table). |
| OD-4 | Evaluation runs: <ul><li>LLM provider and judge model (keep the same for every row of section 8)</li><li>spend allowed per run</li><li>whether the local `.env` keys may be used</li></ul> | 0, and the measurement rows of every plan | **Answered 2026-12-04:** `anthropic/claude-haiku-5.5` for both scout and judge; 4 judge runs per evaluation, at most 3 evaluations per measurement; the local `.env` keys may be used. Applied in section 8.1. |
| OD-7 | Which figure decides eval T5 / H7's token clause? Candidates: mean total prompt tokens per run, mean fresh input per run, total prompt tokens per model call, system prompt characters. The baseline mean (45,683) is depressed by two runs that did no work, and every plan 005 row is above the baseline on every figure. | H7 (plan 005 and any later measurement row) | **Answered 2026-12-04: option D.** eval P5, D1, D7 and CO1 are the H7 pass criteria; tokens are reported figures only (no threshold). Option B is reported alongside: system prompt characters against the pre-roadmap working agent's 60.7k are now about 54.7k (plan 005 evaluation 3), roughly 10% lower. So H7's token clause is satisfied by reporting; this is an owner-approved interpretation, and the H7 text in section 3 is unchanged. Figures: section 8.2 (baseline row and plan 005 row) and plan 005 section 11, "T5: the figures". |
| OD-8 | Unit 002 overspend: a stopped agent kept ticking 43 minutes (44 ticks, about 3.6M tokens), cause UNKNOWN; open a bug report / harden the runtime to exit when its session is stopped? (Details: section 10, Unit 002.) | Nothing (every later live check must verify stops, section 10) | **Answered 2026-12-04:** the owner handles it separately; closed from this roadmap's scope (no bug report or runtime hardening here). Every later live check still verifies stops (section 10, Unit 002). |
| OD-9 | Is one passing evaluation enough for H7, or is a repeat on a held-out scenario needed? | 005 | **Answered 2026-12-04:** one passing evaluation is accepted for now. The owner evaluates manually on staging. No further evaluation spend is requested from this roadmap. |
| OD-10 | The heading list is returned on every `read_skill` page (ADR 020 §4): keep, or return it only on the first page or on request? | Nothing | **Answered 2026-12-04: keep.** ADR 020 §4 is unchanged. |
| OD-11 | Is plan 006's X2 (eval E4, no increase in tool errors) met? The evaluation had 4 tool errors against 2 in plan 005 evaluation 3; all 4 are `browse_url` returning the remote site's HTTP status (429, 403, 503, 410), none a tool-usage error (section 8.2, plan 006 row). | 006 (DONE) | **Answered 2026-12-04: accepted.** The owner accepted the E4 result (4 site-HTTP tool errors against 2); X2 is met by the owner's decision, and the X2 text in plan 006 is unchanged (plan 006 section 11). Row 006 is DONE. The failed eval D1, D7 and CO1 of that evaluation are not exit checks of plan 006 and stay recorded in section 10. |

## 8. Measurement

### 8.1 Step 0: job-search test agent and baseline

Purpose: one reproducible job-search platform agent, the **job-search test agent**. It is the subject being evaluated, used for the baseline and for every later row, so rows are comparable. The executing agent does the evaluating, with `evaluate-job-search-agent`.

**Evaluation limits (owner, 2026-12-04):**
- **Model:** `anthropic/claude-haiku-5.5` for both scout and judge. Use the same LLM provider for every evaluation, and record it in the row.
- **Keys:** the LLM keys in the local `.env` may be used.
- **One evaluation** = the test agent completes 4 judge runs, then `evaluate-job-search-agent` is run on them.
- **Per measurement** (the baseline, or one plan's row): at most 3 evaluations. Do not run a second or third evaluation when the result is already clear.
  - Clear means each of eval P5, eval D1, eval D7 and eval CO1 is PASS or FAIL with evidence, and the input tokens per judge run point the same way as in any earlier evaluation of the same measurement.
  - If the result is still not clear after 3 evaluations, record that in the row with the reason and move on.

Steps:

1. **Write the test agent definition** as a script, `scripts/shell/run/create-job-search-test-agent.sh`, following the style of `scripts/shell/run/create-eval-agents.sh`, with a prompt file under `docs/agents/prompts/`. It creates an agent with:
   - `skillIds: ["openaidom/skills/job-search"]` and no other skill selected
   - a job text that supplies everything the skill's configuration step asks the user for:
     - search interval
     - daily report time and time zone
     - goal
     - ranking order
     - a fictional candidate profile (no real personal data)
   - the model from the evaluation limits above, for both scout and judge

   The `job-search` skill pauses work that depends on missing configuration, so anything not supplied would make the run wait for a user. Read the installed skill's "Configure" step to get the full list.
2. **Run it** on local docker compose until it has completed 4 judge runs. Stop the agent after collecting the evaluator's evidence (stopping discards its workspace).
   - **Interval: 1 minute** (`tickIntervalMs` 60000, and "Search interval = 1 minute" in the job text). Decided 2026-12-04 by the owner's instruction to use the shortest interval the platform allows, so 4 judge runs finish quickly; it replaces the 15-minute interval that this step used to name. The owner believed the minimum is 5 minutes. Verified: it is lower.
     - `POST /agents` accepts any integer of at least 1000 ms (`apps/api/src/routes/agents.ts`, `optionalPositiveIntegerSchema(1000)`).
     - The web form allows at least 1 minute (`MIN_TICK_INTERVAL_MINUTES`, `apps/web/src/features/agents/tick-interval.ts`), and the operator floor for `agentRuntime.nonTradingDefaults.tickIntervalMs` is 60000 (`packages/domain/src/config/schema.ts`).
     - The job-search skill's run allowance is at least 1 minute.
     - 1 minute is the lowest value all of these agree on. 1000 ms is accepted by the API only and would make the agent a busy loop, so it was not used. 5 minutes appears only as the email skill's suggested tick.
   - **Evaluator checks that assumed 15 minutes** (`.github/skills/evaluate-job-search-agent/SKILL.md`): the builtin baseline (agent 42008a23) used 15 minutes, and the run allowance (half the interval, 1 to 30 minutes) feeds L4, L9 and CO9. The checks are unchanged. At 1 minute the allowance is 1 minute (7.5 minutes at 15), and those checks are scored against the interval actually used. See the Baseline row.
   - **Every later row uses the same 1-minute interval.** Raising it to compare with the builtin baseline needs the owner.
3. **Run `evaluate-job-search-agent`** (`.github/skills/evaluate-job-search-agent/SKILL.md`) with `baseline=builtin`. Record the `openaidom-skills` commit it ran (check P1).
4. **Repeat steps 2 and 3** only if the result is not clear (see the evaluation limits).
5. **Fill the Baseline row below.** Use the same script, interval, model and number of judge runs for every later row.

### 8.2 Rows

IDs in this section: **eval X** is a check of the evaluator (`.github/skills/evaluate-job-search-agent/SKILL.md`: P1 to P6, D1, D7, CO1, T5 ...); **plan D1** to **plan D12** are the definition-of-done behaviours of plan 001 section 2, and **plan P1** to **plan P7** its Phase 4 decisions. The same letters name different things in the two sets.

| When | Agent, build, skill commit | System prompt chars | Input tokens per judge run | Cost per run | eval P5 / eval D1 / eval D7 / eval CO1 | Report |
|------|---------------------------|--------------------|----------------------------|--------------|--------------------|--------|
| Pre-baseline (not an evaluator run; from `.ignore/product/prompts/job-searcher/judge-system-prompt-1.md`) | `da94c8e1`, unknown, unknown | 60.7k | not measured | $2.06 over a 10h56m session (from its user context) | not measured | none |
| Baseline (Step 0), 2026-12-04, evaluation 1 of 1 | `31d50df3`, `herobids-agent:latest` built 2026-12-04 10:25 UTC from `herobids` `e25f5ede`, `openaidom-skills` `0b1315ce` (eval P1 PASS). Local docker compose; `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs (runs 1 to 4 of the agent) | 38,119 (judge prompt at run 4: base 8.7k, job-search 21.8k, `## Your Job` 2.3k; no `long-running-task`) | 45,683 mean total prompt tokens per run (fresh + cached, over all of a run's calls: 96,216 / 42,469 / 21,707 / 22,338); 21,934 mean fresh input; 21.7k to 22.3k per model call | $0.25 platform figure for the session at the start of run 4 (runs 1 to 3), about $0.08 per run; not split per run | **FAIL / FAIL / FAIL (vacuous) / FAIL**. The agent could not search: with only `job-search` selected it has no web, HTTP or file tool and no `long-running-task` (eval P3 and eval P5 FAIL), so it made no request, wrote no `sources` or `search-ledger`, and ran no LTT procedure. It saved its profile and settings, told the user searching is blocked, then did nothing in runs 3 and 4. eval D7 is FAIL because no ledger record exists, though with 0 requests the rule has nothing to test. Run lengths 21.3 / 6.7 / 2.9 / 2.9 s. Interval note: the evaluator's builtin baseline used 15 minutes; eval checks L4, L9 and CO9 depend on the interval and were scored against 1 minute (allowance 1 minute), none decided a verdict here. A second evaluation was not run: the missing tools are structural, so the result is clear | `.ignore/eval/2026/12/04/31d50df3-eea2-4f4d-b0c1-1403de1cd251/01/REPORT.md` (not committed) |
| Plan 001 Phase 4 (skill requirements), 2026-12-04, evaluation 1 of 1 | `37108485` (`job-search-test-req`, a fresh agent: the script reuses `job-search-test` by name), `herobids-agent:latest` built 2026-12-04 11:26 UTC from `herobids` `8241d765` plus uncommitted docs, run from the derived local image `herobids-agent:local-skills` (the skills repos resolved to local clones; see plan 001 section 14), `openaidom-skills` `9eb75aed` (local, **not pushed**; eval P1 PASS against that commit). Local docker compose; `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs (ticks 1 to 4) | 47,525 (judge prompt: job-search 22.2k, base 8.7k, web-access 7.7k, long-running-task 7.2k, file-management 1.7k) | 309,945 mean total prompt tokens per run (fresh + cached: 571,749 / 309,889 / 294,049 / 64,091); 72,974 mean fresh input; 32.0k to 38.1k per model call (baseline 21.7k to 22.3k); 15 / 9 / 8 / 2 model calls per run | not split per run (billing events carry tokens only) | **PASS / FAIL / FAIL / FAIL**. **H7 NOT met by this evaluation: eval D1, D7 and CO1 FAIL and T5 is above the baseline (309,945 vs 45,683 total prompt tokens per run; 32.0k to 38.1k vs 21.7k to 22.3k per call). Plans 003 to 005 address this.** Eval P5 PASS: `long-running-task`, `file-management` and `web-access` were assigned by dependency, with no manual step (eval P6 PASS: 5 `skill_requirement_resolved` log lines, marker stored). Eval D1 FAIL: neither references file was read in any run. Eval D7 FAIL: the ledger was written once, after the requests, with no `planned` entry. Eval CO1 FAIL (partial): runs 2 and 3 skipped the index or the ledger, run 4 read nothing. Input tokens are above the baseline, probably because the agent now has its tools and does the work, and three more skills are inlined (not isolated; the baseline mean is also depressed by two idle runs). Run lengths 81.8 / 21.8 / 24.9 / 5.3 s; 9 listings found, 0 to 1 verified. The agent told the user it would search every 15 minutes (known confounder). A second evaluation was not run: the eval D1, D7 and CO1 failures look like model behaviour on the skill text (observed in one run, not repeated), and the token direction is likely structural | `.ignore/eval/2026/12/04/37108485-5e2f-4608-b45a-8baaa3317df0/01/REPORT.md` (not committed) |
| Plan 003 (focus skill and skill index), 2026-12-04, evaluations 1 and 2 of at most 3 (scoped: P5, P7, P8, D1, D7, CO1, T5) | Evaluation 2: `eb6ec584` (`job-search-test-focus2`), `herobids-agent:latest` rebuilt 2026-12-04 14:54 UTC from `herobids` `0055b6b5` plus the uncommitted plan 003 tree, local-skills image, `openaidom-skills` `9eb75aed` (local, **not pushed**). Evaluation 1: `f11398b1` (`job-search-test-focus`), the same build before one sentence of the base text changed. `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs each | Evaluation 2 (tick 4): 49,778 = harness 16,848 (base 9,631, long-running-task 7,217) + index 518 + focus `job-search` 22,245 + job 2,317 + the rest (agent memory 4,579). Evaluation 1: 46,420. The platform skills `file-management` and `web-access` are index lines (about 9k characters less than the plan 001 row's inlined 47,525 for the same skills, offset by the agent memory listing) | Evaluation 2: 193,146 mean total prompt tokens per run (fresh + cached: 280,991 / 28,646 / 250,986 / 211,962); 41,414 mean fresh input; 28.6k to 35.9k per model call; 8 / 1 / 7 / 6 model calls. Evaluation 1: 292,582 mean (242,112 / 95,467 / 178,682 / 654,066), 96,139 fresh, 29.8k to 46.7k per call | not split per run | **PASS / FAIL / FAIL / FAIL in both evaluations. H7 inputs did NOT move: eval D1, D7 and CO1 still FAIL and T5 is still above the baseline (193k and 293k vs 45.7k total prompt tokens per run; per call 28.6k to 46.7k vs 21.7k to 22.3k). The tokens are below the plan 001 row (309,945 mean) but the runs differ (a 1-call run 2 here), so this is not a clean improvement.** Eval P5 PASS (dependency assignment, nothing by hand). The new checks P7 (focus and index in the prompt) and P8 (reading on demand) PASS in evaluation 2. Evaluation 1 found a plan 003 problem: the model called `load_skill` on its focus skill, already in the prompt (about 22k characters of result each time, runs 1 and 4), and once read it by its name instead of its ref (`skill.not_assigned`), and told the user the skill could not be loaded. One sentence of the base text was changed (read only skills that are lines in the index, by the exact ref; skills shown in full need no read) and evaluation 2 had no such read. D1 FAIL: the references file was never read in evaluation 2 (read in run 4 of evaluation 1, after three runs without discovery). D7 FAIL: the ledger is written after the first request. CO1 FAIL (partial): run 2 of evaluation 2 read no state, run 4 of evaluation 1 read none. These look like model behaviour on the skill text, which plan 005 restructures; plan 003 does not own H7. A third evaluation was not run: the failures are the same in both | `.ignore/eval/2026/12/04/eb6ec584-e63c-409d-962e-c3d8c055f446/01/REPORT.md` and `.ignore/eval/2026/12/04/f11398b1-fde8-453a-9289-3733328df218/01/REPORT.md` (not committed) |
| Plan 005 (skill content restructure), 2026-12-04, evaluations 1 to 3 of at most 3 (scoped: P1 to P8, D1, D7, CO1, T5; the cap was reached) | Evaluation 3 (final text): `316003cb` (`job-search-test-restructure3`), `herobids-agent:latest` rebuilt 2026-12-04 17:19 UTC from `herobids` `ca6fe205` (the earlier image predated plan 004's last review fixes), local-skills image, `openaidom-skills` `99f4623` (local when evaluated; since pushed by the owner, it is an ancestor of `origin/main` `0fc06d5`; eval P1 PASS against that commit). Evaluation 1: `dacc9823` (`ec56ee2`/`8395990`). Evaluation 2: `6bbc4623` (`2bb4e6c`). The `job-search` text was changed twice between evaluations after reading the failing runs (plan 005 decisions J12 to J14). `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs each | Evaluation 3: 54,734 (tick 5 prompt) = harness 17,204 (base 9,987, long-running-task 7,217) + index 518 + focus `job-search` 25,296 (body 24,608, was 21,664) + job 2,317 + agent memory 5,983 (these sum to 51,318) + the rest (3,416, not itemised). Evaluation 1: 55,022. Evaluation 2: 51,171 | Evaluation 3: 463,386 mean total prompt tokens per run (fresh + cached: 429,829 / 303,208 / 742,660 / 377,846); 97,813 mean fresh input; 37.9k to 43.7k per model call; 10 / 8 / 17 / 9 calls. Evaluation 1: 485,415 mean (602,888 / 539,692 / 763,247 / 35,832), 144,856 fresh, 35.8k to 45.0k per call, 14 / 12 / 18 / 1 calls. Evaluation 2: 119,677 mean (222,500 / 95,197 / 97,664 / 63,347), 35,458 fresh, 31.7k to 37.1k per call, 6 / 3 / 3 / 2 calls | not split per run | **Evaluation 3: PASS / PASS / PASS / PASS. Evaluation 1: PASS / PASS / FAIL / FAIL (partial). Evaluation 2: PASS / FAIL / FAIL (vacuous) / FAIL (partial).** **H7: eval P5, D1, D7 and CO1 PASS in the final evaluation (one observation of 4 runs on the final text; the two earlier texts failed, so it is not a measured rate). The `job-search` text was edited twice after reading the failing runs of this same scenario, including the test's own 1-minute interval, so the evaluation 3 PASS measures fit to this test agent; a held-out scenario (a different search interval and CV) is needed before H7 is called met. Eval T5 is above the baseline on every figure (463,386 against 45,683 mean total prompt tokens per run; 37.9k to 43.7k against 21.7k to 22.3k per call; system prompt 54.7k against 38.1k characters): the owner decided T5 (OD-7, section 7): tokens are reported figures only, so H7's token clause is satisfied by this reporting, and system prompt characters against the pre-roadmap agent's 60.7k are about 10% lower.** Owner (2026-12-04): one passing evaluation is accepted for now (OD-9); the owner evaluates manually on staging. Eval P5 PASS in all three (dependency assignment, nothing by hand). Evaluation 3: the guide `discovering-sources.md` was read in run 1 before the source list was built and a source was `active` in run 2 before any listing search (D1); the requests (`robots.txt`, the board feed, three listing pages) had their `planned` ledger entry saved in a separate call before them, with one exception: the retry of `s001` with another tool had no fresh `planned` save (D7 PASS with that retry exception; validations were also put in the ledger); each run read tasks, the index and the ledger before its first request, which is CO1 PASS under the evaluator's definition, but the step-1 read list was only partly followed (run 2 skipped `assignment-state`, the preferences and the summary; run 3 skipped the sources, the strategies and more; see the REPORT). Only one source, an employer board from the model's knowledge (D3 and D4 not met, not in H7). The confounder ("hours" for the search interval) is removed in this row; the agent kept the 1-minute interval. Evaluation 1 found the first search of a run and an aggregator page recorded after the request, and runs reading only tasks and the index; evaluation 2 found the model reading "half of 1 minute, at least 1" as 30 seconds and ending every run after 9 to 27 s. A fourth evaluation was not allowed (cap) | `.ignore/eval/2026/12/04/316003cb-abc1-4452-acc5-77f726c88a02/01/REPORT.md`, `.../dacc9823-c4f7-4da9-b313-1dee9f49a138/01/REPORT.md`, `.../6bbc4623-c992-4461-86f5-14bfe4871c6a/01/REPORT.md` (not committed) |
| Plan 006 (tool usage in tool descriptions), 2026-12-04, evaluation 1 of 1 (the owner's limit for this unit; scoped: P1 to P8, D1, D7, CO1, E1 to E4, T5) | `1f5a807a` (`job-search-test-tooldesc`), `herobids-agent:latest` created 2026-12-04 19:53 UTC from `herobids` `1a6ba809` plus the uncommitted plan 006 tree (not committed). **No local-skills image: `openaidom-skills` `760505d` was installed from GitHub** (eval P1 PASS: it equals `origin/main`, so the owner has pushed the wording fixes). It is the first evaluation of that text, so the skill text differs from the plan 005 row (`99f4623`). `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs | **52,843** (tick 4 prompt) = Base 7,295 (was 9,987) + long-running-task 7,159 (was 7,217) + index 518 + focus `job-search` 25,888 (newer skill text, was 25,296) + job 2,317 + agent memory 6,258 + the rest. Plan 005 evaluation 3: 54,734. The change itself moves the inlined skill text by -2,750 characters | 285,834 mean total prompt tokens per run (fresh + cached: 345,801 / 473,165 / 288,931 / 35,437); 50,168 mean fresh input; 34.6k to 39.4k per model call (plan 005: 37.9k to 43.7k); 10 / 12 / 8 / 1 calls (plan 005: 10 / 8 / 17 / 9) | not split per run | **PASS / FAIL / FAIL (partial) / FAIL (partial); E4: 4 tool errors against 2, none a tool-usage error.** **E4 (the unit's exit check):** 4 of 62 tool calls failed, all `browse_url` with the remote site's HTTP status (429 linkedin.com, 403 wearedevelopers.com, 503 workfromanywhere.io, 410 nomado24.de), `errorOwner` agent; no invalid-parameter, unknown-parameter or malformed call. Plan 005 evaluation 3 had 2 (one `edit_file` in ledger handling, one `browse_url` content type). So the raw count rose from 2 to 4 and the tool-usage errors fell from 1 to 0; the owner decides whether that is "no increase" (plan 006 section 11). **Accepted by the owner on 2026-12-04 (OD-11, section 7).** **H7 columns (not an exit check of this unit):** eval P5 PASS (dependency assignment, nothing by hand). Eval D1 FAIL: `discovering-sources.md` was read (`read_file` of its workspace path) but no `sources` record was ever saved and the first listing search (`search_web`, run 1) came with no active source. Eval D7 FAIL (partial): five of six requests had a `planned` ledger entry first, the second `search_web` (run 3) had none. Eval CO1 FAIL (partial): runs 1 to 3 read state first, run 4 (3.4 s, 1 call) read nothing. These were PASS in plan 005 evaluation 3, which was one observation on `99f4623`; plan 005 evaluations 1 and 2 failed D7 and CO1 with the same platform code. **The cause here is not established** (different skill text, model variance, or this change; one evaluation cannot separate them) and no second evaluation was run (limit). T5 figures are reported, not judged (OD-7) | `.ignore/eval/2026/12/04/1f5a807a-c121-45c2-9580-ae88c8f12e07/01/REPORT.md` (not committed) |
| Bug 001 fix (parameter descriptions after `.optional()` now reach the model), 2026-12-04, evaluation 1 of 1 (scoped: P1, P4, P5, D1, D7, CO1, E4, T5) | `a1cda873` (`job-search-test-paramdesc`), `herobids-agent:latest` created 2026-12-04 21:42 UTC from `herobids` `93f18c0b` plus the uncommitted bug 001 fix (not committed); the image's own tool registry was checked to carry the descriptions. No local-skills image: `openaidom-skills` `760505d` from GitHub (eval P1 PASS, `skills-lock.json`). `anthropic/claude-haiku-5.5` for scout and judge via OpenRouter; tick and search interval 1 minute; 4 judge runs | **49,813** (run 4 prompt) = Base 7,274 + long-running-task 7,159 + index 518 + focus `job-search` 25,771 + job 2,317 + agent memory 3,418 + the rest. Plan 006 row: 52,843. The fix adds nothing to the system prompt; the tool definitions grow instead (+1,951 characters for these 43 tools, about +490 tokens per call; +5,959 for all 87) | 435,500 mean total prompt tokens per run (fresh + cached: 286,964 / 631,535 / 411,276 / 412,223); 78,004 mean fresh input; 35.9k to 45.7k per model call (plan 006: 34.6k to 39.4k); 8 / 16 / 9 / 10 calls per run (plan 006: 10 / 12 / 8 / 1). Not attributable to the fix: the runs differ in what they did (43 calls against 31) | not split per run | **PASS / FAIL / FAIL (partial) / PARTIAL; E4: 1 tool error of 84 calls, none a tool-usage error.** **E4:** one `browse_url` call, `unsupported content type: text/plain; charset=utf-8` (a `robots.txt`), `errorOwner` agent, no error code. No invalid-parameter, unknown-parameter or malformed call; the tools whose parameters gained descriptions (`make_http_request` `limit`, `read_file_lines` `startLine`/`limit`/`maxChars`, `search_files` `caseInsensitive`/`maxMatches`) were called correctly. Plan 006 row: 4 (all site HTTP status); plan 005 evaluation 3: 2. One evaluation of 4 runs, not a rate. **H7 columns (not an exit check):** eval P5 PASS (dependency assignment). Eval D1 FAIL: the references files were read in run 1, but no `sources` record was saved and a listing `search_web` ran in run 2 with no active source (as in the plan 006 row). Eval D7 FAIL (partial): five of six requests had a `planned` ledger entry first; the run 3 re-fetch had none, and run 3 rewrote the ledger with one entry, dropping five. Eval CO1 PARTIAL: runs 1, 2, 4 read state first; run 3 read the index, tasks and ledger only. Run lengths 39.2 / 47.3 / 25.4 / 51.3 s; every run ended `finish_run waiting`, 0 nudges. These D and CO checks measure the skill text, not the tool schemas. Cost control: stopped at 21:49:38 UTC; no agent container, session `stopped`, last `llm.input_tokens` 21:48:41, none after (checked at 21:50, 21:51 and 21:54). A second evaluation was not run: the unit's check is E4 and the owner's limit for this change was one evaluation | `.ignore/eval/2026/12/04/a1cda873-39c0-4d53-8634-a2a5daf2c957/01/` (raw evidence and per-run figures, no `REPORT.md`; bug report `docs/bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md`) |

Note (2026-12-04): the rows above say "not pushed" for skill commits, which was true when they were measured. The owner pushed both skills repositories on 2026-12-04 (`openaidom-skills` `origin/main` = `0fc06d5`, `traderton-skills` `origin/main` = `2cdb637`, checked with `git fetch` and `git log`): every commit those rows ran is on `origin/main`. The `job-search` wording fixes of section 10 (`openaidom-skills` `760505d`) were local when the plan 005 row was measured and are in no plan 005 row. **They are pushed:** `openaidom-skills` `origin/main` is `760505d` (checked with `git fetch` and `git log origin/main` on 2026-12-04), and the agent of the plan 006 row installed `760505d` from GitHub (`skills-lock.json`), so the plan 006 row is their first evaluation (eval D1, D7 and CO1 failed there, cause not established; section 10).

Plan 004 (read skills by lines and files): no row (no evaluation run). Its behaviour is checked by unit and integration tests and by a live tool run inside the agent image (roadmap section 10, Unit 004); plan 005's evaluations ran on the plan 004 runtime.

Plan 002 (system skill classes), 2026-12-04: no row. It changes no prompt, so no evaluation was run. Check: the judge system prompt of the job-search test agent (`openaidom/skills/job-search` only) before and after the change is 14,347 and 14,346 characters; the only differences are the agent name, the time and the agent id (plan 002 section 11). `buildSystemPrompt` over `base` and every system skill renders byte-identical (36,236 characters) with and without the class.

## 9. References

- [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md), [ADR 017](../../../../../tech/architecture/adrs/2026/10/017-uniform-skills-sh-skills-and-mcp-tool-discovery.md)
- [Skill authoring guide](../../../../../tech/agents/skill-authoring.md)
- [Definition of done and goalpost drift](../../../../../lessons/definition-of-done-and-goalpost-drift.md), [lessons from the previous project](../../../../../lessons/lessons-from-previous-project.md)
- [Agent runtime rollout guide](../../../../../tech/agents/agent-runtime-rollout-guide.md). Its scope is runtime placement and capabilities, and its rule is to ship dark behind a config flag. Plan 001 records the owner's decision to ship without a flag (its §3). Each later plan states in its "Decisions" section whether the guide applies, and why.
- [Configuration best practices](../../../../../best-practices/configuration.md), [agent runtime best practices](../../../../../best-practices/agent-runtime.md)
- Evaluator: `.github/skills/evaluate-job-search-agent/SKILL.md`
- Pending capability program (requirement words follow its ids): [`000-capability-foundations`](../../../../pending/000-capability-foundations/000-README.md)

## 10. Outstanding Issues

Issues from code reviews that are not critical or high. Grouped by unit of work.

IDs: "eval X" is an evaluator check (`evaluate-job-search-agent`), "plan D1" to "plan D12" are plan 001's definition-of-done behaviours, "plan P1" to "plan P7" its Phase 4 decisions, H1 to H7 the goal checks of section 3.

### Unit 0 (job-search test agent and baseline)

- **Medium, for the owner:** eval check T5 ("input tokens per judge run below the baseline") compares against a baseline mean (45,683 total prompt tokens per run) that is depressed by two runs that did no work. A run that actually searches makes more calls. Per-call prompt size (21.7k to 22.3k) and system prompt characters (38,119) are the stable figures. H7 is frozen (OD-1). Answered 2026-12-04 (OD-7, section 7): tokens are reported figures only; option D.
- **Medium:** the model called a 1-minute search interval "not workable" and proposed 1 hour, because the skill text says "every `<search-interval>` hours". Once the agent has tools, this can change behaviour between rows. Known confounder; the skill wording fix belongs in `openaidom-skills`.
- **Medium:** `create-job-search-test-agent.sh` reuses an existing agent named `job-search-test` and only warns. A stale agent with other settings would break row comparability. Compare `tickIntervalMs`, models and `skillIds`, and fail on mismatch.
- **Low:** `AGENT_TICK_INTERVAL_MS` is only checked as digits (a leading zero breaks `jq`; values below 60000 pass; the summary line hard-codes "1 minute"; nothing ties the job text's search interval to the tick).
- **Low:** `--start` on an already running agent can fail the script.
- **Low:** `--env production` has no guard although the agent spends LLM money (same as `create-eval-agents.sh`).
- **Low:** `--help` prints the shebang line (inherited from `create-eval-agents.sh`).
- **Low:** section 2.4 lacks two setup findings: `.env.ops.dev` sets `PRELOAD_OLLAMA_MODELS`, which overrides the command line; a local user over the soft billing limit logs `billing_warning` but the judge still runs.
- **Low:** baseline row wording: "evaluation 1 of 1" (the limit is at most 3); the prompt breakdown omits `## Agent Memory` (2.2k); the cell is very long.
- **Low:** the 1-minute rationale mixes layers: the 60000 floor is the operator default's (`nonTradingDefaults`), not a per-agent floor.

### Unit 001 (skill requirements), Phases 1 and 2

- **Decided (owner, 2026-12-04): keep the current rule; accept that a third-party skill with an unrecognised or never-satisfiable word re-resolves at each start.** Plan D9 is not sticky for a skill with any unrecognised or never-satisfiable word. The marker is stored only on a clean resolution (plan 6.5), so such a skill re-adds providers the user removed for its other words at every start. Options were: keep; per-word markers; treat unrecognised words as clean. Recorded in plan 001 §10 "Open for the owner" (marked decided).
- **Medium:** a broker timeout can leave the runtime out of step with the database (the broker commits after the worker gave up). It heals at the next start. Possible fix: re-read the state once after `broker.timeout`.
- **Medium:** `manage_agent_skills` is limited to 10 requests per minute, shared with the agent. Start sends one request per requiring skill without a marker, so an agent with more than 10 requiring external skills has the rest denied at that start (retried next start).
- **Low:** no immediate heartbeat at the top of `applySkillRequirementsAtStart` (the install step before it has none either).
- **Low:** a marker never expires when a release changes which skills a word maps to.
- **Low:** `metadata.requires` parsing: an inline `# comment` makes the last token malformed; the YAML list form is skipped silently (only the inline `{}` form warns); a BOM before `---` is not handled.
- **Low:** requirement lines go stale after a later `remove_skills` (accepted for v1).
- **Low:** one broker request per requiring skill means one refused provider blocks that skill's other providers (matters once plan gating exists).
- **Low:** missing tests: marker-only request when `readMarkers` returns null for an assigned skill; a late broker reply after a timeout; rate-limit denial.
### Unit 001 (skill requirements), Phase 4 and the live check

- **Done (owner, 2026-12-04):** the `metadata.requires` commits are pushed (`openaidom-skills` `9eb75ae`, `traderton-skills` `2fea524`). Plan D1 and D10 were re-verified against the real GitHub install on a fresh agent (plan 001 section 14); the stack uses `herobids-agent:latest`. Nothing else is outstanding for the push.
- **Medium (superseded by plan 005: H7 pass criteria PASS in one evaluation, section 8.2):** H7 was not met by this evaluation: eval D1, D7 and CO1 FAIL, apparently on how the model followed the skill text (in one run it never read the references files, wrote the ledger after the requests, and skipped reading the index or ledger in some runs). Eval T5 is above the baseline on every figure (309,945 against 45,683 total prompt tokens per run; 32.0k to 38.1k against 21.7k to 22.3k per call). Both belong to plans 003 to 005.
- **Medium:** on a restart, the prompt line for a provider the platform added reads "met by X" without "(added by the platform for this skill)", because the restart resolution is report only (decision I3). The first start says it. Low impact; recorded in plan 001 section 10.
- **Low:** the job-search skill's `web-research` word brings `web-access` as well (about 7.7k characters of prompt, plus the tool schemas), not only `long-running-task` and `file-management` as plan D1's wording says. It follows the owner's word mapping.
- **Low:** the test-agent script reuses an agent by name, so a measurement after a plan needs `AGENT_NAME=<new name>` (already listed under Unit 0).
- **Low:** the evaluator's P1 compares with `origin/main`; for a stack that installs from local clones (testing unpushed skills edits only; none today: `openaidom-skills` `760505d` is pushed) it needs the local `HEAD` (note in the check).
- **Low:** a skill with an unrecognised word has no marker (the open owner question in plan 001 section 10). Seen live: `localtest/skills/odd-words` is resolved again at every start.

### Unit 001 (skill requirements), Phase 4 and live check

- **Resolved (2026-12-04):** the two skills commits are pushed and plan D1 and D10 were re-verified on the GitHub install (see above).
- **Low:** `docs/tech/agents/skill-requirements.md`, the README vocabulary and the registry are three copies of the word list (accepted, plan P3).
- **Low:** plan D6 and D7 are covered by unit tests only (D6 cannot happen live: no plan can refuse a system skill today).
- **Medium, for the owner (acknowledgement requested):** plan 001 is DONE with plan D5 and D7 covered by unit tests only (no live run: no word maps to a user-only skill, and the broker-timeout path needs the broker down while an agent starts) and plan D6 unverified live (no plan can refuse a system skill today, so the unmet-by-plan path cannot be reached on a running stack). Plan 001 section 14 records this. Please confirm that DONE stands with these three as they are, or ask for a live check.
- **Low:** on restart the prompt says "met by X" without "(added by the platform...)" (report-only, I3).
- **Low:** `create-job-search-test-agent.sh` reuses an agent by name; use `AGENT_NAME=<new>` for each later measurement.
- **Local leftovers:** none (checked 2026-12-04): `req-check-a`, `req-check-b`, `req-check-c` and `job-search-test-req` are no longer in the dev database.

### Unit 002 (system skill classes)

- **Decided (owner, 2026-12-04, OD-8): the owner handles this separately; closed from this roadmap's scope.** The note below stays as the record.
- **Medium, for the owner:** the live prompt check overspent the section 8.1 limits. After `POST /agents/:id/stop` returned 200, the test agent `job-search-test-s002-before` kept ticking once a minute for 43 minutes (44 ticks, 93 judge calls, 2.1M input tokens plus 1.5M cached; `agent.runtime_ms` 2,589,796 in `billing_usage_events`). Earlier test agents stopped within about a minute. The cause is not established: the executing agent did not check the session state and deleted both test agents, which removed their sessions. Cause UNKNOWN (code review: not shown to be a platform bug; a stop-then-start, a worker restart during `build-and-run.sh`, or a failing Docker stop would all fit). `stop` only updates the database; the worker kills the container (health monitor about every 10 s, `reconcile` every 60 s) and the agent runtime never exits by itself when its session is stopped. Later units must, after every stop, check `docker ps` for `herobids-agent-<id>`, the worker log lines "Cleaning up runtime handle for stopped session" / "Reconcile: container running but no active agent", `agent_runtime_sessions.status = 'stopped'`, and no new `llm.input_tokens` events, before deleting the agent. If it reproduces on a clean agent (create, start, stop in the first run, no second start, no worker restart), open a bug report. Optional hardening (separate unit): make the runtime exit when its own session is no longer live.
- **Low:** the class has no consumer until plan 003. Plan 003 must read it through `getSkillClass` (the field is optional) and decide where `child-agent-management`'s "check your children every run" duty lives (ADR 020 Consequences).
- **Low:** `docs/tech/agents/skill-authoring.md` keeps its "not implemented" status note; it changes with plan 003.

### Unit 002 (system skill classes), review leftovers

- **Low:** the db test `agent-runtime-descriptor.test.ts` is partly vacuous for capability rows (capability is the default); only the harness assertions prove the class survives. Assert identity with the code constant.
- **Low:** the worker test "renders the same system prompt whether or not the skills carry a class" fails by design when plan 003 renders the class: plan 003 must replace it, not delete it.
- **Low:** the worker test "still inlines every system skill in full" does not test the class and probably duplicates existing tests.
### Unit 003 (focus skill and skill index)
- **Medium, for the owner:** H7's inputs did not move after plan 003 (section 8.2, plan 003 row): eval D1, D7 and CO1 FAIL, T5 stays above the baseline. Plan 005 (skill content restructure) is the unit meant to move them; this unit only changed what the prompt carries.
- **Answered by plan 004 (S1, no pointer; revisit if an evaluation shows the re-read again):** `read_skill` and `load_skill` return the full body of a skill that is already in the prompt (the focus skill or a harness skill), as plan 003 section 5.6 says. A model did this twice in one evaluation (about 22k characters each). One base-text sentence now tells it not to, and the next evaluation had no such read. A harder fix (a pointer for a skill already in the prompt, `refresh: true` to force the body) is a behaviour choice for plan 004, which reworks `read_skill` anyway.
- **Answered by plan 004 (S2, the error lists the refs held):** `read_skill` resolves a skill by source ref, slug or id, not by its display name. A model read `job-search` instead of `openaidom/skills/job-search` and was told the skill was not assigned. The error could list the refs the agent holds, or a unique name could resolve. Plan 004 (it reworks `read_skill`).
- **Fixed (uncommitted edit of `build-local-skills-agent-image.sh`, plan 004 session):** `apply` failed the second time on macOS (`mktemp` with a template that has a suffix after `XXXXXX` reuses one file name; delete `$TMPDIR/local-skills.override.XXXXXX.yml` to continue) and its messages print `ctx: unbound variable` and `overlay: unbound variable` (backticks in a double-quoted string). The image build and apply still work.
- **Low:** `apps/worker/src/agents/nomad-source-tar.test.ts` ("exits with SIGHUP code 129 ...") failed once in the full parallel `pnpm test` run and passed alone (timing under load). Not touched by this unit.
- **Low:** the agent form's skill picker still lists the harness skills (`long-running-task`, `agent-communication`); the focus selector leaves them out. Picking them is harmless (they are in the prompt anyway).
- **Low:** a creator's change of focus (PATCH) reaches a running agent only at its next start (the general "PATCH does not signal the runtime" gap, plan 001 section 13.1).
- **Decided (owner, 2026-12-04):** the creator's focus is protected against the agent removing its skill. The broker refuses an agent's `remove_skills` of the skill that holds a creator-set focus (`focus.creator_protected`; plan 003 decision C15); a user's removal through the API is unaffected. **Accepted limit, documented:** `update_my_prompt` with `focusSkill` can still replace a creator focus (plan 003 section 10, `skill-authoring.md`). Known tiny window: a creator focus stored while the removal is being handled (milliseconds).
- **Low:** the agent form's edit mode sends the first remaining capability skill as the creator's focus when the focus skill is unselected, and the form does not know assignment sources, so it can be a `dependency` or `agent_self` skill. Fixing it needs the agent API to return the assignment source.
- **Fixed (2026-12-04):** `set_focus_skill` and `update_my_prompt` read their broker reply wait from the new operator config `agentRuntime.brokerReplyTimeoutSeconds` (default 15, ceiling 60; `skillRequirements.brokerTimeoutSeconds` is about start-up resolution, so it was not reused). **Follow-up, not changed:** `CONNECTION_REQUEST_REPLY_TIMEOUT_S` (15), `BOT_REPLY_TIMEOUT_S` (40), `PEER_SEND_REPLY_TIMEOUT_S` (20) and `SKILLS_REPLY_TIMEOUT_S` (15, `skill-broker.ts`) are still module constants; the bot and peer waits are longer than the new ceiling-60 default suggests, so decide their values before moving them to the same key.
- **Medium (live check recommended before relying on it):** plan 003 F4 (`update_my_prompt` with `focusSkill`) and F7 (the `## Child Agents` block) are unit-tested only; neither ran on a live agent (plan 003 section 11). F7 is the only carrier of the "check your children every run" duty for an agent that holds `system/child-agent-management` without it being the focus (the skill's own text is no longer in its prompt), so a live check with a parent agent and a child is recommended before relying on it. Not run here (no live agents).
- **Low:** `set_focus_skill` for the skill that is already the focus returns a note, not the body; if the focus was changed earlier in the same run by `update_my_prompt` the body is not in the prompt yet and the note says to use `read_skill`.
- **Local leftovers:** none (checked 2026-12-04): the agents `h3-creator-153207`, `h3-default-153207`, `job-search-test-focus`, `job-search-test-focus2`, `focus-check-a-143718`, `focus-check-b-143718` and the user skill `herobids/focus-check-weather` are gone from the dev database, and so are the throwaway Postgres and Redis containers of the review-fix run.

### Unit 003 (focus skill and skill index), final review leftovers

- **Fixed (2026-12-04, plan 004 session):** `handleSetFocusSkill` now reads the stored focus again inside its transaction with `FOR UPDATE` on the agent's skill rows, so a creator focus PATCHed concurrently is never replaced; integration test with a PATCH-shaped transaction (fails without the fix).
- **Accepted (owner, 2026-12-04):** `update_my_prompt` with `focusSkill` replaces a creator-set focus without the broker checking approval (plan decision C5; relies on the tool description). Documented in plan 003 section 10 and `skill-authoring.md`; not changed.
- **Fixed (2026-12-04):** plan 003 §5.5 step 4 now says the descriptor focus is mutated in place on purpose (no tool-visibility re-baseline).
- **Fixed (2026-12-04):** the dead `markLoaded` / `isLoaded` in the `externalSkillSession` fixture of `apps/worker/src/tools/skills-requirements.test.ts` are removed.
- **Low:** `set_focus_skill` `wasFocus` compares with the live descriptor focus, not the focus the prompt was built with (a switch A to B and back in one run returns A's body again; a scout switch can give the judge the "already the focus" note without the body).
- **Low:** `isUniqueViolation` is duplicated in `agent-decision-handler.ts`.
- **Low:** the web edit form can fall back to a dependency skill as creator focus (needs assignment sources from the agent API); reply timeouts of the other tools are still module constants (see the fixed item above).
- **Answered by plan 004 (decisions S1 and S2):** `read_skill` returns lines of a skill that is already in the prompt like any other (no pointer; the repeat-in-a-run pointer stays), and a display name is not accepted: the `skill.not_assigned` error lists the refs the agent holds.
- **Fixed:** same item as above (temp directory instead of `mktemp <template>.yml`; `EXTRA_COMPOSE_FILES` honoured).

### Unit 004 (read skills by lines and files)

- **Decided (owner, 2026-12-04, OD-10): keep; ADR 020 §4 unchanged.** The heading list is returned with every page (ADR 020 §4), so a long skill read in small pages repeats it: the 21,664-character `job-search` body costs 23.5k characters in one page and 37.7k in nine pages of 20 lines (plan 004 section 11). Options: keep; return the list only when `startLine` is 1 or when asked (an ADR amendment).
- **Low:** 4 of the 10 published `SKILL.md` files have no `#` heading (`traderton-skills`: `crypto-trading`, `crypto-bot-management`, `crypto-ict-swing-trading`, `crypto-risk-monitoring`), so they cannot be read by section. Home: plan 005 and `traderton-skills`.
- **Low:** a skill file is checked by real path and opened by path, not by one handle with `O_NOFOLLOW` (plan 004 S15). Nothing new is exposed today (the agent can read its whole workspace with the file tools).
- **Low:** the root `pnpm lint` (`tsc --noEmit`) did not report an unused import in `apps/worker` that `pnpm build` reported (`noUnusedLocals`). Run `pnpm build` as well as `pnpm lint` before declaring work done.
- **Low:** a shell that has sourced `.env.ops.dev` makes 71 config tests fail (`API_BASE_URL` leaks into `loadConfig`); run the unit tests with `env -i PATH=... HOME=... NODE_ENV=test`.
- **Low:** the throwaway live-check script (`/tmp/hb004/live-check.mjs`: inside-image tool run with an independent heading finder) is not committed; if the check is wanted again it could become `scripts/shell/tests/` material.
- **Local leftovers:** none of this session's agents or skill remain (the test agent and the `hb004 read-skill check guide` user skill were deleted; the dev database no longer holds the earlier test agents). The throwaway Postgres and Redis (`hb-004-pg`, `hb-004-redis`) were removed.

### Unit 004 (read skills by lines and files), final review leftovers

- **Low:** a real two-transaction deadlock between `set_focus_skill` and the assignment sync is untested (only the 40P01 mapping is unit-tested).
- **Low:** the remove path still computes the remaining skills from an unlocked first read (pre-existing).
- **Low:** `set_focus_skill` returns the whole body under `instructions` with no line numbers or page cap, while `read_skill` uses `content`/`endLine` (plan 003 decision; plan 004 S8's "one name" claim does not hold for it).
- **Low:** whole-body reads in a single page repeat the heading list on every page (owner decided to keep, OD-10, see Unit 004 block above).

### Unit 005 (skill content restructure)

- **Medium, for the owner:** eval T5 is above the baseline on every figure in all three evaluations (section 8.2, plan 005 row, and plan 005 section 11): 463,386 against 45,683 mean total prompt tokens per run, 37.9k to 43.7k against 21.7k to 22.3k per call, 54.7k against 38.1k system prompt characters. The executing agent did not decide T5; the owner answered it on 2026-12-04 (OD-7, option D): tokens are reported figures only, and system prompt characters against the pre-roadmap agent's 60.7k are about 10% lower. The focus skill grew 13.6% (24,608 characters of body, was 21,664) because the procedure and rules are new text; only about 3.6k characters moved to references (plan 005 decision J1).
- **Done (owner, 2026-12-04):** the skills commits are pushed (`openaidom-skills` `origin/main` = `0fc06d5`, `traderton-skills` `origin/main` = `2cdb637`, checked with `git fetch` and `git log`); the stack's `herobids-agent:latest` installs them from GitHub. `0fc06d5` and `2cdb637` came after evaluation 3 (which ran `99f4623`) and were checked statically only. **The `job-search` wording fixes below are one commit, `openaidom-skills` `760505d`, pushed by the owner afterwards (`origin/main`, checked with `git fetch` and `git log origin/main` on 2026-12-04).**
- **Medium:** the H7 PASS is one observation: evaluation 3 (4 runs, one model) on the final text. The two earlier texts failed on D7 and CO1 (and evaluation 2 on D1 through a wording problem). The evaluation cap was reached, so the rate is unknown. **Owner (2026-12-04, OD-9): one passing evaluation is accepted for now; the owner evaluates manually on staging.**
- **Medium (caveat kept; the owner evaluates on staging, OD-9):** the evaluation 3 PASS measures fit to this test agent, not general behaviour. The `job-search` text was edited twice (decisions J12 to J14) after reading the failing runs of the same scenario, including the test's own 1-minute interval (J13). A held-out scenario (a different search interval and CV, a fresh agent) is needed before H7 is called met.
- **Medium:** eval D7 PASS carries one exception (the retry of `s001` with another tool had no fresh `planned` save), and eval CO1 PASS is under the evaluator's definition only: the step-1 read list was partly followed (run 2 skipped `assignment-state`, the preferences and the summary; run 3 skipped the sources, the strategies and more; evaluation 3 REPORT).
- **Fixed (`openaidom-skills` `760505d`, pushed; not re-evaluated by plan 005, first run in plan 006's evaluation):** `job-search/SKILL.md` L15 said "Steps 1 and 7 apply to every run", but step 7 (the status line) is "after each search or report".
- **Fixed (same commit, pushed; not re-evaluated by plan 005):** L30 (step 1.4) said to decide what is due "not from the clock"; now it compares saved due times with the current time from the run status. The Configuration guide uses the current time (next due times, the run allowance), so the two now agree.
- **Fixed (same commit, pushed; not re-evaluated by plan 005):** L20 said a listing validation is not in the ledger, while the request rule at L55 covers "every page read". Now every page read (source pages, search queries, listing validation fetches, `robots.txt`) has a `planned` ledger entry saved before it and updated after (evaluator check D7); a validation's result is also on the job record. Models already put validations in the ledger (evaluation 3).
- **Fixed (same commit, pushed; not re-evaluated by plan 005):** L27 used the harness vocabulary "continuity index" (now "your saved progress index"); step 3.2.1 and 3.2.2 differed on re-reading the discovery guide (now: read in every run that does source work, and `discoveryGuideReadAt` is replaced with each read). **Not changed:** "while no source is active" (step 3.2) and the `robots.txt` ledger entry (step 4.3) are new behaviour that is not in the section 11 differences table of plan 005.
- **The `job-search` wording fixes above (`openaidom-skills` `760505d`) were NOT re-evaluated by plan 005** (the evaluation budget was used; the owner evaluates manually on staging); plan 006's one evaluation is their first run (D1, D7 and CO1 failed; cause not established, see Unit 006). The evaluator markers and `metadata.requires` are intact (checked statically with the worker's frontmatter parser, a sentence-level comparison with `origin/main` and a heading scan). They are pushed (`origin/main`).
- **Low (review fix, kept as is):** the `ai4trade-trading-signals` caveat "add a trading capability before attempting to trade" now sits after "Each run" (the unit moved "Each run" first). Putting it first again would undo procedure-first; it is not a pure reorder, so it is not changed.
- **Medium, platform (not changed, out of scope):** `read_skill` with the file path inside `ref` (`openaidom/skills/job-search/references/x.md`) returns `skill.not_assigned`. In evaluation 2 a model took that as "the file is missing" and deferred discovery for two runs. Options: accept `<ref>/<path>`, or let the error name the `file` parameter. Home: plan 004's tool.
- **Low:** `parseSkillFrontmatter` is a flat parser and keeps the quotes of a quoted `description`, so they show in the skill index line. `job-application` now has an unquoted description (valid YAML there); the other nine published skills still quote theirs (some need the quotes, for a `: ` in the text). Not changed.
- **Fixed (pushed by the owner, 2026-12-04):** the "hours" wording confounder of the search interval (Unit 0 item) and a run-allowance misreading ("half of 1 minute, at least 1" read as 30 seconds), plan 005 decisions J3 and J13.
- **Low:** a model reads its focus skill again at the start (evaluation 3 run 1, `read_skill` of 159 lines; evaluation 2 `load_skill`), about 24.6k characters in that run's history (check P8 finding; the base text already says not to).
- **Low:** the prompt's `## Agent Memory` shows saved records cut at about 2,100 characters each; models rely on it and skipped the reads of step 1 until the skill said to read from storage even when the prompt shows them. Whether the prompt should carry saved records at all is not decided here.
- **Low:** the model schedules a 5-minute (or 90-second) continuation reminder for a 1-minute interval, so some ticks have nothing due (evaluation 1 run 4, 3.6 s). That is the long-running-task harness text.
- **Low:** discovery in evaluation 3 used one employer board from the model's knowledge and no web discovery query, so eval D3 and D4 (local sources) are not met. Not part of H7.
- **Low:** models also write listing validations into the ledger; the skill puts them on the job record. Harmless.
- **Low:** `traderton-skills` and the four other openaidom skills are restructured but were not exercised by an agent; the script check shows the text is kept (plan 005 section 11).
- **Decided (owner, 2026-12-04, OD-10): keep.** The repeated heading list (Unit 004): numbers in plan 005 section 11. The skills here are read whole, so the repeat cost nothing in these runs.
- **Low (process):** the collection, stop and analysis helpers were throwaway scripts in `/tmp/hb005` (a watcher that collects at the 4th judge run and stops the agent avoids overshooting: evaluation 2 ran 5 runs). They could become `scripts/shell/` material.
- **Local leftovers (checked 2026-12-04 with `docker ps -a --filter name=herobids-agent`, `docker images herobids-agent` and a read-only query of the dev database):** the stopped test agents `job-search-test-restructure1`, `job-search-test-restructure2` and `job-search-test-restructure3` remain in the dev database (their rows are kept, with their usage records). The three exited `herobids-agent-*` containers of those agents and the derived image `herobids-agent:local-skills` were removed on 2026-12-04 (nothing used them; no volume and no database row was touched). The worker uses `herobids-agent:latest`. The dev database also holds `Scout` (stopped) and `Agent 6178e5dd` and `Agent 280c1fac` (crashed), created on 2026-12-04 by other sessions; this roadmap did not create them and did not touch them. The image `herobids-agent:test` is older and unrelated.

### Unit 006 (tool usage in tool descriptions)

Row 006 is `DONE (2026-12-04)`: the owner accepted the E4 result (OD-11). The unit is one revertable change (plan 006 section 11, checklist `006-tool-usage-checklist.md`); it is in `HEAD` `65d46761` (committed by the owner).

- **Accepted (owner, 2026-12-04, OD-11):** the unit's E4 exit check, raw count: 4 tool errors in the plan 006 evaluation against 2 in plan 005 evaluation 3. All 4 are `browse_url` returning the remote site's HTTP status (429, 403, 503, 410), none is a tool-usage error (the plan 005 two were one usage error and one site error). One evaluation, 4 runs, not a rate. Section 8.2, plan 006 row.
- **Medium, for the owner:** eval D1, D7 and CO1 FAILED in the one plan 006 evaluation (PASS in plan 005 evaluation 3). Not an exit check of this unit and the cause is not established: the skill text is `760505d` (pushed wording fixes, first evaluated here) against `99f4623`, the model is the same, and plan 005 evaluations 1 and 2 had failed D7 and CO1 with unchanged platform code. A second evaluation would need the owner's OK (limit).
- **Medium, for the owner (revert hazard):** system skills other than `base` are read from the revision pinned on each agent's assignment (`agent_skills.skill_revision_id`, set when the skill list is saved). Reverting the commit restores `base`, the code of the other system skills and every tool description, and the next API start appends a revision with the old text, but an agent assigned or saved while the change was deployed keeps the shorter body and then loses the usage text the revert takes out of the descriptions. Plan 006 section 8. Mitigation if it matters: save the skill list of such agents after a revert. Not changed here (no sync or DB change in this unit).
- **Medium (RESOLVED 2026-12-04, fix pending commit; see [the bug report](../../../../../bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md), status Fixed): a parameter `.describe()` written after `.optional()` never reaches the model.** Below is the finding as recorded; `convertZodToJsonSchema` now delivers each such description once (guard test `apps/worker/src/tools/tool-schema-descriptions.test.ts`), and the live check is the section 8.2 row "Bug 001 fix". `zod-to-json-schema` with `target: 'openAi'` drops it for an optional field (plan 006 section 4, F1). First measured on the registry with a throwaway script: 83 parameters of 34 tools; **re-measured for the bug report (2026-12-04): 90 parameters of 36 tools (85 top-level in 35 tools, 5 nested) have a description in source that is not in the schema the model gets** (`browse_interactive` all but `action`, `read_file` `offset` and `limit`, `search_files` `regex` and others, `list_tasks` `status`, `update_my_prompt` `focusSkill`, `make_http_request` `headers`, trading tools). Writing `.describe()` before `.optional()` surfaces it but the description is then sent twice (on the `anyOf` item and on the property). A fix changes the size of every tool definition for every agent, so it is the owner's call. Home: a separate unit. **Bug report filed: [`docs/bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md`](../../../../../bug-reports/2026/12/04/001-parameter-description-after-optional-never-reaches-model.md)** (Open; root cause, full list, fix options and the guard-test idea). Plan 006 puts the facts it moves in the tool `description`.
- **Low (found, not fixed; sibling F2, no separate report filed, mentioned in the F1 bug report): `promptGuidance` is never sent to the model.** 15 of 87 tools set it (for example `message_peer_agent`, `stat_file`, `get_schema`, the docs tools); `agent.ts` maps tool definitions to `name`, `description` and `inputSchema` only, and tests assert its text (`peer-messaging.test.ts`). Its text is dead unless it is also in the description. The peer-reply rules in it are kept in `base`.
- **Low:** `apps/worker/src/tools/platform-docs-data.ts` holds an older copy of the email skill text ("Use send_email(to, subject, body) ..."), served by `read_app_docs`. Not changed (it is documentation content, not a system skill); one more copy that can drift.
- **Low:** `browse_interactive`'s description grew from 1,423 to 2,209 characters (the next longest tool description is 910). OpenRouter and Anthropic accepted it in the live run; a limit of an OpenAI-direct provider is not verified. The code sets no cap.
- **Low:** the `add_skills` description now names both external ref forms (`owner/repo@skill` and `owner/repo/skill`); the code accepts both (`normalizeExternalRef`), the old description named only the first.
- **Low:** the collector helper (`/tmp/hb005/collect.sh`, copied to `/tmp/hb006`) queries `agent_runtime_sessions.ended_at`, which does not exist, so `db/sessions.txt` is empty; read the session with `select id,status,started_at from agent_runtime_sessions`. The helpers (collector, watcher that collects at the 4th judge run and stops the agent, row verifier, sizes, revert check) are throwaway scripts in `/tmp/hb006`, not committed.
- **Low (process):** the revert check needs a clone with `node_modules` and `dist` copied copy-on-write (`cp -Rc`), because the vitest aliases resolve to `src` but the workspace links to `node_modules`; `/tmp/hb-revert-check` is left in place (about 540 MB): the permission settings deny `rm -rf`, so it was not removed.
- **Local leftovers (checked 2026-12-04 after the stop):** the agent `job-search-test-tooldesc` (`1f5a807a`) is `stopped` in the dev database with its usage records, the same as the plan 005 test agents. Its exited `herobids-agent-1f5a807a-...` container was removed. The stack (`build-and-run.sh`) is up with the plan 006 image. `/tmp/hb-revert-check` (see above) and `/tmp/hb006`.
