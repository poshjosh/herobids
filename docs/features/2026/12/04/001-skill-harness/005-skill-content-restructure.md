# 005: Skill content restructure

**Status:** tracked in [000-roadmap.md](./000-roadmap.md) (plan 005); not recorded here. Written in full on 2026-12-04, before the skill text was changed (roadmap 5.1 step 3).
**Implements:** the authoring rules in [skill-authoring.md](../../../../../tech/agents/skill-authoring.md#what-this-means-for-authors) for the skills we publish, and [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §2 ("the focus skill is the hub that tells the agent when to read the others") and §4 (reading by lines, files and headings).
**Depends on:** [003](./003-focus-skill-and-index.md) (the focus skill is inlined, other skills are index lines), [004](./004-read-skill-by-lines-and-files.md) (`read_skill` reads lines, headings and `references/*.md`). Plan 001 Phase 4 already added `metadata.requires` to these skills; this plan changes their text, not their requirements.
**Repositories touched:** `openaidom-skills` and `traderton-skills` (commits were local when written; the owner pushed them on 2026-12-04, and later the wording-fix commit `760505d`, which is `origin/main` (checked with `git fetch` and `git log` on 2026-12-04); the executing agent pushed nothing, roadmap 5.3), and in herobids documents and the evaluator only. **No herobids runtime change.**

## 1. Goal

Our published skills work as focus hubs: a short, ordered, checkable procedure first, each step naming the section or reference file it needs, with the detail in `references/`. The evaluated failure of the job-search test agent (roadmap H7) goes away because the skill text now says, in order and where the model looks first, what to read and save before each action.

## 2. Definition of done (frozen when the skill text is changed)

The roadmap's check for plan 005 (its section 6, H7), unchanged, and the stub's exit check. Done is a behaviour of the running system on local docker compose.

**H7, the evaluated failure is fixed.** On the job-search test agent (created with only `job-search` selected, no manual skill assignment), `evaluate-job-search-agent` checks eval P5, eval D1, eval D7 and eval CO1 PASS, and judge input tokens per run (eval T5) are below the baseline. Evidence: the evaluator report.

The H7 text above, including its token clause (eval T5), is the owner's (OD-7, roadmap section 7). This plan does not redefine H7.

**Owner decision on eval T5 (2026-12-04), recorded here and in the report:** the executing agent does not decide T5. It reports the figures before and after (system prompt characters, mean total prompt tokens per run, mean fresh input per run, tokens per model call, model calls per run, the columns of roadmap 8.2) for the baseline and every row, so the owner can judge. H7 counts as met by this unit when eval P5, eval D1, eval D7 and eval CO1 PASS and the figures are delivered; the report says which parts PASS and what the owner must decide. **Answered 2026-12-04 (OD-7, roadmap section 7): option D, tokens are reported figures only, so the token clause is satisfied by reporting; this is an owner-approved interpretation and the H7 text is unchanged.**

**Plan-specific additions** (they do not replace or weaken H7):

| # | Behaviour |
|---|-----------|
| C1 | **Every published skill is a hub.** Each `SKILL.md` of `openaidom-skills` starts, after its title and one or two lines of purpose, with a numbered procedure whose steps name the section or file each needs. A skill longer than one page has its detail in `references/*.md` or in later sections, reachable by a heading. |
| C2 | **Every published skill has `#` headings** (`read_skill` can read it by section). That includes the four `traderton-skills` files that had none. |
| C3 | **Every description works as an index line:** it says what the skill does and when to read it, in its first 300 characters (`agentRuntime.skillIndex.descriptionMaxChars`). |
| C4 | **No rule is lost.** Every sentence of each old `SKILL.md` is present in the new `SKILL.md` or a new reference file, or is listed in section 9 as deliberately changed. Checked by script, not by eye (section 6). |
| C5 | **The evaluator and the documents match the new text** (roadmap 5.1 step 6): evaluator P2 markers, `skill-authoring.md`, the CHANGELOGs. |

## 3. Non-goals

- Herobids runtime changes (the plan 003 and 004 behaviour is used as it is).
- New skill behaviour. The text of each rule is kept; it moves, is numbered, or is made explicit and ordered. The exceptions are listed in section 9 and each one is something H7 needs.
- Editing the evaluator's D1, D7, CO1 or P5 definitions (only the P2 markers and file list may follow moved text).
- Changing ADR 020 (the "every page repeats the heading list" question is answered with numbers only, section 11; the owner decided to keep it, OD-10).
- Pushing any commit (roadmap 5.3).
- Tool usage in tool descriptions (plan 006).
- Rewriting the trading rules of `traderton-skills`: those are reordered and headed, not reworded.

## 4. Current state (verified on 2026-12-04)

Paths first. `HEAD` of herobids is `ca6fe205`.

| Fact | Where |
|------|-------|
| `openaidom-skills` `HEAD` is `9eb75ae` (local, pushed by the owner, equal to `origin/main`). `traderton-skills` `HEAD` is `2fea524`. Both trees are clean. | `git -C ../openaidom-skills log`, `git -C ../traderton-skills log` |
| `job-search/SKILL.md` is 22,014 bytes: `## Guides` (Configuration, Required capabilities, Profile, Ranking, Search, Sources, Ledger, Polite website access, Records, Reports) first, then `## Procedure` (steps 1 to 6), then `## Acceptance Checks` and `## Execution Instruction`. The procedure starts at about line 70 of 100. Two reference files exist: `references/discovering-sources.md` (3.7k) and `references/finding-and-validating-listings.md` (5.9k). | `../openaidom-skills/skills/job-search/` |
| The focus skill is inlined whole, with its headings. In the judge prompt the body's `## Guides` and `## Procedure` headings are the same level as the prompt's own sections (`## Focus Skill`, `## Your Job`). | `.ignore/eval/2026/12/04/eb6ec584-…/01/judge-system-prompt-tick4.md` |
| The agent never calls `read_skill` for the focus skill (it is in the prompt; P8 PASS in plan 003 evaluation 2). To read `references/*.md` it uses `read_skill` with `file`, or a file-read tool on `.agents/skills/job-search/references/...` (the skill text names that path). | plan 003 evaluations, evaluator D1 |
| **Why eval D1 FAILs.** In both plan 003 evaluations and in the plan 001 row, the model's first request was to a public feed it already knew (Remotive, `make_http_request`), made in run 1 before any source existed. It treated that one request as vetting, saved the `sources` record afterwards, and never read `references/discovering-sources.md`. The only instruction that names the file is the second sentence of Procedure step 2 ("When the profile is first saved, or its location, field or titles change, read …"), at about line 80 of 100, inside a paragraph. The model planned a unit "Discover and vet job sources" (its own task title) and completed it without the file. In evaluation 1 of plan 003 the file was read once, in run 4, after three runs without discovery. | `eb6ec584…/01/messages.txt` (tool calls), `ledger.json`, `sources.json`; plan 003 reports |
| **Why eval D7 FAILs.** Run 1 of every evaluation: `make_http_request` at 14:55:52, then `set_memory` of `search-ledger` at 14:55:59, one entry with `plannedAt` set to the time before the request but written afterwards, status `done`. The rule is in `### Ledger` ("Write the entry as `planned` before the request") and in Procedure step 3 ("Write each source, query and page entry to the ledger as `planned` before requesting it"), both in the middle of long paragraphs, and nothing says what the three saves of one request are or that a save after the request does not count. Runs 3 and 4 made no request (they read a cached file). In plan 001 and plan 003 evaluation 1 the ledger was also a workspace file (`search-ledger.md`) instead of the memory key, because the skill says "Save records to the file system". | same |
| **Why eval CO1 FAILs.** Run 2 of eval `eb6ec584` (3 s) called `set_memory` for the index and `finish_run waiting` with no read at all; run 4 of `f11398b1` and run 4 of `37108485` read nothing. The harness skill `long-running-task` says to start every run with `list_tasks` and the index, but nothing in `job-search` says which records to read, and the model skipped it in runs where it believed nothing was due. Runs that did read it read tasks and the index, not the ledger or the preferences. | same |
| The evaluator's P2 markers: installed `SKILL.md` contains "Before searching, read", "The search is complete when every frontier entry", "### Ledger" and `openaidom/job-search/`; the two reference files exist. Check D1 accepts a `read_skill` with `file: "references/discovering-sources.md"` or a file-read on its workspace path. Check D7 compares the ledger with the tool-call order. Check CO1 looks at the first tool calls of each tick. | `.github/skills/evaluate-job-search-agent/SKILL.md` |
| The wording confounder: `### Configuration` says "search every `<search-interval>` hours" while the question offers "Search interval = 1 hour" and answers such as "30 minutes". The test agent's 1-minute interval made the model call it "not workable" in the baseline, and it told the user "every 15 minutes" in the plan 001 row. | `job-search/SKILL.md` Guides, roadmap section 10 (unit 0) |
| The other four openaidom skills have `## ` headings but no procedure first (`job-application` 13.6k with its procedure at the end; `flight-deal-monitoring` 5.9k with no procedure; `lost-or-stolen-item-finder` 5.6k with "Each run" in the middle; `raw-text-to-bitwarden-csv-converter` 4.0k). `job-application` is not in the README table. `lost-or-stolen-item-finder`'s description is 380 characters (cut in the index at 300). | `../openaidom-skills/skills/` |
| `traderton-skills`: `crypto-trading` (8.7k), `crypto-ict-swing-trading` (7.3k), `crypto-bot-management` (1.0k) and `crypto-risk-monitoring` (1.5k) have no `#` heading. `ai4trade-trading-signals` (2.1k) has three. The repository has no `AGENTS.md` or authoring document; its rules are its README (the openaidom README defines `metadata.requires`) and the Keep a Changelog `CHANGELOG.md`. | `../traderton-skills/` |
| `docs/bug-reports/`: nothing on skill text or the evaluator markers. `git log` of the evaluator: plan 001, 003 and 004 edits only (P5 to P8, D1). | searched 2026-12-04 |
| Running agents install external skills from the default branch on GitHub, so unpushed commits are tested only through `scripts/shell/run/build-local-skills-agent-image.sh` (roadmap 2.4); only committed state is cloned. | roadmap 2.4 |

**Differences from the stub.** (1) The stub names no new reference files; this plan adds `references/configure.md` and `references/reports.md` to `job-search` (section 5.1). (2) The stub's "To investigate" items are answered in the table above (what the evaluator matches, why D1, D7 and CO1 fail) and in section 7.

## 5. Design

### 5.1 `job-search` (the skill under evaluation)

New order of `SKILL.md`:

1. Frontmatter: a description that works as an index line (section 5.4), `metadata.requires` unchanged.
2. `# Continuous Job Search` and its three-line purpose.
3. **`## Procedure`**, first. **Three rules at its top** (added after evaluations 1 and 2, decisions J12 and J13): read before you act (step 1 first, in every run), record before you request (the ledger entry is saved `planned`, in a call of its own, before every web search, page read, feed or API call and `robots.txt` read), and use the run's time (a run that ends after seconds with work pending is incomplete). Then seven numbered steps, each with a `Needs:` line that names the section of this file and the reference file it needs. Steps:
   - **1. Load saved state, at the start of every run.** Before any request to a website, search or API, in every run (including a run woken by a reminder and a run that finds nothing due): read the task list and the continuity index, then the records the later steps use (`assignment-state`, `preferences`, `jobs/summary`, `sources`, `search-ledger`, `search-strategies`; `candidate-profile` when needed). A record that is not there means that part is not done. Take the unfinished work from them, not from memory. This is the eval CO1 step, made a step instead of a harness habit.
   - **2. Configure** (first start or changed inputs): read `references/configure.md` (the three questions and the defaults), ask only what is missing, save, set the assignment ID and start once.
   - **3. Prepare the profile and the source list.** 3a profile. 3b source list: **read `references/discovering-sources.md` in full before you look for, request or save any source, including one you already know** (a public feed, an API, a board from memory); record the read in `assignment-state`; vet and save sources as it describes; do not search for listings before one source is `active`. The ledger rule of step 4 applies to every vetting request. This is the eval D1 step.
   - **4. Search.** 4a read `references/finding-and-validating-listings.md` before searching, in every run that searches. 4b plan the frontier. 4c **the request rule: for every request, save its ledger entry `planned`, then make the request, then update the entry.** 4d work through the frontier. 4e the stop rule (kept word for word: "The search is complete when every frontier entry …"). This is the eval D7 step.
   - **5. Report** (read `references/reports.md`), **6. Finalise**, **7. Status line**: the old steps 4 to 6, unchanged except the pointer.
4. **`## Guides`**: the rules the steps name, in the old text. `### Ledger` stays a heading with its text (the evaluator marker). `### Configuration` (cadence and the run allowance), `### Required capabilities`, `### Profile`, `### Ranking`, `### Search`, `### Sources`, `### Ledger`, `### Polite website access`, `### Permissions` (the privacy and approval sentences, split out of the old Reports paragraph so they stay in the inlined text), `### Records`.
5. `## Acceptance Checks` and `## Execution Instruction`, as before.

Moved to references (text unchanged, one copy):

| New file | Holds | Read when |
|----------|-------|-----------|
| `references/configure.md` | the three questions (interval and report time, goal, ranking preferences) and how to apply the answers | step 2, on first start or a changed input |
| `references/reports.md` | the old `### Reports, alerts and permissions` guide except its three privacy sentences | step 5 and 6 |

`references/discovering-sources.md` changes in two places only: its vetting requests also get a `planned` ledger entry first (the old text only said so for candidate-finding queries), and it opens with a line that says it is read before any source work. `references/finding-and-validating-listings.md` is unchanged.

The plan expected the inlined body to fall to about 18k characters. **It did not: it grew,** from 21,664 characters (the body of `9eb75ae`) to 24,608 (`99f4623`, +13.6%), because the procedure, the three rules and the request-rule example are new text and only about 3.6k characters moved out. The rules a step needs on every run stay inlined on purpose (decision J1). Smaller inlined text is not this plan's aim (the owner's T5 decision, section 2); the figures are in section 11.

