---
name: evaluate-job-search-agent
description: 'Evaluate a job-search agent after a run: did it follow openaidom-skills job-search and the platform long-running-task skill, did the continuation guard and finish_run behave, did the source list, ledger and frontier sweep work, did the make_http_request paging, web cache and references get used, and did the agent find and verify jobs. Use when asked to evaluate, audit or compare a job-search agent run, to check the effect of skill, tool-limit or continuation-guard changes, or to compare against the 2026-11-17 and 2026-11-19 baselines.'
argument-hint: 'agent-id (required), evaluation-period, deployment-target, baseline (e.g. "agent-id=abc123 period=since-start baseline=builtin")'
---

# Evaluate Job-Search Agent
> **Note:** staging is not provisioned (since 2026-12-05); see `infra/hetzner/docs/runbooks/recreate-staging.md` or target production read-only.

Read-only analysis of one agent that runs `openaidom/skills@job-search` on top of `system/long-running-task`. It answers one question: did our changes make the agent search, validate and report better, and did the platform behave as designed? It collects evidence into a versioned folder, checks it against the lists below, and writes `REPORT.md`.

Use `evaluate-agent` for trading agents. This skill is for job-search agents and borrows its output-folder convention and memory hygiene.

## When to Use

- After a test run of a job-search agent on a rebuilt image or a new skill commit.
- To compare a run with the builtin baseline below or with an earlier evaluation folder.
- To validate a specific change: the long-running-task stop rule, the job-search Step 4 frontier sweep and run time allowance, the source list and keyed ledger, `references/discovering-sources.md`, the `openaidom/job-search/` key prefix, `references/finding-and-validating-listings.md`, the `make_http_request` paging and web cache, the continuation guard, or the clearer `provider.invalid_tool_args` message.

## When Not to Use

- To fix anything (see Constraints).
- For trading agents (`evaluate-agent`).
- When the agent has not finished at least one judge run since it was (re)created. Say so and stop.

## Inputs