### 5.2 Why this should change the three failures (and what could still go wrong)

| Check | What the text now does | What the model could still do |
|-------|------------------------|-------------------------------|
| D1 | Procedure step 3b says, before anything else about sources, to read the file in full before looking for, requesting or saving any source, **names the case that failed** (a source the model already knows), and gives a read receipt (`discoveryGuideReadAt` in `assignment-state`) that a later run checks. The unit title it is told to give ("Discover sources: read references/discovering-sources.md, then …") carries the file name into the task list. | Skip the step as before; write the receipt without reading. The evaluator checks the read call, not the receipt. |
| D7 | Step 4c is a three-part rule ("save `planned`, request, update"), says that an entry saved after the request does not count and that the entries of several requests are not saved in one write after the first request, and covers vetting and first-time requests. `### Ledger` repeats it. | Batch entries anyway; skip the ledger for a "quick" first request. |
| CO1 | Step 1 is the first thing in the procedure and names the records. It applies to a short run too. | A run woken only to wait may still skip it. |

All three are model behaviour on text. The measurement (section 7) decides.

### 5.3 The wording confounder

`### Configuration` says `search every <search-interval>` (the value carries its unit, "1 hour", "30 minutes", "1 minute"), not `<search-interval> hours`. The default stays one hour, as the question says. Recorded under decision J3.

### 5.4 Descriptions as index lines

The index shows the first 300 characters (`descriptionMaxChars`). Each description is rewritten as one or two sentences: what the skill does, then "Use when ...". All are 300 characters or fewer, checked by script. `argument-hint` and `metadata.requires` are kept.

### 5.5 The other four `openaidom-skills`

Same shape, smaller moves. The text of each rule is kept.

| Skill | Change |
|-------|--------|
| `job-application` (13.6k) | `## Procedure` first (the old nine steps, each with `Needs:` pointing at a guide), then the rules that must hold in every run in `SKILL.md` (integration and data ownership, candidate profile, job suitability, permissions and submission, website interaction); the detail moves to two files, `references/preparing-applications.md` (old guide 4) and `references/follow-up-and-reports.md` (old guide 9). The statuses and record fields (old guides 7 and 8) stay in `SKILL.md` Guides (Application lifecycle, Persistent records); there is no `references/application-lifecycle.md`. The three safety rules that sat in the moved guides (do not guess answers to legally significant declarations, do not fabricate salary history or other personal details, do not send follow-up messages or contact employers without approval) are also in the inlined Permissions and submission guide, so they hold when the reference is not read (review fix); the references keep the detail. Acceptance checks and execution instruction stay. |
| `flight-deal-monitoring` (5.9k) | A short `## Procedure` for one scan (load state, scan, calculate, analyse, record, alert and report, schedule) with `Needs:` pointers to its existing sections, which keep their text and order. Needed inputs stay first. |
| `lost-or-stolen-item-finder` (5.6k) | `## Item details` then `## Procedure` (the old "Each run" list, with `Needs:` pointers) moved ahead of the continuity, rubric, bot protection and reporting sections. |
| `raw-text-to-bitwarden-csv-converter` (4.0k) | The loose list after "Capabilities you may need" becomes a numbered `## Procedure`; the column definitions, examples and sensitive-input rules keep their headings. |