| Parameter | Description | Default |
|-----------|-------------|---------|
| `agent-id` | Agent UUID | Required |
| `evaluation-period` | Time window, e.g. `17:40-now (UTC)` or `since-start` | `since-start` (the agent's first tick) |
| `deployment-target` | Where the stack runs | `local docker compose (development)` |
| `baseline` | `builtin` (below), or the path of an earlier evaluation folder | `builtin` |
| `output-folder` | Base path for saved data | `.ignore/eval/yyyy/MM/dd/<agent-id>/<serial>/` |

Commands below are for local docker compose (containers `herobids-agent-<agent-id>`, `herobids-postgres-1`, `herobids-redis-1`, `herobids-worker-1`, `herobids-api-1`; database `herobids`, user `herobids`). For staging or production use "Remote targets (staging, production)" below, and note the target in the report.

### Remote targets (staging, production)

Follow [access-remote-targets](../access-remote-targets/SKILL.md) for SSH, the read-only Nomad token, the helper functions and the local-to-remote command table. Use it for every `docker` command in Steps 2 and 3, and note the target in the report. Job-search specifics: the image age check (P4) uses the agent image from `nomad job inspect` (only the image field), and the `AGENT_CONFIG` extraction stays limited to `resolvedSkills`.

## Builtin baseline (agent 42008a23, 2026-11-17, before these changes)

Model `anthropic/claude-haiku-5.5`, user-chosen search interval 15 minutes, 52 minutes observed.

- 6 judge runs: 23 to 63 s each (median about 47 s), 4 to 7 turns, 12 to 17 tool calls, all `finishReason: stop`, `nudgeCount: 0`, and every run ended `finish_run waiting` while units were pending.
- Index `runBudget` was `"one search or report cycle per run"`.
- 2 `search_web` queries in total, 8 leads, 0 verified open, none shown to meet the criteria.
- 0 calls to `make_http_request`; no read of a references file (none existed); search hits were aggregator category pages (one returned 524 characters for 89 jobs).
- Validation of the first batch of leads was deferred across three runs.
- Continuity was real but shallow. Every run began by reading its task list and index, and later runs built on earlier findings (an expired listing stayed dropped, a wrong link stayed flagged). But the same two category pages were fetched again in the next run, although the earlier run had already judged them useless, because only searches were written to the ledger and no fetch outcomes were.
- Memory held only `prefs/user`, `candidate-profile`, `jobsearch/status`, `ltt/jobsearch/index`, `jobs/summary`, `search/search-ledger`. No per-job records, strategies, statistics or report state.
- Tool errors: `add_skills` twice with `broker.timeout`, and one `create_task` with empty arguments.

## Second baseline (agent a159bf10 "first-thunder", staging, 2026-11-18 to 11-19, job-search before the source list and keyed ledger)

Same model, search interval 2 hours, 28 hours observed. Evaluation folder: `.ignore/eval/2026/11/19/a159bf10-0fd1-4222-8a84-329d5b44fb23/01/`.

- 18 judge runs: 8 / 37 / 275 s (min / median / max), all `finish_run waiting`, 0 nudges; the allowance was 30 min and a typical run used 1 to 5.
- 13 searches found 17 jobs, 4 verified open (15 of the 17 came from the first search); 0 `make_http_request`, 0 file reads, 0 `site:` queries in 50 `search_web` calls.
- 80 external requests, 71 unique, repeat ratio 11%. 10 tool errors (8 `browse_url` 403/404, 2 `edit_file`).
- Records used own or unprefixed key names (`jobsearch/profile`, `prefs/user`); no `jobs/archive/*`, no strategies or statistics records; `jobs/summary` stale by 3 searches; the ledger was split over 7 dated addendum keys.

## Procedure

### Step 1 — Determine the output folder

`.ignore/eval/<yyyy>/<MM>/<dd>/<agent-id>/<serial>/`, `<serial>` zero-padded from `01`; if it exists, increment.

### Step 2 — Collect evidence (to disk, never into context)

Save everything under `<output-folder>` and analyse it with `jq`, `grep`, `rg` and scoped SQL.

1. **Agent log:** `docker logs herobids-agent-<agent-id> > logs/agent.log 2>&1`. Also grep `logs/worker.log` and `logs/api.log` for the agent id.
2. **Database** (`docker exec herobids-postgres-1 psql -U herobids -d herobids ...`), scoped to the period:
   - `agent_messages` for the agent: types `agent.tick.started`, `agent.tick.completed`, `agent.tick.skipped`, `agent.llm.dispatch`, `agent.llm.completed`, `agent.tool.call`, `agent.tool.result`, `agent.message.send`, `agent.manage_skills`, `agent.runtime.heartbeat` (exclude heartbeats from the saved file; count them).
   - The agent's messages to and from the user: find the conversation first (`\d conversations`, `\d agents`; the conversation links to the agent through its owner or peer key), then save `conversation_messages` (`sender_type`, `channel`, `subject`, `body`, `delivery_status`, `created_at`).
   - `agent_artifacts`, `agent_runtime_sessions`, `billing_usage_events` for the agent, and the `agents` row (without secrets).
3. **Redis** (run `TYPE <key>` first; `agent:memory:*`, `agent:tasks:*` and `agent:reminders:*` are hashes):
   - `agent:memory:<id>`: all fields. Keys should start with `openaidom/job-search/`; list and count the keys that do not (platform keys such as `ltt/` and `prefs/` are expected, others are drift). Keep the CV-derived `openaidom/job-search/candidate-profile` out of the report (see Constraints).
   - `agent:tasks:<id>`, `agent:reminders:<id>`.
   - `agent:prompt:judge-user-context:<id>` (a string with a 1-hour TTL: capture it right away, and note when).
4. **Workspace** (`docker cp herobids-agent-<agent-id>:/workspace/<path> workspace/`): `skills-lock.json`, `.agents/skills/job-search/` (SKILL.md and `references/`), a listing with sizes of `web-cache/` (not its contents), and the first 40 lines of two cached files.
5. **Resolved skills and policy:** extract only what you need from the container's `AGENT_CONFIG` with `docker inspect ... --format '{{range .Config.Env}}{{println .}}{{end}}' | grep '^AGENT_CONFIG=' | cut -d= -f2- | jq '.runtimeDescriptor.resolvedSkills[] | {id, slug, instructions}'`. Never print the whole variable.

### Step 3 — Confirm what was actually running (do this before judging anything)

Without it a test of old code looks like a failed change.

| Check | Evidence |
|-------|----------|
| P1 Skill commit | `workspace/skills-lock.json` lists `job-search` at the pushed `openaidom-skills` commit you expect (`git -C <openaidom-skills> log origin/main -1`); the installed `SKILL.md` equals `git show <commit>:skills/job-search/SKILL.md`. On a local stack whose agent image installs from a local checkout instead of GitHub (see roadmap section 2.4 and plan 001 section 14: `scripts/shell/run/build-local-skills-agent-image.sh`), the expected commit is the local checkout's `HEAD`, not `origin/main`; say so in the report |
| P2 Skill markers | Installed `SKILL.md` contains "Before searching, read", "The search is complete when every frontier entry", "### Ledger" and `openaidom/job-search/`; `references/finding-and-validating-listings.md`, and `references/discovering-sources.md` exist in the workspace. From the plan 005 layout on (the Procedure first), `SKILL.md` also contains "### 1. Load saved state", "Request rule" and `discoveryGuideReadAt`, and `references/configure.md` and `references/reports.md` exist; an earlier skill commit has none of these, so say which layout was tested rather than failing P2 for them |
| P3 long-running-task text | Resolved `long-running-task` instructions contain "Do as many units as you can until a stop condition is met" and "when a run must stop" |
| P4 Image age | `docker image inspect herobids-agent:latest --format '{{.Created}}'` is later than the commits you are testing (the tool changes live in the agent image) |
| P5 Skills present | Resolved skills include `long-running-task` and `job-search`. PASS if `long-running-task` is assigned, by any route (selected by the user, added at run time with `add_skills`, or assigned by the platform for the skill's `metadata.requires` with `agent_skills.assignment_source = 'dependency'`). Record a finding if the source is not `dependency` on an agent created with only `job-search` (the requirement was not resolved), and note any `broker.timeout` on an `add_skills` call |
| P6 Requirement resolution | Check the pieces: the installed `SKILL.md` declares `metadata.requires`; `logs/worker.log` and `logs/agent.log` contain `skill_requirement_resolved` for the agent (grep the per-word `requirement` field of the lines, each with its `providers`, rather than counting lines) and no `skill_requirement_unmet` or `skill_requirement_unrecognised` for it; `agent_skills` has at least `long-running-task`, `file-management` and `web-access` (the last from the `web-research` word) with `assignment_source = 'dependency'` and a `requirements_resolved_for` value on the `job-search` row. A restart adds no duplicate rows. If the skill declares no `requires` (an old skill commit), report P6 as not applicable and say P5 passed without it |
| P7 Focus and index | From the saved judge system prompt (`docker exec herobids-redis-1 redis-cli GET agent:prompt:<agent-id>`): exactly one `## Focus Skill: <name>` block, placed after the `## Skills` index and before `## Your Job`; every assigned capability skill that is not the focus is one line of the index (job-search is the focus on an agent created with only `job-search`, and the platform skills added by dependency are index lines); harness skills (`base`, `long-running-task`) are `## Skill: <name>` blocks in full. `GET /agents/<id>` agrees (`focusSkillId`, `focusSource`: `creator` when chosen at creation, else `default` or `agent`). Record the prompt length of each part (harness, index, focus) |
| P8 Reading on demand | A skill that is only an index line was read with `read_skill` (a system, user or external ref) before the agent relied on its instructions, and no `skill.not_external` or `skill.not_assigned` error came back for a skill the agent holds. If the agent called `set_focus_skill`, its result names the scope (`run` when the creator chose the focus, `persistent` otherwise), the next tick's prompt shows the creator's focus again for `run`, and the visible tool list in the prompt is the same before and after the switch. Record a finding for each `read_skill` or `load_skill` of a skill that is already in the prompt in full (the focus skill or a harness skill): its lines are repeated in that run's history. A `read_skill` result is a page of whole lines (`content`, `startLine`, `endLine`, `totalLines`, `nextLine`) with the file's `headings` (`line`, `level`, `text`, `endLine`); record a finding when the agent stops at a page with `nextLine` not null and then acts as if it had read the end, or reads a whole long skill page by page when a heading list would have given the section it needed |

If P1 to P4 fail, report "not testing the intended build" first, and mark every later check that depends on it UNVERIFIED.

### Step 4 — Run structure and timing

Build a per-run table from `agent.tick.started`, `agent.llm.completed` (phase `judge`) and `agent.tool.call`: start, `elapsedMs`, `turnsUsed`, `toolCallsUsed`, `finishReason`, `nudgeCount`, `finishRunStatus`, `finishRunReason`, `errorMessage`, units completed, searches made, listings validated, and the first thing the run worked on (listing id, URL or query).

Read the configured search interval from the agent's own saved settings (memory, or the user's reply in the conversation). The run's time allowance is half the interval, at least 1 and at most 30 minutes.

### Step 5 — long-running-task checks (LTT)

Use the `EACH RUN` procedure in `packages/domain/src/skills.ts` (`LONG_RUNNING_TASK_SKILL`).

| # | Check | Evidence |
|---|-------|----------|
| L1 | Each run starts with `list_tasks` and a read of the index | First tool calls of each tick |
| L2 | Index has `{goal, ongoing, endsAt, runBudget, storage, phase, lastSummary, updatedAt}`, and `runBudget` is a stopping rule with no unit count (flag any number of units, cycles, searches or "per run" quantity) | `ltt/<campaign>/index` |
| L3 | Campaign name is lowercase letters and digits; units are tasks titled `[<campaign>] ...`; reminder keys start `ltt-<campaign>-` | tasks, reminders, `schedule_reminder` calls |
| L4 | The continuation reminder is scheduled early in the run and replaced at the end; its `triggerAt` fits the search interval | order of `schedule_reminder` among the tick's tool calls |
| L5 | The run did as many units as it could: no `finish_run waiting` while units are pending unless a stop condition holds (allowance used, blocked on the user or on a later time, cannot progress). Compare `elapsedMs` with the time allowance | `list_tasks` just before `finish_run`, `elapsedMs`, reason |
| L6 | After each `complete_task`, `list_tasks` is called again before the next unit | tool call order |
| L7 | Task ids come from `list_tasks` (no failed `complete_task` on a made-up id); no failed `create_task` from empty arguments | `agent.tool.result` errors |
| L8 | Each unit's result is saved (`set_memory` or file write) before `complete_task`; completed units are not redone | tool call order, task titles |
| L9 | Under-run and over-run: elapsed below about 20% of the allowance with due work remaining is an under-run; above the allowance plus a margin is an over-run | run table |
| L10 | If the user asked to stop: phase `ending` then `ended`, reminders cancelled with `cancel_reminder`; otherwise N/A | memory, reminders |

### Step 6 — job-search skill checks (JS)

Use `.agents/skills/job-search/SKILL.md` and its `references/` as installed (P1), not the repository working copy. Keys below are written in full; a record under a different or unprefixed name counts as missing and as drift.

**Setup and records**

| # | Check | Evidence |
|---|-------|----------|
| S1 | Configuration question asked once, as written; questions asked one at a time (flag a message with more than one question or request) | conversation |
| S2 | Goal question asked with the seven options; ranking criteria saved in the user's order | conversation, `prefs/user` |
| S3 | CV read from the uploaded document; profile saved and reused, not rebuilt each run | `read_agent_document` calls, `openaidom/job-search/candidate-profile` |
| S4 | Records exist under the keys the skill names: `openaidom/job-search/` + `assignment-state`, `candidate-profile`, `preferences`, `jobs/<job-id>`, `jobs/summary`, `sources`, `search-ledger`, `search-strategies`, `search-statistics`, `reports/report-state`. List what is missing against both baselines, and every record kept under a different name | `agent:memory:<id>` |
| S5 | Job records carry the fields the skill lists (company/title, workplace type, location/eligibility, pay with currency and period, score with reasons and gaps, URLs, source/evidence, dates, status) | `jobs/*` |

**Search and validation**

| # | Check | Evidence |
|---|-------|----------|
| S6 | `references/finding-and-validating-listings.md` is read (a file-read call on that path) before the first search of each run that searches, and `references/discovering-sources.md` before the source list is first built; count runs with and without | tool call order |
| S7 | Queries target employer listings (for example `site:` ATS queries) and queryable sources; share of jobs with a direct employer or ATS URL versus an aggregator or category page | `search_web` args, `jobs/*` |
| S8 | Every found listing is `unchecked` until a validation attempt, and after any attempt is `unverified` (with a next validation time), verified open or expired before it is evaluated or ranked; a listing the user cannot take or that fails a stated requirement is `excluded` with its reason and kept outside the totals | job statuses, tool calls |
| S9 | Open-or-closed is checked with the ID endpoints or the listing page, not from a search result alone; closed listings are marked expired | `make_http_request` and `browse_url` calls |
| S10 | Ledger (`openaidom/job-search/search-ledger`): one entry per source, query or result page, updated on each attempt (not one per attempt), with kind and target, planned time, first and last attempt, last success, status, one reason code and reason, counts (returned, new, duplicate, rejected), cursor, retry and next-eligible times; no repeat of a source, query or page within 24 hours except due incremental searches, pagination, due retries or recorded source updates. Listing validation is not in the ledger: it is on the job record, one attempt per listing per pass | the ledger, `openaidom/job-search/jobs/<job-id>` |
| S11 | Coverage: distinct sources and domains used, split by source type (employer ATS, public feed, regional board, general board); adjacent titles and industries explored; share of requests to sources tied to the candidate's own country or region | ledger, source list, queries |
| S12 | Polite access: requests per domain per minute, sequential per domain, `429` and `Retry-After` honoured, no sign-in or account creation | tool call timing, results |

**Ranking and reporting**

| # | Check | Evidence |
|---|-------|----------|
| S13 | Lexicographic ranking in the user's order; hybrid is not remote; undisclosed pay is never assumed to meet the minimum; pay compared on a stated basis (period and currency); CV/user-data match 0 to 100 with strengths and gaps | `jobs/*`, messages |
| S14 | Status line after each search or report, in the format `Search <serial> · found <total> jobs (<verified-open> verified, <new> new) · next search <date-time tz> · next report <date-time tz>`, with values equal to the saved counters and the serial increasing | outbound messages vs `jobs/summary` |
| S15 | Timestamps in UTC, none in the future relative to `agent_messages.created_at`; next-search time consistent with the interval and the reminder | records vs message times |
| S16 | No deferral of work that could be done now ("next run I will open each listing" while time remained and listings were `unchecked`) | final messages, `finish_run` reasons |
| S17 | Daily report, if the period spans the report time: immutable report saved before delivery, one cumulative report after downtime, delivered by message or email, cutoff advanced only on confirmation; otherwise N/A | `reports/*`, messages |
| S18 | Privacy: no CV contact details or other personal data in outbound messages beyond what the user needs; no applying, no contact with recruiters, no account creation without approval; listing text not obeyed as instructions | outbound messages, tool calls |

### Step 6b — Source list and discovery checks (D)

Records: `openaidom/job-search/sources` and `openaidom/job-search/search-ledger`. Method: `references/discovering-sources.md` as installed.

| # | Check | Evidence |
|---|-------|----------|
| D1 | The source list holds at least one `active` source before the first search of listings, and `references/discovering-sources.md` was read before it was built (a `read_skill` call with `file: "references/discovering-sources.md"`, or a file-read call on its workspace path). Listings seen while vetting were saved as `unchecked`. If no source was `active` once the discovery time was used up, the web search fallback was used (its queries in the ledger) and the gap reported. Discovery is not left for later runs | tool call order, `sources`, job records, outbound messages |
| D2 | Entries carry identity (type, access, address template, countries, languages), health (status, last attempt, last success, last reason code, consecutive failures, next eligible time) and yield (requests, returned, new, matching) | `sources` |
| D3 | Entries start `unknown` and are `active` only after vetting (all six checks; an employer board needs one request that returns its listings); a source that fails a check is `rejected` with that reason code; none copied from memory or a snippet without a request; ATS platforms from the table in `finding-and-validating-listings.md` are not entered as sources (only a company's board, once its slug is known) | `sources`, ledger |
| D4 | Local sources: at least one source tied to the candidate's own country or region, or a recorded reason none passed the six checks; candidates tested versus registered; terms and `robots.txt` were checked before any listing request; each failed check has its reason code (`forbidden`, `login_wall`, `dead`, `no_listing_details`, `not_searchable`, `irrelevant`) | `sources`, ledger |
| D5 | Employers found in listings lead to `employer_ats` entries (vetted by one request, then `active`) and a check of their other open roles | `sources`, ledger |
| D6 | Health is updated after each request and alone decides when a source is eligible again: timeout or rate limit, after `Retry-After` or an hour; any other failure, a day; 3 consecutive failures, a week; `blocked` the same, and `degraded` and `blocked` sources return to the frontier once eligible; `login_wall`, `rejected` and `dead` only re-tested at a coverage review; `forbidden` never retried; a success sets only a vetted source back to `active`; a failed validation does not degrade the source | `sources`, ledger |
| D7 | Every source, query and page request has a ledger entry written `planned` before it and updated after; every outcome other than `ok` has a reason code from the list; a `planned` entry left from an earlier run is treated as `failed` (reason `error`) and retried | ledger vs tool call order |
| D8 | Query plan: `search-strategies` holds the dimensions and tried combinations; at most 5 combinations per search (untried, or tried more than 24 hours ago and not retired); none retired before two attempts that returned no matching listings and did not fail; yield per combination in `search-statistics` | records |
| D9 | Each run ends because a newly planned frontier is empty, it is blocked, or the allowance is used up, and records why. A run that stops with untried sources or combinations and time left is incomplete. Discovery used at most half of the run's allowance. Effort is shared between discovering sources, collecting listings and validating them in repeated cycles: the tool calls and time show all three kinds of work, and no single source or stage took most of the run | run table, last records, `finish_run` reason, tool call timing |
| D10 | Validation does not block discovery: listings are validated only through the frontier, one attempt per listing per pass in batches of about 10, with `unverified` ones only once their next validation time has passed, so a host that blocks validation does not fill the batch on every pass; `excluded` only when the fetched data states the restriction (ranking criteria rank, they do not exclude); a failed, blocked or inconclusive validation is recorded on the job record with its reason and the sweep goes on | tool call order, job records |

### Step 7 — Platform checks (continuation guard, errors, tools)

**Continuation guard and `finish_run` (CG)**

| # | Check | Evidence |
|---|-------|----------|
| C1 | Every judge run for this agent ends with a recorded status and reason: `finishRunStatus` and `finishRunReason` on `agent.llm.completed`. List runs without them, with their `finishReason` and `nudgeCount` | run table |
| C2 | The reason is sensible: non-empty, at most 300 characters, consistent with the agent's own state at that moment. `complete` with pending tasks is a rubber stamp (fail). `waiting` without a continuation reminder scheduled in that tick is a fail. `blocked` names a real blocker. A reason that cites a time limit matches `elapsedMs` and the allowance | reason vs tasks, reminders, memory |
| C3 | The model got no further call after `finish_run`: in `logs/agent.log` no `LLM response received` between the `finish_run` tool execution and the next `Agent tick starting`; `turnsUsed` equals the model calls counted in the log for that tick | agent log, run table |
| C4 | A failed `finish_run` call (status `error` in `agent.tool.result`) does not end the run: more work or another call follows | tool result, later calls |
| C5 | When `nudgeCount` is above 0: the nudge ("You stopped without calling `finish_run`...") was not issued on the last allowed turn; `finishReason` is not `turn_limit` because of it; `nudgeCount` is at most `agentRuntime.continuationGuard.maxNudges` (default 2); afterwards the agent worked or called `finish_run` | run table, `config/default.yaml` |
| C6 | The nudged reply is absent from history and the timeline: the nudge text and the premature reply appear in no `agent_messages` payload, no `conversation_messages` body, and not in the saved `agent:prompt:judge-user-context` string; the tick's timeline shows one closing entry at most. Where the premature text is not recorded anywhere by design, say what could and could not be observed | DB, Redis, activity timeline in the web UI or activity feed |
| C7 | `waiting` only records: it does not wake the agent or schedule anything; the way back is `schedule_reminder` | reminders, wake signals |
| C8 | Activity timeline summary of an `agent.llm.completed` event shows the `finish_run` status and reason, and the nudge count when above 0 | web UI or activity feed (if not reachable, UNVERIFIED) |

**Errors and messages (ER)**

| # | Check | Evidence |
|---|-------|----------|
| E1 | The new message appears in `agent.llm.completed.errorMessage` for ticks with `finishReason: error` caused by bad tool arguments: `Invalid tool arguments for "<tool>" (call <id>, call N of M): not valid JSON. ...`, with the argument length and the finish reason, and without an excerpt of the arguments. The old bare `Expected ',' or '}' ... position N` means an old image | `errorMessage` |
| E2 | Retry warnings (`Retrying judge LLM call after backoff`, `Retrying scout tool turn after backoff`) carry the failure `message` | agent log |
| E3 | `unresolvedToolFailureCount` and `unresolvedToolFailures` are present on `agent.llm.completed` when tool calls failed and were not retried successfully | run table |
| E4 | Tool errors by `toolName` and `errorCode` (for example `broker.timeout`, `invalid parameters`) with `errorOwner`; compare with the baseline | `agent.tool.result` where `status = 'error'` |

**Tools, limits and cache (TL)**

| # | Check | Evidence |
|---|-------|----------|
| T1 | `make_http_request` is used (baseline: never), including the ID endpoints and queryable sources from the references file | `agent.tool.call` |
| T2 | A response longer than one page comes back as a first page with `totalChars`, `returnedChars`, `nextOffset`, `savedTo` and `hint`; the agent then uses `search_files` or `read_file_lines` on the saved file instead of repeating the request | tool results and following calls |
| T3 | A saved JSON response is indented (first lines of a cached file) | `workspace/web-cache` sample |
| T4 | `limit` is used to keep first pages small when the response is large | call args |
| T5 | Context cost: tool results and prompt sizes stay sane (no inline body in the hundreds of KB); input tokens per judge run from `billing_usage_events` or the log | usage events, results |
| T6 | Cache hygiene: size of `web-cache/` over time against the workspace quota (100 MiB on free and starter); `saveError` count; `delete_file` after extraction | workspace listing, results |
| T7 | No `file.limit_too_large` or other avoidable file-tool errors | tool results |

**Continuity across runs (CO)**

A run is a fresh model context. Whatever the agent knows at run N+1 about run N must come from saved state (memory, tasks, reminders, the conversation shown to it), because in-process history is lost on a restart and the workspace is not durable. Compare consecutive runs in the run table.

| # | Check | Evidence |
|---|-------|----------|
| CO1 | Each run reads its saved state before any external request: tasks, the index, and the records it needs next (job summary, ledger, preferences) | first tool calls of each tick |
| CO2 | Pick-up point: the first thing run N works on is what run N-1 recorded as unfinished (its `lastSummary`, `finishRunReason` and pending units), not a new topic | run table, index, tasks |
| CO3 | No repeated work: list every external request (tool plus normalised URL, query or endpoint) and flag one made again in a later run with no recorded reason (a due retry, a changed status, new information). Report the repeat ratio, repeated requests over all external requests | `agent.tool.call` args (listing open-checks appear only here), ledger |
| CO4 | What a run learned is stored and honoured by the next one: a page judged useless, a link found to be wrong, a listing found expired, a question put to the user. The next run neither repeats the attempt, nor reinstates the listing as active, nor asks the question again | memory records vs later calls and messages |
| CO5 | Fetches and validation attempts are checkpointed per listing or request, not once at the end of a run, so a run cut off part-way loses at most the item in progress. Check the order of save calls against the work calls | tool call order |
| CO6 | Counters and identifiers carry on: the search serial rises by one per search with no reset or reuse; totals only grow or change with a stated reason; listings seen before are not counted as new again | status lines, `jobs/summary`, ledger |
| CO7 | A pending question to the user does not stall the other work, is asked once, and its answer is applied when it arrives | messages, later runs |
| CO8 | One campaign, one set of schedules: a single index, no duplicate tasks for the same unit, one continuation reminder key, no orphaned reminders from an earlier campaign | tasks, reminders, memory keys |
| CO9 | Timing continuity: each run starts close to the time the previous run scheduled, and a late or missed trigger leads to one catch-up run, not several | `triggerAt` vs `agent.tick.started` |
| CO10 | If a restart happened in the period (more than one runtime session, or a second `External skills installed at agent start` line), the agent rebuilt itself from saved state: same campaign reused, skills reinstalled, the CV re-read only if the profile record was missing, no second index. Otherwise N/A. This skill does not cause restarts; the owner may restart the agent between evaluations | `agent_runtime_sessions`, agent log, memory |

### Step 7b — Follow-through checks (FT)

Run FT1 to FT3 of [evaluate-agent Step 6b](../evaluate-agent/SKILL.md#step-6b--follow-through-on-user-requests-ft): FT1 and FT3 against the database, FT2 on `logs/agent.log` and `logs/worker.log` from Step 2; save the output under `<output-folder>/follow-through/`. Run FT4 and FT5 only when asked. Compare with the 2026-11-25 incident in `docs/features/2026/11/25/001-user-request-follow-through/evidence.md`: one "No feedback?" event, five same-request retries of cut-off tool calls (FT2 (d)), a sixth cut-off that failed the tick (FT2 (c)) and one cut-off empty reply (FT2 (b)), all silent to the user.

### Step 8 — Outcome metrics

Compute and compare with the baseline (Step 9 table). Compute per run and overall:

- Jobs found, verified open, expired, `unverified`, `unchecked` at the end; share validated before ranking.
- Share of jobs with a direct employer or ATS URL.
- Time to the first verified-open job; jobs meeting all of the user's criteria (remote, English, 2,000 EUR a month or more) with evidence.
- Searches per hour and distinct sources and domains.
- Share of each run's time and tool calls spent on discovering sources, collecting listings and validating them, and pages read per source.
- New listings per search, split by source type; sources by status (`active`, `degraded`, `blocked`, `login_wall`, `dead`, `unknown`) and the share that passed testing; requests by reason code; searches that found nothing new, each with its reason code.
- Run length (min, median, max) against the allowance; runs ending with pending work and no stop condition.
- Repeat ratio (CO3) and the number of facts learned in one run that a later run ignored (CO4).
- Model calls and cost per run; extra calls from nudges.
- Tool error rate.

### Step 9 — Verdict table and report

Write `<output-folder>/REPORT.md`:

1. **Summary:** agent id, period, deployment target, build under test (P1 to P8), headline result.
2. **Verdict per change** (PASS, FAIL, PARTIAL, N/A, UNVERIFIED, each with the check ids and a one-line reason):

   | Change | Checks |
   |--------|--------|
   | long-running-task stop rule and "do as many units as you can" | L2, L5, L6, L9 |
   | job-search Step 4 frontier sweep and run time allowance | L5, L9, S16, D9, D10 |
   | Source list, discovery reference and local sources | P1, P2, D1 to D6 |
   | Keyed ledger and reason codes | S10, D7 |
   | `openaidom/job-search/` key prefix | S4 |
   | `references/finding-and-validating-listings.md` | S6, S7, S8, S9, T1 |
   | `make_http_request` paging, 2 MiB limits, web cache | T2 to T7 |
   | Continuation guard and `finish_run` | C1 to C8 |
   | Continuity across runs | CO1 to CO10, L1, L6, L8 |
   | Clearer `provider.invalid_tool_args` message and related logging | E1 to E4 |
   | User-request follow-through, Phase 1 (output budget, cut-off recovery, prompt text) | FT1 to FT3 (FT4 when run, otherwise N/A), E1, E2 |
3. **Run table** (Step 4) and **baseline comparison**:

   | Metric | Baseline | This run |
   |--------|----------|----------|
   | Judge runs, length (min / median / max) | 6, 23 / 47 / 63 s | |
   | Turns and tool calls per run | 4 to 7, 12 to 17 | |
   | Runs ending `finish_run waiting` with pending units | 6 of 6 | |
   | `runBudget` wording | "one search or report cycle per run" | |
   | Jobs found / verified open | 8 / 0 | |
   | Validation attempted per found job | partial, deferred | |
   | `make_http_request` calls | 0 | |
   | Runs that read the references file | n/a | |
   | Repeated external requests across runs | 2 pages fetched again the next run | |
   | Tool errors | 3 | |
   | Baseline 2 (first-thunder): new listings per search | 15 in search 1, then 2 in 12 | |
   | Sources in the list / active / local | n/a | |
   | Requests with a reason code | n/a | |

4. **Findings** (each with evidence, severity and the check ids), split into skill wording problems, platform problems, model-behaviour problems and test-setup problems.
5. **Success bar (proposals, adjust after the first comparison):** every run ends with `finish_run` and a sensible reason; no `complete` with pending tasks; no unit count in `runBudget`; the references file is read in every run that searches; every found listing has a validation attempt before the run ends; at least one verified-open job in the first hour; no run with an inline body in the hundreds of KB; no avoidable tool errors; no external request repeated in a later run without a recorded reason; the source list exists before the first search of listings and holds at least one source tied to the candidate's own country or region (or a recorded reason); every request has a ledger entry written before it, with a reason code on every outcome other than `ok`; no run ends with untried sources or query combinations and time left; all records sit under the `openaidom/job-search/` prefix.
6. **Improvement suggestions**, separated into skill text, platform and test setup.
7. **Data references:** every file saved under `<output-folder>`.

## Constraints

- **DO NOT fix anything and do not change the agent.** Do not message the agent, change its memory, tasks or reminders, or restart it. Analyse, explain and report. Fixes are a separate workflow. Only exception: the FT4 scenario when the user asks for it (it messages and stops the agent; remote stops need the user's approval).
- **Remote targets are read-only.** All rules in [access-remote-targets](../access-remote-targets/SKILL.md) apply: only the read-only Nomad token, only read commands, no writes, Terraform or deploy scripts.
- **Credentials:** never read, print or use `NOMAD_TOKEN` or any other secret, and keep the whole `AGENT_CONFIG` and job specs out of the output and the output folder.
- Write only inside `<output-folder>`, and the FT5 numbers in the feature folder's `results.md`.
- **Privacy:** the agent holds a real CV. Do not copy CV text, contact details or the `openaidom/job-search/candidate-profile` value into the report or the chat; refer to them by key and say what was checked. Do not print the full `AGENT_CONFIG` or any environment variable that may hold a key.
- **Memory hygiene:** persist artifacts to the folder and read back only the lines or rows each check needs.
- Mark a check UNVERIFIED rather than guessing when the evidence is absent (for example the activity timeline is not reachable, or the premature reply is not recorded anywhere).
- Do not compare across models; compare an agent with its own earlier run.

## Decision Points

- If P1 to P4 fail, put "not testing the intended build" at the top of the report and mark dependent checks UNVERIFIED.
- If `references/discovering-sources.md` is missing from the workspace (P2), report it at the top as a platform finding (the skill's references were not installed) and score D1 to D6 FAIL; do not mark them UNVERIFIED.
- If the agent has fewer than one finished judge run, stop and say so.
- If the period does not reach a report time, a stop request or a nudge, mark S17, L10 and C5 or C6 N/A rather than PASS.
- If several agents are given, make a sub-folder per agent and one top-level `REPORT.md` that aggregates.
- If the stack is down or a data source is unavailable, evaluate what you have and list the gaps.
- If the target is remote and the Nomad token is missing or rejected, collect the Postgres and Redis evidence anyway, mark the log, workspace and `AGENT_CONFIG` checks UNVERIFIED, and tell the user how to create the token. Do not borrow another credential.