README: the table lists `job-application` and shows each skill's new description (the same text as its frontmatter); a short "Writing skills" section states the three rules (procedure first, headings, detail in `references/`), without naming any platform.

### 5.6 `traderton-skills`

Reviewed against the same rules. Nothing is reworded beyond two small changes (an intro full stop and one cross-reference, decision J15): the trading rules are authored there and unchanged text is the only safe change.

| Skill | Change |
|-------|--------|
| `crypto-trading` | `# Crypto Trading`, `## Procedure` (setup once, observe, assess, decide, review the preset, talk to the user; each step names its section and keeps the existing "only after Observe and Assess" and "blocked: do not submit" rules by pointing at them), then the existing blocks under `##` headings in the old order (setup, observe, assess, decide, strategy presets, talking to users), and the long `Terms` list moved to the end under `## Terms`. |
| `crypto-ict-swing-trading` | `# ICT Swing Trading`, `## Procedure` (the old "Summary of the flow", moved to the top with `Needs:` pointers), then headed sections (terms, data, reading the market, entry, exits, conditions, talking to users). |
| `crypto-bot-management`, `crypto-risk-monitoring` | A `#` title heading only (about 1k each; a tool list). |
| `ai4trade-trading-signals` | `## Each run` moved ahead of "Capabilities you may need". |

Descriptions are within 300 characters already or are shortened to fit. CHANGELOG entry.

## 6. Phases

Each phase leaves the skills working (invariant 7). The executing agent pushed nothing (the owner pushed later, section 11).

### Phase 1: `job-search`

- `SKILL.md` (5.1), `references/configure.md`, `references/reports.md`, the `discovering-sources.md` edits.
- **Exit:** a script finds every sentence of the old `SKILL.md` in the new files or in section 9 (C4); headings are valid under ADR 020 §4 (`# ` and `## ` and `### `, none in fences except comments); description at most 300 characters.

### Phase 2: the other openaidom skills, README, CHANGELOG, local commits

- **Exit:** the same C4 script for each skill; descriptions at most 300 characters; commits in `openaidom-skills` (local when made; pushed by the owner later).

### Phase 3: `traderton-skills`

- **Exit:** C4 script (text identical after reordering, line by line), every `SKILL.md` has a `#` heading; local commit.

### Phase 4: herobids documents

- `skill-authoring.md` (status note, "What this means for authors"), the evaluator (P2 markers and the new reference files), `CHANGELOG.md` `[Unreleased]`, the roadmap (2.4, section 10, 8.2 row).
- **Exit:** links resolve; no document restates a rule it can link to.

### Phase 5: measure

- `scripts/shell/run/build-local-skills-agent-image.sh build`, then `apply`; a fresh `AGENT_NAME`; `create-job-search-test-agent.sh`; 4 judge runs; `evaluate-job-search-agent`; `restore`. At most three evaluations in total (roadmap 8.1), only after the static checks. After every stop: `docker ps` has no `herobids-agent-<id>`, `agent_runtime_sessions.status = 'stopped'`, and no new `llm.input_tokens` in `billing_usage_events`, before anything is deleted (Unit 002 lesson).

## 7. Tests

| Layer | Test |
|-------|------|
| Static (C4) | A script splits each old `SKILL.md` into sentences (normalised whitespace) and reports any that is in none of the new files. The list is read by hand and every entry is in section 9, or the skill text is fixed. For `traderton-skills` the sorted set of non-empty lines of the old and new file must be equal except for added headings and the procedure. |
| Static (headings) | Every `SKILL.md` has a `#` heading; no heading is inside an unclosed fence; the heading count is at most 23 (the largest published skill had 23, `skill-authoring.md`); descriptions at most 300 characters. |
| Static (reading) | Run the real `read_skill` heading scanner over the new `job-search/SKILL.md` and each reference (`apps/worker` `skill-headings.ts`, through a throwaway script or `pnpm` test runner, not committed) and record the heading list and the size of each section. |
| Live | The evaluation of the job-search test agent (roadmap 8.1), scored on eval P5, eval D1, eval D7, eval CO1 and the T5 figures; the plan 003 scoped set (P1 to P8, D1, D7, CO1, T5) plus the run table. |

## 8. Risks

| Risk | Mitigation |
|------|------------|
| The model still skips a step (it did in every earlier evaluation). | The text is the only lever in this plan; the three rules are first in the procedure, name the failed case, and are repeated once in the guide that holds them. Up to three evaluations; the result is reported as it is. |
| A moved reference is not read, and a rule in it is lost to the agent. | Only text used at a known time moves (configure on first start, reports at report time); the privacy and approval sentences stay inlined (section 5.1, `### Permissions`). |
| The evaluator's P2 or D checks miss the new text. | The three markers are kept word for word; two files are added to P2's existence list. D1, D7, CO1 and P5 are not edited. |
| Unpushed skills cannot be tested by real agents. | The local-skills image; the owner decides when to push (roadmap 5.3). The owner pushed on 2026-12-04. |
| `job-application` and the other skills are changed without an evaluation. | Only structure changes; the C4 script proves the text is kept; the plan says so. |
| A wording fix changes the model's behaviour on the interval in later rows. | Recorded (J3); the row says the confounder was removed in this row. |

## 9. Decisions (roadmap 5.2)

| # | Decision | Options and reason | Reversible |
|---|----------|--------------------|------------|
| J1 | **Procedure first, rules after, detail in two new references.** `job-search` keeps the rules a step needs on every run (sources, ledger, records) in `SKILL.md` and moves only first-start questions and report text out. | Moving sources and ledger too would shrink the prompt further but add a mandatory read to every run, the failure this plan fixes for D1. The owner has not asked to optimise T5. | Yes |
| J2 | **A read receipt for the discovery guide (`discoveryGuideReadAt` in `assignment-state`).** | Makes step 3b checkable by a later run and after a restart. It is a cue and not enforcement. A new record field, the only new saved data. | Yes |
| J3 | **Wording confounder fixed:** `search every <search-interval>` (the unit is part of the value). | Plan 001 and the baseline show the model rejecting or rewriting a 1-minute interval. In scope because it is skill text being restructured. Recorded so later rows are read with it. | Yes |
| J4 | **"Save records to durable storage", not "to the file system".** | `requires` already says `durable-storage`; the harness says workspace files do not survive a restart; two evaluations had the ledger in a workspace file. The step now says a store that survives a restart, with files only as scratch. Needed for D7 (the ledger is where the evaluator reads it) and CO1 (state read back). | Yes |
| J5 | **The privacy, approval and untrusted-data sentences stay in `SKILL.md`** (`### Permissions`), split from the report guide. | They bind every run, not only a report run. | Yes |
| J6 | **Section 4 of the old Guides, "Reports", is a reference file; its heading in `SKILL.md` is gone.** | One copy of each fact. `### Ledger` is the heading the evaluator needs and stays. | Yes |
| J7 | **The ledger rule also covers vetting requests** (`discovering-sources.md`). | Eval D7 counts every source, query and page request; a vetting request is one. Without it the guide and the check disagree. | Yes |
| J8 | **Other skills: structure only.** Text kept, moved or numbered; descriptions rewritten. | "Keep behaviour unchanged except what H7 needs." The C4 script is the proof. | Yes |
| J9 | **`traderton-skills`: reorder and head, no rewording.** | Trading text is authored there and `herobids` must not restate it; `terms` move last so the procedure and rules come first. | Yes |
| J10 | **No ADR change; the repeated heading list is reported, not changed.** | The owner decided to keep it (OD-10, 2026-12-04). Numbers are in section 11. | n/a |
| J11 | **The rollout guide's dark-ship rule does not apply,** as for plans 001 to 004: it covers runtime placement and capabilities; skill text is data in another repository. | n/a | n/a |
| J12 | **Two rules at the top of the Procedure, plus an example entry (added after evaluation 1).** The saved-state read and the request rule are stated once at the top in short sentences, again in step 1 and step 4 where they apply. | Evaluation 1: the rules sat inside long step paragraphs and the first search of a run was recorded after the request (D7) and two runs read only tasks and the index (CO1). The duplication breaks "one copy of each fact" for skill text on purpose: a model skipped the rule where it was said once. Step 1 also says to read the records from storage even when the prompt shows them (the prompt's `## Agent Memory` copy was cut at about 2,100 characters) and to decide what is due from them, not from the clock. | Yes |
| J13 | **The run allowance floor is spelled out, with a third rule (added after evaluation 2).** "Half of `<search-interval>`, but never less than 1 minute and never more than 30 minutes: 1 minute for an interval of 1 minute, 15 minutes for 30 minutes, 30 minutes for 1 hour or more." Third rule: a run that ends after seconds with work pending is incomplete. | Evaluation 2: the model recorded "a run's time allowance is 30s (half of 1 minute, max 30 min)" in its index, ended every run after 9 to 27 seconds, and never built the source list in 4 runs. The old text ("at least 1 and at most 30 minutes") has the same meaning; the unit was missing from the floor. Same family as J3. | Yes |
| J14 | **Reference files are named as files of the skill, with the workspace path (added after evaluation 2).** | In evaluation 2 a model passed the file path as the skill `ref` of `read_skill` (`skill.not_assigned`), concluded the file was missing and deferred discovery. A platform change (accept a path in the ref) is not made here (no runtime changes); recorded in roadmap section 10. | Yes |
| J15 | **Two small `traderton-skills` wording changes, no rule changed (`afb6d4e`, `2cdb637`).** `crypto-ict-swing-trading`: "as described above" became "as described under Exits" in step 7 of the new Procedure, because the Procedure now sits at the top and "above" no longer points at the Exits section. `crypto-trading`: the intro sentence ends with a full stop, not a colon, because the colon led into the Terms list that moved to the end. | Both follow from moving blocks (J9), and both are listed in section 11 as the only differences. Not exercised by an agent. | Yes |

## 10. Unverified at planning time (resolved items are answered in section 11)

- Whether a model that reads `references/discovering-sources.md` builds a source list that passes eval D2 to D4 (not in H7).
- Whether the local-skills image also carries the plan 003 and 004 runtime of the current stack (eval P4).
- The size and the heading lists of the new files under the real heading scanner.
- The heading-list repeat cost for the new `job-search` (section 11, numbers only).

## 11. Results

Run on 2026-12-04. The commits were local when the work was done and measured. **Afterwards the owner pushed both repositories** (`openaidom-skills` `origin/main` = `0fc06d5`, `traderton-skills` `origin/main` = `2cdb637`, checked with `git fetch` and `git log`). The `job-search` wording fixes (section "Wording fixes after the evaluations" below) are one commit, `openaidom-skills` `760505d`, which the owner pushed afterwards (`origin/main`, checked with `git fetch` and `git log` on 2026-12-04).

### Commits (local when made; pushed by the owner on 2026-12-04)

| Repository | Commit | What |
|------------|--------|------|
| `openaidom-skills` | `ec56ee2` | job-search: procedure first, request rule, saved-state step, discovery gate, `references/configure.md` and `references/reports.md` |
| | `41864c4` | job-application: procedure first, `references/preparing-applications.md`, `references/follow-up-and-reports.md` |
| | `cafd4e1` | flight-deal-monitoring, lost-or-stolen-item-finder, raw-text-to-bitwarden-csv-converter: procedure first |
| | `8395990` | README (job-application row, "Writing skills"), CHANGELOG |
| | `2bb4e6c` | job-search: three rules at the top (read, record, request), example entry, state read from storage (after evaluation 1) |
| | `99f4623` | job-search: run allowance floor, use-the-run's-time rule, reference files by workspace path (after evaluation 2) |
| `traderton-skills` | `afb6d4e` | crypto-trading, crypto-ict-swing-trading: procedure first, headed sections |
| | `f052479` | title headings for crypto-bot-management and crypto-risk-monitoring, ai4trade "Each run" first, CHANGELOG |
| `openaidom-skills` (after evaluation 3) | `0fc06d5` | job-application and raw-text-to-bitwarden-csv-converter: the safety rules are also kept in the inlined guide, reference files are named by workspace path, the README shows the current descriptions. Pushed by the owner. |
| `traderton-skills` (after evaluation 3) | `2cdb637` | crypto-trading: the intro sentence ends with a full stop, not a colon, before the Procedure. Pushed by the owner. |

`0fc06d5` and `2cdb637` came after evaluation 3 (which ran `99f4623`) and were checked statically only (the C4 sentence comparison and the heading scan); no agent ran them. They do not touch `job-search`, so the evaluation 3 result is unaffected.

### Phases

| Phase | State |
|-------|-------|
| 1 `job-search` | Done. |
| 2 other openaidom skills, README, CHANGELOG | Done. |
| 3 `traderton-skills` | Done; **not exercised by any agent** (no evaluation used a trading skill). |
| 4 herobids documents | Done: `skill-authoring.md`, the evaluator's P2, `CHANGELOG.md`, the roadmap. |
| 5 measure | Done: three evaluations (the cap), section 11 below. |

### Static checks (C1 to C5)

- **C4, no rule lost.** The script compares every sentence of the old `SKILL.md` (`9eb75ae`) with the new files. `job-application`, `flight-deal-monitoring` and `lost-or-stolen-item-finder`: every old sentence is found in the new files with the same words (after whitespace, heading and list markers are normalised; the script does not compare layout). In `job-application` the three safety rules above are in the new `SKILL.md` as well, as items of the "Never" list (verb form changed, same meaning), and the old copies stay in the references. `raw-text-to-bitwarden-csv-converter`: one ("To do so:", the lead-in of the list that became the Procedure); step 5 also names Handling sensitive input, so the rule holds before delivery. `traderton-skills`: every non-empty line of every old file is in the new file (a line-multiset check), except the eight "Summary of the flow" lines of `crypto-ict-swing-trading` (the lead-in and its seven steps), which are the new Procedure with a `Needs:` suffix (and "as described above" now "as described under Exits", decision J15), and one line of `crypto-trading`: its intro sentence now ends with a full stop, where the old one ended with a colon that led into the Terms list. `job-search`, the deliberate differences (all intended; the wording is in the commits):

  | Old text | New text |
  |----------|----------|
  | "The guides supply detailed rules. The procedure controls the work." | "The Procedure controls the work; each step names the Guides section and the reference file it needs." |
  | "search every `<search-interval>` hours" | "search every `<search-interval>` (the value carries its unit ...)" (J3) |
  | "A run's time allowance is half of `<search-interval>`, at least 1 and at most 30 minutes." | the floor with examples (J13) |
  | "(see Procedure, step 3)" and "(see step 3)" cross-references | step 4 (the search is now step 4) |
  | "Save records to the file system under ..." | "Save records to durable storage (storage that survives a restart ...) under ..." (J4) |
  | `assignment-state` bullet | adds `discoveryGuideReadAt` (J2) |
  | old step 1 (configure), old step 2 text | `references/configure.md`; step 3 numbered, with the read-before-sources gate |
  | "When the profile is first saved, ... read `references/discovering-sources.md` (next to this file; ...)" | step 3.2.1, as a gate for any source work (J2, J14) |
  | "Before searching, read ... (next to this file; ...)" | step 4.1, "of this skill (in an agent workspace: ...)" (J14) |
  | "Write each source, query and page entry to the ledger as `planned` before requesting it." | the request rule, step 4.3 (J12) |
  | "Build/refresh the profile and strategies only when needed." | step 3.1, "build or refresh the profile and strategies only when needed" |
  | the report guide | `references/reports.md`, except the privacy and approval sentences, which are `### Permissions` (J5) |
- **C3 descriptions:** 234 (job-search), 265, 251, 290, 218 characters for the five openaidom skills (lost-or-stolen-item-finder was 380); `traderton-skills` 159 to 245 (unchanged), all at most 300.
- **C2 headings:** every `SKILL.md` has at least one `#` heading (traderton: `crypto-trading` 10, `crypto-ict-swing-trading` 9, `crypto-bot-management` 1, `crypto-risk-monitoring` 1). The real `read_skill` heading scanner (`apps/worker/src/tools/skill-headings.ts`, run through a throwaway script) lists 22 headings in `job-search/SKILL.md`, 21 in `job-application`, 15, 8 and 6 in the others.
- **C1 hub:** every openaidom `SKILL.md` has the procedure before the rules; the two long traderton skills have it too; the two tool-list skills have a title only (about 1k characters each).
- **C5:** the evaluator P2 (markers kept, the new layout's markers and files added for the new commit), `skill-authoring.md` (status note, four authoring bullets, heading count), `CHANGELOG.md` of both skills repositories and of herobids.

### Evaluations (scoped: P1 to P8, D1, D7, CO1, T5, run table; `anthropic/claude-haiku-5.5`, 1-minute interval, 4 judge runs each)

Three evaluations, the cap. A fresh agent each time. The text of `job-search/SKILL.md` was changed between them, after reading the failing run (decisions J12 to J14); the definition of done was not changed. Reports (not committed): `.ignore/eval/2026/12/04/dacc9823-c4f7-4da9-b313-1dee9f49a138/01/REPORT.md`, `.../6bbc4623-c992-4461-86f5-14bfe4871c6a/01/REPORT.md`, `.../316003cb-abc1-4452-acc5-77f726c88a02/01/REPORT.md`.

| Evaluation | Agent, skill commit | eval P5 | eval D1 | eval D7 | eval CO1 | What decided it |
|------------|---------------------|---------|---------|---------|----------|-----------------|
| 1 | `dacc9823` `job-search-test-restructure1`, `ec56ee2`/`8395990` | PASS | PASS | FAIL | FAIL (partial) | The guide was read before any source was saved (first time in four evaluations). The first search of a run and an aggregator page were recorded after the request; runs 2 and 3 read tasks and the index only; run 4 read nothing. |
| 2 | `6bbc4623` `job-search-test-restructure2`, `2bb4e6c` | PASS | FAIL | FAIL (vacuous: no request) | FAIL (partial) | The model read "half of 1 minute, at least 1" as 30 seconds, ended runs after 9 to 27 s with discovery pending, and made no request in 4 runs. A `read_skill` call with the file path as `ref` failed. |
| **3** | `316003cb` `job-search-test-restructure3`, **`99f4623`** (final text) | **PASS** | **PASS** | **PASS** | **PASS** | The guide was read in run 1 and a source was vetted and `active` in run 2, before any listing search; the requests had their `planned` entry saved before them in a separate call, except one retry (the retry of `s001` with another tool had no fresh `planned` save); every run read tasks, the index and the ledger before its first request, but the step-1 read list was only partly followed (run 2 skipped `assignment-state`, the preferences and the summary; run 3 skipped the sources, the strategies and more). PASS is under the evaluator's definition of D7 and CO1. Notes in the report (one source only). |

**Caveat.** The PASS of evaluation 3 is one observation of 4 runs of one model on the final text. The two earlier evaluations on earlier text failed on D7, CO1 and (evaluation 2) D1, so the result is model behaviour that did not repeat across texts, not a measured rate. A fourth evaluation was not allowed by the cap (roadmap 8.1).

**Fit to this test agent.** The `job-search` text was edited twice (J12 to J14) after reading the failing runs of the same scenario, including the test's own example interval of 1 minute. The PASS of evaluation 3 therefore measures fit to this test agent. A held-out scenario (a different search interval and CV, a fresh agent) is needed before H7 is called met. Open issues that edit the evaluated text and need re-evaluation spend (owner decision) are in roadmap section 10, Unit 005.

### T5: the figures (the owner decides; roadmap 8.2 columns)

| Row | System prompt chars | Mean total prompt tokens per run | Mean fresh input per run | Total prompt tokens per model call | Model calls per run |
|-----|--------------------|----------------------------------|--------------------------|------------------------------------|---------------------|
| Baseline `31d50df3` (no tools, no work in runs 3 and 4) | 38,119 | 45,683 | 21,934 | 21.7k to 22.3k | 5 / 2 / 1 / 1 |
| Plan 001 `37108485` | 47,525 | 309,945 | 72,974 | 32.0k to 38.1k | 15 / 9 / 8 / 2 |
| Plan 003 evaluation 1 `f11398b1` | 46,420 | 292,582 | 96,139 | 29.8k to 46.7k | 7 / 3 / 6 / 14 |
| Plan 003 evaluation 2 `eb6ec584` | 49,778 | 193,146 | 41,414 | 28.6k to 35.9k | 8 / 1 / 7 / 6 |
| Plan 005 evaluation 1 `dacc9823` | 55,022 | 485,415 | 144,856 | 35.8k to 45.0k | 14 / 12 / 18 / 1 |
| Plan 005 evaluation 2 `6bbc4623` | 51,171 | 119,677 | 35,458 | 31.7k to 37.1k | 6 / 3 / 3 / 2 |
| **Plan 005 evaluation 3 `316003cb` (final text)** | **54,734** | **463,386** | **97,813** | **37.9k to 43.7k** | **10 / 8 / 17 / 9** |

Notes: the plan 005 system prompt figures are from the tick 5 prompt (the agent was still running when it was read), so they include more saved memory (5,983 characters in evaluation 3, 4,579 in plan 003 evaluation 2); without memory evaluation 3 is 48,751 characters. The focus block grew from 22,245 to 25,296 characters (body 24,608; old body 21,664). **Eval T5 ("input tokens per judge run below the baseline") is not met on any figure.** The runs do work now (more calls, long page reads in the history), and the baseline agent had no tools. Evaluation 2 is the lowest because it did almost nothing. The owner decided which figure counts (OD-7, roadmap section 7): tokens are reported, not a threshold.

### What PASSES and what the owner decides

- **PASS (one observation, evaluation 3):** eval P5, eval D1, eval D7 (with one retry exception), eval CO1 (under the evaluator's definition; the step-1 read list was partly followed).
- **Owner decided (2026-12-04, roadmap section 7):** (1) eval T5, OD-7 option D: tokens are reported figures only, so H7's token clause is satisfied by the figures above, and system prompt characters against the pre-roadmap agent's 60.7k are now about 54.7k, roughly 10% lower (option B, reported alongside); (2) OD-9: one passing evaluation is accepted for now, and the owner evaluates manually on staging (the caveat above stays); (3) the skills commits are pushed; (4) OD-10: keep the repeated heading list, ADR 020 §4 unchanged (numbers below). OD-8 (the stopped agent that kept ticking) is handled by the owner separately and is outside this plan.

### Wording fixes after the evaluations (`760505d`, pushed; not re-evaluated by this plan, first run in plan 006's evaluation)

A review of the evaluated `job-search` text found four wording problems. They are fixed in `openaidom-skills` `760505d` (one commit on top of `0fc06d5`), with no new rules: (1) the Procedure intro said steps 1 and 7 apply to every run, but step 7 is after each search or report; (2) step 1.4 said to decide what is due "not from the clock", which conflicted with the Configuration guide, and now compares saved due times with the current time from the run status; (3) every page read (source pages, search queries, listing validation fetches, `robots.txt`) has a `planned` ledger entry saved before it and updated after, in the top rule, step 4 and the Ledger guide (a validation's result is also on the job record); (4) "the continuity index" is "your saved progress index", and the discovery guide is read in every run that does source work (a later run does not share context), with `discoveryGuideReadAt` replaced at each read. Checked statically only: a sentence-level comparison with `origin/main` (only these differences), the worker's `parseSkillFrontmatter` and `readSkillRequirements` (`metadata.requires` intact, description 236 characters, at most `agentRuntime.skillIndex.descriptionMaxChars` 300), the heading list, and the evaluator markers. **No agent ran this text and no evaluation is planned from this roadmap** (the budget is used; the owner evaluates manually on staging). The commit was local when written; the owner pushed it (`origin/main` = `760505d`). Plan 006's one evaluation (roadmap section 8.2) is the first run of this text: eval D1, D7 and CO1 FAILED there (they passed in evaluation 3 on `99f4623`); the cause is not established.

### The repeated heading list (numbers only, no ADR change)

The new `job-search/SKILL.md` body is 24,608 characters in 159 lines with 22 headings; its heading list is 1,559 characters per page. A whole read in one page costs 26,167 characters; in 8 pages of 20 lines, 37,080 (the old body: 23,148 and 35,020 with 21 headings). The agents here read the references whole (one page each) and the focus skill, once, whole. The repeat did not decide any result.

### Other results

- The images used the HEAD runtime: the agent image existed from before plan 004's last commit (its `read-skill.js` differed), so `build-and-run.sh` was run (boundary on 8080 first, `WEB_PORT=8090`, the xstack overlay) and the local-skills image was built from it; afterwards `restore` returned the worker to `herobids-agent:latest`.
- Cost control: after each of the three stops, `docker ps` showed no `herobids-agent-<id>`, the session was `stopped`, and no `llm.input_tokens` event followed. Evaluation 2 ran 5 judge runs (polling was too slow; run 5 is excluded from the figures); evaluation 3 used a watcher and ran exactly 4.
- Findings outside this plan, recorded in roadmap section 10: `read_skill` with a path in `ref`; a model re-reads its focus skill at run 1 (P8); a 5-minute continuation reminder with a 1-minute tick gives idle runs; the prompt's `## Agent Memory` copy is cut and the model does not re-read it; `traderton-skills` is not exercised.
