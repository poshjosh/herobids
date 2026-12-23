# Changelog

All notable changes to this project will be documented in this file.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## v0.15.0 - 2026-12-23
### Added
- An agent's Trading tab lists the bots the agent created, on any venue, with each bot's status and start time. A **Child agents** section lists each direct child agent that owns bots and links to that child's Trading tab. Each bot opens a read-only detail page (`/agents/:agentId/capabilities/trading/bots/:botId`) with its status, fees, trade count, holdings, recent activity, and trades; run sessions and configuration are under Advanced, collapsed by default. Profit or loss shows "—" until the server computes it. If the Traderton boundary is unavailable, the bot and child feeds are omitted and the agent page still loads. Copy is plain language in English, Arabic, and Hindi; the Arabic and Hindi wording is pending native review.

- An agent can be edited while it is paused. The pause is kept. Trading settings (capital, risk limits, execution mode, trading capability) cannot be changed while paused; stop the agent to change them. Other edits apply on resume: the agent is rebuilt on the current or latest image through the update path, keeps its workspace, and resumes, showing "applying your edits". If the rebuild fails, the agent stays paused and the edits stay pending; retry the resume. Edits are refused while an update runs. A paused agent with no running container cannot apply pending edits, so stop and start it. A legacy paused agent takes this path once on its first resume after this release (one rebuild).

### Changed
- Pause and Resume keep the workspace files; Stop and restart clear them. Trading settings cannot be changed while an agent is paused; stop the agent to change them.
- Mechanical strategy params are now required to set `stopLossPct`, `takeProfitPct` and `positionSize`, and `intervalMs` is no longer a mechanical param (it stays for DCA). The `create_bot`, `adjust_bot_config` and `get_schema` contracts document `indicators` and `sentiment`. Schema versions for `create_bot.config.strategy` and `adjust_bot_config` are bumped to `1.1.0`.
- Saving a change that does not touch trading settings no longer contacts the trading service. Such saves also work while the trading service is unavailable.

### Fixed
- An in-place agent update (`POST /agents/:id/update`) now also moves the agent's system skills (`file-management`, `browser`, `web-access` and the others) to their current revisions, so tools added to a system skill, such as `download_agent_document` (v0.14.0), reach agents created earlier. User-authored and external skills stay pinned, and the previous pins are restored when the update fails before the switch, is cancelled or rolls back. See `docs/tech/agents/agent-updates-operator-guide.md`.
- Changing an agent's style from the older edit route now reaches its trading profile.

### Known issues
- A trading profile change can rebuild a running trading actor, which closes its private stream and stops the agent. Pausing an agent and then editing trading settings is refused, but other routes that change the profile can still trigger it. Fix tracked in the Traderton repository.

## v0.14.0 - 2026-12-07
### Added
- Skill requirements (skill harness plan 001, phases 1 and 2): an external skill can declare `metadata.requires` in its `SKILL.md` frontmatter (comma-separated platform-neutral words such as `task-continuity`, `filesystem`, `web-research`, `code-execution`). When the skill is installed, at agent start and in `add_skills`, the platform adds the system skills that provide each missing word as `assignment_source = 'dependency'` (so `job-search` brings `long-running-task` and `file-management`), tells the agent the state of each requirement in the skill's prompt block, and reports `autoResolved` from `add_skills`. A skill the user removes is not added back until the requiring skill's `requires` changes (new column `agent_skills.requirements_resolved_for`, migration `0096`). A word the platform does not know is ignored and logged; an unreachable broker never stops an agent from starting. New operator limits under `agentRuntime.skillRequirements` in `config/default.yaml`: `maxAutoAssigned`, `maxWordsPerSkill`, `brokerTimeoutSeconds`.
- Skill requirements (plan 001, phase 4): `docs/tech/agents/skill-requirements.md` documents the vocabulary, how a requirement resolves, the `agentRuntime.skillRequirements` keys and how to add a word. `evaluate-job-search-agent` check P5 accepts `long-running-task` assigned by dependency or by the user, and the new check P6 reads the `skill_requirement_resolved` log line and the `dependency` rows. The skills in `openaidom-skills` and `traderton-skills` declare `metadata.requires` (pushed: `openaidom-skills` `9eb75ae`, `traderton-skills` `2fea524`), so agents on the default image get their provider skills from the GitHub install. `scripts/shell/run/build-local-skills-agent-image.sh` stays for testing skills edits that are not pushed yet.
- `scripts/shell/run/create-job-search-test-agent.sh` and `docs/agents/prompts/job-search-test-agent-prompt.md`: the job-search test agent of the skill harness roadmap (only `openaidom/skills/job-search` selected, full configuration and a fictional candidate in the job text, `anthropic/claude-haiku-5.5`, 1 minute tick and search interval). The roadmap's section 8.2 has the baseline measured with it.

- System skill classes (skill harness plan 002, ADR 020 §1): `SkillDefinition` has an optional `skillClass` (`harness` or `capability`), set in code on `base`, `long-running-task` and `agent-communication` (harness) and on the other system skills (capability); `getSkillClass` reads a skill without one as capability. `getProvidedRequirementWords(skillId)` reads the requirement words a platform skill provides from the registry's `satisfiedBy`. Nothing reads them yet, so agent prompts are unchanged (plan 003 renders the skill index from them).
- Focus skill and skill index (skill harness plan 003, ADR 020 §2, §3, §5): the system prompt now carries the harness skills (`base`, `long-running-task`, `agent-communication`) in full, a `## Skills` index with one line per other assigned skill (its `read_skill` ref, name, description cut at `agentRuntime.skillIndex.descriptionMaxChars`, status, the requirement words a system skill provides, and plan 001's requirement lines), and one focus skill in full under `## Focus Skill: <name>`, before `## Your Job`. Focus never changes tools.
- Choosing the focus skill: `agent_skills.focus_source` (`creator` or `agent`, at most one per agent, migration 0097) and `blueprint_revision_skills.is_focus`. `POST /agents` and `PATCH /agents/:id` accept `focusSkillId` (one of the agent's skills, never a harness skill; `null` on PATCH clears it; omitted keeps it through the full replace), `GET /agents` and `GET /agents/:id` return `focusSkillId` and `focusSource` (`creator`, `agent` or `default`), `GET /skills` returns `skillClass`, `create_child_agent` takes `focusSkillId`, blueprint skill refs take `focus`, and the agent form (create and edit) has a focus skill selector. With no choice the default is the first capability skill the creator assigned, by order, skipping `dependency` and `agent_self` assignments.
- Focus skill review fixes: the API accepts `focusSkillId` from an agent key, so `create_child_agent` can choose the child's focus; `update_my_prompt` stores the goal and the focus in one transaction; a repeat `read_skill` in the judge is no longer answered by a read the scout made; a focus choice outside the granted skills no longer creates a catalog row; `focusSkillId` and the `set_focus_skill` skill have a length bound; a lost race between two focus writes is a retryable `focus.conflict`.
- `set_focus_skill` (brokered, base tool): switches the focus skill and returns its instructions as a durable result. With a creator-set focus the switch lasts for the run only (`scope: run`, nothing stored, the next run starts with the creator's choice again); otherwise it is stored (`scope: persistent`). `update_my_prompt` takes an optional `focusSkill`, stored as the creator's choice.
- A context block `## Child Agents` tells an agent that has children, and holds `system/child-agent-management` without it being the focus, to check on them at the start of each run (the duty the skill's text carried while it was inlined).
- Operator config `agentRuntime.skillIndex.descriptionMaxChars` (default 300, ceiling 1000).
- Reading skills by lines, files and headings (skill harness plan 004, ADR 020 §4): `read_skill({ ref, file?, startLine?, limit?, refresh? })` returns whole lines a page at a time (`content`, `startLine`, `endLine`, `totalLines`, `nextLine`, `hint`) and, with every read, the file's `headings` (`line`, `level`, `text`, `endLine`: a heading is one to six `#` and a space outside a fenced code block, and a section ends at the next heading of the same or a higher level), so an agent reads one section with `startLine` and `limit`. `file` reads a text file in an external skill's folder (`references/<name>.md`); it must stay inside the folder (traversal, absolute paths and symlinks that leave it are refused, binary and oversized files too). A page is the existing `agentRuntime.tools.files.readDefaultChars`. Operator config `agentRuntime.skillRead.maxHeadings` (default 200, ceiling 1000) and `headingMaxChars` (120, ceiling 500) bound the heading list, which comes from third-party text.
- The base skill text tells the agent to read only skills that are a line in the index, by the exact ref, and not the skills already shown in full (harness skills and the focus skill). A live evaluation showed the model loading its focus skill again.
- An agent's `remove_skills` of the skill that holds a creator-set focus is refused with `focus.creator_protected` and a message that tells it to ask its creator (for example with `send_message`). A user's removal through the API or the form is unaffected and still removes the focus with the skill. `update_my_prompt` with `focusSkill` is unchanged (documented as an accepted limit in `skill-authoring.md`).
- `download_agent_document` (part of the file-management skill): an agent saves the original file of a document it holds under `docs/original/<id>-<name>` in its workspace, on every runtime backend including Nomad, so it can open it with file or code tools. It pulls the file through the new `GET /agents/:id/documents/:documentId/original` (agent self access, 10 MiB limit). Plan: `docs/features/2026/12/07/001-agent-document-download/001-plan.md`.
### Changed
- Staging is torn down (2026-12-05) and production is the only running environment; staging can be re-created with `infra/hetzner/docs/runbooks/recreate-staging.md` (tfvars, env files, workspace and state key were kept). Docs say so (`infra/hetzner/README.md`, `docs/runbooks/smoke-test-staging.md`, `docs/runbooks/useful-commands.md`, `production-notes.md`, the `.github/skills` that target staging) and `production-notes.md` now describes traderton production (live, nightly S3 backups) and the "No pre-production environment" practices. New lesson 23 in `infra/hetzner/docs/auto-scaling/lessons-learnt.md`. Plan: `docs/features/2026/12/05/001-staging-teardown-production-only/001-plan.md`.
- `reset.sh`, `reset-and-run.sh` and `destroy.sh` require an explicit `--env` (or an exported `HEROBIDS_ENV`) instead of defaulting to production; the check is the shared `require_explicit_env` in `infra/hetzner/scripts/_ssh_opts.sh`, `--help` still works without it, and `push.sh`, `logs.sh`, `deploy.sh` and `smoke-test.sh` keep the production default. `scripts/shell/ops/start-stopped-agents.sh` no longer defaults to staging (`--env` or `HEROBIDS_ENV` required) and `download-eval-reports.sh` documents the same. Tests: `infra/hetzner/scripts/tests/test-require-explicit-env.sh`, `test-ops-require-env.sh`.
- Tool usage moved from system skill bodies into tool descriptions, with an H6 checklist and test (skill harness plan 006, ADR 020 §6); one revertable change.
- Skill content restructure (skill harness plan 005): the skills we publish follow the authoring rules. In `openaidom-skills`, `job-search` starts with a short Procedure (a saved-state read at the start of every run, a gate that reads `references/discovering-sources.md` before any source work, a request rule that saves the ledger entry `planned` before every request, a rule to use the run's time) and moves the first-start questions and the report rules to `references/configure.md` and `references/reports.md`; `job-application`, `flight-deal-monitoring`, `lost-or-stolen-item-finder` and `raw-text-to-bitwarden-csv-converter` start with a procedure whose steps name the section they need; descriptions are index lines of at most 300 characters. In `traderton-skills` the four skills without a `#` heading have one and the two long ones start with a procedure. No rule is reworded; the skills repositories carry their own CHANGELOG entries, and the owner pushed them on 2026-12-04 (`openaidom-skills` `0fc06d5`, `traderton-skills` `2cdb637`). Wording fixes to `job-search` (the Procedure intro, the current time for what is due, a `planned` ledger entry for every page read including listing validations, the discovery guide read in every run that does source work, platform-neutral "saved progress index") are one local commit, `openaidom-skills` `760505d`, until the owner pushes them again; they are not re-evaluated. `evaluate-job-search-agent` check P2 also looks for the new layout's markers and reference files (D1, D7, CO1 and P5 are unchanged). `docs/tech/agents/skill-authoring.md` gains four authoring rules from the evaluations (checkable ordered steps, what to read at the start of a run, numbers with unit and floor, reference files named with their workspace path). `evaluate-job-search-agent` also gained the checks P7 (the focus skill and the skill index are in the prompt) and P8 (a skill that is only an index line is read on demand), both used in these evaluations. On the job-search test agent the final evaluation passed eval P5, D1, D7 and CO1, but that is one observation of four runs on the final text, and the text was edited twice after reading the failing runs of the same scenario, so the PASS measures fit to this test agent. Owner decisions (2026-12-04): eval T5 is a reported figure, not a threshold (system prompt 54.7k characters against the pre-roadmap agent's 60.7k, about 10% lower; the other figures are in the roadmap, section 8.2); one passing evaluation is accepted for now and the owner evaluates manually on staging; the heading list stays on every `read_skill` page. No herobids runtime change.
- Broker reply wait of `set_focus_skill` and `update_my_prompt` is operator config, `agentRuntime.brokerReplyTimeoutSeconds` (default 15, ceiling 60), instead of a module constant. A broker reply that is not a JSON object is now returned as a `broker.malformed_reply` error result instead of throwing. `test:integration` also runs `packages/db/src/skill-assignment.test.ts`.
- `read_skill` returns its text as `content` (it was `instructions`), a page at a time with `nextLine`; a repeat of the same request in a run (same skill, file, `startLine` and `limit`) returns `alreadyRead: true`, and another page or section is a new read. A `skill.not_assigned` error lists the refs the agent holds. The base skill text and the tool descriptions say how to page and read a section.
- `read_skill` reads any skill the agent holds (system, user or external, harness included) and `load_skill` accepts any ref; the `skill.not_external` refusal is gone. What a read returns lasts for that run only: it is no longer added to the system prompt for the rest of the session, and a second read in the same run returns `alreadyRead: true` unless `refresh: true`. `ToolContext.externalSkillSession.markLoaded` and `isLoaded` and `ExternalSkillSessionState.loadedBodies` are removed.
- The base skill text describes the skill index, `read_skill` for every skill and `set_focus_skill`. System and user skills that are not the focus are no longer inlined in the system prompt: they are index lines, readable with `read_skill`.
- Blueprint skill refs and the auto-published agent blueprint carry the creator's focus; changing only the creator's focus makes a new revision. An agent created from a blueprint, or by go-live, gets it as its creator-set focus.
- `add_skills` no longer assigns `system/programming` for an external skill whose `allowed-tools` mentions `Bash`. The platform no longer reads `allowed-tools` to decide skills; a skill that needs code execution declares `metadata.requires: code-execution`. The agent can still add `system/programming` itself.
- The `agent.manage_skills` broker payload accepts optional `source: 'dependency'`, `requiredBy` and `resolvedFor` (runtime only), and an empty `skillIds` when only a `resolvedFor` marker is recorded.

- `list_agent_documents` lists staged documents too (staged and materialized; failed and deleted are excluded), so agents on Nomad see the documents sent in chat. Plan: `docs/features/2026/12/07/001-agent-document-download/001-plan.md` (D6).
### Fixed
- `set_focus_skill` no longer replaces a creator-set focus that the user stored while the switch was in flight: the broker reads the stored focus again inside its transaction, with the agent's skill rows locked.
- Trade approval messages show a 0 to 1 confidence as a percentage (80%, not 0.8%), and the `create_child_agent` focus default says "first capability skill".
- A parameter description written after `.optional()` (for example `read_file` `limit`, `browse_interactive` `value`) now reaches the model once; before, 90 parameters of 36 tools sent none and 21 sent it twice (bug report 2026/12/04/001).

## v0.12.3 - 2026-12-03

## v0.12.2 - 2026-12-03
### Changed
- `browse_interactive` sends the profile's languages as a plain list (Chrome adds the q-weights).
- Agent web tools present a curated browser identity instead of `OpenAIdom-Agent/1.0`; see `docs/tech/configuration.md`. The worker now requires a valid `config/browser-profiles.yaml`: a missing or invalid file stops it at startup.
- Without a profile, `browse_url` and `read_document` send only their `Accept`; `make_http_request` sends only the agent's headers and `browse_interactive` keeps the Browserless default.
- `make_http_request`: after any redirect other than 307/308 an agent-supplied `User-Agent` or `Accept-Language` is replaced by the profile value, because the agent's headers are dropped on those hops.
- Browser identity profiles are Chromium only (Chrome on Windows, macOS and Linux, Edge on Windows): the browser pool is real Chrome, so Firefox and Safari identities cannot be presented consistently. A file generated earlier may still hold Firefox or Safari profiles; delete them.
- Known gap: `browse_url` and `read_document` reach servers with `Sec-Fetch-Mode: cors` (Node's fetch overwrites it). See `docs/tech/agents/tools/browser-automation.md`.
- Known gap: the `agent-browser` CLI still shows the Browserless default User-Agent, since `agent-browser@0.14.0` ignores its user-agent option when attached over CDP. `browse_interactive` is not affected. See `docs/tech/agents/tools/browser-automation.md`.

### Fixed
- `make_http_request` no longer forwards the agent's headers (`Authorization`, `Cookie`, API-key headers) on a 307/308 redirect to another origin; only `Content-Type` follows, with the method and body. Same-origin redirects are unchanged. See `docs/bug-reports/2026/12/03/002-make-http-request-forwards-agent-headers-on-cross-origin-307-308.md`.
## v0.12.1 - 2026-12-03
### Fixed
- Agent updates on Nomad no longer fail with `agent.update_source_unreadable` because the workspace read came back short. Nomad 1.9.7 exec could send the exit frame before the last stdout frames, so a read of a few MB was cut most of the time. The source tar now stays alive until the worker has read the whole archive and closed stdin. When an update ends before promotion, the worker log now has the runtime error message (and the handover stage and code), and a tar that exits non-zero is reported with its exit code. Verified on a local Nomad and by read-only reads on staging; not yet deployed. See `docs/bug-reports/2026/12/03/001-nomad-exec-drops-stdout-tail-agent-update-source-unreadable.md`.

## v0.12.0 - 2026-12-02

### Added

- Configurable database and redis port

- Running agents can be updated to the latest agent version without losing their workspace. **Check for updates** becomes **Update** on the agent page and in the quick actions when a newer version exists. The update pauses the agent (the same Pause a user has, reason `software_update`), so there is a short downtime. The new version starts next to the current one and waits while the agent is paused, the workspace is copied and checked, the agent switches over, the old version is removed, and the agent is resumed. A failed update resumes the agent on its current version. Works on Docker and Nomad. Prompt, settings, memory, trading state and history are not touched. Only active agents can be updated; stopped, crashed and paused agents are refused (`agent.update_not_running`), and Start, Stop, Pause and Resume are refused while an update runs. If the agent is busy and writes files during the copy, the update stops with `agent.update_agent_busy` and is not retried; wait until the agent is idle and try again. Needs a tagged or digest image pin (`NOMAD_AGENT_IMAGE` on Nomad, `AGENT_IMAGE` on Docker), never `latest`. Includes migrations 0094 and 0095. Operator notes: `docs/tech/agents/agent-updates-operator-guide.md`.
- Known limitations of agent updates: if the worker crashes or is redeployed during an update, the agent stays paused and needs manual recovery (operator guide, section 7, "Agent left paused"), so do not update during a worker deploy. After an update the user still gets a "your agent is ready" message. Both are deferred.
- Operator config `nomad.candidateReadyTimeoutMs` (default 180000), `nomad.candidateReadyPollIntervalMs` (2000), `nomad.candidateSweep.purgeOrphans` (false) and `nomad.candidateSweep.maxOrphanPurgesPerRun` (5). YAML only, no env overrides. Leave `purgeOrphans` off on any cluster or namespace this worker's database does not fully own.

### Changed
- `create_bot` and `start_bot` wait for the trading boundary's result (up to 40 seconds) before returning. The agent gets the created `botId`, or the boundary's rejection message, in the same tool result. On timeout the tool reports `bot_reply_timeout` (outcome unknown) and the agent must not retry blindly. `create_bot` still creates and starts the bot; "accepted" means the start is queued, not confirmed running. `stop_bot` and `adjust_bot_config` are still asynchronous. See `docs/bug-reports/2026/11/29/002-create-bot-reports-success-before-validation.md`.
- Stop, Start, restart and relaunch still discard an agent's workspace files; only Update keeps them. The Stop tooltip, the Telegram `/stop` and `/restart` help, the public docs and the agent docs now say so.
- `release-agent-image.sh` no longer asks whether to relaunch agents. It relaunches only with `--relaunch`, because a relaunch wipes each agent's workspace. `--no-relaunch` and `--discard-workspaces` are removed. Use Update, or leave `--relaunch` off, to avoid the loss.
- Deleting an agent now removes every runtime it has: the canonical and candidate Docker containers and every Nomad job `agent-<id>` or `agent-<id>-<8 hex>`, including a promoted candidate job from an update, and no stopped container is left behind. Not yet confirmed on a running stack.
### Fixed
- `create_bot` and `adjust_bot_config` accept only the keys the trading boundary accepts in `config.risk`. The tool parameters and the `get_schema` output both derive from the strict `BotRiskSchema`. Before, unknown keys such as `takeProfitPct` passed validation and were advertised as allowed, so every bot creation was rejected by the boundary. Not yet confirmed live.
- A failed `manage_bot` action (create, start, stop or adjust) now reaches the agent as a `bot_<action>_failed` platform status carrying the trading boundary's message. Before, the agent saw only "submitted" and retried `create_bot` while the boundary rejected every attempt. Not yet confirmed live; see `docs/bug-reports/2026/11/29/002-create-bot-reports-success-before-validation.md` (still OPEN until tested).
- Tool schemas advertise `additionalProperties: false` for strict objects, so the schema the agent sees matches what validation accepts. Denials before the bot handler runs (invalid payload, stale session, capability disabled or denied) now reply to the waiting `create_bot`, `start_bot` or `stop_bot` call instead of leaving it to time out.
- The AI config generator no longer suggests `takeProfitPct` under `risk`; it is listed under `strategy.params`. See `docs/bug-reports/2026/11/29/001-ai-config-generator-suggests-takeprofitpct-under-risk.md`.

## v0.11.6 - 2026-11-27

## v0.11.5 - 2026-11-26
### Added
- Length recovery for judge and scout calls. A call cut off at the output limit (finish reason `length` or `max_tokens`) is retried at the same reasoning level with a hint to think briefly: cut-off tool arguments no longer resend the same request, and an empty cut-off reply no longer ends the run silently. `agent.llm.completed` (judge) gains optional `lengthRecoveries`. See `docs/best-practices/agent-runtime.md` (Output Budget And Length Recovery); plan: `docs/features/2026/11/25/001-user-request-follow-through/plan.md`.
- Runtime policy fields `judgeOutputReserveTokens` (default 16,384, ceiling 32,768) and `scoutOutputReserveTokens` (default 4,096, ceiling 8,192): the output tokens a call keeps free after thinking.
- Operator `llm.timeoutMsPerOutputToken` (default 6), `llm.maxCallTimeoutMs` (default 600,000), `llm.defaultMaxOutputTokens` (default 32,000) and `llm.maxOutputTokensByModel` (merged over a built-in per-model table). The worker passes the unscaled timeout to agent containers as `LLM_BASE_TIMEOUT_MS`.
- Agents are told that an acknowledgement is not an outcome: the Instructions block, the base skill and the `long-running-task` skill now say to tell the user the outcome of a request (or what remains) before ending the run. `long-running-task` turns a user request into units that run first and end with telling the user the outcome.
- The `evaluate-agent` and `evaluate-job-search-agent` skills measure follow-through on user requests: "No feedback?" events from conversation rows, cut-off and failure log counts, daily token and cost numbers, and a plain-wording and forced-stop scenario.
- Non-blocking warning in the AI section of the create screen and the edit modal when the selected economy or premium model (or the inherited or platform default model) can write fewer tokens per reply than the thinking budget for the chosen or style-default scout or judge reasoning level plus that role's output reserve, using the token-budget formula applied to every model in the built-in table (D21 C). Only models in the built-in output table are checked; operator `llm.maxOutputTokensByModel` overrides are not visible to the web. The table gains `mimo-v2-6-flash` (131,072), and the web uses `findModelMaxOutputTokens` from `@herobids/domain`, which applies the worker's matching rule.
### Changed
- Judge and scout output limits now leave room for an answer after thinking (`judgeMaxTokens >= deepThinkingTokens + judgeOutputReserveTokens`). The scout limit is sized for `medium` reasoning: `scoutMaxTokens >= round((lightThinkingTokens + deepThinkingTokens) / 2) + scoutOutputReserveTokens`. Style defaults raised: `scoutMaxTokens` careful 10,240, balanced 16,384, bold 24,576 (was 1,024 / 2,048 / 4,096); `judgeMaxTokens` 26,624 / 36,864 / 49,152 (was 4,096 / 8,192 / 16,384). Ceilings raised to 28,672 (scout) and 65,536 (judge). A resolved limit below the rule, including an existing override, is raised to it (capped at the ceiling) and logged.
- Each judge and scout request is clamped to the model's maximum output. The reasoning level is kept; when a token thinking budget no longer leaves the reserve, it is logged (`reserveUnmet`).
- The reasoning level that runs never exceeds the user's choice (D20). With adaptive reasoning on, the user's level is a maximum: an important run (user message, reminder wake, peer message or child report, first or resumed run, market wake, protection gap, regime flip, drawdown) uses it, a run with open positions one step lower, a routine run none. A user's `medium` no longer runs at `high`. Fills no longer make a run important on their own. With adaptive off, the level is used exactly. Scout and judge share one mapping.
- Reasoning `none` is sent as an explicit off: `reasoning: { enabled: false }` on OpenRouter (Anthropic native already omits `thinking`; Claude Fable keeps `effort: minimal`). Models that cannot turn reasoning off (OpenAI o1/o3/o4, GPT-5 base/mini/nano/codex, DeepSeek R1, Gemini 2.5 Pro) get `effort: low`; an OpenRouter 400 saying reasoning is mandatory is retried once without `reasoning`, and later calls for that model and reasoning omit it for the rest of the process.
- `agent.llm.completed` (scout and judge) gains optional `reasoningLevel`, `reasoningReason`, `reasoningCeiling`, `adaptiveReasoning` and `reasoningSent` (what the provider was actually sent); the `Resolved tick thinking level` log line carries the same fields (replacing `thinking`, `adaptJudge`, `userLevel`, `reason`, `capped`).
- Judge and scout call timeouts scale with the output limit: `max(llm.timeoutMs, min(limit × llm.timeoutMsPerOutputToken, llm.maxCallTimeoutMs))`, because calls are not streamed. `LLM_TIMEOUT_MS` in agent containers is raised to fit the agent's largest limit for older agent images.
- Style reasoning defaults (D22): careful scout `none`, judge `low` (was `medium`/`medium`); balanced scout `low`, judge `medium` (was `medium`/`high`); bold unchanged at scout `medium`, judge `high`. Token limits are unchanged. Agents with no explicit level follow the new defaults; an explicit level is kept. The create screen and edit modal show the style default as the "Style default (…)" option instead of a fixed `none`/`medium`. The Settings page gains an "Agent style default" option and no longer saves `medium`/`medium` when the user only picks a model.

## v0.11.4 - 2026-11-24
### Added
- Agents can send documents (PDF, DOCX, text; up to 3 per message, 5 MiB total) with `send_message`, `send_email`, `message_peer_agent` and `message_child_agent` through an optional `documentIds` field. Human recipients receive the file; agent recipients receive their own copy. New `list_agent_documents` tool lists the documents an agent can send. Telegram sends the text as the first document's caption when it fits. Email uses Gmail attachments. See `docs/features/2026/11/24/agent-outbound-message-attachments/001-plan.md`.

## v0.11.3 - 2026-11-24
### Added
- Agents can create trading children. `create_child_agent` accepts `executionDefaults` (`mode` `paper` or `shadow`, `slippageBps`); the child takes what the parent sets and defaults to `paper`. `live` is refused with `agent.create.live_not_supported` (HTTP 403). See `docs/tech/agents/tools/agent-creation-tools.md`.
- 4xx refusal bodies now reach the agent in tool results.
- Per-agent child grant scope. Two user-set settings, `grantAnySkillToChildren` and `grantAnyConnectionToChildren` (both off by default), let an agent give its children skills or connections it does not hold. New `PUT /agents/:id/child-grant-scope` (audit `agent.child_grant_scope_set`), flags on `GET /agents/:id/child-allowance`, the `list_owner_connections` tool and `GET /agents/:id/owner-connections` (403 `agent.owner_connections.not_enabled` when off), `grantedNotHeld` in the `agent.child_created` audit detail, and two checkboxes on the child allowance card and create flow. See `docs/tech/agents/tools/agent-creation-tools.md`.
- Creating an agent with either grant setting on now records both settings in the `agent.created` audit detail, so a widened grant scope set at creation is as visible as one set through `PUT /agents/:id/child-grant-scope`. The keys are left out when both settings are off.
- New system skill `agent-communication` (`system/agent-communication`). It tells an agent how to hold a two-way conversation with a peer, a child or its creator and not let it go silent: send with `message_peer_agent`, set a reminder keyed `await--<agent-id>` (`delaySeconds` 300), cancel it when the reply arrives, wait up to three attempts (two follow-ups), then tell the user. It adds no tools and is not user-only, so a parent that holds it can grant it to a child. The `child-agent-management` skill now points to it. The base skill also says to always reply to a peer message that asks a question. See `docs/tech/agents/tools/peer-messaging-tools.md`.
- `schedule_reminder` accepts `delaySeconds` (wait from now) as an alternative to `triggerAt`. Give exactly one; both or neither returns `reminder.invalid_time`. Agents no longer have to compute an absolute time, which small models often got wrong (`triggerAt must be in the future`).
### Changed
- Child agent reports go to the parent agent. A child's `send_message` is delivered to its creator (parent) as a peer-style child report, not to the owner. The owner gets a copy only when the parent is unreachable, labelled `parent unavailable`. Child reports skip the owner's peer stop switch and peer rate limit. Rate limits raised from 10 to 20 per minute: `send_message` per agent, `creatorMessageRatePerMinute` and `agentRuntime.peer.rateLimitPerMinute`. See `docs/tech/agents/tools/agent-creation-tools.md`.
- `cancel_reminder` and `schedule_reminder` treat an empty string or `null` for `reminderId`, `key`, `triggerAt` and `delaySeconds` as not provided. Models that filled both `key` and `reminderId` with `""` or `null` were refused with `reminder.invalid_target`. Giving both a real `key` and a real `reminderId` is still refused. The "exactly one" check moved from the schema into the tool, so the tool schema shown to the model no longer marks both `cancel_reminder` fields as required (a `.refine` wrapper had caused that). `key` and `repeatEveryMinutes` on `schedule_reminder` also accept `null`.
- Agent style defaults now follow the strategy preset tiers. Careful uses the Minimal cost preset (90 min tick, 450 min max hold), Balanced uses Standard (30 min tick, 90 min max hold) and Bold stays Premium (10 min tick). New agents in the create form default to Balanced, which is now Standard instead of Premium. Daily spend hints ($1/$5/$30) are unchanged. Existing agents keep their saved values.
- The non-trading 24 h default tick interval is now decided by the API and worker, not the web form. The create and edit forms leave the tick interval empty unless the user types one, and no longer derive or check max hold on the client. The API stores `null` when the interval is omitted, returns `effectiveTickIntervalMs` and `tickIntervalSource` on agent responses, validates max hold against the effective tick, and the worker applies `agentRuntime.nonTradingDefaults.tickIntervalMs` at launch. `PATCH` with `tickIntervalMs: null` clears back to the default. This fixes create failing with `maxHoldDurationMs must be >= tickIntervalMs` for a trading skill picked through the skill picker's search. Existing agents with a stored 24 h tick are unchanged (no migration). See `docs/tech/agents/runtime-policy-and-reasoning.md`.

### Fixed

- The edit agent form no longer opens with a blank capital field. `GET /agents/:id` now returns capital, risk and execution defaults from the agent's selected Traderton trading profile (falling back to the unbound agent's saved config). If a bound agent's profile cannot be read, the response carries `tradingProfileAvailable: false` and the edit form leaves capital, risk and execution defaults out of the save, so they are not cleared. See `docs/bug-reports/2026/11/22/001-edit-agent-form-capital-blank.md`.

## v0.11.2 - 2026-11-22

### Added

- Trading agents' portfolio block now refreshes without the agent calling `get_account_summary`. The agent runtime reads the account summary from Traderton once after a burst of fills or position closes (after `agentRuntime.portfolioRefresh.debounceMs` of quiet, default 3000), and at each decision wake (at most once per that window). There is no per-tick polling. Freshness comes from the summary's `asOf`. A failed read logs a warning and keeps the previous figures. Bug report: docs/bug-reports/2026/11/21/002-agent-portfolio-context-mislabels-initial-capital-as-available.md.

### Removed

- Unused `InstanceEventPublisher.publishEquitySnapshot()` and the Redis `equity:{actorId}` hash it wrote (including `startingCapital`, which defaulted to `0`). Nothing called it and nothing read the key.

### Fixed
- Agent portfolio context no longer shows the initial capital as "Available capital". It maps Traderton's `get_account_summary` equity, available capital (equity minus margin), lifetime and since-capital-change realized P&L, unrealized P&L, drawdown, funding flag and `asOf` directly, and the prompt sizes positions from real available capital. The trading capability card label is now "Initial capital". See `docs/bug-reports/2026/11/21/002-agent-portfolio-context-mislabels-initial-capital-as-available.md`.

- Agents with the `crypto-trading` skill can now use `list_strategy_presets`, `assess_strategy_preset` and `change_strategy_preset`. Herobids dropped all three on every start because it had no local tool for them (`not_in_local_registry`), so agents saw 19 of 22 tools while the review wake and the skill text told them to call tools they did not have. The three are now thin proxies to Traderton (reads for list and assess, a side-effecting write with a 30 s deadline and a fresh idempotency key per call for change). Assess and change send the agent's selected venue account and return `connection.missing` or `connection.provisioning` without calling Traderton when none is ready. `list_strategy_presets` and `change_strategy_preset` also need a Traderton build that includes the matching fix (see Traderton `docs/bug-reports/2026/11/21/002-list-and-change-strategy-preset-unavailable-without-venue-account.md`); until a Traderton with that fix is deployed they return Traderton's "preset assessment not available in this context" error.
- A tool that Traderton tags to an approved skill but Herobids cannot call is now logged once per skill at `error` (`droppedToolNames`) instead of one `warn` per tool, and a test fails when a tool in the checked-in Traderton skill-map fixture has no local tool.

## v0.11.1 - 2026-11-20

### Fixed

- Flickering of the create agent form -> skill search box on change 

## v0.11.0 - 2026-11-18

### Added
- Continuation guard for the judge loop. New `finish_run` tool (`status`: `complete`, `waiting` or `blocked`, default `complete`; `reason` up to 300 characters, default `Done`; both optional), delivered through the `system/long-running-task` skill, so only agents with that skill see it. A stop hook ends the run right after the tool results of the turn that called `finish_run` succeeded, with no further model call. When a model with the tool stops without calling it, the run is nudged to check whether it is done, at most `agentRuntime.continuationGuard.maxNudges` times (default 2; 0 turns nudging off). A nudge never fires on the last allowed turn. Agents without the tool behave as before. `waiting` is only recorded; it does not wake the agent. `agent.llm.completed` (judge) gains optional `nudgeCount`, `finishRunStatus` and `finishRunReason`, and the activity timeline summary shows the status, reason and nudge count. Agents pick this up with the next agent image release. Plan: docs/features/2026/11/17/001-continuation-guard/plan.md.

- `agent.llm.completed` (judge) can carry `unresolvedToolFailureCount` and `unresolvedToolFailures` (tool names, at most 10): tool calls that failed, including parameter validation errors, with no later success of the same tool on the same target (key, path, id, url, query or ref). Observability only; it changes nothing in the run. A call that was simply corrected with a new target can still be listed, so read it as "worth a look". The activity timeline summary adds `Unresolved tool failures: <names>.`
- The judge now logs a warning, `Judge model returned an empty reply with no tool call`, when a turn ends with no tool call and no visible text. The log carries `turnIndex`, `finishReason`, `outputTokens`, `thinkingTokens`, `contentCharsBeforeStrip`, `latencyMs` and `finishRunCalled`. An empty reply is never nudged, so such a run ends without a `finish_run` status; the log shows whether the model sent nothing, was cut off, or sent only thinking text. `LlmResponse` gains the optional diagnostic fields `finishReason` (OpenAI-compatible `finish_reason`, Anthropic `stop_reason`) and `contentCharsBeforeStrip`.
### Changed
- `system/long-running-task` instructions are rewritten to cover only continuity between runs. There are two levels of work, the goal and its units; cycles are gone, and an ongoing goal adds units as work becomes due. Three blocks (terms, saved state, each run) and two rules replace the eight sections of the earlier text. The index is `{ goal, ongoing, endsAt, runBudget, storage, phase, lastSummary, updatedAt }`, with phases `active`, `ending` and `ended`. The agent decides how much to do per run and saves it as `runBudget`; the fixed limit of 3 units per run is removed. Units are tasks titled `[<campaign>] <description>`, and only those count as the goal's pending units; they are created before the index so an interrupted plan cannot look like a finished goal. Each run first schedules a fallback continuation, so a run that stops early is picked up again. When the goal ends (work done, end time passed, or the user asks to stop), it moves to `ending`: the agent starts no new units and finishes the work the goal requires at its end, over later runs if needed, then sets `ended` and cancels its own reminders (keys starting `ltt-<campaign>-`) with `cancel_reminder`, which the skill did not use before. A unit that cannot be done is closed with a one-line reason saved with the results. `finish_run` is `waiting` while the goal has not ended, `complete` once it has. Campaign names are lowercase letters and digits only. Removed because they are not continuity between runs: the final report, plan and progress messages to the user, rules about the quality of the work, the blocked-unit definition, and the default record layout. This reconciles the skill with `openaidom/skills/job-search`, which no longer defines its own continuity between runs (decision D6 of the continuation guard plan).

- `make_http_request` no longer cuts a long body at the byte cap and hands the model all of it. A body longer than one page (`tools.files.readDefaultChars`, 50,000 characters) is saved in full under `web-cache/`, and only the first page is returned with `totalChars`, `returnedChars`, `nextOffset`, `savedTo` and a `hint`, the same contract as `browse_url`. JSON is saved indented so `read_file_lines` and `search_files` can read it. A new optional `limit` sets the page size (maximum `tools.files.readMaxChars`). `truncated` now means the returned page is not the whole body, and the new `sourceTruncated` means the byte cap cut it. If the cache or workspace quota is full, or saving is off, the first page is still returned (with `saveError` when the save failed) and `nextOffset` is `null`.
- Byte limits raised: `tools.httpClient.maxResponseBytes` is now 10 MiB (was 50 KB), because a response over one page is saved to the web cache and does not enter the model's context; `tools.webAccess.browseUrl.maxResponseBytes` is now 2 MiB (was 1 MiB, shared by `browse_url` and `read_document`; it stays small because `browse_url` builds a DOM from the page); `tools.files.maxFileBytes` is now 16 MiB (was 10 MiB), so a saved JSON body, which is indented and so larger than the body received, can still be opened. `tools.webAccess.webCache.sizeMb` is now 200 (was 50) and is shared by both tools; the workspace quota (`workspaceDiskMb`, 100 MiB for free and starter) still caps it in practice. `tools.codeExecute.defaultMaxOutputBytes` and the `execute_code` and `execute_shell` grants are unchanged, because their output goes to the model inline.
- `system/long-running-task`: `runBudget` is now a stopping rule and never a number of units (a time allowance when the goal states one, otherwise "no unit is pending or due, or you cannot progress"). Step 5 reads "Do as many units as you can until a stop condition is met" and re-reads the pending units after each one; step 6 returns to step 5 while units are pending and no stop condition is met; `finish_run` is called only when a stop condition is met or the goal has ended. "Prefer many small units over a few large ones" is replaced by "Make each unit small enough to resume after a restart".
### Fixed
- The judge now uses the agent's own `judgeMaxTokens` as the output-token limit of each model call, as the scout already used `scoutMaxTokens`. Before, every judge call used the operator default `llm.maxTokens` (4096), so the per-agent setting shown in the UI as "Judge max output tokens" had no effect. A balanced agent at reasoning effort `high` could not fit several tool calls in one response: the response ended with `finish_reason: "length"`, a tool call was cut off, and the tick was lost after repeated identical retries (bug `docs/bug-reports/2026/11/17/005-judge-ignores-judgemaxtokens-and-reasoning-tokens-read-as-zero.md`). The hybrid evaluator and agents without a resolved policy keep `llm.maxTokens`; its comment in `config/default.yaml` and `docs/tech/agents/runtime-policy-and-reasoning.md` now say so. The limit is shared with reasoning (about 80% of it at effort `high`), so a tool-heavy judge can still be cut; see the report's follow-ups.
- On the OpenAI-compatible path (OpenRouter, OpenAI), reasoning tokens were always reported as 0, because the code read `usage.output_tokens_details.reasoning_tokens` while Chat Completions reports `usage.completion_tokens_details.reasoning_tokens`. It now reads the Chat Completions field first and the old one as a fallback. `outputTokens` is now the visible output (`completion_tokens` minus reasoning), so that output plus reasoning still equals what the provider billed; without this, the separately priced `llm.reasoning_tokens` meter would have billed the reasoning tokens twice. Billing for these calls now records an `llm.reasoning_tokens` event when the provider reports reasoning, and the `LLM response received` log shows the real `thinkingTokens`.
- `make_http_request` and `read_document` were denied for every agent with `Unknown capability`, because the tools gate on a capability that had no row in `DEFAULT_CAPABILITY_GRANTS`. Both now have a default grant (`direct`, 30 per minute, 3 concurrent). The default limit for `search_web` and `browse_url` is now 30 per minute (was 10). A new test fails when a tool gates on a capability without an enabled default grant. Agents pick this up with the next agent image release and relaunch. See docs/bug-reports/2026/11/17/002-gated-tools-without-default-grant-denied-for-every-agent.md.
- `provider.invalid_tool_args` now says which tool and call failed. The message names the tool, call id and call position (for example "call 2 of 3"), the JSON error position, the argument length, the character at the error position and the one before it, and the response `finish_reason` (read on the OpenAI-compatible path), and says when the output was probably cut off. It is capped at 600 characters and never includes an excerpt of the arguments. Read it in `agent.llm.completed.errorMessage`. The error code, retries and tick failure handling are unchanged. A tool call dropped for having no function name or not being an object now logs `[llm-provider] dropped tool call <n> of <total>: <reason>`. See docs/tech/agents/recovery-and-replay.md and docs/bug-reports/2026/11/17/003-invalid-tool-args-error-names-no-tool-and-gives-no-position-context.md.

- The judge and scout retry warnings (`Retrying judge LLM call after backoff`, `Retrying scout tool turn after backoff`) now include the failure `message`, so the detailed `provider.invalid_tool_args` text is visible when a retry recovers.
## v0.10.2 - 2026-11-17
### Added
- `infra/hetzner/scripts/check-agent-image-pin.sh`: prints a bold banner (no colour) when the hand-set `NOMAD_AGENT_IMAGE` pin is unset, is not a `sha-<commit>` tag, or lags the deployed commit, and lists the sandbox/entrypoint files that changed since the pin. `push.sh` and `maintenance-restart.sh` run it after updating the code, and `deploy.sh` repeats it as its last output. Warn only (exit 0); skipped when `RUNTIME_BACKEND` is not `nomad`. The banner prints the command that fixes it. The pin stays a deliberate, probed release, the same on staging and production. See infra/hetzner/docs/deploy.md ("Agent image pin") and docs/bug-reports/2026/11/17/001-staging-agents-run-stale-pinned-agent-image.md.
- `infra/hetzner/scripts/release-agent-image.sh --env <staging|production>`: releases the commit deployed on the server as the agent image. It checks CI published `sha-<commit>`, probes the image on a live agent node (`probe-agent-image.sh`, sandbox rows K0 to K7 from the sandbox plan, previously a manual checklist), sets `NOMAD_AGENT_IMAGE` in `infra/hetzner/.env.<env>`, uploads it, recreates the worker, and offers to relaunch running agents. `--dry-run` verifies and probes only; `--sha` rolls back. A failed probe leaves the pin unchanged.

## v0.10.1 - 2026-11-16
### Fixed
- A CV or other document attached in the create-agent form now reaches the agent with its document id. On the agent's first tick the stored caption row (`Uploaded cv.pdf`) shared its id with the live notice, so the window dropped the notice and the agent never called `read_agent_document`. The window now keeps the notice text. A restart still loses the id. See docs/bug-reports/2026/11/16/001-document-notice-dropped-by-hydrated-caption-row.md.
- `infra/hetzner/scripts/maintenance-restart.sh` no longer exits silently after the memory check. Since its runtime detection was added (`6aa925d7`, in v0.10.0) it read a `NOMAD_NAMESPACE` `.env` key that no environment has, and the grep miss under `set -euo pipefail` ended the script on every server. Missing `.env` keys now read as empty; the namespace comes from `NOMAD_AGENT_NAMESPACE` (default `herobids-agents`, matching `config/default.yaml`). With `RUNTIME_BACKEND=nomad` and Nomad unusable, the script now exits with the reason before stopping any agent, instead of marking agents stopped and falling back to a `docker stop` that cannot reach them. Test: `infra/hetzner/scripts/tests/test-maintenance-restart-runtime.sh`. See docs/bug-reports/2026/11/15/004-maintenance-restart-exits-silently-after-memory-check.md.

## v0.10.0 - 2026-11-15

### Added

- Agent file tools for files up to 10 MiB. New `read_file_lines`, `search_files` (literal or regex, one match per line, regex in a worker thread with a timeout), `append_file` and `edit_file`. `read_file` and `list_files` now page (`offset`, `limit`, `nextOffset`), `delete_file` takes `recursive`, and `write_file` is capped at 16,000 characters per call. Errors carry namespaced codes (including `file.not_a_directory` and `file.not_text`) and name the next call. A soft per-tier workspace quota (`workspaceDiskMb`, env `AGENT_WORKSPACE_QUOTA_MB`) applies. Limits are operator config under `agentRuntime.tools.files`. Docs: docs/tech/agents/tools/file-tools.md. Plan: docs/features/2026/11/15/001-agent-file-tools/plan.md. Known gaps: the quota and web cache cap are soft and not atomic, `append_file` is not idempotent.

### Changed

- The agents page (`/agents`) no longer shows a "My agents" heading above the agent list; the page title "AI Agents" already says it. The unused `agents.myAgents` translation was removed (en, ar, hi). In guided onboarding, "Use advanced setup" is now a small secondary button with an arrow, so it stands out from the hint text.
- `browse_url` returns a first page inline (default 50,000 characters, `limit` up to 500,000) and saves a longer page to `web-cache/` in the workspace, with `savedTo`, `nextOffset` and `hint`. `truncated` now means the inline text is cut; the old meaning moved to `sourceTruncated`. The fetch cap is 1 MiB (shared with `read_document`) and no longer fixed by the default grant. Nothing in the cache is deleted automatically.
- Stale tool results are cut with a marker that states the sizes and, for file reads, searches and saved pages, how to read them again. `maxToolResultChars` is documented as a history-only limit, with a UI hint.
- The agent chat has one home, the agents page (`/agents`). Creating an agent (form, onboarding or marketplace blueprint) and clicking an agent card now open that agent's chat via `/agents?agent=<id>`; approved connection requests return there too. The former agent page (`/agents/:id`) is now the agent settings page ("{name} · Settings", "Back to chat"), reached from a new gear icon on agent cards and above the chat. Every user with no agents gets the guided onboarding (`/onboarding`), with "Use advanced setup" linking to the full form. The marketplace moved from a tab on the agents page to its own sidebar entry (`/marketplace`). The create form's OAuth return now comes back to `/agents/new`, so the saved draft is restored. The marketplace browse list (sort and kind filters, card labels, empty state, pagination) and the Edit and Start quick-action tooltips are now translated in English, Arabic and Hindi.
- Lowered the default turn caps to `scoutMaxTurns` 50 (was 499) and `judgeMaxTurns` 500 (was 9,999) for every style and for the operator `llm.scout/judge.maxTurns` config; the ceilings (500 / 10,000) are unchanged. At 20 s per turn that is about 17 minutes and 2 h 47 min. The caps count turns, not time, and remain a runaway-loop safety net.
- Rescaled the agent style ladder (`careful`/`balanced`/`bold`) up one notch so agents get more context/token headroom by default. The new `careful` uses the former `balanced` budgets, the new `balanced` (and the operator default) uses the former `bold` budgets, and the new `bold` doubles the former `bold` context/token budgets (clamped to `RUNTIME_POLICY_CEILINGS`; `deepThinkingTokens` clamps to 32768). Only context/budget fields moved — cost preset, tick interval, daily spend, escalation policy, reasoning level and hold duration carry through the shift unchanged.
- Lowered the per-style default `dailySpendBudgetUsd` to `careful` $1, `balanced` $5, `bold` $30 (was $10/$30/$30). This value is a spend hint/target that influences custom-preset cadence and the displayed cost estimate; it does not cap spend.
- The agent style summary in the create/edit form no longer shows a misleading "enforces a limit of $X/day" line. When model pricing is available it shows "~$X/day estimated"; otherwise it shows just the style name.
- Raised the minimum repeating-reminder interval (`agentRuntime.reminders.minRepeatIntervalMs` in `config/default.yaml`) from 5 minutes (300000) to 15 minutes (900000).

### Fixed

- Documents uploaded through the create-agent or edit-agent file picker now notify the agent, the same way a chat attachment does; previously the file was stored and text-extracted but the agent was never told it existed. See docs/bug-reports/2026/11/15/003-agent-document-upload-via-control-plane-never-notifies-agent.md.
- The `minimal` and `custom` cost presets no longer silently downgrade the user-selected heavy (judge) model to the light model. `resolveAgentCostProfile` now always uses the configured heavy model for judge and narrative work, uniformly, with no minimal/low-cost special case.
- Corrected misleading documentation that described `dailySpendBudgetUsd` as a hard cap that pauses the agent. It is now documented (JSDoc + help pages) as a spend hint; real spend enforcement is the plan-level spending caps (`canSpendNow`, ADR-006). Synced the public pricing and agent-style help pages to the current style ladder.

### Added

- Optional run-status line for the judge loop (`agentRuntime.runStatusHint`, off in the schema, staging and production, on in `default.yaml`): each model call from turn 2 is sent one extra, unsaved `user` message, "Current time is (UTC) …; this run has been in progress for …", so long runs have a live clock instead of the stale tick-start time. The line is sent as a `volatile` message: for Claude models the LLM client ends the prompt cache on the message before it, so the per-turn change does not defeat caching. `agent.llm.completed` (judge) now also records `elapsedMs` and `toolCallsUsed`. Plan: docs/features/2026/11/14/003-agent-run-status-hint/plan.md.
- The structured tool loop now emits a `logger.info` ("Truncated stale tool result") at both the scout and judge loops whenever a stale tool result is truncated, with tool name, original/retained length and turn age. This surfaces the previously-silent truncation (bug 002) and gives per-tick visibility into context pressure (lessons-from-previous-project #9). Durable (pinned) tool results are exempt and never reported; each truncation is reported at most once.

### Fixed

- Durable tool results (loaded skills, docs, schemas, full documents, full-text messages) are no longer silently truncated by the structured tool loop's stale-result truncation. A message-level `pinned` flag now exempts the 6 durable tools (`read_skill`, `load_skill`, `read_app_docs`, `get_schema`, `read_agent_document`, `get_message`) from truncation; previously a long `read_skill` body was sliced to ~500 chars once stale, so agents lost skill instructions mid-task. Status: FIXED. See docs/bug-reports/2026/11/14/002-durable-tool-results-deleted-by-stale-truncation.md
- An external skills.sh skill picked in the create-agent form is no longer attached twice and now installs at agent start. The skills list hands out external skills as `ext:owner/repo/skill`, and the `ext:` UI prefix was stored in `skills.source_ref`, which created a second skill row and assignment when the agent later called `add_skills`, and made the install fail on the first tick. `normalizeSourceRefToSlug` now strips the prefix, so `ext:o/r/s`, `o/r/s` and `o/r@s` resolve to one skill; `ensureExternalSkillIds` and the worker's `normalizeExternalRef` use it. Migration `0091_merge_ext_prefixed_skills` merges existing `ext:`-prefixed rows into the canonical rows and repoints agent assignments and other references. Status: FIXED in code, not yet deployed; run the pre-flight SQL in the bug report before applying the migration. See docs/bug-reports/2026/11/14/003-external-skill-attached-twice-ext-prefixed-ref.md
- `syncAgentSkillAssignmentsInTx` no longer overwrites `assignment_source`, `assigned_at` and `assigned_by_user_id` of skills the agent already has. `add_skills` used to relabel the user-selected assignment as `agent_self`, and a user re-saving the skill list used to relabel `agent_self` assignments as `user_select`. Only newly added skills get the passed source. Nothing in the repo reads these columns outside tests. Original provenance of rows already rewritten cannot be recovered.
- The "<agent> is now ready for your instructions" message is posted to web chat again on every agent start. It was recorded in the web thread only when the owner had a Telegram chat linked and the bot was configured, so owners without Telegram (including every user after a local reset, since `quick-setup.sh` still sends the retired `telegramChatId` field) got nothing. The worker now always records it in the thread, then sends it to Telegram as the reply anchor when a chat is linked, and marks the row `not_applicable` otherwise. `quick-setup.sh` and `quick-setup-remote.sh` now link Telegram with `chatAddresses` and fail if the address was not stored. `create-agents.sh` and `create-eval-agents.sh` no longer send the ignored agent-level `telegramChatId` (Telegram is user-level only). The agent update-schema app doc lists `chatAddresses` in place of the retired `telegramChatId`. Status: FIXED in code, not yet deployed. See docs/bug-reports/2026/11/15/002-session-started-message-gated-on-telegram.md
- Repeat `read_skill` / `load_skill` calls for a skill already loaded this session no longer return the full body again. The body was added to the conversation history on every call and, since these results are exempt from stale truncation, never removed. They now return `alreadyLoaded: true` and the tool report (no `instructions`), and `refresh: true` re-reads SKILL.md. Status: FIXED in code, not yet deployed. See docs/bug-reports/2026/11/15/001-read-skill-repeat-call-duplicates-body-in-history.md

## v0.9.0 - 2026-11-14

### Removed

- Remove the chat UI run-scope filter now that the worker rehydrates conversation context on start, so the thread shows the full stored history.

### Changed

- The agent details page (`/agents/:id`) no longer shows the chat box. The agent details (status, objective, capabilities, health, activity and artifacts) render directly below the page header. A "Back to Agents" button sits at the top right of the header and returns to the AI agents page (`/agents`).
- Agent shell sandbox now uses **`NET_ADMIN` only** (no `SYS_ADMIN`, no network namespace): `scripts/sandbox-egress.sh` installs iptables owner rules scoped to the agent user (UID 1001) that reject RFC 1918 / link-local egress while allowing public internet, DNS resolvers and `SANDBOX_ALLOWED_HOSTS` (e.g. the browser pool). Off by default (`nomad.sandboxCapsEnabled`, override `NOMAD_SANDBOX_CAPS_ENABLED`); enable only after every Nomad agent client allows `net_admin`. `full` mode and `execute_code` run as root and are not network-restricted (documented limitation). Proven on staging and production (flag now on in both environments).
- `NOMAD_AGENT_IMAGE` operator env var: pins the agent runtime image the worker launches to an immutable `ghcr.io/poshjosh/herobids-agent:sha-<commit>` tag (unset = `:latest`).
- Nomad client cloud-init allows `net_admin` in the docker plugin `allow_caps` (`sys_admin` removed). Existing clients need this applied by a node replacement.

### Fixed
- Agent container no longer refuses to start when `SANDBOX_ALLOWED_HOSTS` holds a hostname. On the local Docker stack the worker could not resolve `browser-pool`, `sandbox-egress.sh` passed that name to `iptables`, and the fail-closed entrypoint exited, so no agent booted and `run-all-tests.sh --e2e` failed at the connection cycle. The script now uses only IP addresses and CIDRs from the allowlist and warns about the rest, which stay blocked. `run-all-tests.sh` also had a worker-readiness gate that could never succeed (`grep -q` in a `pipefail` pipeline); it now reads the logs first, and on a connection-cycle failure it prints the worker and exited-agent logs before teardown. Status: FIXED. See docs/bug-reports/2026/11/14/001-agent-refuses-to-start-when-sandbox-allowlist-has-a-hostname.md
### Added

- Add Telegram and multi-recipient autoscaler alerts
- Agent node and browser pool usage visibility
- Dedicated browser-pool Nomad node (`hcloud_server.browser`, `browser_node_count`/`browser_node_server_type`, default `cx23`) in its own Nomad node pool/class `browser`, with a fixed private IP (`cidrhost(subnet, 240)`), so the browser pool never shares a node with agents and keeps a stable address across replacement. Not autoscaled.
- Demand-aware scale-in: `scale-in.sh` now proceeds under demand mode and defers only when the agent namespace has queued/blocked work (replacing the old unconditional defer); `converge-control-plane.sh` pins and activates the nightly `nomad-scale-in.timer` schedule.
- Optional connection-pool options on `createDatabase` (`max`, `idleTimeoutSeconds`); the agent runtime uses a small pool (max 2). Redis `maxclients` pinned to 10000 with a matching `nofile` ulimit.
- Auto-scaling setup guide (`infra/hetzner/docs/auto-scaling/setup-auto-scaling.md`) updated for the current design: `agent_node_server_type = cx23` (was the stale `cpx22`), demand-aware scale-out/scale-in, the dedicated browser-pool node, and the node-type-switch tooling/alert.

## v0.8.12 - 2026-11-08

### Fixed

- Browser pool is unreachable on staging: the service registered the node's public address, which agent-node UFW blocks, so `browse_interactive` timed out and the admin Browser Pool panel was empty. The pool now uses static port 3100 on the `private` host network, agent nodes allow that port from the private subnet and the agent Docker bridge, and the control plane routes the worker to it. Converge applies the control-plane rule. Existing staging nodes need the manual steps in the bug report. The job spec gains an explicit `update` block (max_parallel 1, auto-revert) so a redeploy releases static port 3100 first. Staging was patched manually on 2026-11-08; the redeploy test is pending. See docs/bug-reports/2026/11/08/001-browser-pool-registered-on-public-address-blocked-by-ufw.md

### Added

- Browser-pool gate in the deploy smoke test (it also fails if running agents use a Docker network other than `bridge`, and accepts a 404 on session close) (`infra/hetzner/scripts/smoke-test-browser-pool.sh`, run as check 7 of `smoke-test.sh`). It checks Nomad registration, control-plane and ready-agent-node reachability, a session round trip, and the admin health snapshot. See docs/bug-reports/2026/11/08/002-no-staging-check-for-browser-pool.md

## v0.8.11 - 2026-11-07

### Changed

- Revert Nomad cap_add change; agents fail to boot on staging. Reverts the NET_ADMIN/SYS_ADMIN job spec and allow_caps cloud-init from ffc77878. Keeps the fault-text change and bug reports 001 and 002.

## v0.8.10 - 2026-11-07

### Fixed

- docs/bug-reports/2026/11/07/001-nomad-agent-tasks-missing-sandbox-caps.md

## v0.8.9 - 2026-11-06

### Added

- The agent's judge prompt has a Conversation section: the user's and the agent's messages, oldest first, with the latest question shown in full and unanswered messages marked `[awaiting reply]`. A short reply such as `2` now shows the question it answers.
- Agents can read their own conversation with the `get_thread` and `get_message` tools. Each message has a short id shown in the prompt (`#xxxxxxxx`). Both tools read only the agent's own user thread.
- `promptEnrichment.conversation` (`enabled`, `maxMessages`, `olderMessageMaxChars`) sets the Conversation section's size.
- Sent web chat messages show a status tick: one tick when the message is sent, and two ticks once a runtime tick has taken it into the agent's input. Two ticks do not mean the model has read or replied to the message.

### Changed

- The Performance Summary no longer shows a performance score. Net P&L, win rate and drawdown appear only for agents with a trading connection. Cost and session duration appear for all agents.
- The user's messages leave the Activity Timeline and appear in the Conversation section. Messages from other agents stay in the Activity Timeline.
- In the Conversation section, a cut older message keeps its beginning and its end (where a question usually is), cut on word boundaries. Blank lines inside a message render as empty lines. A document sent in chat shows as an `attachment:` line after the user's words.
- The Capability Readiness section is hidden when no capability family is configured. Recent Events no longer lists user messages, and is hidden when empty. Memory writes in the Activity Timeline show the key only (`set prefs/user`), not a cut-off value. A decision entry is not added when the same tick sent the user a message.
- A reminder's full text now appears once per tick, in the "now due" block. The scheduled-reminders list shortens each message to about 120 characters and points to `list_reminders`, and Recent Events shows `Reminder fired: <key>` instead of the whole message.
- A repeat write to the same memory key replaces its earlier Activity Timeline entry, so repeated writes take one slot.
- The base skill tells agents to ask one question per message, matching the conversation rules in the system prompt.
- The agent runtime acknowledges an outbound message only after the tick that handles it completes. A message is no longer lost when a read is discarded, a tick fails, or the agent restarts. A failed message is retried. After five failed ticks it is moved to a dead-letter stream (`agent:outbound-dead:<agentId>`).
- A paused agent holds its user messages in memory until it resumes. A restart while paused replays them.
- The runtime logs each outbound read. It also logs a re-read when a user message flagged by the wake signal is missing from the tick.
- Adds an index on `agent_messages` (`agent_id`, `type`, `created_at`) for the receipt lookup (migration `0090_stiff_solo`). The index is built without `CONCURRENTLY`, so it locks writes on `agent_messages` while it builds.

## v0.8.7 - 2026-11-04

### Added

- New users are taken through an onboarding chat at `/onboarding` after they sign in from `/try`. The chat asks for an agent name, then shows timed messages while the agent starts. The messages cover the agent's capabilities, Telegram setup, the cross-channel continuity of Telegram and the web, how to view agents on the AI Agents page, and how to open the sidebar on mobile. Each message appears at a fixed time (2 to 37 seconds). Once the agent is active, the timed messages stop and the user is redirected to the AI Agents page after a short "Redirecting" notice. A "Still starting" line shows after the last timed message until then.
- If the agent is not active after 60 seconds, or its start request fails, the onboarding page shows a warning with a spinner: "Your agent is taking longer than expected to start. You may still check your agent", and a "Go to my agents" button. The support ticket and email are deferred; see `docs/features/pending/000-support-ticket-email/001-plan.md`.
- The onboarding "edit" message shows the real play, pause, edit and stop icons, which are shared with the agents page through `AgentActionIcons`.
- After the last timed onboarding message, a "Still starting {name}. This can take up to a minute." line replaces the typing indicator until the agent is active.
- The onboarding timeline pauses after the Telegram and notifications setup message. It resumes when the user clicks "Connect Telegram" or "Turn on notifications", or selects "Skip". The remaining messages then follow 5 seconds apart.

### Changed

- "New user? Create account" on the login page opens `/try`. The sign-up mode and its username field are removed from the login page.
- The Notifications form shows "Optional" to the right of "Browser Notifications", as it does for "Telegram Notifications (recommended)".
- Search inputs on the agents, skills and picker pages use the same background as the chat input (`#E4E7EC`).
- The chat input and its paperclip, character counter and remove control are darker, so the paperclip is no longer faint on white.
- The `/try` chat input has the same width as the `/onboarding` chat input.
- The Activity Timeline on `/agents/<id>` is collapsed by default. Select its heading to expand it.

### Removed

- The onboarding agent chat and its "Go to my agents" hand-over are removed from `/onboarding`. The page redirects to `/agents` once the agent is active. The retry button for a failed start is also removed; the warning is shown instead.
- The cross-channel notice ("You can start messages on Telegram and continue on the Web, and vice versa.") is removed from the Notifications form, together with its translations in English, Arabic and Hindi. The same sentence still appears in the onboarding chat.
- The "Optional. You can create your agent now and set up notifications later." note is removed from the Notifications form, together with its translations in English, Arabic and Hindi. The "Optional" tags beside each section stay.

### Fixed

- After onboarding creates the agent, the cached agents list is refreshed. Previously, "Go to my agents" could open `/agents` showing the create-agent form, because the empty list cached before creation was reused.
- The onboarding redirect to `/agents` no longer shows a stale status. Each status check writes the agent into the cached agents list, and the list is refetched before the redirect. Previously `/agents` could show the agent as `stopped` (play button, disabled chat input) for about 30 seconds after the agent had become `active`.

## v0.8.6 - 2026-11-01

### Added

- Agents save user preferences (language, tone, report format, limits) under the memory key `prefs/user` and read them at the start of every tick or session, so they survive restarts.

### Changed

- The agent page shows the agent details (status, objective, capabilities, health, activity and artifacts) below the chat box. The Details and Back to chat buttons are removed. `/agents/:id/details` redirects to `/agents/:id`.
- The agents page chat box shows the Edit, start, pause and stop icons at its top right, on desktop as well as mobile.
- The agents page chat picker shows a "Chat with" label to the left of the agent dropdown, on desktop and mobile. It preselects the agent you last chatted with, otherwise the first running agent.
- The web app background is a flat dark slate (`#020817`) instead of the animated aurora gradient. The aurora orbs and dot-grid overlay are removed. Panel and sidebar surfaces (`--color-surface-1`) and borders (`--color-border`) use the lipdubber dark palette. Surfaces 0 and 2 to 4 use the lipdubber dark background and blue-slate tones, so grey fills in inputs, secondary buttons and pills are blue-tinted. Muted text uses lipdubber's muted foreground for better readability. Brand tokens are unchanged.
- When a repeating reminder is outside the allowed range, `schedule_reminder` now says which range is allowed (currently 15 to 44640 minutes) instead of returning only `reminder.invalid_interval`. The tool description shows the same range.

### Fixed

- The agent capacity check read a memory field that Nomad no longer fills in, so it reported the agent node as empty and autoscaling never added a node. It now reads `AllocatedResources`, and it stops with an error when a running allocation reports no memory figure. See [bug report 002](docs/bug-reports/2026/10/30/002-capacity-check-reads-empty-allocation-memory-no-autoscale.md).
- The maintenance restart stopped counting running agents when the `execution_defaults` column was dropped. Live mode is read from `unified_config`, and a failing agent query stops the run.
- The agent image build log is kept in full on failure, and the agent-browser install is retried.
- A scale-in no longer removes an agent node when the remaining nodes would have fewer free slots than the scale-out threshold. The scale-in is deferred and nothing is deleted. Previously, the next scale-out added the node back.
- A successful scale-in starts the scale-out cooldown, so scale-out does not re-add a node straight after it was removed.
- Stopping an agent whose runtime was recovered after a worker restart now purges its Nomad job. Previously the stop used a placeholder ID, Nomad answered 404, and the job kept running while the agent showed as stopped.

## v0.8.5 - 2026-10-28

### Changed

- Documents sent in web chat are read by the agent with the new `read_agent_document` tool. The message now gives the document id instead of a workspace file path, so it works on every runtime backend. Text is read in pages of 100,000 characters.

### Fixed

- Documents sent in web chat did not reach agents running on Nomad (staging). The agent now reads them through `read_agent_document`.

## v0.8.4 - 2026-10-28

## v0.8.3 - 2026-10-28

### CHANGED

- Rename agent-child-management skill to child-agent-management
- No longer cover proof cards with background image on landing page

## v0.8.2 - 2026-10-28

### CHANGED

- Improve error messages shown to users
- Light model to xiaomi/mimo-v2.6-flash
- Handle plain text reply, when agent does not use send_message to message the user.
- Default economy (scout) reasoning is now medium for all agent styles. Default judge reasoning is now medium for Careful (was low).

### Fixed

- Network failures show a friendly "can't reach the server" message instead of "fetch failed". Unknown errors show the generic fallback message.
- Background image on the login page loads on staging (relative `url()` replaced with an absolute path).

### Added

- Attachements for web chat (images not supported yet)

## v0.8.1 - 2026-10-27

### Changed

- Child agents on the agents page show Pause and Stop in the same hover icons as other agents. Their separate always-visible controls are removed.
- The Notifications block is hidden on the agents page, agent details, and the create and edit agent forms once this browser is subscribed. The Telegram text and the "Notifications are on for this browser" status line are removed.
- One Notifications block replaces the separate Telegram and browser notification sections. Settings shows it at the top with Disconnect and off options. Agents, agent details, create-agent and edit-agent forms show it until Telegram is linked, with a cancel button that hides it for the session. Browser notifications are shown only while this browser is not subscribed.
- The Message icon on child agent rows is removed. Chat with an agent from its detail page.
- Top-level agents on the agents page align with the search box. The expand toggle sits in the left gutter and children stay indented.
- Telegram connect text no longer asks the user to tap Start, since linking is automatic. The reply button is renamed "Return to OpenAIdom" (English only).

## v0.8.0 - 2026-10-26

### Added

- A `create_child_agent` retry with the same name, under the same parent, within `agentCreation.duplicateChildWindowSeconds` (default 300) returns the existing child with `duplicate: true`. It creates nothing and starts nothing again.
- A child's refused launch (billing: no credit, usage limit, top-up needed or suspended) is recorded on the child as `lastStartRefusal` (`code`, `message`, `at`). The creating agent reads it from `get_child_agent_status` and `list_child_agents`. It clears when a launch reaches the runtime. Migration `0087_agent_last_start_refusal`.
- Agents can create child agents within a child allowance that only the user can set. A child starts when it is created, unless the parent passes `start: false`. The parent may grant children some of its skills and connections.
- Creator agents can read, message, pause and stop their direct children. Messages are rate limited per creator-child pair.
- Agent children management skill (`child-agent-management`). It lists the tools to create, list, inspect, pause, stop, message and delete an agent's direct children. Only the user can assign it. Assigning it sets the agent's child limit to the plan ceiling. `list_child_agents` and `delete_child_agent` are new. `delete_child_agent` deletes a child with no children of its own. A running child is stopped first, unless the call passes `stopFirst: false`, which refuses the delete instead. An agent-key route, `DELETE /agents/:id/children/:childId`, does the delete, and `GET /agents/:id/children` lists the children.
- Agents page shows agents as a hierarchy, with each parent's children used and remaining allowance.
- Agent deletion offers "subtree" and "agent only" options. Every affected agent must be stopped first.
- Per-runtime agent API key. Agent routes refuse agent keys unless they are explicitly opened to them.
- `agentCreation` operator config and the plan entitlement `childAgentLimitCeiling`. See [Configuration](docs/tech/configuration.md#agent-creation-limits).
- Append-only `agent_audit_events` table for agent creation, child-limit, creator-action and deletion events.
- Agents can message other agents of the same user with `message_peer_agent`. The recipient wakes and reads the message, tagged as written by another agent. All of a user's agents share a limit of 10 peer messages per minute (`agentRuntime.peer.rateLimitPerMinute`). See [Agent-to-Agent Messages](apps/web/src/features/public-pages/content/en/docs/messaging/agent-to-agent.md).
- The agent page shows a read-only "Agent-to-agent messages" card, with refused messages and their reason. Settings has a "Pause agent-to-agent messaging" switch (`peerMessagingPaused` on `PATCH /auth/me`), which refuses all peer sends while on.
- `GET /agents/:id/peer-threads` and `GET /agents/:id/peer-threads/:peerAgentId` read an agent's peer threads for the signed-in owner.
- Pausing agent-to-agent messaging also drops peer messages already queued for an agent; a dropped message shows as refused.
- Two-way chat: web and Telegram messages and agent replies are stored in one conversation.
- Agents can stop and delete their direct children with `delete_child_agent`. It stops a running child first by default (`stopFirst`), and a child with its own children is refused. It is audited.
- Peer messages are dropped on receipt while the recipient's owner has agent-to-agent messaging paused. The sender's thread row shows the message as refused. `GET /agents/:id/conversation` returns the thread, and `POST /agents/:id/message` is idempotent on `clientMessageId`.
- Telegram connects with one tap. Settings and the create-agent form have a "Connect Telegram" button that opens the bot with a single-use link. Manual Telegram Chat ID entry is removed. Telegram is user-level only, so agents no longer take a per-agent Telegram address, and `telegram` entries in `chatAddresses` are ignored.
- The Telegram connect reply has an "Open OpenAIdom" button that returns to the page the user connected from. `POST /auth/me/telegram/link` accepts an optional `returnTo` path.

### Changed

- `create_child_agent` starts the child by default. Pass `start: false` to create it stopped.
- Telegram messages longer than 4000 characters get a "too long" reply and are not delivered. Telegram allows 4096.
- A chat address that is opted out gets no reply from the bot, not even help text.
- The `alerts.telegram.*` config keys are removed. Telegram routing rules stay at `alerts.telegram.channels`, and the bot token and webhook settings are at `messaging.chat.telegram.*`.
- The agent detail page shows "Child Agents" below "Agent Health".
- The child-creation tool is renamed `create_child_agent` (was `create_agent`). Its visibility and rules are unchanged.
- The child tools are no longer in the `base` skill. Agents that have a child limit above 0 but do not hold `child-agent-management` lose `create_child_agent` and the creator tools until the user assigns the skill.
- Chat addresses are read only from `chat_addresses`, and opt-outs from `chat_suppressions`. Agent and user responses return `chatAddresses`. The `telegramChatId` columns and fields are removed, and the Telegram bot settings move to `messaging.chat.telegram.*` (`alerts.telegram.*` is gone).
- Help pages and the agent platform docs describe Connect Telegram in Settings, not entering a Chat ID.

### Removed

- `GET /agents/:id/messages` and the `agent_outbound_messages` table.
- `POST /agents/verify-telegram`. It had no web caller and could send messages to any Telegram chat ID.

### Fixed

- An agent with no model policy is no longer refused at start when the operator's `agentRuntime.llm.modelDefaults` supply the provider and models. Start now uses the same fallback as create and the worker launch. This covers child agents created with `create_child_agent`, which auto-start, and the Telegram `/start` and `/restart` commands. See [bug 001](docs/bug-reports/2026/10/26/001-child-agent-start-refused-operator-defaults.md).

## v0.7.11 - 2026-10-25

## v0.7.10 - 2026-10-25

### Added

- Web chat typing indicator ("<agent> is thinking…") while the agent works on a message. It follows the runtime's tick events, so it stops when the agent replies, skips the tick, or fails.
- Notification prompt after creating an agent, shown only if this browser is not subscribed and the user has not switched notifications off. Dismiss with ✕.
- Notification choice saved in user settings (`notifications.push`). Settings keeps it in sync when notifications are turned on or off.
- Tick turn events (`agent.tick.completed`, and user message and connection request ids on `agent.tick.started`), and `GET /agents/:id/conversation-turn`.
- Connection-approved banner with a spinner on the agent page while the agent resumes the request.
- Agent page shows a starting spinner, elapsed-time messages, and a retry action when the agent stays in `starting`. Messages can be typed and queued while the agent starts.
- Typing diagnostics: info logs when a Telegram typing indicator starts and when a typing action is sent.

### Changed

- Conversation chat is edge to edge on mobile, and message bubbles use 90% of the width there.
- Push opt-in copy now reads "Get a notification when your agent replies or asks you a question."
- User messages are stored with their envelope message id, so runtime events can reference them.

### Fixed

- Billing warnings no longer end the web typing indicator. A tick that logs a soft-limit warning and then runs the LLM is treated as having run.

## v0.7.9 - 2026-10-25

## v0.7.8 - 2026-10-24

### Fixed

- Telegram notifications

## v0.7.7 - 2026-10-24

### Added

- Telegram "typing…" indicator while an agent works on a reply. It stops when the reply is sent.
- Provider-neutral chat messaging: `POST` and `GET /messaging/chat/:provider/webhook`. `POST /telegram/webhook` still works.
- Chat addresses per user and agent, with a backfill from existing Telegram chat IDs.
- Web Push notifications for agent replies and questions, with an installable web app (PWA). Enabled by configuration.
- Email fallback for agent questions when push cannot reach the user. Users can turn it off in Settings. Capped at 10 emails per user per day by default.
- `messaging.chat.*` and `messaging.notifications.*` configuration. Existing `alerts.telegram.*` keys still work.
- Reply correlation: replies are matched to the agent that sent the message. Multiple running agents prompt the user to use `/to <agent>`.

### Changed

- Opt-outs (revoked or pending chat addresses) block replies and sends for that address on every account.
- Telegram webhook secret is compared in constant time.

## v0.7.6 - 2026-10-23

### Added

- 'Communicating with users' section to prompt

## v0.7.5 - 2026-10-23

## v0.7.4 - 2026-10-23

### Changed

- Creating an agent automatically starts it.

### Fixed

- Request connection link. Now uses correct host

## v0.7.3 - 2026-10-18

### Added

- `system/long-running-task` skill: how to split a multi-tick goal into recorded units, keep progress in durable tasks and memory, chain ticks with a reminder, and resume after a restart. The base skill now points agents to it for goals that cannot be finished in one tick.

### Fixed

- `add_skills` now sends dependency ids to the platform. Dependencies reported as slugs (for example `system/file-management`) were sent as-is and the whole request failed with "Unknown skillIds".

## v0.7.2 - 2026-10-16

### Changed

- Fix typo in premium model. Rename deepseek/anthropic/claude-haiku-5.5 to anthropic/claude-haiku-5.5
- Upload new prompts

## v0.7.1 - 2026-10-16

## v0.7.0 - 2026-10-16

### Added

- Wave 1 agent-onboarding foundations
- `load_skill` tool: adds an external skill and loads its instructions in one call.
- Connection-cycle test (`scripts/ts/run-connection-cycle.ts`, `scripts/shell/tests/connection-cycle-test.sh`), run by `run-all-tests.sh --e2e`. It completes a connection without the form and checks the account and funding tool results.
- Tool visibility diagnostics: the kept tool names at discovery, a reason for each dropped tool, and the visible set at each rejection.
- `read_skill` reports the tools visible for a loaded skill, and names any tagged tool that was dropped.
- The agent chat shows your messages as bubbles on the right, and the agent's replies and safety alerts on the left. Your messages are stored when sent, so they survive a reload. The chat refreshes every 3 seconds while the agent is running.
- An unexpected server error shows a reference the user can send to support.
- Tool failures say who can resolve them (`errorOwner`: platform, user or agent). A platform failure is reported to the operator Telegram chat (`OPERATOR_ALERT_TELEGRAM_CHAT_ID`, at most once per agent and error code per 15 minutes), and the agent tells the user the admin has been informed only when that report can be sent.

### Changed

- Restored the full create agent form at `/agents/new` (guided chat stays removed). The objective, skills and connection are under Advanced Settings → AI.
- Agent names are adjective-noun pairs generated by the create form. `POST /agents` now requires a `name`; the server no longer allocates one.
- Agents no longer write their own objective. A blank-objective agent asks what you want it to do, and an agent with an objective asks whether to replace it or add to it before changing it, using your own words.
- The create form, edit form, settings form, agents list and the provider link page share one content width (`--content-max-width`, 752px).
- Redesigned the create agent form, removed the guided chat create agent flow
- Skill install and verification share one path (`activateExternalSkill`) for agent start, `add_skills` and `read_skill`.

### Fixed

- The create agent card has its border, header and spacing again, and the close button sits at the right edge.
- Section titles and artifact labels on the agent detail page are in Title Case instead of all capitals. The agent name in the chat title keeps its own capitalisation.
- On the agent detail page, the health card is now called "Agent Health" (was "Runtime Health") and sits directly below the chat.
- `add_skills` installs an external skill that is already in the catalogue. It was assigned without its `SKILL.md`, so `read_skill` reported it as not installed.
- An install that exits 0 without writing `SKILL.md` is reported as failed, not added.
- `read_skill` installs an assigned skill whose `SKILL.md` is missing from the workspace.
- A connection completion no longer drops backend tools. A config update reruns tool discovery before the tool baseline is set.

## v0.6.15 - 2026-10-13

### Changed

- Stripe managed payments api from version 2026-02-25.preview to 2026-08-26.dahlia

### Added

- Stripe (managed) payment production config

### Fixed

- **Production Nomad autoscaler ran on stale staging-era values.** The
  `nomad-autoscale`, `nomad-scale-in`, and `nomad-placement-failure-watcher`
  systemd units bake their autoscale config as `Environment=` directives at
  first boot and are never updated afterwards (`ignore_changes = [user_data]`
  on the control plane; `converge-control-plane.sh` only adds the
  `EnvironmentFile=` drop-in). Production's units were frozen at 2026-08-08
  values (`max_agent_nodes=5`, `min_agent_nodes=0`, 256 MB/slot, `cpx21`,
  memory threshold 20%, `ENABLE_SCALE_IN=false`, drain 600s) instead of
  `production.tfvars` (`9` / `1` / `512` / `cx23` / `40%` / `true` / `900s`).
  Applied systemd drop-in overrides on the production control plane
  (`20-production-overrides.conf`) with the correct values and verified via
  `systemctl show` + dry-runs. A durable fix (converge the units on every
  deploy) is planned in
  `docs/features/pending/000-autoscale-unit-env-convergence/001-plan.md`.

- **`005-production-runbook.md` marked STALE/SUPERSEDED.** It still listed
  pre-2026-10 values (`10.1.0.0/16`, `min_agent_nodes=2`, `max_agent_nodes=10`,
  `cpx21`, `enable_scale_in=false`). Added a banner pointing at
  `reprovision-runbook.md`, `production-notes.md`, `setup-auto-scaling.md`,
  `useful-commands.md`, and `production.tfvars` as the authoritative sources.

## v0.6.14 - 2026-10-12

### Fixed

- **Strategy review never woke the agent (wire-shape mismatch).** The review
  route read the `assess_strategy_preset` results from a non-existent `data`
  wrapper (`payload['data']['results']`), but the traderton boundary returns the
  tool's `data` directly as the payload (`payload['results']`). So `advice` was
  always empty and the `assessment_review` wake was never written — the review
  screen showed "The agent has not made a decision yet." indefinitely.
  `narrowAssessResults` / `narrowChanges` now read `results` / `changes` from the
  payload top level. See
  `docs/bug-reports/2026/10/12/002-review-wake-never-written-wire-shape-mismatch.md`.

- **Wake buffer now prefers review wakes over routine signal wakes (defensive).**
  `drainNewestWakeIntoMarketWake` prefers the newest review scanner wake
  (`assessment_review` / `preset_review`) over routine `signal_scoring` wakes,
  deferring (not dropping) the rest. This is a defensive improvement, not the
  fix for the review-wake symptom above. See
  `docs/bug-reports/2026/10/12/001-review-wake-superseded-by-signal-wakes.md`.

## v0.6.13 - 2026-10-12

### Removed

- **The parity-drift check, manifest, test and CI job.** The manifest reached
  zero entries (nothing is mirrored anymore), so the checker
  (`scripts/check-parity-drift.mjs`), its test, the manifest
  (`scripts/parity-drift-manifest.json`), the `parity-drift` CI job
  (`.github/workflows/slow-tests.yml`), the `test:slow` script, and the
  `--bump-parity-pin` / parity-gate steps in `release.sh` / `release-xstack.sh`
  are all removed. The parity-drift rule is removed from `AGENTS.md`. See ADR 018
  and `docs/features/2026/10/10/001-eliminate-parity-check/000-roadmap.md`.

## v0.6.12 - 2026-10-12

### Removed

- **Herobids strategy-preset YAML files and the preset loader (mirrored
  `strategy-preset-economy/-premium/-standard`, `domain-config-presets-loader`,
  `domain-config-presets` entries).** Traderton is now the sole authority for the
  strategy preset definitions. Herobids fetches the full catalog over the new
  `get_strategy_presets` read tool at API startup and seeds the domain
  `presets-loader` cache, so the synchronous create/blueprint call sites keep
  working. The preset wire/type surface (`PresetEntrySchema`, `PresetEntry`,
  `StyleKey`, `isStyleKey`, `agentStyleToPresetStyle`) moved to
  `@poshjosh/contracts@0.3.0`; the derivation (`applyPresetToAgent`,
  `computePresetBehaviorVersion`, `extractBehaviorFields`) stays local. The three
  YAML files are deleted and the manifest reaches **zero entries**. Part of the
  parity-drift-check elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/D2-a-presets-wire-shape.md`.

- **Herobids `scanner-types.ts` and `ports/candle-fetcher.ts` (mirrored
  `domain-scanner-types` and `domain-ports-candle-fetcher` entries).** The
  `ScannerCandleTarget` / `SwapExecutionIdentity` / `scannerTargetKey` and
  `PriceCandle` shapes moved to `@poshjosh/contracts@0.2.0` (D2-b, D2-c).
  `apps/worker/src/runtime-composition.ts` and `tick-gates.ts` now import them
  from the package; the herobids domain copies are deleted and the barrels
  pruned. Removed both manifest entries and their `REQUIRED_ENTRY_IDS` /
  `REQUIRED_ENTRY_AUTHORITIES` ids. Part of the parity-drift-check elimination
  effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

- **Herobids `market-assessment.ts` (mirrored `domain-market-assessment` entry).**
  The herobids copy of `packages/domain/src/market-assessment.ts` is dead: after
  Track C re-pointed `RegimeResult`/`VolatilityEvidence`/`EvidenceValue` to
  `@poshjosh/contracts` and H5 deleted the platform-assessor / review-scheduler /
  manual-review machinery, its only non-test consumer was the domain barrel. The
  single test cross-reference (`tick-gates.test.ts` importing `RegimeResult` from
  `@herobids/domain`) is re-pointed to `@poshjosh/contracts`. Confirmed by a
  symbol-level grep (zero non-test consumers) and a clean-env full suite (6484
  tests / 325 files). Removed the `domain-market-assessment` entry from
  `scripts/parity-drift-manifest.json` and its id from `REQUIRED_ENTRY_IDS` /
  `REQUIRED_ENTRY_AUTHORITIES` in `scripts/check-parity-drift.mjs`; retargeted
  the drift test. Part of the parity-drift-check elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

## v0.6.11 - 2026-10-12

### Changed

- **Preset assessment moves to Traderton — data-only and free (H1–H6).**
  Herobids no longer executes or bills the preset assessment. The
  `assess_strategy_preset` / `change_strategy_preset` tools are now Traderton
  tools reached over the external-backend path; herobids's local tool executors,
  broker routes, message types, and the platform-assessor / review-scheduler /
  manual-review machinery are deleted. The creator's preset policy
  (`changesAllowed`, `allowedPresets`, `styleTier`, optional intervals) is pushed
  to the trading profile on every write. The review screen now shows the
  data-only per-preset flags plus the agent's own decision and reason (read from
  Traderton's `list_agent_strategy_changes`), and "no change made" is a valid
  outcome. The `assessment.request` billing meter and the `platformAssessor`
  operator config block are removed. See
  `docs/features/2026/10/04/002-preset-assessment-on-traderton/001-plan.md`.

### Added

- **Wave E herobids halves — agent-actor lifecycle + scanner wake delivery (E1-H, E3-H).**
  Restores the actor callbacks that were stubbed when trading moved to Traderton.
  herobids now sends the creator's scan configuration (`scanMode` +
  `creatorStrategy`, never a resolved `active_strategy`) with every trading-profile
  write (`profile-scan-config.ts`, wired through all 10 profile-write sites), and
  drives Traderton's consumer-only `start_agent_actor` / `stop_agent_actor` from
  session lifecycle (`agent-actor-lifecycle.ts` in the worker + a post-commit hook
  on the API saga). A new `ActorEventRelay` polls Traderton's
  `consumer_notifications` outbox over the `scan_consumer_notifications` tool and
  republishes the existing herobids message types (scan completions, wakes, journal
  events, bot/agent status) onto the agent's outbound stream, with a Redis-persisted
  cursor, settle-lag and stale-wake guards. Also fixes the wake-buffer parse so a
  published scanner wake is read from `envelope.payload` (not the flat top level).
  See `docs/features/2026/09/18/001-trading-extraction-completion/plans/E1H-E3H-agent-wake-and-lifecycle-restore.md`.

## v0.6.10 - 2026-10-10

### Changed

- **Herobids consumes `@poshjosh/contracts` for the shared wire-DTO shapes.**
  The watch (`WatchEntry`/`WatchEntrySchema`/`WatchPurposeEnum`), scan-state
  (`CandleFetchStatus`/`SymbolFetchOutcome`/`PositionIndicatorUpdate`), wake
  envelope (`ScannerWakeContextSchema`/`WakePrioritySchema`/`AgentWakePayloadBaseSchema`),
  regime & volatility (`RegimeResult`/`VolatilityEvidence`/`EvidenceValue`), and
  risk-overrides (`AgentRiskOverridesSchema`) shapes now come from the published
  `@poshjosh/contracts@0.1.0` package instead of herobids-local mirrored copies.
  `apps/worker/src/watch-types.ts`, `apps/worker/src/scan-types.ts`, and
  `packages/domain/src/agent-risk-contract.ts` are deleted; the wake envelope is
  re-composed in `trading-protocol.ts` from the package's scanner variant plus the
  four herobids-owned wake contexts. Part of the parity-drift-check elimination
  effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/plans/C3-herobids-consumes-contracts.md`.

### Removed

- **`packages/domain/src/agent-risk-contract.ts`.** The resolution math
  (`resolveAgentRiskContract`/`resolveAgentRiskProfile`/`validateRiskOverride`) and
  the `riskContractOps` field in `tool-contract.ts` had no production consumers
  (B3.2 retired the only display helper; the risk-limits tools are boundary
  fail-closed). The `domain-agent-risk-contract` parity entry is dropped.

## v0.6.9 - 2026-10-10

### Changed

- **Blueprint instantiation and the risk-defaults endpoint now source operator risk
  defaults from the Traderton boundary.** `blueprint-risk-resolver.ts`
  `resolveEffectiveRisk` reads `loadOperatorRiskDefaults` (the cached
  `get_operator_defaults` boundary read) instead of a local
  `agentRiskDefaults` param; `GET /agents/risk-defaults` falls back to the schema
  defaults rather than a local YAML block. The six dead `agentRiskDefaults`
  pass-through params were removed (`agent-create-normalization.ts`,
  `agent-interactivity.ts`, `agent-go-live-service.ts`,
  `telegram-command-handlers.ts`, `chat.ts`, and the `agent.ts` interface field).

- **Moved the two worker decision-handler hardening thresholds out of `agentRiskDefaults`.**
  `agentDecisionNoContextThreshold` and `agentDecisionSwapInstrumentFormatThreshold`
  are herobids-local worker knobs (they tune how `AgentDecisionHandler` hardens
  retryable → false after consecutive `no_context` / `swap.instrument_format`
  failures), not traderton risk defaults. They now live in a new top-level
  `agentDecisionHandler:` config block (`noContextThreshold` /
  `swapInstrumentFormatThreshold`) read by `apps/worker/src/index.ts`. The two
  fields are removed from `AgentRiskDefaultsSchema` in both repos so the
  `agent-risk-defaults` parity entry stays byte-identical (15 fields). Part of the
  parity-drift-check elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/plans/B4-agent-risk-defaults-boundary-cache.md`.

### Removed

- **The herobids `agentRiskDefaults` YAML block.** Operator risk defaults are
  traderton-owned (ADR 011 / C2.1) and read over the boundary via
  `get_operator_defaults`; the local `config/default.yaml` block, the
  `agentRiskDefaults` key in `AppConfigSchema`, and the `agent-risk-defaults`
  manifest entry (and its required-authority pin) are removed.
  `AgentRiskDefaultsSchema` is kept only as the boundary-response validator /
  schema-default fallback. See
  `docs/features/2026/10/10/001-eliminate-parity-check/plans/B4-agent-risk-defaults-boundary-cache.md`.

- **`riskContract` display field removed from agent responses.** The

- **`riskContract` display field removed from agent responses.** The
  `resolveAgentRiskContractForResponse` helper (and its 4 call sites in
  `routes/agents.ts`) always passed an empty profile, so the field showed operator
  defaults regardless of the agent's real configuration. It was display-only (no
  enforcement, no `apps/web` consumer). The helper and the `riskContract` field are
  deleted; the `domain-agent-risk-contract` manifest entry stays until C3.6 (the
  mirrored `agent-risk-contract.ts` is untouched, I5). See
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/agent-risk-contract-retirement.md`.

## v0.6.8 - 2026-10-10

### Removed

- **Actor-health routes and publisher removed.** `apps/api/src/routes/actor-health.ts`
  (+ test + registration), `apps/worker/src/actor-health-publisher.ts` (+ test), and
  `packages/domain/src/trading/actor-health.ts` (+ test) deleted and unexported. The
  actor-health Redis key cleanup in `agent-ephemeral-redis-cleanup.ts` and the comment in
  `infra/server-health.ts` updated. Removed the `domain-trading-actor-health` manifest
  entry and its required id. (Human confirmed 2026-10-10: nothing outside herobids and
  traderton calls the health routes.)

- **Agent-path capability check moved behind the boundary; `execution-capability` deleted.**
  The local `validateExecutionCapability` pre-check in `PATCH /agents/:id`
  (`routes/agents.ts`) is removed — traderton's `set_agent_trading_profile` now enforces
  paper+swap for the agent path (`execution_capability.paper_swap_not_supported`).
  `packages/domain/src/trading/execution-capability.ts` (and its test) deleted;
  `venueTypeFromProvider` relocated to `config/schema.ts` (venue-type stamping, still
  used by `agent-create-normalization.ts`, `routes/agents.ts`, `routes/bots.ts`). Removed
  the `domain-trading-execution-capability` manifest entry and its required id. See
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B1.2-agent-path-capability-check.md`.

- **Local capability and mode-rank pre-checks dropped; `mode-rank` deleted.**
  The `validateExecutionCapability` pre-check in `PATCH /bots/:id/config`
  (`routes/bots.ts`) and the dead agent-start block in `routes/capabilities/trading.ts`
  are removed — the boundary's `adjust_bot_config` re-validates the merged config
  (`BotConfigSchema` rejects paper+swap) and enforces mode-escalation. The
  `checkModeEscalation` pre-check in the `adjust_bot_config` tool (`tools/bots.ts`) is
  removed for the same reason. `packages/domain/src/trading/mode-rank.ts` (and its test)
  deleted and unexported. Removed the `domain-trading-mode-rank` manifest entry and its
  required id. The agent-path capability check (`routes/agents.ts:1276`) is **not**
  touched — it has no traderton equivalent and is tracked in B1.2. See
  `docs/features/2026/10/10/001-eliminate-parity-check/plans/B1-herobids-drops-local-capability-prechecks.md`.

- **Dead `models/decision` module deleted; `ActorType` retargeted.** The `Decision`
  interface and `ActorType` union had zero non-test references in herobids (the only
  `Decision` importer was the already-deleted `ports/strategy.ts`). `approval-service.ts`
  now casts the boundary subject's actor type to `ExternalBackendActorType` (the exact
  type of `ExternalBackendSubject.actor.type`) instead of the deleted `ActorType`.
  `models/index.ts` pruned. Removed the `domain-models-decision` manifest entry and its
  required id. Part of the parity-drift-check elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

- **Dead `economic-calendar` port deleted; local 7-field view type added.** The
  `EconomicEvent` / `EconomicCalendarProvider` port had no herobids importer (the
  boundary payload is read tolerantly). A local `EconomicEventView` type (the 7 fields
  the renderer reads: `time`, `currency`, `event`, `impact`, `forecast`, `previous`,
  `sources`) now lives next to the renderer in `runtime-composition.ts`;
  `venue-intelligence.ts` (`parseEconomicCalendarBoundaryPayload`) and the `macroEvents`
  field use it. `ports/index.ts` pruned. Removed the `domain-ports-economic-calendar`
  manifest entry and its required id. Behavior unchanged.

- **Dead `values/ids` module deleted.** The branded id types (`OrderId`, `BotId`,
  `VenueAccountId`, `InstrumentId`, `DecisionId`, `FillId`, `AgentId`, `SkillId`) had
  zero consumers in herobids after `ports/venue`, `values/instrument` and
  `models/decision` were deleted. `values/index.ts` pruned. Removed the
  `domain-values-ids` manifest entry and its required id.

- **Dead `venue-capability` module and its orphaned fixture deleted.**
  `packages/domain/src/trading/venue-capability.ts` (`VenueCapabilities`,
  `TimeInForce`, the `validate*` helpers) and `tests/fixtures/venue-capabilities.ts`
  (`FULL_CAPABILITIES`) had zero non-test references in herobids (the engine and
  venue adapters that used them moved to traderton). The export was removed from
  `packages/domain/src/index.ts`. Removed the `domain-trading-venue-capability`
  manifest entry and its required id (21 -> 20). Part of the parity-drift-check
  elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

- **Seven dead domain ports deleted; `candle-fetcher` narrowed to `PriceCandle`.**
  `ports/{mark-source,sentiment,strategy,subscription,swap-venue,token-safety,venue}.ts`
  had zero non-test references in herobids (the `packages/venues/` adapters that
  implemented them moved to traderton). `ports/index.ts` pruned. `ports/candle-fetcher.ts`
  now keeps only `PriceCandle` (the `CandleFetcher` interface is removed); the
  `domain-ports-candle-fetcher` manifest entry is narrowed on both sides to the
  `PriceCandle` region so traderton's full file still matches. Removed the seven
  matching manifest entries (`domain-ports-mark-source`, `-sentiment`, `-strategy`,
  `-subscription`, `-swap-venue`, `-token-safety`, `-venue`) and their required ids
  (28 -> 21). Part of the parity-drift-check elimination effort; see
  `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

## v0.6.7 - 2026-10-10

### Fixed

- Stripe payments

### Removed

- **Dead `values/instrument` and `pagination` modules deleted from `packages/domain`.** `Instrument` and `PaginatedResponse` had zero non-test references in herobids; a trial deletion passed the domain build, lint, per-app `tsc`, web typecheck and the full unit suite. Pruned `values/index.ts` and `packages/domain/src/index.ts`, and removed the test that only asserted the `PaginatedResponse` shape. Removed the matching manifest entries `domain-values-instrument`, `domain-pagination` and `domain-values-index` (the barrel changed) and their required ids (31 -> 28). Traderton's copies are removed later (A9). Part of the parity-drift-check elimination effort; see `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.
- **Four parity-drift manifest entries retired (35 -> 31).** Removed `tick-gates-session-hours`, `domain-cost-profile`, `domain-result` and `domain-values-money` (and their ids from `REQUIRED_ENTRY_IDS` / `REQUIRED_ENTRY_AUTHORITIES`) from `scripts/parity-drift-manifest.json` / `scripts/check-parity-drift.mjs`. No source file changed: herobids keeps its own `tick-gates.ts`, `cost-profile.ts`, `result.ts` and `values/money.ts`, and traderton's copies are dead or independent (generic code, no wire exposure). Part of the parity-drift-check elimination effort; see `docs/features/2026/10/10/001-eliminate-parity-check/decisions/B-parity-ownership.md`.

## v0.6.6 - 2026-10-09

### Fixed
- **Autoscale smoke test passes against control planes not yet on v0.6.5.** Step 7 read the workspace only from the new per-env Terraform data dir. `release.sh` runs it before deploying, so a server still on the old layout reported `default` and blocked the release. It now uses `.terraform-envs/<env>` when present, and otherwise falls back to the shared `.terraform/` with a warning. See `docs/bug-reports/2026/10/08/006-provision-destroy-autoscaler-share-terraform-data-dir.md`.

## v0.6.5 - 2026-10-09

### Fixed
- **Staging deploys no longer abort at "Converge control plane" after a production run.** `terraform_output` re-inited the shared `infra/hetzner/.terraform/` with the env's state key (bug 2026-10-08/001). `init` then rejected the workspace selection left over from the other env with `Currently selected workspace "production" does not exist`. It now uses a per-env data dir, `infra/hetzner/.terraform-envs/<env>/` (gitignored), ignores an inherited `TF_WORKSPACE`, and leaves the shared `.terraform/` used by manual sessions alone. `setup-control-plane.sh` now shows the full Terraform error. See `docs/bug-reports/2026/10/08/005-terraform-output-init-aborts-on-stale-shared-workspace-selection.md`.
- **`provision.sh`, `destroy.sh` and the control-plane autoscaler now use per-env Terraform data dirs too.**
  - `provision.sh` selected or created the workspace *before* init. It acted on whichever env's key was last init'ed, so it could create cross-keyed workspaces such as `env:/staging/herobids/production/...`. It now runs init → select-or-create.
  - `destroy.sh` aborted at init after a run for the other env.
  - Both ignore inherited `TF_WORKSPACE`/`TF_CLI_ARGS*`, and no longer keep the var-file in a variable named `TF_CLI_ARGS`, which Terraform itself reads.
  - `scale-common.sh` (and the cloud-init boot init) use `${TERRAFORM_DIR}/.terraform-envs/<env>`. `autoscale-smoke-test.sh` checks that dir.
  - Operator docs now use `TF_DATA_DIR=.terraform-envs/<env>` for manual `terraform` commands. New `test-provision-destroy.sh`.
  - See `docs/bug-reports/2026/10/08/006-provision-destroy-autoscaler-share-terraform-data-dir.md`.

## v0.6.4 - 2026-10-08

### Added

- stripe integration

## v0.6.3 - 2026-10-08

## v0.6.2 - 2026-10-07

### Fixed
- **Production worker can reach Nomad again.** `.env.production` pointed `NOMAD_ADDR`/`SHARED_REDIS_HOST`/`SHARED_POSTGRES_HOST` at `10.1.0.2`, but production uses the default `10.0.0.0/16` network with the control plane at `10.0.0.2`, so the worker's Nomad calls timed out (`runtime.reconcile_failed` every tick). Corrected the env values, made `network_ip_range`/`subnet_ip_range` explicit in `production.tfvars`, and added a `deploy.sh` guard that refuses to upload an env file whose Nomad/Redis/Postgres host disagrees with `terraform output -raw control_plane_private_ip`. See `docs/bug-reports/2026/10/07/001-production-env-points-at-wrong-control-plane-private-ip.md`.

### Changed
- **Nomad agent nodes drop their public IPv6 (WP1 of private-agent-nodes).** Agent-node egress is IPv4-only (ghcr.io has no AAAA, Docker's default bridge is IPv4-only), so public IPv6 was pure cost against the shared Hetzner project's Primary IP limit (was 10/10, blocking new servers). `hcloud_server.agent` now sets `public_net { ipv4_enabled = true, ipv6_enabled = false }`, freeing one Primary IP per agent (10 → 8). Later work packages make agents fully private behind control-plane NAT. See `docs/features/2026/10/07/001-private-agent-nodes/001-plan.md`.

### Docs
- Consolidated `infra/hetzner` runbooks into one env-agnostic set with a docs index; fixed `_ssh_opts.sh` to resolve the per-environment deploy key correctly. Filed two production provisioning follow-up bugs (`docs/bug-reports/2026/10/07/002`, `003`).

## v0.6.1 - 2026-10-07

## v0.6.0 - 2026-10-06

### Changed
- **Trading-centric wording removed from public docs/help/legal pages.** Per `docs/product/trading-wording-audit.md`: rewords `trade/trading` → `act/activity/decision/proposal/action` across about-us, agent-style, billing-limits, how-agent-costs-are-kept-low, docs/agents/index, what-are-ai-agents, messaging docs, FAQs, and get-started (`en` + `ar`/`hi` mirrors). "Trade Authorization" is now "Authorization" throughout. Removes the public-facing Agent Presets table and its get-started mirror — the preset-picker UI it described no longer exists (replaced by the guided-setup chat), though the underlying `skillPresetId` field is still live internally; see the plan's notes for the correction to the audit's own "no longer used" rationale. Removes trading-specific legal clauses (trading data categories, venue disclosures, regulatory retention, trading decisions/risk, no-advice/no-guarantees, Test/Live execution-mode definitions, trading-losses liability) from `legal/privacy-policy.md` and `legal/user-agreement.md`, replacing them with a pointer to Traderton's own published legal pages, which now carry the equivalent (or better) disclosure. Reworded the one affected UI string (`connections.cascadeDeleteBlocked`: "trading account" → "linked account"). See `docs/features/pending/trading-wording-cleanup/001-plan.md`.
- **`watch_token` description wording matches Traderton's protective-watch auto-link fix.** The description now explains when a protective watch auto-links (one open position on the venue named by `chain`, same symbol, the side implied by `stop_loss`/`take_profit` + condition) and to otherwise pass `coverage.targetPosition` from `list_positions`. `targetPosition.instrumentId` now says to omit it unless `list_positions` shows a non-null value. Description-only: the schema shape and forwarding are unchanged. See traderton `docs/bug-reports/2026/10/06/001-protective-watch-cannot-link-decision-intake-positions.md`.

## v0.5.2 - 2026-10-05
### Fixed
- **Backend tool discovery (MCP `tools/list`) now retries instead of leaving an agent without trading tools for its whole session.** A single transient failure during `discoverExternalBackendTools` at agent start used to permanently hide every backend-approved skill's tools (e.g. `traderton/skills/crypto-trading`) unless the LLM happened to call `add_skills` again. `discoverViaMcp` now retries the discovery call with exponential backoff (new `discoverWithRetry`, operator config `externalBackends.<id>.endpoint.discoveryRetry.{maxAttempts,baseDelayMs,maxDelayMs}`, default 3 attempts/250ms/2s), and a new tick-start check (`BackendDiscoveryRetryTracker`, operator config `agentRuntime.backendDiscoveryRetry.{baseIntervalMs,maxIntervalMs}`, default 30s/10min) re-runs discovery once a later tick's backoff window elapses if the last attempt left any approved skill `backend_unreachable`, so a backend that recovers mid-session is picked up automatically. Both paths are advisory only — never throw, never shut the agent down. See `docs/features/2026/10/05/001-backend-tool-discovery-retry/001-plan.md`.
- **Cross-stack overlay no longer sets `BOUNDARY_MCP_ENABLED`.** Traderton now always mounts its MCP route, so `docker/traderton-xstack.override.yml` dropped the flag and its "DEV/TEST ONLY" comment. Staging agents get their trading tools once Traderton is redeployed. See `docs/bug-reports/2026/10/05/005-staging-traderton-mcp-route-off-hides-trading-tools.md`.
- **Backend-approved skill tools (e.g. `traderton/skills/crypto-trading`) are no longer hidden from tick 1 onward.** Startup MCP discovery assigned the discovered tools onto the same runtime descriptor, but the tool-visibility controller only re-baselined when the descriptor object changed, so every tick's `applyToolVisibility()` reset the skill to its empty DB baseline and calls like `get_account_summary` were rejected with "not available in the current skill set". The controller now also re-baselines when `resolvedSkills` is replaced, and `main()` re-baselines right after discovery. When MCP `tools/list` discovery fails, the reason is now logged (`Backend tool visibility: MCP tools/list discovery failed`, with `backendId`, `baseUrl`, `mcpPath`, `reason`) instead of being discarded. Staging also needs Traderton's MCP route mounted for discovery to succeed (open, see 005). See `docs/bug-reports/2026/10/05/004-backend-skill-tools-wiped-by-stale-visibility-baseline.md`.
- **The per-tick portfolio summary now reflects the agent's own account reads.** Exposure, realized P&L and available capital previously always rendered "unavailable" because nothing published the `instance.tool.result` messages that fill them. The agent runtime now folds its own successful `get_account_summary`, `list_positions` and `get_analytics` results into that block. See `docs/bug-reports/2026/10/05/006-portfolio-context-block-never-populated.md`.
- **`get_account_summary` and `get_risk_limits` return `precondition.not_ready` when no venue account is selected**, the same as `adjust_risk_limits`, instead of sending an empty payload that Traderton rejected with `validation.invalid_payload`. See `docs/bug-reports/2026/10/05/007-empty-read-payload-rejected-instead-of-not-ready.md`.

## v0.5.1 - 2026-10-05

### Changed
- **Maxed scout/judge turn-budget defaults, raised the judge turn ceiling, and aligned every config tier.** All three agent styles now default to `scoutMaxTurns` 499 and `judgeMaxTurns` 9,999 in `AGENT_STYLE_RUNTIME_DEFAULTS` (and the frontend `STYLE_CONFIG` mirror). The `RUNTIME_POLICY_CEILINGS.judgeMaxTurns` ceiling is raised from 1,000 to 10,000 (so the 9,999 default sits just under it); the `scoutMaxTurns` ceiling stays 500. Turn caps are runaway-loop protection rather than behavioural tuning, so near-ceiling defaults let agents complete work without an artificial early cutoff; the only downside is spend, which the daily budget already governs. Turn budgets are now intentionally uniform across styles — only token/history/reasoning budgets remain graduated. The separate operator-config home for these caps (`agentRuntime.llm.scout.maxTurns` / `judge.maxTurns` in `config/default.yaml` and the Zod defaults in `schema.ts`) was aligned to the same values (499 / 9,999) so every tier agrees; this is a deliberate stopgap because the agent runtime currently overwrites the operator value with the per-agent value, inverting the intended precedence. The proper precedence-ladder fix (operator config beats hardcoded defaults; user overrides beat operator config; all bounded by the ceiling) is specified in `docs/features/pending/000-runtime-turn-budget-precedence/001-plan.md`. Platform docs surfaced to agents, `docs/tech/agents/runtime-policy-and-reasoning.md`, and `docs/best-practices/configuration.md` updated to match.

### Fixed
- **Paused agents no longer tick, wake or call the LLM, and a worker restart no longer un-pauses them.** Previously pause only made `submit_decision` reject; scheduled ticks, market/watch wakes and user-message replies carried on, and the heartbeat recovery path wrote `status: 'active'` over `paused` on every worker restart or first boot. The agent runtime now reads its own `agents.status` at tick start. While paused it runs a lightweight paused tick: it enforces wall-clock expiry, keeps consuming the outbound stream into a bounded held queue (user messages and config updates are always kept, stale `agent.wake` envelopes are dropped), and emits `tick_skipped` with `gate: 'paused'`. Wakes are ACKed and suppressed, and nothing touches `tickCount`, backoff or the circuit breaker. On resume the held messages are processed in order and the first tick runs a full evaluation. Heartbeats, bots and the runtime session are unaffected. The session manager uses a new atomic `AgentRepository.activateAgentUnlessPaused` and reports the actual resulting status. New operator config `agentRuntime.pause.statusPollMs` (30000; bounds resume latency) and `agentRuntime.pause.maxHeldMessages` (500). Pure logic lives in `apps/worker/src/runtime-pause.ts`. Agent-facing platform docs and the wake-signal/runtime-boundary tech docs were updated. New E2E check `scripts/shell/tests/agent-pause-test.sh` (Tier 4 of `run-extra-tests.sh`; restarts the worker, opt out with `PAUSE_TEST_RESTART_WORKER=0`). See `docs/bug-reports/2026/10/05/001-paused-agent-keeps-ticking.md`.

## v0.5.0 - 2026-10-05

### Added
- **External-backend invocation metrics (Phase 1, minimal + evolvable).** Every external-backend boundary call now emits one metrics sample (tool, outcome, failure code/retryable, `durationMs`, request/correlation ids) through a `MetricsSink` port instrumented at the single `ExternalBackendClient.invoke` chokepoint. The domain default is a no-op sink; a logger-backed sink (`createLoggerMetricsSink`, no pino import in domain) writes one `external_backend.invocation` structured line per call, wired at every worker/api/agent composition site. Sink errors are swallowed so metrics can never alter a trading result. Adds operator-configurable budgets `externalBackendObservability.latencyTargets.{p50Ms,p95Ms,p99Ms}` (200/500/2000) consumed only by load/perf harnesses, not the live path. Phase 1 delivers end-to-end latency, throughput, and error-rate-by-code; boundary overhead is a reserved Phase 2 slot (`backendDurationMs`). No new dependency, no boundary-contract change. See `docs/tech/architecture/observability.md` and `docs/features/2026/10/04/001-external-backend-metrics-minimal-start.md`.

### Changed
- **Trading capability ledger redesign.** The trading capability page (`/agents/:id/capabilities/trading`) replaces the flat six-attribute "Trading details" grid + three stacked card-lists with a plain-language P&L summary (Total / From closed trades / From open trades / Winning trades tiles) and a ledger-style Trades table (one row per position, newest first, signed `+`/`-` P&L coloured green/red). Decisions (with plan-status badges) and Fills collapse into disclosures; account settings move behind a Details disclosure. The generic capability-presentation contract gains optional tabular feeds (`columns`/`cells`), `prominence`, and server-side i18n keys (`labelKey`/`valueKey`), so the web still renders values verbatim and maps only emphasis/prominence (ADR 014). Open-position unrealized P&L is sourced from traderton via opt-in `get_agent_positions` marks. Orphaned `formatPnl`/`pnlColor` and the web `decimal.js` dependency are retired. New `capability.trading.*` i18n keys in en/ar/hi. See `docs/features/2026/10/03/003-trading-capability-ledger-redesign.md`.
- **Agent capabilities UI overhaul.** The agent detail capabilities section now shows a "No capabilities yet" empty state with inline skill + connection setup (reusing `SkillPicker` and a new extracted `AgentConnectionField`), rendered in both the empty and populated states; the display is family-generic and gains an `email` label. The per-family capability page replaces the three technical cards (Readiness / Why this state / Next steps) with a single plain-language Status card driven by a pure `toReadinessView` helper, with the technical diagnostics behind a Details disclosure; Available connections is unchanged. `agentsApi.capabilityReadiness` gained function overloads to drop redundant casts. No backend changes. See `docs/features/2026/10/03/002-agent-capabilities-ui-overhaul.md`.
- **Phase 3 — External Backend, generic + transport-pluggable (Steps 11–13).** herobids reaches external-backend tools only through a generic, trust-gated path whose invocation transport is pluggable: renamed the `traderton` client module to `external-backend` with an internal transport seam (`RestTransport` default, `McpTransport` added — D14/ADR 016); an operator `externalBackends[]` registry replaces the single `boundary` block; a dev-signed verified descriptor (ed25519/JCS, pinning, expiry, revocation) is the sole authority for a backend's tool schemas (D16/DT4); the hard-coded trading branches are replaced by a generic descriptor-driven visibility rule (a second backend is exposable with config + a signed descriptor and zero platform code change for visibility). Write-path idempotency fixed first (D18). traderton gained an off-by-default MCP route over its existing dispatcher; three crypto `SKILL.md` published to traderton-skills. Locally verified across both transports; the write path is NOT proven against the live boundary and this does not establish cutover readiness. Branches unpushed (D20). See `docs/features/2026/10/03/001-phase3-completion-note.md`.

- **Phase 2 — product/legal boundary (Steps 6–8).** herobids now presents as a generic agent host. Genericized the agent capability UI (families derived from skills; generic Capabilities tab; no agent "type" selector); `GET /capabilities` derives families from `SYSTEM_SKILLS`; capability-neutral 503 copy and default guided-setup goal. Moved the trading venue/wallet/crypto reference docs to the Traderton repo and split the glossary to keep only generic platform terms (web registry/sitemap, two in-app links, an orphaned i18n key, and the agent docs-search index updated accordingly). Retired the onboarding "AI crypto trader" preset button so agent creation is capability-neutral (identity derives from skills); trading is discovered via skill discovery. The billable "strategy assessment" meter stays (billing for external actions is acceptable); public SEO/OG positioning is unchanged for now, with a full frontend crypto/trading text inventory produced for a later relabel pass (`docs/features/2026/10/02/002-frontend-trading-text-inventory.md`). The minimal Traderton site and its publish are tracked in the traderton repo. See `docs/features/2026/10/01/006-phase2-completion-note.md`.

### Fixed

- docs/bug-reports/2026/09/26/001-worker-cannot-reach-nomad-ufw-docker-bridge.md
- docs/bug-reports/2026/09/26/002-agent-image-not-distributed-to-nomad-client-node.md

### Changed

- Recorded the read-only staging recovery diagnosis; restoration is blocked pending an operator decision on re-provisioning.

## v0.4.0 - 2026-09-24

### Added

- **Profile-backed capability presentation (C3b).** New `GET /agents/:id/capabilities/:family/presentation` endpoint returns a typed, connection-scoped `CapabilityPresentation` (`connection`, `attributes`, `feeds`) sourced from the Traderton boundary (`get_account_summary`, positions, decisions, fills) with emphasis computed server-side (P&L sign → positive/negative; `capitalAvailable:false` → warning). No usable binding returns an explicit `connection: null` with empty attributes/feeds, never guessed data. The web capability panel now renders solely via the generic `CapabilityAttributes`/`CapabilityFeeds` components, with all trading-semantic logic (P&L sign, win-rate, strategy, exec/authz formatting) removed from the generic surface. Dead `AgentTradesTable` and orphaned `formatAuthorizationMode` deleted; `formatPnl`/`pnlColor` retained for the standalone Exposure telemetry dashboard only (see ADR 014).

### Removed

- **Dormant/remnant deletion sweep (A5).** Deleted the six import-free engine-era worker modules (`validate-trade-instrument`, `swap-instrument-id`, `resolve-swap-assets`, `swap-startup-validation`, `candle-fetch-breaker`, `candle-fetch-retry`) + their tests; removed the dead in-process `riskContractOps.adjustOverrides` write path (read path kept), the never-read `ctx.executionConfig` affordance, the 12 worker venue-URL env overrides (`HYPERLIQUID_*`, `BYBIT_*`, `ONEINCH_*`, `JUPITER_API_URL`) + `SOLANA_RPC_URL`/`BASE_RPC_URL`, the dead `execution:` config keys (kept `defaultSlippageBps`), the `GET /agents/:id/trades` and `GET /trading/fills` routes, and the deprecated `scout-gating.hasUncoveredTrackedPosition`; renamed `BotRepository` → `ConnectionOwnershipRepository` (its sole survivor is the `connections` ownership check). Kept: `venue-instrument-cache.ts` (its only consumer is itself dormant), exports + bot-health routes.

- **Risk-contract math retired herobids-side (C2.2).** Deleted `agent-risk-limits.ts`, `agent-risk-limits-contracts.ts`, and their parity/unit tests after C1 removed the last runtime consumer; Traderton keeps the live copies as the sole risk-math authority.

### Changed

- **Operator risk defaults single-sourced to Traderton (C2.1).** `GET /agents/risk-defaults` (web auto-fill) now reads a cached Traderton boundary read (`get_operator_defaults`) with the local `agentRiskDefaults` config kept only as a display fallback. API create/update/interactivity/go-live no longer enforce risk ceilings locally — out-of-ceiling risk posture is rejected by `set_agent_trading_profile` and surfaced as a typed 400.

### Added

- **Parity-drift gate for deliberate mirrors (C2.3).** Added an assertion-only versioned mirror manifest + checker (both repos) comparing `agentRiskDefaults`, strategy presets, watch/scan/gate type layers, and mirrored domain modules byte-for-byte after declared normalization; wired into both repos' protected slow-test CI with immutable pinned sibling SHAs. Traderton is the canonical authority for `agentRiskDefaults` and risk-contract math.

### Added

- **Capability-scoped account tools (C4).** `get_risk_limits` and `get_account_summary` are no longer advertised by the base skill; they are restricted to trading and risk-monitoring skills. Custom skills must explicitly declare the trading capability to use either tool, and malformed legacy revisions fail closed.

- **Generic capability presentation (C3a).** Agent list, summary, and detail surfaces now show lifecycle and capability readiness only. Trading attributes, feeds, funding guidance, and approval context render inside the trading capability view through reusable capability attribute/feed components; unavailable connections show no adapter-backed trading data.

- **Boundary risk/account reads restored (A3, Option X).** Traderton now constructs `riskContractOps` in the boundary context factory behind a single `RiskSource` seam (payload-sourced for now; one-adapter swap when the B1 profile store lands), restoring `get_risk_limits` and `get_account_summary` over the boundary. The herobids platform attaches the risk spec to these read calls post-LLM from the `agents` row (reusing the `buildSubmitDecisionPayload` stamping); the spec fields are hidden from LLM-facing tool schemas. `adjust_risk_limits` fails closed with a typed `precondition.not_ready` until B1 gives the write a durable home.

### Changed

- **C1 migration staging.** C1 ships additive reconciliation-outbox migration `0071` only. Retired `agents` columns remain physically inert after the application cut-over and are not a source of truth; their destructive removal is deferred to a separately staged cleanup after old application instances are gone.

- **Trading-profile reconciliation consolidated (C1a).** Agent create, update, interactivity, chat, instantiation, go-live, delete, and connection grant/revoke workflows now share pure profile-snapshot, selected-binding, and compensation planning. Selection mirrors the runtime default-ready then first-ready rule; no Traderton profile writer or store is enabled until C1.

- **Fallback posture completed boundary-first (A6).** Deleted the `list_watches` local-Redis fallback (boundary-only, fail-closed; tick gate degrades to empty digest during boundary outages); re-pointed `resolve_watch` from the legacy Redis hash to the boundary watch list (resolve_bot pattern); deleted the in-process `get_risk_limits` fallback (fail-closed now that the boundary serves the reads). `resolve_task` stays platform-local (non-trading) and exit-price reconstruction is unchanged (B4-decision-dependent).

### Fixed

- **Functional test harness: wired the stub boundary client + migrated seed-based trading tests.** `buildApp()` now passes the stub Traderton client into the `agentRoutes`, `capabilityRoutes`, and `agentInteractivityRoutes` registrations (matching production arg positions), and the stub's agent-scoped `get_agent_fills`/`get_agent_positions` reads are seedable via new `ctx.seedAgentFills`/`ctx.seedAgentPositions` helpers. The 10 previously-failing functional tests (positions, `/trades`, agent-delete) migrated from seeding dropped local tables (`fills`, `positions`, `bots`, `venue_accounts`) to seeding the boundary mock. Functional tier: 191 passed / 0 failed.

### Changed

- **Shell test entrypoints always bring up the Traderton boundary.** `run-all-tests.sh` (Steps 5/6 + E2E) and `run-extra-tests.sh` (Tiers 3-5) now stand up the Traderton boundary stack unconditionally before starting herobids api/worker, wire api/worker to it via `docker/xstack.override.yml`, and tear down what they started (created-vs-started honoured). The bring-up was factored into a shared library `scripts/shell/run/boundary.sh` (single source of truth, also used by `with-boundary.sh`). Entry-point docs updated: the 1inch/Jupiter launch validators are now in Traderton (Slice 2); only the deferred `validate-swap-venue.sh` remains here. No test-script assertions changed; the `RUN_UNSTABLE_LLM_LATENCY_TESTS` gate is untouched. Verified: tiers 1,2,4 green without creds through the always-on boundary.

- **Venue-launch validators migrated to Traderton.** The operator-run Jupiter and 1inch launch validators (shell wrappers + TS scripts under `scripts/`) now live in traderton and exercise the `@traderton/venues` adapters in-process; the originals are removed from herobids. `validate-swap-venue.sh` remains (deferred to the traderton backlog as a non-parity venue-reachability probe). No app or package code referenced the validators; typechecks unaffected.

- **Trading fully extracted behind the Traderton REST boundary (legal isolation).** All trading logic, state, reads, and writes are now owned by Traderton; herobids reaches trading exclusively over the boundary. Agent/owner trading reads (positions, fills, bots, analytics, decisions, decision-failures, journal, instruments, venue bindings), the blueprint→bot instantiate write, bot lifecycle, and the AlertDispatcher's trade-event alerting all route through boundary tools. The agent reasoning runtime stays in herobids and calls Traderton for all trading.

### Removed

- **Dropped the 16 core trading tables from the herobids database** (`bots`, `fills`, `positions`, `venue_accounts`, `user_credentials`, `journal_events`, `decisions`, `orders`, `execution_plans`, `decision_failures`, `llm_decision_artifacts`, `balance_snapshots`, `decision_contexts`, `instruments`, `token_safety_overrides`, `reconciliation_events`) via migration `0070_drop_trading_tables.sql`, plus their Drizzle schema + the now-orphaned trading repositories and `PgJournal`. `BotRepository` is retained only for its `connections`-scoped ownership check. Market-assessment tables (`market_assessment_*`) stay platform (agent preset-review runtime). No data migration (greenfield).

- Removed the dead public market-data WebSocket stream pool from the worker (`public-stream-routing.ts` + its test; the `PublicStreamPool` construction and shutdown calls in `index.ts`). The pool was constructed but never subscribed/consumed — a leftover of the trading-market-data extraction. No observable behavior changes. (Part of the trading-isolation cutover: the `@herobids/venues` `PublicStreamPool` value import no longer runs in the agent process.)

## v0.3.0 - 2026-09-07

### Changed

- Split a trading-owned tool contract out of `@herobids/domain`'s `tools.ts`. The trading-clean contract types plus a new `TradingToolContext` (trading fields only) and a trading-context `AgentTool` now live in `packages/domain/src/trading/tool-contract.ts`; `ToolContext` becomes a platform superset (`extends TradingToolContext`). Behaviour-preserving, types/annotations only — public API surface unchanged.
- Added a trading-owned `executionConfig` port to `TradingToolContext` so `get_account_summary` reads execution mode / position-sizing config from a trading-clean port instead of the platform `agentConfigOps`. The worker wires it from the existing config source; the account-summary output is unchanged. This lets the tool narrow to `TradingToolContext`.
- Agent prompt max length raised from 4000 to 8000 characters (create, update, and interactive-edit routes) to match the skill `instructions` limit and reduce confusing validation failures.

### Fixed

- Web `validation_error` messages now name the offending field (e.g. `prompt: String must contain at most 8000 character(s)`) by plumbing API `details` through `ApiError`, and no longer render a double dot.
- Cleared ~134 accumulated `apps/web` TypeScript errors (stale test fixtures and type drift) so the web package type-checks cleanly again — no runtime behavior changed.

## v0.2.0 - 2026-09-05

- Update production Creem product IDs to new live store

### Changed

- Agent container PID limits raised — `sandboxDefaults.maxProcesses` from 50 to 128, `free`/`starter` profiles from 50 to 128, `pro` from 100 to 200. The previous limit of 50 was too low for workflows using `agent-browser` (which spawns daemon processes) combined with the sandbox network namespace overhead.
- Sandbox environment for `execute_shell` and `execute_code` now passes `HOME=/home/agent`, `AGENT_BROWSER_CONFIG`, and `SANDBOX_ALLOWED_HOSTS` (when set) through to child processes. These are non-secret values required by the `agent-browser` CLI and `sandbox-exec.sh` to function correctly inside the sandbox.
- `execute_shell` and `execute_code` error messages now include up to 200 characters of stderr (e.g. `execute_shell failed with exit code 1: ✗ Element @e33 not found`) instead of the generic `execute_shell failed with exit code 1`. Gives the agent actionable diagnostic context and improves the audit trail.
- External skill search (`search_skills`) falls back to the self-hosted `@mastra/skills-api` when skills.sh is unavailable (429, timeout, network error). The fallback uses the `query` parameter on `/api/skills` (34k skills vs 600k) but is fully self-hosted with no third-party rate limits.

### Fixed

- Agent create/update dropped client-supplied `technical.filters` fields — connection enrichment replaced `filters` wholesale with `{ venue, venueType }`, discarding user-set `symbols`, `excludeSymbols`, `minVolume24hUsd`, etc. Now merges: the connection stays authoritative for `venue`/`venueType` while client-owned filter fields are preserved (POST and PATCH). Regression of the 2026-07-15 filters-population fix.
  - docs/bug-reports/2026/09/04/004-scanner-gated-agent-create-overwrites-technical-filters.md

- Agent telegram messaging
  - docs/bug-reports/2026/09/01/001-user-message-not-processed-until-next-scheduled-tick.md
  - docs/bug-reports/2026/09/02/001-telegram-reply-anchor-and-user-message-gate.md
  - docs/bug-reports/2026/09/02/002-stale-execute-tool-error-message-tests.md

- Sandbox network namespace cleanup — `sandbox-exec.sh` used `exec` to run the child command, which replaced the shell and prevented the EXIT trap from firing. Each invocation leaked a veth pair and namespace, all sharing the same `10.200.0.0/30` subnet. After a few sandbox invocations, the kernel routed return traffic to a stale veth, black-holing all sandbox networking (CDP timeouts, DNS failures). Replaced `exec` with a foreground run that preserves the exit code and lets the trap clean up.

- `agent-browser` socket directory owned by root — the agent container entrypoint created `/home/agent/.agent-browser/` as root, making it unwritable by the `agent` user (uid 1001). The CLI requires a writable socket directory and failed before reading any config. The entrypoint now `chown`s the directory to `agent:agent` after creation.

- `agent-browser` CDP config missing for root context — `execute_code` runs as root (`HOME=/root`) but the entrypoint only wrote the CDP config to `/home/agent/.agent-browser/config.json`. The CLI resolved `~/.agent-browser/config.json` to `/root/.agent-browser/config.json` (not found) and fell back to local Chromium launch, which failed. The entrypoint now writes the config to both `/home/agent/` and `/root/` paths.

### Added

- `NomadClient` — shared Nomad HTTP client extracted from `NomadRuntimeAdapter`. Encapsulates base URL, ACL token, and timeout. Includes `resolveService()` for Nomad native service discovery (`GET /v1/service/<name>`).
- `ServiceRegistry` abstraction — resolves infrastructure service URLs at runtime. Three implementations: `StaticServiceRegistry` (Docker Compose), `NomadServiceRegistry` (Nomad service catalog with 60s TTL cache), `CompositeServiceRegistry` (static first, Nomad fallback). Factory `buildServiceRegistry()` selects the right impl by runtime backend.
- `ServicesConfigSchema` — declarative service URL map in operator config (`config/default.yaml → services`). Adding a new pool service means adding a key here and a Nomad job — no new resolution code needed.
- Nomad infrastructure job submission in `push.sh` — after Docker Compose services start, `push.sh` iterates `infra/nomad/*.nomad.hcl` and submits them via `nomad job run` when Nomad is running. Idempotent, skipped silently on Docker-only deploys.
- `NODE_ENV` forwarded to agent containers — `buildAgentEnv()` now passes the worker's `NODE_ENV` so agent containers in dev get pretty logs and debug-level output.

### Changed

- `add_skills` auto-resolves `system/programming` when an external skill declares `Bash(...)` in its `allowed-tools` frontmatter — agents no longer need the user to manually add the programming skill to run CLI-based skill instructions (e.g. `agent-browser` commands from the Google Flights skill).
- `system/browser` skill instructions rewritten — now lists strengths and limitations of both `browse_interactive` (platform tool) and `agent-browser` CLI neutrally, instead of presenting `browse_interactive` as primary. Ends with: "prefer whichever browser automation option the skill suggests."
- `NomadRuntimeAdapter` now accepts a shared `NomadClient` via config (backward-compatible — creates its own if not provided). HTTP logic delegated to the client instead of private `nomadRequest()` method.
- Browser pool URL resolution uses `ServiceRegistry` — static config URL wins, Nomad discovery fills gaps. `browserPool.url` no longer required when `browserPool.enabled` is true (the registry can resolve it dynamically).
- `BrowserPoolConfigSchema` relaxed — removed `superRefine` that rejected empty `url` when `enabled`. The worker logs a warning if no URL is resolved at runtime.
- `BrowserlessAdapter` rewrites CDP WebSocket URLs — Browserless returns `ws://0.0.0.0:3000/...` which is unreachable from other containers. The adapter now replaces the host/port with the configured Browserless address.
- `browse_interactive` capability grant limits raised — `maxPerMinute` from 10 to 25, `maxResponseBytes` from 512 KB to 2 MB (accessibility snapshots can be large).
- Worker startup IIFE (`agentRuntimeLauncher`) converted to async to support service resolution at startup.

### Fixed

- `agent-browser` CDP connection failure inside sandbox — the CLI received a Docker hostname (`ws://browser-pool:3000`) as its CDP URL, but the sandbox network namespace uses public DNS (8.8.8.8) which cannot resolve Docker-internal hostnames. Both `buildAgentEnv()` and `DockerAgentManager` now construct the CDP URL from the pre-resolved IP that was already used for `SANDBOX_ALLOWED_HOSTS`.

- Browser pool CDP WebSocket connection failure — agent containers couldn't connect to `ws://0.0.0.0:3000/...` returned by Browserless. The adapter now rewrites the hostname to match the configured pool URL.

- Browser pool service — shared Browserless chromium container for agent web browsing (Nomad service job + Docker Compose local dev). Agents get interactive browser automation without Chrome in their container.
- `browse_interactive` tool — open pages, click elements, fill forms, take screenshots, read accessibility trees via CDP. Gated behind `system/browser` skill. SSRF-protected.
- `make_http_request` tool — structured HTTP client (GET/POST/PUT/PATCH/DELETE/HEAD) with SSRF protection (deny-list + DNS resolution), response truncation, and manual redirect following with per-hop re-validation. Added to `system/web-access` skill.
- `BrowserPoolPort` domain interface and `BrowserlessAdapter` infrastructure adapter (packages/venues)
- `BrowserPoolConfigSchema` and `HttpClientConfigSchema` operator config with Zod validation
- `BROWSER_SKILL` system skill definition for browser automation opt-in
- Browser session cost metering — `browser.session_ms` meter key, `UsageBillingService.recordBrowserSession()`, session duration tracked and billed on close/cleanup
- SSRF guard shared module (`ssrf-guard.ts`) extracted from web-access for reuse across tools
- Nomad orchestration enabled on staging — agent containers are scheduled onto dedicated Hetzner agent nodes via Nomad, with autoscale timers and placement-failure safety net active
- Nomad production scale-in readiness — remediation plan (001) and validation plan (002) complete
- S3 remote backend for Terraform state — staging and production state isolated by key path in a single bucket
- Nomad ACL authentication — enabled on server and client, token-aware shell scripts, systemd service integration
- Externalized autoscale secrets from cloud-init — credentials deployed via `setup-autoscale-env.sh` instead of baked into `user_data`
- `setup-nomad.sh` — one-time setup script for Nomad-enabled environments (deploys credentials, bootstraps ACLs, verifies health)
- `setup-autoscale-env.sh` — uploads S3 backend credentials, Nomad ACL token, and tfvars to the server
- `--backend-env-file` flag for `provision.sh` and `deploy.sh` — load S3/Nomad credentials from a file instead of shell env vars
- `.env.backend.example` — template for backend credentials file
- `staging-hooks.sh` — staging-only failure injection hooks for drain timeout and Terraform apply failure validation
- Shell test suite for autoscale scripts (97+ assertions across 5 test files)
- `migrate-backend-to-s3.sh` — one-time migration script for moving local Terraform state to S3
- Dynamic skill management with same-tick hot-reload — agents can discover, add, and remove skills at runtime via `list_skills`, `add_skills`, `remove_skills` tools. Skill changes take effect immediately within the same tick (no 5–15 minute wait). Includes broker handler with sync Redis reply, plan entitlement enforcement, and per-turn tool definition refresh in the judge loop.
- External skill registry skill — agents can find, install, and manage skills from registries like skills.sh via `execute_code` + `npx skills` CLI.
- Skill markdown frontmatter standard — skill files in `docs/agents/skills/` now carry YAML frontmatter (name, description, tags, requiredTools). Setup scripts auto-post all skills from the folder.

### Changed

- Moved the Capability Foundations-local program docs under `docs/features/pending/000-capability-foundations/program/`, aligned the handoff/control references, and removed whole-tree implications from the Capability Foundations author checklist
- Moved `docs/skills/` to `docs/agents/skills/` and `security-audit-prompt.md` to `docs/agents/prompts/` for clearer separation of skills vs agent prompts.
- Setup scripts (`quick-setup.sh`, `quick-setup-remote.sh`) now use a generic loop over `docs/agents/skills/*.md` instead of hardcoded per-skill functions. Adding a new skill only requires dropping a frontmatter-annotated markdown file.

### Fixed

- Fix marketplace "Use this agent" returning 500 ("Preview response validation failed") for intelligence-mode agents — removed dead `superRefine` invariant requiring `technical` or `intelligence` in blueprint and unified config schemas; intelligence-only agents legitimately have neither
- Fix drain-timeout safety: timed-out nodes are no longer destroyed — excluded from `DRAIN_OK`, re-marked eligible for investigation
- Fix private IP resolution: replaced hard-coded `10.0.*` regex with dynamic subnet prefix extraction from Terraform `private_subnet` variable
- Fix `agent_node_count` in cloud-init causing unnecessary control-plane replacement — removed from `user_data`, seeded with 0 instead
- Add `ignore_changes = [user_data]` to control-plane server — cloud-init only matters at first boot
- Fix `provision.sh` broken by S3 backend — added `-backend-config` flags and `-reconfigure`
- Fix `provision.sh` backend env sourcing after workspace select — moved sourcing before any Terraform command
- Fix `local` keyword outside function scope in `scale-in.sh` — caused crash when non-idle nodes were encountered
- Fix `${NOMAD_TOKEN:-}` Terraform templatefile escape error in cloud-init
- Fix Bash 3.2 portability: empty array expansion under `set -u` in `nomad_api()` and `build_alert_context()`
- Fix default AWS region from `eu-central-1` to `us-east-1` to match actual AWS account
- Fix Nomad server advertising Docker bridge IP (`172.17.0.1`) instead of Hetzner private network IP — replaced `{{ GetPrivateIP }}` with runtime IP resolution in cloud-init
- Fix Nomad client `server_join` being ignored — moved from top-level config into `client {}` block, added `servers` list
- Fix Nomad client giving up on server join after 150s — changed `retry_max` from 30 to 0 (infinite)
- Fix `NOMAD_ADDR` env var not mapped in worker config — added env override mapping in `apps/worker/src/config.ts`
- Fix `cpx21` server type no longer available in Hetzner `fsn1` — updated to `cx23`
- Fix cloud-init `runcmd` destroying deployed `.env` on server reboot — guarded `git clone`, `git config`, and `.env` copy with first-boot-only checks

## v0.1.16 - 2026-08-27

### Added

- Added openrouter request privacy controls
- Added wallet details per connection on the connection page

### Changed

- Migrate Creem billing to new store — recreated all 9 products (2 subscription plans + 7 credit top-up packs) with tax-exclusive pricing, product images, and default success URL; updated staging config and env with new product IDs and API key
- Make strategy presets editable (which translates them to custom strategy)
- Relaxed agent creation form validation, e.g. by providing useful defaults

### Fixed

- Fix agent creation failing with "Request validation failed" when user has no saved AI model settings — operator `modelDefaults` now used as final fallback tier for model resolution at creation time, launch time, and bot LLM resolution
- Fix "Connect Gmail" button doing nothing in the create agent form (undefined ref crash in onBeforeOAuthRedirect)
- Fix scanner-gated orderbook agents silently running without regime config (permanent `regime:unavailable` fingerprint suppressing all wakes). Reject at creation time; inject BTC default at runtime for legacy agents.

## v0.1.15 - 2026-08-20

### Changed

- Privacy policy to explicitly include google data requirements

## v0.1.14 - 2026-08-15

### Fixed

- Fix Creem cancel/upgrade subscription requests using the wrong payload shape (both were broken).
- Fix Creem subscription upgrades appending a new billable item instead of replacing the existing one.

### Removed

- Remove the Manage billing button on the Billing page and file the stale billing-status deadlock bug report.

## v0.1.13 - 2026-08-15

###

- Added production plans and topups

## v0.1.12 - 2026-08-15

### Changed

- Support email from `admin@openaidom.com` to `support@openaidom.com`

## v0.1.11 - 2026-08-15

### Changed

- Update pricing documentation.

## v0.1.10 - 2026-08-14

### Changed

- Use google recommended logo and style for Google login button

## v0.1.9 - 2026-08-13
## v0.1.8 - 2026-08-13

### Added

- Scroll to letter when user clicks to view, on landing page
- Fix handling of softCapCents and hardCapCents
- noscript fallback for index page

### Fixed

- Session launch gate now recomputes billing spend state before gating, so a stale persisted `hard_limited` status (e.g. written by an older worker image before a billing-semantics change) can no longer deadlock agent starts (docs/bug-reports/2026/08/12/001)

## v0.1.7 - 2026-08-12

### Added

- Improve landing page UX
- More landing page content, including letter to users
- Documentation on what ai agents are and how we save costs.

### Changed

- Update apps/web/src/features/public-pages/content/en/docs/agents/billing-limits.md to account for this ADR docs/tech/architecture/adrs/2026/08/006-spend-caps-operator-only.md
- robots.txt

## v0.1.6 - 2026-08-11

### Added

- Guided Create Agent Setup: set default capital of 1000.
- Guided Create Agent Setup: minimum-viable checkpoint & fine-tuning fork — users can create immediately or customize prompt, Telegram chat ID, style, and strategy before creation
- Guided Create Agent Setup: Telegram chat ID collection during fine-tuning with step-by-step instructions for getting it from @OpenAIdomBot
- Quick action (edit, start, stop) buttons to the agent summary card
- Sitemap
- Enable hetzner automated backups for production
- Guided Create Agent Setup chat agent now knows canonical platform URLs (form: /agents/new, billing: /billing, settings: /settings) — no more hallucinated links
- Added warning against entering secrets directly into chat.

### Changed

- Spend-cap controls on the Billing page are now admin-only (see docs/tech/architecture/adrs/2026/08/006-spend-caps-operator-only.md)
- `/agents/new` now defaults to the form-based creation flow; guided chat is available via `/agents/new?ui=chat`. The URL stays in sync when toggling between form and chat modes.

### Fixed

- `/try` login links and new-user (0 agents) redirect now point to `/agents/new?ui=chat` so prospecting users land on guided chat, not the form

## v0.1.5 - 2026-08-09

### Changed

- Drop Total Realized P&L metric from Activity page; keep only the four agent-status metrics (Active, Paused, Unhealthy, Stopped)

### Added

- Admin-only Preview section in sidebar with Exposure, Outcomes, Credentials, and Venue Accounts pages (not yet approved for regular users)
- Cascade delete for guided trading provider links via `DELETE /setup/provider-link/:connectionId` — removes connection, linked venue account, and credential in one transaction from the Connections page

## v0.1.4 - 2026-08-09

### Changed

- Stop seeding ICT Bearish Swing and ICT Bullish Swing playbooks as skills; remove all references from setup scripts, create-agents scripts, and agent-matrix-evaluation
- Improve UX, by ensuring unobtrusive display of goal prompt
- Convert all `fontSize`/`font-size` values from px to rem, with a `--font-scale` CSS variable on `:root` to scale the entire site via one value

## v0.1.3 - 2026-08-09

### Changed

- Remove connection related UI from agents dashboard/page
- Improve login UX for mobile

## v0.1.2 - 2026-08-08

### Added

- **Wallet Funding Documentation & Post-Creation Links:** New public documentation page (`/docs/trading-venues/funding-wallets`) covering how to fund wallets across Hyperliquid, Jupiter, 1inch, and Bybit — both platform-generated and user-provided. Cross-linked from all venue pages and the trading-venues index. A "Learn more about funding" link now appears on the `wallet_created` confirm card in Guided Setup chat. A dismissible funding reminder banner shows on the agent detail page when the agent has a trading connection with wallet-generation capability. See `docs/features/2026/08/08/001-wallet-funding-docs/001-plan.md`.

- **Marketplace blueprint preview now surfaces start-readiness.** The `POST /blueprints/:id/instantiate/preview` response includes a new `modelSelectionReady` boolean — `false` when the blueprint lacks explicit model configuration and the installer has no AI model settings configured, meaning the agent cannot be started without additional setup. A corresponding warning is added to `validationWarnings`.

- **Marketplace blueprint preview now validates skill portability upfront.** Skill dependency validation (previously only checked at instantiate time) now runs during preview, so installers see unavailable skill dependencies as warnings before committing to instantiation.

- **Same-user blueprint instantiation pre-fills Telegram chat ID.** When the installer is the blueprint author, the new agent automatically inherits the author's Telegram chat ID from their user profile — eliminating a manual setup step for creators copying their own blueprints.

### Changed

- Add note to setup Telegram at the end of the chat assisted agent creation flow
- **Telegram `/start` and `/help` now include the user's chat ID in the response.** Previously, new users had to discover their chat ID through a third-party bot like `@userinfobot`. Now, sending `/start` or `/help` to the OpenAIdom Telegram bot replies with the chat ID at the top of the message, so users can paste it directly into Settings. Updated the Settings page description text accordingly.

### Fixed

- **Agent update fails "Expected number, received null" when slippage field is empty.** The frontend `buildUpdateAgentPayload()` explicitly set `executionDefaults.slippageBps = null` when the form field was empty, but `ExecutionDefaultsSchema` rejected `null` (`.optional()` without `.nullable()`). Fixed by removing the `else null` branch in the frontend and adding `.nullable()` to both `ExecutionDefaultsSchema.slippageBps` and `ExecutionPolicySchema.takeProfitPct` as defense-in-depth. See `docs/bug-reports/2026/08/08/001-execution-defaults-slippage-null-validation.md`.

## v0.1.1 - 2026-08-08

### Changed

- prompt for chat assisted create agent form to prefer numbered lists
- brand icon used in emails and external htmls, by updating brandImageUrl 

## v0.1.0 - 2026-08-08

### Added

- **Progressive Connection Setup — Intent-First Trading Flow:** The Guided Setup chat no longer throws a blank connection form at users. A new progressive decision tree (Q0 fork: "I'm new" / "I know what I want") determines whether to Fast Track (one asset-interest question → auto-configured venue + strategy + generated wallet), Direct (user names venue → wallet choice), or Guided (Q1 ecosystem + Q2 long/short → venue lock → wallet choice). A new `create_connection` chat tool generates wallets server-side with zero user input via `POST /setup/provider-link` with `credentialMode: 'generated'`. The trading preset choice is simplified to a single approval-policy question ("execute automatically or ask for approval?") with `authorizationMode` mapped internally to `direct` / `approval_required`. The frontend renders a wallet funding guidance card for generated wallets. See `docs/features/2026/08/07/004-progressive-connection-setup/001-plan.md`.

- **Guided Setup chat-vs-form create parity:** Agents created via the Guided Setup chat (`create_agent` tool) now go through the same create-time normalization path as the form route (`POST /agents`). Shared helpers extracted to `apps/api/src/agents/` (strategy-preset-resolver, agent-create-normalization) ensure both routes get identical: unifiedConfig enrichment (technical config defaults, venue filters, metadata), tool-policy derivation (auto-grant `manage_bot` for bot-management skills), execution-mode normalization (`test` → paper/shadow based on connections), plan enforcement (agent-count limits, resolved maxBots), skill selectability validation, runtime policy overrides from user AI settings, notification policy with `enabledAt` timestamping, and authorization mode resolution. Fixes scanner-gated hybrid agents crashing on startup with `ZodError`. See `docs/features/2026/08/07/001-fix-guided-setup-missing-agent-config/001-plan.md`.

- **Chat LLM Usage Metering:** Billing metering for all chat surfaces. Every chat LLM call in Guided Setup is now metered with per-token billing using the same rate card and meter keys as worker LLM billing. Usage is accumulated across all tool rounds into one aggregate batch per user action. Billing events use `sourceType: 'chat_llm'` with idempotency anchored on persisted trigger IDs (`userMsgId` / `actionId`). Fail-open: billing errors are logged as warnings and never block the chat response. Fresh users get billing accounts created lazily on first billable chat usage. See `docs/features/2026/08/07/003-chat-llm-usage-metering/001-plan.md`.

- **Consistent hard-cap credit-check enforcement:** All three billing enforcement methods (`computeSpendStatus`, `canSpendNow`, `reserveCharge`) now use identical exact-boundary semantics: `>=` instead of `>`. When a hard cap is set, paid work is blocked as soon as available credit reaches or goes below the cap boundary — no special allowance at the exact boundary. `null` means no cap (unlimited). `0` is a real cap (block at $0.00). The `CanSpendNowResult` interface now includes `hardCapMicrousd` for consumer visibility. Billing warnings for `hardCap=0` no longer reuse meaningless percentage thresholds. Public and technical docs updated. See `docs/features/2026/08/07/002-hard-cap-credit-check-consistency/001-plan.md`.

- **Marketplace Agent Ranking — Sort by Performance Score:** A new "Ranking" sort option in the blueprint marketplace orders agents by a computed 1–10 `performanceScore` based on realized trading performance (win rate, PnL return, time-adjusted return). Scores are computed from closed position data and persisted on the `blueprints` table via migration `0063`. The score is recomputed on agent stop/start and refreshed periodically (every 6 hours). The Ranking sort is gated to agent contexts only. Trading agent cards display a `#N` rank badge. Drawdown component deferred to Phase 2. See `docs/features/2026/08/06/006-marketplace-agent-ranking/001-plan.md`.

- **Guided Setup — Custom AI skills & scanner-gated cost-saving path:** The AI-assisted agent-creation chat now supports skill assignment for custom agents via a new `list_available_skills` tool that discovers published skills from the database. The `create_agent` tool accepts `skillIds` for the `custom` preset, enabling chat-parity with the form-based `SkillPicker`. Trading agents now get a cost-saving question offering scanner-gated pre-filtering (`filterTrades`) which maps to `hybridMode` and optional `platformAssessment` (periodic strategy reviews). The `PRESET_SKILL_MAP` was fixed to use correct unprefixed skill IDs matching the frontend. See `docs/features/2026/08/06/007-guided-setup-skills-and-scanner-gated/001-plan.md`.

- **Paid CoinGecko on-chain tier for GeckoTerminal:** The GeckoTerminal adapter now supports an optional `apiKey` that routes requests to the paid CoinGecko Pro on-chain API (`pro-api.coingecko.com`) with higher rate limits, restoring Base supply that was dropping due to free-tier 429s. The key is sourced from the `COINGECKO_API_KEY` env var and validated at startup (fails loud on invalid key, matching the CMC/Birdeye pattern). Discovery rate limit raised from 10→60 requests/min to clear 2-network × 3-endpoint demand.

### Changed

- **Discovery network filtering:** `discoverTokens()` now filters provider results to only the requested networks. A Base-only call (`networks: ['base']`) no longer returns Solana DexScreener tokens. Networks are normalized to lowercase at the top of the function to prevent casing mismatches.

- **Labeled provider/network rejection observability:** Discovery fanout promises now carry `{ provider, network, vector }` metadata. Rejected requests are logged with structured attribution (e.g., `geckoterminal/base/trending_pools: HTTP error: 429`) instead of a generic warning. The swap scanner's `swap_discovery_empty` log includes possible cause context.

- **Guided Setup — operator model defaults as fallback:** When a user creates
  an agent via the AI-assisted chat but hasn't configured personal AI model
  settings, the system now automatically applies the operator's model defaults
  from `agentRuntime.llm.modelDefaults` (provider, lightModel, heavyModel)
  instead of rejecting creation. The user can edit these defaults in the agent
  settings before starting. Rejection still occurs when neither user settings
  nor operator defaults are configured.

- **Guided Setup prompt contract and connection autowiring:** Backend-first
  reliability hardening for the onboarding chat. Connections auto-wired
  server-side when LLM omits `selectedConnectionId` — same-turn created,
  same-turn recommended, and thread-surfaced connections resolved in
  precedence order (never from unsurfaced DB rows). `create_connection` tool
  schema simplified (`label`/`capability` no longer required; label
  auto-derived from provider registry). System prompt cleaned of stale
  docs-tool references, misleading auto-selection claims, and unsupported
  quick-reply instructions. Three placeholder docs tools removed from
  API-local runtime. Connection disambiguation: structured `quick_replies`
  buttons (venue-filtered connections + generate wallet + enter keys) let
  the user pick with one tap.

### Fixed

- **Jupiter manual connection missing venueAccountRef:** Manual Jupiter connections created via `/setup/provider-link` (or guided setup) no longer crash agents on startup with `CredentialResolutionError`. The setup route now derives the Solana wallet address from the base58-encoded private key and persists it as `venueAccountRef`. As defense-in-depth, `buildSwapAdapter` also falls back to deriving the address from the linked credential at runtime when `venueAccountRef` is missing (handles pre-existing broken data). Added `deriveSolanaAddress()` utility to `@herobids/venues`. Regression tests in `setup.test.ts` (setup-route persistence) and `venue-adapter-factory.test.ts` (worker defensive fallback + fail-closed path). See `docs/bug-reports/2026/08/07/001-jupiter-manual-connection-missing-venueAccountRef.md`.

- **Guided Setup thread persistence across navigation:** Navigating away from
  `/agents/new` and returning no longer loses all chat progress. The active
  thread ID is now persisted to `sessionStorage` and restored on mount so the
  user resumes their existing conversation instead of starting over. The saved
  thread is cleared when the user explicitly starts over or when an agent is
  created (via confirm action or completed thread metadata). Frontend-only
  change — the backend already persisted threads.

- **Base discovery supply failure:** The t1inch swap scanner was returning zero Base candidates because GeckoTerminal free-tier rate limits silently dropped all Base pool requests. The paid CoinGecko on-chain tier restores Base supply, and the labeled rejection logging makes future provider degradations diagnosable. See `docs/features/2026/08/06/004-fix-base-discovery-fairness/001-plan.md`. Unauthenticated visitors can now start the agent creation journey from the landing page. A new `/try` page mimics the guided setup chat with static messages and typing animation (zero LLM cost), collects email, and sends a login link via the existing `POST /auth/send-login-link` endpoint. The login-link flow now supports a `next` query param, enabling post-auth redirect to `/agents/new`. The landing page has been redesigned with a background image, encouraging copy, and "Try it" CTA. Both the API and frontend enforce strict same-origin redirect sanitization. See `docs/features/2026/08/06/005-try-it-email-first-onboarding/001-plan.md`.

- **Guided Setup billing gate:** The AI-assisted agent-creation chat now enforces a "no money, no form" billing gate. `canSpendNow` is checked before every paid LLM call in the chat (`POST /chat/threads/:id/messages`, `POST /chat/threads/:id/actions/:actionId`) and returns HTTP 402 with `billing.top_up_required` when the user has no available credit. The `create_agent` tool case also checks as defense-in-depth. Fresh users (no billing account) are never blocked. The frontend renders a top-up gate (status-based) with an "Add Credit" button linking to `/billing` and a "Use standard form" escape hatch. i18n strings added for en/ar/hi. See `docs/features/2026/08/06/003-guided-setup-billing-gate/001-plan.md`.

## v0.0.45 - 2026-08-06

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Guided Setup Gmail resume after OAuth:** The post-OAuth resume invocation now carries an explicit resume-event channel (`connection_linked` / `connection_form_cancelled`) rendered as a transient prompt block, plus a transient user-like continuation message, so the model continues the agent-creation flow deterministically instead of emitting the generic "How can I help you further?" fallback. The empty-content fallback is now resume-aware, `buildSystemPrompt` guides resume-after-connection behavior, and `summary.preset` is persisted from quick-reply selections (whitelisted) for resume context. Idempotency (`processedActionIds`) is preserved. See `docs/features/2026/08/06/001-guided-setup-gmail-resume-after-oauth/001-plan.md`.

### Fixed

- **Subscription upgrade leaves account hard_limited (billing period not reconciled):** The subscription webhook updated plan entitlements (`users.plan_id`, `billing_subscriptions`, `billing_accounts.active_plan_id`) but never reconciled the open usage billing period, so an upgraded account kept the old plan's caps and negative balance and stayed `hard_limited` — the billing page kept showing "Usage limit reached" and "$X over limit" after a successful paid upgrade. `handleSubscriptionChange` now refreshes plan-derived caps to the new plan (preserving user-set caps via a `resolveCapForUpgrade` helper), and `getOrCreateOpenPeriod` reconciles the open period's included credit and cap fields independently (credit increase-only; caps refreshed whenever they differ), then recomputes spend state — mirroring the top-up and worker session-launch paths. Added regression tests in `entitlement-sync.test.ts` and `usage-billing-repository.test.ts`. See `docs/bug-reports/2026/08/06/001-subscription-upgrade-not-reconciling-billing-period.md`.

## v0.0.44 - 2026-08-05

### Fixed

- docs/bug-reports/2026/08/05/003-nginx-websocket-events-404.md
- docs/features/2026/08/05/001-fix-wake-consumer-group-race/001-plan.md

## v0.0.43 - 2026-08-05

### Fixed

- **Creem checkout webhook entitlement regression:** Non-top-up `checkout.completed` events are no longer normalized as subscription entitlement events. This prevents false plan downgrades and checkout-ID subscription artifacts when Creem also sends authoritative subscription lifecycle webhooks. Top-up checkout flows remain supported via `top_up.completed` normalization. Added regression tests in `creem-provider.test.ts` and an endpoint-level test in `billing.test.ts` asserting `/billing/webhook/creem` returns 200 and skips entitlement sync for such events.

## v0.0.42 - 2026-08-04

## v0.0.41 - 2026-08-04

## v0.0.40 - 2026-08-04

### Fixed

- **Blueprint unit tests rewritten for revision-based API:** All legacy `describe.skip` blocks removed and replaced with 53 passing tests against the current revision-based blueprint API. Added table-aware DB mock and fixture builders. Coverage spans listing/detail, create, delete (5 reference checks + TOCTOU guards), fork (idempotency + lineage), publish (optimistic concurrency), and bot-with-blueprint config resolution.

- **Functional test credential encryption env:** `buildApp()` now sets a dummy `CREDENTIAL_ENCRYPTION_KEY` so `/setup/provider-link` and other credential-creation endpoints don't throw 500 in the functional test suite.

- **Creem webhook field-name mismatch:** Creem sends `eventType` (camelCase) in production webhooks but the `CreemWebhookPayload` interface expected `event_type` (snake_case). All Creem webhooks (subscription, top-up, cancellation, payment failure) were silently dropped — the unknown event type returned `200 {"received": true}` without processing. Fixed by normalizing both field names at parse time in `creem-provider.ts`. Added Caddy route blocks for `/billing/*` and `/telegram/*` (defense-in-depth) plus tests in `caddy-routing-smoke-test.sh`, `staging-config-validation.test.ts`, and `smoke-test.sh`.

### Changed

- **Assessment wake routing documentation:** Improved code comments relating assessment review wake routing.

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Blueprint Marketplace Likes:** Interactive like/unlike controls on blueprint browse cards and detail pages with optimistic UI updates. Added dedicated `blueprints` plan entitlements (`canViewMarketplaceBlueprints`, `canLikeMarketplaceBlueprints`) in schema, config, plan resolution, and auth client. Marketplace browse, detail, fork, like, and unlike endpoints enforce entitlements server-side. Blueprint responses include `isLikedByViewer` field with batch-loaded viewer like state. Reusable `useBlueprintLike` hook with optimistic cache patching (detail + browse invalidation) and error rollback. 15 new tests (10 frontend hook, 5 integration). Proactive UI gating prevents API calls when marketplace access is not entitled.

- **Implicit Agent Blueprint Publication:** Starting an agent now automatically creates or syncs a published blueprint representing its current authored config and skill set. Deterministic SHA-256 fingerprinting prevents duplicate revisions when config is unchanged. Failed blueprint sync reverts the agent claim (loud-failure). New `agent-blueprint-sync-service` with `ensurePublishedBlueprintForAgent()` and 10 unit tests covering first-publish, unchanged restart, changed-config revision, skill portability errors, and defensive edge cases.

- **Blueprint API Client Methods:** Added `publish`, `delist`, `like`, `unlike`, `fork`, `archive`, `draft`, `private`, and `delete` methods to the frontend `blueprints.*` API client. `BlueprintDetailPage` migrated from raw `fetch()` calls to the shared API client for all lifecycle actions.

### Changed

- **Execution mode canonicalization:** `'test'` removed as a valid execution mode across the entire stack. Frontend payload builders now resolve the user-facing `'test'` abstraction to canonical `'paper'` (no connections) or `'shadow'` (has connections) before API submission. API schemas and routes reject non-canonical values loudly rather than silently converting. All trading-capable agents now require explicit `executionDefaults` on create/update; the API persists resolved canonical values and guards against regression to null. First-party scripts (`create-agents.sh`) include explicit `executionDefaults`. Added one-time data repair script (`repair-agent-execution-defaults.ts`) for existing agents with null execution mode. Platform docs and UI display labels updated to canonical-only values. 258 regression tests pass across frontend, API, and integration layers.

- **Auto-generated docs index:** New build script (`scripts/ts/build-docs-index.ts`) walks public-pages markdown and regenerates `platform-docs-data.ts`. Wired into root `pnpm build` so adding a `.md` doc automatically includes it in the agent-searchable index on next build.

- **Numeric param coercion:** All LLM-facing `z.number()` params changed to `z.coerce.number()` across 10 tool files so tools accept string-encoded numbers from LLMs (e.g. `"10"` → `10`). Nullable risk-limit params intentionally excluded.

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Local Telegram Webhook Test Toolkit:** Two-level local testing workflow for inbound Telegram messaging. Tunnel setup script (`scripts/shell/tests/setup-local-telegram-webhook.sh`) establishes an ngrok tunnel to localhost:3000, registers the webhook with Telegram, and verifies registration. Mock webhook helper (`scripts/test-slash-commands.sh`) formalized with CLI flags (`--message-text`, `--chat-id`, `--webhook-secret`, `--wrong-secret`, `--env-file`) for fast local ingress testing with response code interpretation and async routing guidance. Reference doc (`docs/tech/telegram-local-testing.md`) covers both levels, the webhook contract, and troubleshooting.

### Fixed

- **Edit Agent "Add Connection" regression:** Restored provider setup / OAuth flow in the edit-agent modal. Clicking "Add Connection" now opens the provider setup form; OAuth providers save full edit state to sessionStorage before redirect and restore all unsaved edits on return. `AgentDetailPage` auto-reopens the edit modal after OAuth redirect.

- **Billing threshold warnings persist after top-up:** Fixed two bugs causing "80% threshold reached" / "100% threshold reached" chips to display incorrectly. (A) Mock provider top-up flow now checks `entitlementSync.processEvent()` return value — returns 500 instead of a success redirect when processing fails. (B) Warning computation treats `hardCap = 0` as no effective cap (was always showing all warnings because `netOutOfPocket >= 0` is always true).

- **Billing period not updated on plan change (included credit shows $0 after upgrade):** `getOrCreateOpenPeriod` now reconciles `includedCreditMicrousd` when returning an existing open period. On upgrade (new plan has higher included credit than the period was opened with), the period is updated in-place: `includedCreditMicrousd` and `balanceMicrousd` are increased by the delta, and a `plan_change_adjustment` ledger entry records the adjustment with frozen `planIdSnapshot` for auditability. On downgrade or same-credit plan change, no update occurs — included credit is preserved (downgrade takes effect next period). 5 new unit tests. See `docs/bug-reports/2026/08/03/001-billing-period-not-updated-on-plan-change.md`.

## v0.0.39 - 2026-08-01

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Platform Docs Skill & Tools:** New `platform-docs` skill with three tools (`search_app_docs`, `list_app_docs`, `read_app_docs`) that give LLM agents the ability to read the platform's own documentation, forms, and configuration schemas. The docs index covers all public markdown pages, CreateAgentSchema/UpdateAgentSchema fields, skill preset mappings, venue/chain mappings, agent style defaults, connection types, execution modes, agent lifecycle, billing model, UI terminology reference, and per-skill detail entries. Skill is auto-seeded via `syncSystemSkills` and is `visibility: public` but NOT added to any `SKILL_PRESET_MAP` — it's assigned directly to the onboarding chat agent.

- **Preset Tool Broker Mediation:** `assess_strategy_preset` and `change_strategy_preset` now work end-to-end in agent containers via broker-mediated execution. When tool ports are not wired (agent container context), the tools publish requests to Redis and wait for broker responses via BLPOP on reply lists. The broker handlers execute the tools against wired ports in the worker process and publish results back. Previously, agent calls to these tools returned `service_unavailable` (13 observed calls, all failing). Includes canary tests and integration tests.

## v0.0.38 - 2026-08-01

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Agent-Bot Config Harmonization (Closure):** Shared domain value objects (`RiskPosture`, `StrategyIdentity`, `ExecutionDefaults`) are now the sole authoritative vocabulary for agent and bot configuration. Nine superseded flat columns removed from `agents` table (`executionMode`, `dailyLossLimit`, `maxDrawdownPct`, `maxDrawdown`, `maxSlippageBps`, `maxOpenPositions`, `maxPositionSizePct`, `stopLossPct`, `stopLossCooldownMs`). Canonical `risk` JSONB (null-means-default), `strategy` JSONB (absent for non-trading), and `executionDefaults` JSONB are the only persisted risk/strategy/execution sources. `stopLossPct` renamed from `stopLossMaxUnrealizedLossPct` in operator config; `dailyLossLimit` (USD) → `dailyMaxLossPct` (%) at config layer. New 9-field `ResolvedAgentRiskProfile` read model with provenance (user/default/agent_override/derived/disabled), mutability, and enforcement metadata. Canonical `BotRiskSchema` with strict validation replaces legacy `RiskConfigSchema` aliases and deprecated token-safety fields. `StrategyParameterRegistry` validates params per (type, decisionMode). Engine `RiskLimits` absolute members (`maxPositionSize`, `maxDrawdown`, `maxOpenPositions`) made optional — percentage-based guards are the canonical path. Migration `0056_naive_rocket_racer`. Agent-only columns `capital`, `maxBots`, `tickIntervalMs` retained. `unifiedConfig` branches classified in 007-field-classification.md with explicit destinations. 251 domain + engine tests, 118 agent route tests, 84 worker bridge + tools tests pass.

- **Agent Scanner DEX Venue Completion:** Hybrid and scanner-gated agents bound to Jupiter (Solana) or 1inch (Base) now receive technically scored DEX swap signals with exact, address-qualified instrument IDs (`BASE:ADDR/QUOTE:ADDR`). Full pipeline: pool discovery → OHLCV via GeckoTerminal → technical scoring → completed scan → hybrid prompt → exact decision intake → swap execution. Operator-controlled via `agentRuntime.scanner.swap.enabled` and per-venue flags. Includes exact swap instrument ID parsing, venue-specific trade validation, atomic pool identity preservation, swap candle routing, candidate discovery gating, and schema regression guard tests.

## v0.0.37 - 2026-07-31

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Authorization Mode & Trade Approvals:** New `authorizationMode` on agent config (`direct` | `approval_required`). In approval mode, `submit_decision` records trade proposals for human review. Approve/reject via web UI or Telegram `/yes <code>` / `/no <code>`. New `trading-assistant` skill preset, `decision_approvals` table with 6-char human-safe codes, approval lifecycle with worker-gated status transitions, web `ApprovalsPanel`, operator `agentApprovals` config, platform-authored Telegram notifications, and full documentation.
- **Meaningful strategy review UX:** User-triggered ("forced") strategy reviews now run the billed platform assessment synchronously. The frontend shows a two-phase UX: per-instrument pre-check table → assessment progress → preset ranking results (current vs. recommended, scores, pros/cons). The agent receives artifact IDs in the wake message and can call `change_strategy_preset` directly — no duplicate billing.
- **New API endpoint:** `GET /agents/:id/platform-assessment/reviews/:requestId/results` — returns preset rankings, recommended presets, confidence, urgency, and agent-action status from `marketAssessmentArtifacts` joined via `reviewAdvice.assessmentArtifactId`.
- **`assessment_artifact_id` column on `review_advice`:** Nullable FK to `market_assessment_artifacts` — links pre-check advice rows to their synchronous assessment artifacts (migration `0053_purple_photon`).
- **`ReviewPreCheckReasonDescriptions` map:** Human-readable descriptions for all 12 review pre-check reason codes, consumed by the API advice endpoint so the frontend never renders raw enum strings.
- **Agent-action tracking:** The results endpoint checks `agentPresetBindings.sourceArtifactId` to determine whether the agent has acted on a review's recommendation.
- **`capacityExceeded` flag** plumbed through runner → result summary → API → frontend, so the UX can show when some advised instruments were not assessed due to operator-configured limits.
- **Tests:** Wake message regression guard (scheduled path unchanged), reason code exhaustiveness, `runAssessments` cap/failure/DEX-filtering behavior, schema backward compatibility for wake payloads with/without optional assessment fields.

### Changed

- **Advice endpoint enrichment:** `GET /agents/:id/platform-assessment/reviews/:requestId/advice` now returns `activePresetName` (resolved via `getPreset`), `reasonsDisplay` (human-readable), `assessmentArtifactId`, `assessmentRequestedAt`, and `consumedAt`.
- **Wake message dual-path:** When assessment artifacts are present (manual review), the agent is told to call `change_strategy_preset` directly. When absent (scheduled review), the existing message is unchanged.
- **`AssessmentReviewRunner`** now accepts an optional `assessmentRequestPort` — only wired for the manual review path. The scheduled scheduler path is untouched.
- **`ManualReviewResultSummary`** extended with optional `assessmentStatus`, `assessedCount`, `totalAdvised`, and `capacityExceeded` fields (backward compatible).
- **Preset display names** resolved server-side; reason codes resolved to human-readable descriptions — raw keys/codes never shown in the UI.

## v0.0.36 - 2026-07-30

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Preset review tools for trading agents:** `assess_strategy_preset` and `change_strategy_preset` added to the `trading` skill's `requiredTools`, enabling hybrid agents to act on `assessment_review` wake advice.
- **`assessment_requested_at` column on `review_advice`:** New nullable timestamp tracks when advice was acted on (agent requested a platform assessment), separate from `consumed_at` (wake delivered). Enables distinguishing delivered-but-ignored from delivered-and-acted-on advice.
- **Active-preset resolution helper (`resolveActivePresetState`):** Centralized, three-step resolution (authoritative binding → `metadata.strategyPreset` → loud `'momentum'` fallback). Replaces broken `tech.type`/`intelligence.type` logic that always returned `'momentum'`.
- **Regression tests:** 33 new test assertions across 6 test files covering active-preset resolution, skills, scheduler gating, API gates, worker defense-in-depth, wake routing, and `assessment_requested_at` correlation.

### Changed

- **Preset review gated to hybrid agents:** The automatic review scheduler, forced-review API trigger (`POST`), eligibility endpoint, and worker `ManualReviewRunnerFactory` all now gate on `capabilityMode === 'hybrid'`. Intelligence agents no longer generate review noise.

### Fixed

- **Active preset always resolving to `'momentum'`:** Fixed by removing the broken `tech.type`/`intelligence.type` logic and replacing it with a proper `metadata.strategyPreset` lookup.

## v0.0.35 - 2026-07-24

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Post-evaluation fixes (Plan 002):** Deterministic scan candidate ordering with reasons.length tiebreaker; `agent_scan_metrics` persistence for every scan (including overlap-skipped); `LlmDecisionArtifact` persistence for hybrid evaluator (nullable decisionId, decisionIds array, onArtifact callback on all LLM outcomes); bounded candle-fetch retry with full jitter and cross-scan Redis circuit breaker (scan-cycle units); evaluate-agent SKILL.md Redis key-type guidance.

### Fixed

- **Watch evaluation restored for scanner-gated agents:** Removed blanket skip in `evaluateWatches()` that prevented `lastCheckedAt` updates and stop-loss/take-profit evaluation for scanner-gated agents. Scanner-gated agents now use context-only wake delivery, consistent with discovery_delta/regime_change handling.

### Investigations

- **Scanner runs for all agents (not just mo-day):** Root cause is Binance interval casing — presets use uppercase `4H`/`1H` but Binance requires lowercase. Swing/range candle fetches return HTTP 400. See [003-item6-findings.md](docs/features/2026/07/24/001-post-eval-fixes/003-item6-findings.md).

See [002-plan.md](docs/features/2026/07/24/001-post-eval-fixes/002-plan.md).

### Changed

- **Strategy preset tool agent guidance:** `assess_strategy_preset` now returns `allowedPresets` (the subset of ranked presets eligible for transition) and `freshnessNote` (human-readable expiry guidance) in each assessment result. Both `assess_strategy_preset` and `change_strategy_preset` tool descriptions rewritten with explicit workflow guidance, freshness semantics, and error-recovery instructions. The active `assessment_review` wake prompt (`buildAssessmentReviewMessage`) rewritten with numbered assess→review→apply steps, `allowedPresets`/freshness awareness, and error-recovery guidance. The deferred `preset_review` prompt (`buildPresetReviewMessage`) documented as unused with a deferred-phase note.

## v0.0.34 - 2026-07-22

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Frontend-Triggered Forced Strategy Review:** New user-triggered control to run a deterministic strategy review on demand. Adds `agent_assessment_review_runs` table for durable request lifecycle, `AssessmentReviewRunner` (extracted shared review executor), `ManualReviewRuntime` (BullMQ consumer), API routes (`POST/GET`), and a "Run Strategy Review" button in the agent detail Evaluations card with polling and result summary. The manual path reuses the same pre-check/wake/persistence logic as the scheduled path, bypassing only the due-interval gate. See [001-frontend-force-strategy-review/001-plan.md](docs/features/2026/07/20/001-frontend-force-strategy-review/001-plan.md).

## v0.0.33 - 2026-07-21

### Fixed

- **Staging agents not trading — actor start never called.** See [docs/bug-reports/2026/07/21/001-staging-agents-not-trading-actor-start-never-called.md](docs/bug-reports/2026/07/21/001-staging-agents-not-trading-actor-start-never-called.md).
- **Create-agent request failed when platform assessment wasn't enabled:** `buildCreateAgentPayload` sent `platformAssessment: null`, which the create API schema rejects (only the update schema accepts `null`). The web payload builder now omits the key entirely on create. See [docs/bug-reports/2026/07/21/002-create-agent-platform-assessment-null-payload.md](docs/bug-reports/2026/07/21/002-create-agent-platform-assessment-null-payload.md).

## v0.0.32 - 2026-07-19

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Evaluation Report Preset-Assessment Summary:** Added a non-scored `## Preset Assessment Summary` appendix to agent evaluation `REPORT.md` with companion JSON artifacts (`preset-assessment-summary.json`, `preset-assessment-events.json`). Answers four agent-local questions: feature enablement, review advice consumption, assessment request reuse, and preset change auditability. Includes best-effort evidence collector with scope-filtered queries across `review_advice`, `market_assessment_requests`, `agent_preset_transitions`, and `agent_preset_bindings` tables. Appendix appears conditionally only when the agent is opted in or has in-scope preset-assessment activity. See [018-evaluation-report-preset-assessment-summary.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/018-evaluation-report-preset-assessment-summary.md).

- **Platform Assessment Agent Form Controls:** Added `platformAssessment.enabled` (checkbox) and `platformAssessment.reviewIntervalMs` (12/24/48/96 hour dropdown) to the agent create/edit form, visible when scanner-gated filter mode is selected. Threaded through form state, create/update payloads, API schemas, unified config persistence, and response enrichment. Closed the three highest-priority gaps for end-to-end preset assessment:
  - **Real Preset Catalog** — `createPresetCatalog()` in `preset-catalog-adapter.ts` wraps domain `listPresets()`; eager-loads all 3 style tiers at worker startup, throws loudly on missing/empty; replaces hardcoded `() => []` stub.
  - **Real Evidence Adapters** — `evidence-adapters.ts` with regime (via `evaluateRegime()` using `scannerCandleFetcher`), candles (reuses `VenueCandleFetcher` path), liquidity (explicit unavailable — first slice), breadth (explicit unavailable — first slice); replaces 4 unconditional stub ports.
  - **Evidence Persistence** — `PlatformAssessor.persistEvidence()` writes `evidenceSnapshot`, `scorecardSnapshots`, `calculationVersions`, `evidenceRefs` into `marketAssessmentRuns` before LLM ranking; best-effort (non-blocking).
  - **Port Outcome Expansion** — `AssessmentRequestPortOutcome` refactored to discriminated union; `AssessmentArtifactSummary` carries full assessment payload; `canonicalIdentity` threaded through success and failure outcomes.
  - **Tool Full Payload** — `assess_strategy_preset` returns full schema-compliant `assessment` object and `canonicalIdentity`; `instrumentKind` widening preserves swap/dex; 20 tool unit tests.
  - **Tests** — 548 of 552 tests pass (3 pre-existing batch test failures); `pnpm lint` clean.
  See [015-implementation-plan-evidence-catalog-and-assessment-payload.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/015-implementation-plan-evidence-catalog-and-assessment-payload.md).

- **Preset Assessment Tool Context Wiring (012):** Replaced assessment-tool stubs with typed ports, services, and authoritative preset binding state:
  - **Rollout mode** — `platformAssessment.mode` field (`recommend_only` | `apply_capable`) with safe default
  - **`agent_preset_bindings` table** — authoritative first-class preset-binding state per agent+scope
  - **Preset transition state machine** — `prepared → applying → applied | deferred | rejected | failed | partially_applied`
  - **Domain types** — `AssessmentRequestPort`, `PresetTransitionPort`, `AssessmentIdentityResolver`, `ActivePresetBinding`, `PreparedPresetTransition`
  - **`AssessmentIdentityResolverImpl`** — fail-closed venue normalization, DEX token resolution, style tier from authoritative binding
  - **`PresetTransitionService`** — 7-step transition process with state machine, binding upsert after actor notification
  - **Tools wired through ports** — hardcoded `oldPresetKey='unknown'` and `openPositionCount=0` stubs removed
  See [012-tool-context-wiring.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/012-tool-context-wiring.md).

- **Authoritative Binding Runtime Consumption & Transition Reload (012c):** Wired runtime consumption of `agent_preset_bindings` and completed the preset transition actor-reload path:
  - **Shadow-mode removal** — removed stale `platformAssessment.mode` field and `recommend_only`/`apply_capable` gates; all gating now uses `platformAssessment.enabled` only
  - **Binding lookup** — `resolveAuthoritativeBinding()` queries `agent_preset_bindings` with most-specific-then-default scope fallback; `isStyleKey()` type guard validates DB-sourced data
  - **Worker `resolveActivePreset`** — authoritative binding first, unified-config fallback for fresh agents; `applyPresetToAgent` in try-catch for DCA safety
  - **Config materialization** — `materializeEffectiveConfig()` + `mappingToTechnicalConfig()` project preset→`TechnicalConfig` via `applyPresetToAgent`; Zod-validated; all `'v1'` behavior version stubs replaced with `computePresetBehaviorVersion`
  - **Actor reload** — `applyPendingConfigUpdate()` returns `Result<void>`; `getTechnicalConfig()` getter added; merged config preserves venue/filters
  - **Real `notifyActor` callback** — materializes binding config, merges with actor state, applies via config path; transition gated on actor ack; `appliedAt` only set on success
  - **Runtime visibility** — emits `agent.runtime.config_update` event (`reason: binding_changed`) on success; non-blocking
  - **M2 gate** — rejects tightening modes with `transition.unsupported_mode`; short-circuits before DB
  - **Tests** — 40 unit + 16 integration tests; all 2338 tests pass
  - **Deferred** — restart reconciliation of `applying` transitions (TODO M3), cross-worker Redis routing (TODO H3)
  See [012c-item-10-and-12-next-slice-plan.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/012c-item-10-and-12-next-slice-plan.md).

- **Scanner Pre-Check & Determistic Review Advice (010):** Replaced the placeholder `ReviewScheduler.runPreCheck()` with a real data-driven implementation that produces review advice from persisted scanner candidates without LLM calls or billing:
  - **DB schema** — new `agent_scan_candidates` table for persisting bounded scanner candidate observations with deterministic facts; new `agent_assessment_review_checks` table for durable per-agent review-cycle state with lease/recovery fields; `review_advice.check_id` links advice rows to their parent check record
  - **Scan path instrumentation** — `completeTechnicalScan()` builds `PersistableScanCandidate` entries from entry signals and exit advisories; `onPersistScanCandidates` callback persists via worker composition root
  - **Domain types** — `ActivePresetState`, `PersistedScannerCandidate`, `ResolvedReviewPreCheckPolicy`, `CandidatePreCheckOutcome`, and `ReviewPreCheckReasonCodes` in `packages/domain/src/review-pre-check.ts`
  - **Deterministic eligibility predicate** — `evaluateEligibility()` applies regime-bias, volatility, and quality checks with stable reason codes
  - **Replaced `runPreCheck()`** — reads real `agent_scan_candidates`, resolves active preset, checks fresh artifacts, cooldown, billing preflight, and the predicate; persists check records and advice rows
  - **Configuration** — `preCheck` block in `PlatformAssessorConfigSchema` and `config/default.yaml`
  - **Wired into worker** — `resolveActivePreset` and `checkBillingEligibility` callbacks; `onPersistScanCandidates` persists via `db.insert(agentScanCandidates)`
  See [010-scanner-pre-check.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/010-scanner-pre-check.md).

- **Platform LLM Preset Ranking (009):** Replaced placeholder `rankPresets()` with a platform-owned, bounded, validated LLM analysis over persisted deterministic evidence:
  - **Domain types** — `PlatformAssessmentLlmResponseSchema`, `PlatformAssessmentRankedPresetSchema`, `AssessmentCandidateDescriptor`, `validateLlmResponseSemantics()` with checks for missing/extra/duplicate candidates, bad ranks, version mismatches, and prohibited control directives
  - **Operator config** — `PlatformAssessmentLlmConfigSchema` (provider, model, timeout, token budget, retry, score bands, recommendation policy) in `PlatformAssessorConfigSchema` and `config/default.yaml`
  - **LLM ranker module** (`llm-ranker.ts`) — bounded evidence projection excluding all agent/account data; system/user prompt construction; JSON response parsing with code-fence stripping; deterministic artifact assembly (score bands, relativeUplift, recommendedPreset guarded by confidence/score policy, allowedPresets filtered by minAllowedScore)
  - **Assessor factory** (`assessor-factory.ts`) — `createPlatformAssessor()` builds a platform-owned LLM adapter using the `@herobids/llm` boundary; never falls back to agent LLM config
  - **41 unit tests** covering projection, response parsing, semantic validation, deterministic assembly, and edge cases
  - **Wired into worker composition root:** `createPlatformAssessor()` constructs at startup with provider validation (loud failure on misconfiguration); `AssessmentRequestService` created and wired into `assess_strategy_preset` tool via `setAssessmentRequestService`; evidence ports stubbed pending Plan 008
  - Removed obsolete `maxLlmCallsPerCycle` from config schema, interface, YAML, factory, and tests
  - Evidence-projection size caps: max 20 candidates, name ≤100 chars, description ≤500 chars
  - Snapshot test for exact LLM prompt projection with regression detection
  - All 210 market-intelligence tests pass; `pnpm lint` clean
  See [docs/features/2026/07/18/002-platform-preset-assessment-and-transition/009-llm-preset-ranking.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/009-llm-preset-ranking.md).

- **Real Evidence & Deterministic Scorecards (008):** Replaced all placeholder evidence in `PlatformAssessor` with auditable market evidence and deterministic dry-run scorecards:
  - **Versioned evidence snapshot types** in `@herobids/domain` — `EvidenceValue<T>` discriminated union, `AssessmentEvidenceSnapshot`, `AssessmentData<T>`, `AssessmentUnavailable`, `AssessmentMarketCohort`, `VolatilityEvidence`, `LiquidityEvidence`, `BreadthEvidence`, `ScorecardInput` with Zod schemas
  - **DB schema** (`0045`) — `evidence_snapshot`, `scorecard_snapshots`, `calculation_versions` JSONB columns on `market_assessment_runs`
  - **Market-data ports** — `AssessmentCandleSource`, `AssessmentLiquiditySource`, `AssessmentBreadthSource`, `AssessmentRegimeSource`, `AssessmentEvidencePorts` interfaces
  - **Evidence policy config** — `evidenceMaxAgeMs`, `evidenceTimeoutMs`, `candlePolicy`, `atrPolicy`, `liquidityPolicy`, `breadthPolicy`, `sourceMappings` in `PlatformAssessorConfigSchema` and `config/default.yaml`
  - **Headless `PresetScorecardRunner`** — side-effect-free dry-run of every catalog preset against the same market-data window; reuses `scoreCandidate` from `@herobids/strategy`; never instantiates actors, writes scan metrics, creates wakes, or submits decisions
  - **Rewritten `PlatformAssessor.collectEvidence()`** — port-driven evidence collection returning `Result<AssessmentEvidenceSnapshot>`; ATR/volatility computation from candle data; staleness checks; stable error codes (`assessment.evidence_unavailable`, `assessment.evidence_stale`, `assessment.scorecard_failed`)
  - **44 unit + integration tests** — stale/unavailable evidence, non-mandatory paths, Zod schema round-trips, shared artifact immunity, snapshot immutability, side-effect proof
  - **`PLACEHOLDER_REGIME` and all zero-filled placeholders removed**
  See [docs/features/2026/07/18/002-platform-preset-assessment-and-transition/008-real-evidence-and-scorecards.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/008-real-evidence-and-scorecards.md).

- **Assessment Billing Architecture (007):** Implemented authoritative billing for assessment requests:
  - **`market_assessment_requests` table** — first-class request ledger tracking every billable attempt with request IDs, idempotency keys, request-group dedup, reservation/capture/release lifecycle, daily-cap counting, LLM cost observability, and canonical identity lookups
  - **Synchronous billing helpers** in `UsageBillingRepository`: `quoteMeterCharge`, `reserveCharge` (with `SELECT FOR UPDATE`), `captureReservedAssessmentCharge`, `releaseReservedCharge` — all transactional
  - **`assessment.request` rate-card meter** — `priceMicrousd: 200000` ($0.20/request), seeded in config/rate-card defaults
  - **Settlement policy** — deterministic reserve/capture/release rules for all 7 request outcomes; `provider_failed` releases without charge but counts toward daily cap
  - **`AssessmentRequestService` rewrite** — DB-backed idempotency, cross-worker dedup via partial unique index, daily-cap enforcement (rolling 24h), cooldown enforcement, cache-hit billing, LLM token usage observability (R12)
  - **`assess_strategy_preset` tool rewrite** — thin adapter over `AssessmentRequestService`; venueFamily enforcement (R11); module-level service wiring pattern via `setAssessmentRequestService()`
  - **`callLlm` signature extended** — returns `LlmCallUsage` alongside text for per-assessment token tracking (R12)
  - **DB migration** (`0044`) — `market_assessment_requests` table with indexes/constraints, drops `market_assessment_wake_decisions`
  - **21 new unit tests** — settlement policy (8) + request service (13), all passing
  - **Default `maxReviewRequestsPerDay = 4`** (was optional), rolling 24h window (R7, R14)
  See [docs/features/2026/07/18/002-platform-preset-assessment-and-transition/007-assessment-billing-completion-plan.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/007-assessment-billing-completion-plan.md).

### Changed

- **Preset assessment tool simplification (006b):** Collapsed the preset-assessment flow from three tools to two:
  - **`assess_strategy_preset`** replaces `get_market_preset_assessment` + `recommend_preset_transition` as a single billable assessment tool accepting multiple instruments
  - **`change_strategy_preset`** replaces `apply_preset_transition` as the single apply tool
  - **Removed shadow mode** (`recommend_only` / `auto_apply`) — feature gating is now via `platformAssessment.enabled` only
  - **Multi-instrument support:** up to `platformAssessor.maxInstrumentsPerRequest` (default 3) with truncation
  - **Serial batch execution** with partial success semantics and per-instrument billing
  - **Exact transition auditability** preserved via `assessmentArtifactId` reference model
  See [docs/features/2026/07/18/002-platform-preset-assessment-and-transition/006b-followup-plan-2.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/006b-followup-plan-2.md).

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Platform Preset Assessment & Agent Strategy Transition:** Shared market assessment pipeline that ranks strategy presets per market segment, enabling agents to switch presets based on market conditions. Key components:
  - **Data model:** 5 new DB tables (`market_assessment_runs`, `market_assessment_artifacts`, `market_assessment_wake_decisions`, `agent_scan_metrics`, `agent_preset_transitions`) with foreign keys, unique constraints, and denormalized segment keys
  - **Domain types:** `MarketAssessmentSegmentKey`, `MarketAssessmentArtifact`, `PresetScorecardEntry`, transition state machine, freshness/staleness validation
  - **UnifiedAgentConfig:** `allowedPresets`, `presetTransition`, `platformAssessment` typed sections for agent-level preset policy
  - **Preset versioning:** Mechanical behavior version from normalized SHA-256 hash of behavior-affecting fields
  - **Scanner wake:** `ScannerWakeContext` refactored to discriminated union (`signal_scoring` | `preset_review` | `assessment_review`) with assessment routing
  - **Platform Assessor:** Worker-hosted scheduled coordinator with leader election, evidence collection, and budget enforcement
  - **Wake Gate:** 7-rule evaluation with materially-better threshold model, consecutive confirmation, and operator-configurable defaults
  - **Transition tools:** `get_market_preset_assessment`, `recommend_preset_transition`, `apply_preset_transition` (v1: `entries_only`, `entries_and_tighten_existing`)
  - **Shadow mode:** `recommend_only` gate blocks live transitions until validated; `config/default.yaml` fully wired
  - **Per-symbol on-demand follow-up (G1-G6):** ReviewScheduler emits `assessment_review` wake per due interval; worker instantiates per-agent schedulers for opted-in agents; agent runtime routes `assessment_review` wakes with dedicated prompt; AssessmentRequestService calls real PlatformAssessor and persists run/artifact records
  See [docs/features/2026/07/18/002-platform-preset-assessment-and-transition/001-plan.md](docs/features/2026/07/18/002-platform-preset-assessment-and-transition/001-plan.md).

## v0.0.31 - 2026-07-18

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Hybrid prompt data enrichment:** The hybrid evaluator prompt now includes venue intelligence, richer exit-review context, scanner rejection breakdowns, and optional decision reasons. Trading-capable scout prompts now enumerate concrete escalation triggers. See [docs/features/2026/07/17/005-hybrid-prompt-data-enrichment/001-plan.md](docs/features/2026/07/17/005-hybrid-prompt-data-enrichment/001-plan.md).

### Changed

- **Email & Messaging Send Capability Split:** Separated email and messaging into distinct tool families and renamed the `gmail` system skill to `email`. Key changes:
  - `send_email` is the exclusive tool for sending email; supports optional `fromConnectionId` for multi-account selection
  - `send_message` is now user-messaging-only — email fanout has been removed from the brokered messaging path
  - Skill renamed: `gmail` → `email` (provider-neutral, capability-shaped naming)
  - Email connections surfaced in agent runtime prompt with DEFAULT marker
  - Domain protocol: `emailDelivery` removed from `SendMessagePayloadSchema`
  - Persistence: email fanout methods deprecated; legacy broker test archived
  See [docs/features/2026/07/17/007-email-and-messaging-send-capability-split/001-plan.md](docs/features/2026/07/17/007-email-and-messaging-send-capability-split/001-plan.md).

### Removed

- **Unused `providers` DB table and Gmail `gmail.readonly` scope:** Removed the unused `providers` table (its only runtime use — deriving connection capability families — is now a shared helper in `@herobids/domain`). Reduced the Gmail OAuth scope to `gmail.send` only and removed the `search_emails` tool from active exposure (skills, tool catalog, worker registry) to avoid the Google scope-verification review burden. Inbox-read returns only when scope verification is approved and the tool is intentionally re-enabled. See [docs/features/2026/07/17/006-remove-unused-provider-table-and-gmail-readonly-scope/001-plan.md](docs/features/2026/07/17/006-remove-unused-provider-table-and-gmail-readonly-scope/001-plan.md).

## v0.0.30 - 2026-07-17

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Agent Scanner Multi-Venue Signal Support (Part 1 — Orderbook Venues):** Hybrid/scanner-gated agents can now receive technical scanner signals for Bybit in addition to Hyperliquid. Includes venue-aware candidate discovery, Bybit tickers provider with execution-price resolution (fail-closed, no oracle fallback), explicit orderbook candle routing, scanner health classification (healthy_no_signal, healthy_signals, data_path_failure, overlap_skipped, no_candidates), and pricing identity preservation through scan completion. 490+ new tests across 6 test files. See [docs/features/2026/07/17/004-agent-scanner-multi-venue-signal-support/001-plan.md](docs/features/2026/07/17/004-agent-scanner-multi-venue-signal-support/001-plan.md).

- **Gmail OAuth Connection for Agents:** Users can connect their Gmail account via OAuth and agents can send email with the `send_email` tool. Includes OAuth endpoints, lazy token refresh, daily rate limiter, `gmail` system skill, and generic connection picker. (Originally shipped with a `search_emails` tool and `gmail.readonly` scope; both were removed the same day — see Unreleased.) See [docs/features/2026/07/17/003-gmail-oauth-connection/001-plan.md](docs/features/2026/07/17/003-gmail-oauth-connection/001-plan.md).

- Branding by coloring the AI in OpenAIdom

- **Hybrid Signal Deduplication:** Scanner-gated hybrid agents now skip LLM wakes when scanner signal fingerprints haven't changed. A deterministic, set-based fingerprint (top N signals bucketed by confidence + exit advisories + regime) is stored in Redis. Matching fingerprints suppress the wake — zero tokens burned on redundant evaluations. Operator-configurable via `agentRuntime.scannerSignalDedup` (enabled, topN, confidenceBucketSize, ttlSeconds). Fail-open: any Redis error or missing store falls through to normal wake behavior. See [docs/features/2026/07/17/001-hybrid-signal-deduplication/001-plan.md](docs/features/2026/07/17/001-hybrid-signal-deduplication/001-plan.md).

- **Hybrid USD-to-Base Size Conversion:** The hybrid evaluator path now converts LLM-facing `sizeUsd` to execution-facing `targetSize` (base units) before publishing decisions. Previously, the raw USD value was forwarded directly as `targetSize`, which could inflate position sizes by orders of magnitude. The fix introduces a pricing-identity sidecar (`HybridPricingIdentity`) on `TechnicalScanState`, a dedicated `resolveHybridTargetSize()` sizing helper using `PriceService.resolvePriceTarget()`, and wires it into the hybrid `submitDecision` callback in `agent.ts`. Fail-closed: stale prices, missing chain identity for DEX signals, and invalid sizes all block submission. See [docs/features/2026/07/17/002-hybrid-usd-to-base-size-conversion/001-plan.md](docs/features/2026/07/17/002-hybrid-usd-to-base-size-conversion/001-plan.md).

### Fixed

- **Telegram bot secret token leaked in API access logs.** The `x-telegram-bot-api-secret-token` request header was logged in plaintext in API container access logs, exposing the Telegram webhook secret. Added the header to Pino's redact list and added a `redactSensitiveHeaders()` serializer guard as defense-in-depth. Also redacts `cookie` and `x-api-key` headers. See [docs/bug-reports/2026/07/17/001-telegram-bot-secret-token-leaked-in-access-logs.md](docs/bug-reports/2026/07/17/001-telegram-bot-secret-token-leaked-in-access-logs.md).
- **Billing top-up packs exposed primary and fallback provider names to users.** `resolveTopUpPacks` now scopes to a single provider (subscription owner or primary), the frontend dropdown strips the provider label, and top-up checkout routes through the owning provider with transparent failover. See [docs/bug-reports/2026/07/16/002-billing-topup-packs-expose-primary-and-fallback-providers-to-users.md](docs/bug-reports/2026/07/16/002-billing-topup-packs-expose-primary-and-fallback-providers-to-users.md).

## v0.0.29 - 2026-07-16

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Hybrid system prompt in Prompt Surfaces:** The scanner-gated hybrid evaluator prompt is now persisted to Redis (`agent:prompt:hybrid:{id}`) and displayed as a "Hybrid System" tab alongside Judge/Scout prompts on the agent detail page.
- **Scanner-gated runtime hardening:** Strict persisted-config validation prevents malformed hybrid agents from starting scan loops. `StrictTechnicalConfigSchema` rejects missing `scanBatchSize`/`scanIntervalMs` at worker startup. Bounded candidate selection (volume-sorted, capped), 4-way provider eligibility classification, single-flight scan guard, global concurrency gate, and structured scan health matrix. Deterministic integration coverage proves the scanner-gated event chain (scan-completed → wake → evaluator → decision intake). 4909 tests pass. See [docs/features/2026/07/16/003-scanner_gated-must-be-working/005-scanner-gated-hardening-plan.md](docs/features/2026/07/16/003-scanner_gated-must-be-working/005-scanner-gated-hardening-plan.md).

### Changed

- **Updated tagline** from "AI crypto trader, personal assistant and more" to "Affordable AI agents that get the job done" across `auth.tagline` and `agents.subtitle`.
- **Removed `/status` and `/skills` slash commands** — both are fully covered by `/agents` (multi-agent summary) and `/info` (per-agent details including skills).

## v0.0.28 - 2026-07-16

### Fixed

- **TechnicalConfig Zod defaults not applied at DB read boundary:** `scanBatchSize` and `scanIntervalMs` were `undefined` at runtime for all hybrid agents because `getUnifiedConfig()` returned raw JSONB without parsing through `TechnicalConfigSchema`. This caused the candle-fetching loop to never execute (`i += undefined` → `NaN`) while the scan timer ran at maximum speed (~1ms intervals from `setInterval(fn, undefined)`). Added `applyConfigDefaults()` helper that parses `technical` through `TechnicalConfigSchema` and `intelligence` through `IntelligenceConfigSchema` at the DB read boundary. (8 tests + 4-scenario smoke test added). See [docs/bug-reports/2026/07/16/003-technical-config-scan-defaults-not-applied-at-load.md](docs/bug-reports/2026/07/16/003-technical-config-scan-defaults-not-applied-at-load.md).

## v0.0.27 - 2026-07-16

### Fixed

- **Redis agent stream unbounded memory growth:** `XADD` calls on `agent:inbound:*`/`agent:outbound:*` streams never capped stream length, so streams grew indefinitely (hundreds of thousands of entries/agent within days), repeatedly exhausting staging server memory (90%+, one OOM-killed `redis-server`). Added a shared `AGENT_STREAM_MAXLEN` constant and applied `MAXLEN ~` to all 8 `XADD` call sites across `apps/api` and `apps/worker`. Also persisted `redis --maxmemory 512mb --maxmemory-policy allkeys-lru` in `docker-compose.yaml` as defense-in-depth (previously only applied ad hoc via `redis-cli` on the live server, so it did not survive container recreation). See [docs/bug-reports/2026/07/15/001-redis-agent-outbound-streams-unbounded-memory-exhaustion.md](docs/bug-reports/2026/07/15/001-redis-agent-outbound-streams-unbounded-memory-exhaustion.md).

## v0.0.26 - 2026-07-16

### Fixed

- Fixed telegram messaging by dropping `/api` from url prefix.
- **Hybrid agent `technical.filters` never populated:** All hybrid agents crashed on every scanner tick because `unifiedConfig.technical.filters` was never written during agent create/update. The API now derives `venue` and `venueType` from the agent's Hyperliquid connection provider and populates `filters` in both POST and PATCH handlers. PATCH also falls back to existing active connections when `connectionIds` are omitted. Added defensive `undefined` guard in `discoverCandidates` as belt-and-suspenders. (5 tests added)

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Technical Scanner Data Inputs for Agents:** Wired market data sources (Hyperliquid asset contexts via `discoverCandidates`, Binance candles via `fetchCandles`) and per-agent `TechnicalConfig` into `AgentTradingActor`. Hybrid/scanner_gated agents now receive pre-scored signals from the technical scanner loop. Zero new files, zero schema changes — pure integration wiring in `apps/worker/src/index.ts`.
- **Scrapfly Proxy for Forex Factory (Cloudflare Bypass):** Route the Forex Factory economic-calendar scrape through Scrapfly's Scrape API with Anti-Scraping Protection (ASP) to bypass Cloudflare blocks on cloud/datacenter IPs. Generic `createScrapflyFetch()` helper in `@herobids/market-data` for future scrapers. Config at `marketData.scrapfly` (non-secret knobs only; API key follows `TAVILY_API_KEY` pattern — raw env passthrough). Bumped `forexFactory.requestTimeoutMs` from 15s to 60s to accommodate ASP latency.
- **Background Economic Calendar Refresh:** Decouple the economic calendar fetch from the agent tick loop. The worker process now runs a background interval (`refreshIntervalMs`, default 6h) that fetches via Scrapfly and writes to a shared Redis cache. Agent ticks read exclusively from cache (`cacheOnly` mode, sub-millisecond) — they never block on a network call for economic calendar data. Extracted `createLlmCalendarParser()` to `@herobids/market-data`. Removed `fetchHttp1` and Scrapfly wiring from the agent container.
- **Structured Economic Calendar Parsers:** Replaced fragile regex-based HTML table extraction with `node-html-parser` DOM parsing. Three parsers: `createDomCalendarParser()` (pure DOM, ~10ms, zero cost), `createLlmCalendarParser()` (refactored to use DOM for table selection), and `createFallbackCalendarParser()` (DOM first, LLM fallback — the default). Common case: DOM succeeds in <10ms with no LLM call. Uses actual Forex Factory class names (`calendar__table`, `calendar__row`, `universal-impact__impact-*`).

## v0.0.25 - 2026-07-14

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Telegram Agent Slash Commands:** Full command surface for agent discovery, status, and lifecycle control via Telegram. 16 commands across 5 categories: Help (`/help`), Discovery (`/agents`, `/status`, `/info`, `/skills`, `/log`, `/connections`), Lifecycle (`/start`, `/pause`, `/resume`, `/stop`, `/restart`), Config (`/mode`, `/connect`, `/disconnect`), and Messaging (`/to`). Includes one-time setup link flow for secure connection creation without secrets in chat. Commands register via Bot API `setMyCommands` at startup. 54 new tests.

### Changed

- **Agent shadow mode:** Removed the admin-only restriction for selecting `shadow` execution mode in agent create/edit flows and agent API validation.
- **Execution mode UX:** Simplified agent execution mode of `live`, `paper`, and `shadow`. The frontend and public docs only show `Live` and `Test`. The API accepts `test` (maps it to either `shadow` or `paper`). `paper` and `shadow` remain available via the API. Updated i18n strings, public-facing glossary, user agreement, and internal tech glossary accordingly.
- **Connection requirement for live/shadow execution:** Creating or updating an agent into `live` or `shadow` execution mode now requires at least one granted connection, on both the API (create, PATCH, PUT) and the create-agent UI. Closes a gap where a venue-only selection with no granted connection could produce an agent with a venue-backed execution mode but no execution context to resolve at runtime. The create flow now sends the selected venue to the API so `test` can resolve to `shadow` even before a connection is granted, and the edit modal no longer risks clearing existing connections while they are still loading.

## v0.0.24 - 2026-07-13

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Documents for Agents (v1):** Text-first document support for agents — upload documents via web UI or Telegram, automatically extracted and materialized into agent workspace. New `@herobids/documents` shared package, `agent_documents` DB schema, API endpoints, runtime materialization, Telegram document ingest, and shared PDF extraction. (10 of 11 rollout items complete; UI wiring pending.)

### Changed

- **Brand asset consolidation:** Removed duplicate light/dark wordmarks and compact marks. `BrandLogo` now uses a single `compact-mark.png` (dark-background icon) with CSS filter (`brightness(0)` / `brightness(0) invert(1)`) for dark/light surface visibility, and typographic text for the wordmark — eliminating the "logo + logo" duplication.
- **Favicon overhaul:** Replaced PNG favicon sets (which had poor contrast on light browser chrome) with a single set generated via RealFaviconGenerator from a solid navy-background 512px icon. Works on both light and dark browsers.
- **Platform Email Redesign (003):** Refined platform-authored email branding and structure.
  - Auth login-link email: "HeroBids" → "OpenAIdom" branding, added CTA button for sign-in, improved body copy with raw-link fallback.
  - Platform safety alerts: Telegram messages now say "OpenAIdom Safety Alert" instead of "HeroBids Safety Alert".
  - Added comprehensive test suite for `PlatformAlertService` (31 tests covering persistence, Telegram delivery, email delivery, dual-channel, event subject mapping, and edge cases).
  - Auth mailer tests now assert HTML content structure, CTA presence, and brand colors.
  - Wired `wordmark-dark.png` brand asset into email renderer via new `alerts.email.brandImageUrl` config field, falling back to typographic header when unset.
  - `PlatformAlertService`, `AgentMessageBroker` (billing), and `createAuthMailer` all pass `brandImageUrl` through to `renderEmail()`.
  - Default configs: staging → `staging.openaidom.com`, production → `openaidom.com`.

## v0.0.23 - 2026-07-13

### Fixed

- maintenance restart script

## v0.0.22 - 2026-07-13

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **OpenAIdom Brand Rollout (9 slices):** Introduced OpenAIdom as the customer-facing brand across the web app, platform-authored email, and public documentation while keeping internal engineering names unchanged.
  - Slice 1: Asset intake and brand contract (`apps/web/public/brand/`, `apps/web/src/brand/tokens.ts`)
  - Slice 2: Shared `BrandLogo` component (`apps/web/src/brand/BrandLogo.tsx`) — mark, wordmark, mark+wordmark, typographic fallback, light/dark variants
  - Slice 3: App shell (sidebar, mobile top-bar) and auth/public surfaces (login page, PublicLayout) switched to branded component
  - Slice 4: Browser metadata — favicon, `site.webmanifest`, document title, social/share meta tags
  - Slice 5: Theme token alignment — `--brand-*` hex tokens → `--color-*` aliases in `apps/web/src/styles.css`, teal-forward palette replaced with navy/indigo
  - Slice 6: Branded platform email shell (`packages/domain/src/email/renderer.ts`) with HTML + plain-text fallback
  - Slice 7: Auth login-link mail, billing notifications, and safety alerts migrated to branded renderer
  - Slice 8: Public docs and customer-facing copy — 13 markdown files updated; dual-label "OpenAIdom," for company/legal pages
  - Slice 9: Internal documentation — post-implementation asset map, cross-linked domain rollout plan, intentionally-preserved-names catalog, runbook verification, CHANGELOG entry (see [preserved-names catalog](./docs/features/2026/07/12/002-openaidom-brand-rollout/001-plan.md#intentionally-preserved-internal-herobids-names))

### Changed

- Evaluation narrative prompt now surfaces agent memory, watch state, and tool failure patterns from Redis snapshot without truncation, and asks targeted coverage/instrumentId questions.

## v0.0.21 - 2026-07-13

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.
- Agent-direct protection alignment: native per-trade exit levels now count as active-session coverage, preventing repeated `open_position_uncovered` judge escalations.
- Canonical `instrumentId` preservation across agent-direct private-stream updates, restart rehydration, and decision intake.
- Truthful `list_positions` payload with separate `symbol`, `instrumentId`, `venue`, `stopLoss`, and `takeProfit` fields.
- Fail-closed rejection of unmatchable protective watches (`stop_loss`/`take_profit`/`exit` without instrument or position linkage).
- New `[NATIVE_PROTECTED]` and `[PROTECTED]` coverage labels in runtime context.

### Changed
- `watch_token` now rejects protective-purpose watches that cannot be linked to a canonical instrument or live position.
- Protective auto-link now succeeds only on exact canonical `venue + instrumentId` matching; symbol-based retry fallback removed.
- `parseWatch()` no longer repairs malformed structured watches by defaulting missing `purpose` to `'alert'` — `purpose` is now required in persisted structured watches.
- `list_positions` returns canonical `instrumentId` (nullable) instead of mislabeling `symbol` as `instrumentId`.
- `submit_decision` `stopLoss`/`takeProfit` descriptions updated to accurately reflect active-session-only protection scope.

### Fixed
- Agent-direct positions no longer lose canonical `instrumentId` through private-stream persistence, restart rehydration, or intake resolver rehydration.

## v0.0.20 - 2026-07-12

### Fixed

- google login
- cost benchmark

## v0.0.19 - 2026-07-11

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.
- **Hybrid Mode Split (`capabilityMode` / `hybridMode`):** Replaced implicit hybrid derivation with explicit `capabilityMode` (`'intelligence'` | `'hybrid'`) and `hybridMode` (`'mixed'` | `'scanner_gated'`) fields on agents.
  - **Domain:** `CapabilityModeSchema`, `HybridModeSchema` with cross-field validation (hybrid requires technical config; intelligence rejects hybridMode).
  - **DB:** Migration 0040 stamps correct defaults on existing agents; repository applies `'mixed'` default at read/write time.
  - **API:** POST/PATCH accept and validate both fields with proper mode transitions and orphaned field cleanup.
  - **Runtime:** `scanner_gated` agents suppress non-scanner market wakes (watch_threshold, discovery_delta, regime_change); route all trading turns through hybrid evaluator; reminders/user messages still processed normally via scout/judge.
  - **Web UI:** Hybrid mode selector in agent form; wake sources hidden for scanner_gated agents; capabilityMode derived from technicalPreFilterEnabled + trading skill.
  - **Cleanup:** Removed dead `'technical'` and `'both'` capability mode values.
- **Adaptive Reasoning Toggle:** Per-agent `adaptScoutReasoning` / `adaptJudgeReasoning` booleans that control whether reasoning levels act as ceilings (adaptive, default) or fixed levels. When adaptive is off, `classifyTickThinking` and `applyReasoningCeiling` are skipped — giving deterministic, cost-predictable reasoning with zero runtime variance. Controls are exposed in Settings (all users) and automatically stamped into agent `runtimePolicyOverrides` at creation/update.
- **New-User Link + Unique Username:** Added optional registration affordance to the login-link-first auth screen
  - `users.username` column (non-null, unique) with migration
  - `New user` toggle on login page reveals optional username field
  - CTA changes to `Send registration link` when in new-user mode
  - Username validation (3-30 chars, lowercase letters/digits/underscores)
  - Username availability check + Redis reservation during link send
  - Auto-generated unique username with retry-on-conflict for unset usernames
  - Humanized displayName derivation from username at account creation
  - Username generation for OAuth-created users
  - `username` exposed on `GET /auth/me`
  - 12 new auth tests covering validation, reservation, callback, and OAuth paths

## v0.0.18 - 2026-07-11

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.
- **Login-Link-First Auth UX:** Replaced the login/register toggle with a single email-first screen. Email login links are now the primary auth path, with password sign-in available as an inline fallback. New `POST /auth/send-login-link` and `GET /auth/login-link/callback` endpoints with Redis-backed one-time tokens, resend cooldown, and rate limiting. Google OAuth unchanged.
- **Agent Email Delivery UX:** Users can now control whether their agents email them
  - Account-level default in Settings (Agent Email Delivery card)
  - Per-agent tri-state override in create/edit form: inherit / allow / disable
  - Worker now resolves effective policy: agent override → user default → system default (enabled)
  - `messageClass` no longer gates email delivery; `emailDelivery: "if_allowed"` is the sole opt-in
  - `routine` messages can now trigger email when explicitly requested
  - Email delivery feedback in agent message list: sent / skipped-policy / not-configured / no-recipient / failed
  - `messageClass` badges in message list: alert (amber), reminder (blue), routine (silent)
  - New DB migration: `users.notificationPreferences` JSONB column
- LLM reasoning-mode controls: users can now set scout/judge reasoning levels (none/low/medium/high) in User Settings and per-agent\n  - Provider layer modernised to use unified reasoning parameter (OpenRouter/Anthropic standard)\n  - Model-aware mapping: effort-based for Fable 5/Sonnet 5/Opus 4.7+, token-budget for legacy Claude\n  - Reasoning level dropdowns in Settings, Agent Create/Edit, and Runtime Policy section\n  - Reasoning levels stored as runtime policy overrides with style-based defaults\n  - Operator-configurable ceilings (scoutReasoningMax, judgeReasoningMax)

## v0.0.17 - 2026-07-10

### Fixed

- **`get_account_summary` executionMode fallback:** When `agentConfigOps` is unavailable or returns no config, the tool now falls back to `ctx.executionMode` (always set by the agent runtime) instead of returning `"unknown"`. Agents will now always see their actual execution mode.

## v0.0.16 - 2026-07-09

- **Remove Mission Control — Consolidate into AI Agents Page:** Deleted the `/mission-control` dashboard page and moved its widgets (5 metric cards, setup card, activity feed, setup modals) into `/agents`, making it the single home for authenticated users. Added a public landing page placeholder at `/` for unauthenticated visitors. Backward-compat redirect from `/mission-control` → `/agents`. Removed Mission Control nav item from sidebar; AI Agents is now the default. Updated all redirect targets, i18n keys, E2E tests, and spec file names accordingly.

- Change `marketIntelligence.wakePolicy` from `batched` to `context` for `discovery_delta`
- **Macro-Economic Context Block:** Inject upcoming high-impact economic events (FOMC, NFP, CPI, etc.) into trading agents' context with zero tool calls. Dual-source (Forex Factory HTML + OHLC.dev JSON) with merge/dedupe, Redis-backed shared caching, and provider-driven context trimming. Disabled by default; enable via `marketData.economicCalendar.enabled`.

## v0.0.15 - 2026-07-09

### Fixed

- **Orchestration follow-up fixes (006-followup):** Removed duplicate termination listener from `AgentRuntimeLauncher` (already registered by `DockerRuntimeAdapter`). Added `NodeClass == "agent"` filter to `list_eligible_agent_nodes()` so the control-plane client node is never a scale-in candidate. Replaced last remaining `||` resource fallback with `??` in `nomad-runtime-adapter.ts` to preserve `0` as a valid value. Added test coverage for `buildAgentEnv` sharedServices URL construction path. Deprecated legacy `terraform.tfvars.example` in favor of per-environment templates.

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Terraform workspaces (007-terraform-workspaces):** Multi-environment state isolation via Terraform workspaces. `provision.sh` and all deploy scripts (`deploy.sh`, `push.sh`, `setup-env.sh`, `logs.sh`, `seed-admin.sh`, `reset.sh`, `reset-and-run.sh`, `maintenance-restart-from-local.sh`) are now workspace-aware — `--env staging|production` automatically selects the correct Terraform workspace and resolves the matching server IP. SSH key auto-detection falls back to `${HEROBIDS_ENV}.tfvars` when `terraform.tfvars` is absent. Includes a one-time migration procedure for existing staging state, `.gitignore` for workspace state files, and updated README/smoke-test documentation.

- **Agent PnL Display (006-agent-pnl-display):** Aggregate and per-agent realized PnL across three surfaces: Mission Control homepage (Total Realized P&L metric card), Exposure page (aggregate PnL summary header), and Agent list (per-agent P&L, trade count, and win rate on each AgentSummaryCard). Backend adds `GET /agents/performance` bulk endpoint and `totalRealizedPnl` to `GET /dashboard/overview`. Frontend adds shared `formatPnl`/`pnlColor` helpers and full i18n support (en/ar/hi) with ICU plural syntax.

- **Wake-Driven Cost Reduction (005-wake-cost):** Three-layer wake policy to reduce unnecessary LLM invocations. Source-scoped cooldowns (Part A) prevent low-urgency discovery events from throttling urgent watch-threshold wakes. Mode-based delivery (Part B) adds `wake`, `batched`, and `context` delivery modes — `context` mode emits market events without triggering `agent.wake`, storing them as structured pending context that appears in the next tick prompt and prevents `context_unchanged` skips. Per-agent wake subscriptions (Part C) let agents filter which monitor-owned sources they receive via `wake_preferences` JSONB, exposed through API and UI with Redis-backed real-time routing.

- **Nomad agent orchestration (004-orchestration):** Agents now launch on a Nomad cluster instead of the worker's local Docker daemon, enabling multi-node horizontal scaling. Includes: Nomad runtime adapter (Phase 4), per-tier resource profiles with soft overcommit (Phase 5), autoscale-out via flock-guarded Terraform (Phase 6), nightly conservative scale-in and placement-failure safety net (Phase 7), admin email alerting for scaling failures (Phase 8), and staging/production runbooks with explicit rollback procedure (Phase 9). Control plane remains on Docker Compose; agent nodes are stateless, disposable Nomad clients on a private Hetzner Cloud network.

- **Staging environment:** Split the single-environment deploy model into separate staging and production environments with isolated infrastructure, secrets, domains, and runtime policy. Staging runs with `NODE_ENV=staging`, mock billing, and live trading disabled by default. Production runs with `NODE_ENV=production` and enforces non-mock billing. Includes separate compose overlays (`docker-compose.staging.yaml` / `docker-compose.prod.yaml`), Caddyfiles (`Caddyfile.staging` / `Caddyfile.prod`), env file conventions, Terraform variables, and staging config validation tests.

## v0.0.14 - 2026-07-08

### Fixed

- docs/bug-reports/2026/07/08/001-watch-digest-unknown-blocks-tick-gate.md

### Changed

- **Billing page simplification:** Replaced the four-field AI Usage stat grid with a visual `CreditGauge` component showing a progress bar, remaining credit, usage breakdown, and status badge. Detail sections (spend controls, usage filters, ledger, events, periods, breakdowns) are now collapsed behind a "View details" toggle, making the default view significantly shorter. No backend changes required.

## Added

- Option to search skills on the skills page
- Option to search skills when creating/editing agents

## v0.0.13 - 2026-07-08

### Fixed

- **Watch coverage auto-link:** `watch_token` now auto-derives `coverage.positionKey` when the agent creates a protective watch (`stop_loss`, `take_profit`, `exit`) without explicitly providing `coverage.targetPosition`. Resolves the agent's open position by venue + symbol and links the watch automatically. Prevents the escalation loop where `open_position_uncovered` forces the judge on every tick despite protective watches existing.

## v0.0.12 - 2026-07-08

### Removed

Removed links to the following from the sidebar: Trading Setup, Exposure, Activity, Outcomes

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Billing Ledger read path:** New `GET /billing/ledger-entries` API endpoint, repository method, API client, and "Billing Ledger" card in the billing page. Shows every financial movement (credits, debits) in chronological order with direction filtering and pagination.

- **LLM Cost Reduction — Complete Tick Gate Fingerprint:** Expanded `shouldSkipTick` context-hash gate with watch summary, wake signal, and risk/playbook digests. Uses `__unknown__` sentinel for unavailable data. Zero additional I/O. Preserves all safety valves.
- **LLM Cost Reduction — Bot Config Preflight on Start:** Added `BotConfigSchema` validation before marking bots running in both agent broker and API start paths. Prevents invalid persisted config from entering start→fail→retry cycles.
- **LLM Cost Reduction — Atomic maxBots Budget Guard:** Transaction-based atomic enforcement with `SELECT ... FOR UPDATE` on agent row. Applied to create, start, and API-triggered lifecycle paths. Reclaim exempt. Config-driven defaults.
- **Session Circuit Breaker & Non-Wakeable Events:** New `SessionCircuitBreaker` state machine suppresses LLM invocations during unrecoverable error/drift loops. Tracks `strategy_error`, `strategy_fatal`, `drift_detected`, `stream_disconnect`. Configurable under `agentRuntime.sessionCircuitBreaker`. Estimated 40-60% token reduction for pathological sessions.
- **Bot create custom strategy config:** Added a "Custom" card to the bot strategy preset grid. Selecting "Custom" reveals `BotCustomConfigSection` with structured fields for strategy type, signal bias, candle parameters, exit targets, position sizing, and risk guardrails — no JSON editing required. Swap venues hide candle-based fields and show an informational notice. Pre-populates from the first loaded preset for a familiar baseline. Includes blur-triggered inline validation with NaN guards. Resets to defaults when switching away from custom mode.
- **Watch system redesign:** Consolidated watch types into single canonical module (`watch-types.ts`). Added structured purpose and coverage metadata to watches. Added canonical instrument identity resolution at watch creation. Extended wake payload schemas with purpose, instrument identity, and position keys. Implemented position coverage evaluation with 3-tier matching. Replaced blanket open-position escalation with coverage-aware gating. Added stale coverage detection and escalation. Tightened runtime summaries with purpose prefixes and coverage status blocks.

## v0.0.11 - 2026-07-07

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- coinmarketcap env key egistry arity and documentation
- **Per-trade stop-loss and take-profit (complete):** Agents can now set `stopLoss` and `takeProfit` price levels on every `submit_decision` that opens or increases a position. Levels are validated against mark price at intake, stored in decisions metadata, and monitored via a 5-second periodic loop. Post-implementation gaps resolved: reminder messages now surface in the tool reply, `stopLossPct` removed from agent-visible surfaces, market feeds bootstrapped for paper-mode rehydrated positions on restart, exit-level rehydration lifecycle-bounded by `position.openedAt` to prevent stale levels from prior positions.
- **Venue symbol validation at decision intake:** Agents can no longer submit decisions for symbols that don't exist on their bound venue. An in-memory `VenueInstrumentCache` validates every incoming `instrumentId` against venue-provided symbol lists before the decision reaches the executor. Rejects unknown symbols with `instrument_unknown` code. Supports Hyperliquid, Bybit, and Jupiter venues with per-venue symbol normalization. 1inch is intentionally excluded (universal aggregator — any token is valid). Includes periodic 60-minute cache refresh and non-blocking `instruments` table population (orderbook venues only) for operator visibility.
- **Analytics filters parity:** Added `symbols` filter and `symbol` groupBy to analytics API. Filter by instrument to see which are profitable. `groupBy=symbol` aggregates P&L per symbol (skips journal events which lack symbol). Added `exitReasons` filter and `exitReason` groupBy — filter by closure reason (`signal_lost`, `parabolic_move`, etc.) to understand why positions close. Added `exitReason` column to `positions` table (migration `0034_elite_la_nuit`), stamped from decision `metadata.reason` on close.
- **Watch token discovery and pinning:** `watch_token` now accepts `chain: "any"` for cross-chain discovery. The system resolves the asset once at creation time and pins the watch to a concrete identity (chain + address). Future price checks use the pinned identity, preventing silent drift when market liquidity shifts between chains. Legacy watches are lazily repaired on first `check_watches` evaluation. `get_price` behavior remains unchanged for one-shot discovery.
- **Trading session presets:** Named market-window shortcuts (Asia, London, NY Morning/Mid/Afternoon) in the agent form's "Allowed active hours" control. Sessions are stored as semantic names and resolved to UTC with DST awareness via `Intl.DateTimeFormat('America/New_York')`. Only shown for trading agents.
- Glossary
- Agent evaluation: `unified-agent-config.json` downloadable artifact containing the agent's current persisted unified config at evaluation time
- **Agent stop cascades to bots:** When an agent is stopped, all running agent-created bots are cascade-stopped via `AgentHealthMonitor` (primary UI/API path), `onSessionStopped` callback (supplemental), and `DockerAgentManager.onAgentCrashed` (crash path). Periodic `botOrphanSweepInterval` reconciliation sweep catches missed orphans. Configurable via `worker.agents.botOrphanSweepIntervalMs`.
- E2E journey 17: bot creation modal interactions — page render, empty state, disabled submit without connection, cancel dismiss (UAT I-01, I-02, I-04)

### Changed

- **Eliminate static LLM pricing (ADR 001):** All provider model pricing (OpenAI, Anthropic, DeepSeek, Google) now cross-referenced from the OpenRouter `llm_pricing_snapshots` table instead of hardcoded YAML.
- **Restructure public content to `{lang}/{type}/` layout:** Content files moved from `content/{type}/{locale}/` (and flat `content/{type}/` for English-only) to the standard `content/{locale}/{type}/` layout. `loadContent()` simplified to a single unified path. All 14 markdown files now live under `content/en/`.
- **API key gating:** `GET /ai/available-models` now hides providers without a configured `LLM_API_KEY_<PROVIDER>` or generic `LLM_API_KEY` environment variable (ollama exempt).
- **Locality gating reverted:** Dev-only provider gating restored to `NODE_ENV`-based check. Removed hostname inspection (`isLocalProviderEndpoint`) and `llm.catalog.locality` config key.
- **Single-provider UI mode:** When only one LLM provider is available, the provider dropdown is auto-selected and hidden in the UI.
- **Relaxed provider schema:** `ProviderConfigSchema` now supports `pricingSource: 'openrouter' | 'inline' | 'none'` to control pricing origin.
- **Venue-aware bot symbol field:** The bot creation modal now adapts the symbol input label and placeholder based on the selected connection's venue type — "Instrument (e.g. WETH/USDC)" for swap venues (jupiter, 1inch) and "Symbol (e.g. BTC-PERP)" for orderbook venues (hyperliquid, bybit).

### Removed

- **Legacy `maxDrawdown` from agent-facing surface:** The absolute USD `maxDrawdown` field was removed from agent API schemas (create/update/interactivity), risk-defaults response, export config, client types, form state, UI components, locale strings, worker risk limit construction, and domain tool types. The canonical agent drawdown control is now exclusively `maxDrawdownPct` (percentage). The operator ceiling (`agentRiskDefaults.maxDrawdown`) is still used internally as a safety net for non-agent flows.
- `seedStaticPricing()` function and its worker startup call — static YAML prices are no longer seeded into the DB.
- **"Advanced: raw JSON config" toggle from bot creation:** The raw JSON editor escape hatch was removed from the bot create modal to simplify UX and align with agent creation. Strategy config is now exclusively preset-driven. Power users can use the API directly.

### Fixed

- Bot creation submit button now correctly disabled when the symbol field is empty, matching the backend `symbol: z.string().min(1)` requirement and preventing guaranteed 400 errors.

## v0.0.10 - 2026-07-06

### Fixed

- Fix llm billing, by using approximation where necessary.

## v0.0.9 - 2026-07-06

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.
- Bot strategy error circuit breaker: consecutive `strategy.config_invalid` (1 failure) or `strategy.execution_error` (5 failures) auto-halts bot, emits `strategy.fatal`, notifies agent.
- `agentRiskDefaults.maxDrawdown` operator config field, split from `dailyLossLimit`.
- `agentRiskDefaults.botConfigInvalidHaltThreshold` and `botExecutionErrorHaltThreshold` config fields.
- `strategy.fatal` journal event type.
- `executionTimeoutMs` on `DecisionIntakeDeps` — executor calls now have a configurable timeout guard (default 30s).
- Redis equity cache (`equity:{actorId}` hash) — worker writes equity snapshot after each decision; `get_risk_limits` reads live drawdown from Redis.
- `get_risk_limits`: added `maxDrawdown` to limits response and `source` field to `dailyLoss` and `drawdown` runtime sections.
- DB migration `0032_opposite_photon.sql` — adds `max_drawdown` column to `agents` table.
- Optional prompt template for skills
- Optional prompt hint for skills

### Fixed
- Shadow/paper reconciliation: reconciler is no longer started for non-live execution modes, eliminating false-positive `reconciliation.drift_detected` events.
- `list_bots` data shape: broker path now emits `{ ok, bots: [] }` (matching the direct tool path), fixing empty "Managed Bots" in agent context.
- `DATABASE_URL` forwarding: logs a prominent warning when absent from worker env instead of silently skipping.
- Risk limit transparency: `maxDrawdown` is no longer silently aliased from `dailyLossLimit` — each has independent enforcement with separate config fields.
- Evaluator tool failure attribution: split by `actorType` — agent tool failures and bot strategy errors are now tracked independently.
- `submit_decision` sync reply: `accepted` is now emitted only after execution completes successfully, preventing false-positive acceptances when execution fails.

### Changed


- Move skills section from advanced section to main section of create/edit agent form

## v0.0.8 - 2026-07-05

### Fixed

- Billing: fix LLM usage pricing for cached input tokens and dated OpenRouter model IDs, including rate-card matching and cache-read pricing ingestion

## v0.0.7 - 2026-07-03

### Infra

- Worker: wire `DockerAgentManager.reconcile()` into a 60 s timer so orphaned agent containers are cleaned up automatically

- Docker: shared `build-shared` stage compiles 7 packages once for both `api` and `worker`, halving build time and peak memory on the Hetzner server; removed post-deploy `docker builder prune -af` that was destroying build cache after every deploy

### Fix

- Admin display of app version
- Admin display of container stats

## v0.0.6 - 2026-07-03

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Prompt Context Enrichment** — Operator-configurable prompt enrichment system (`promptStyle: 'enriched'`) that injects additional context into agent LLM prompts:
  - Auto-injected agent memory in both tick and hybrid evaluator prompts (configurable inline key limit)
  - Judge response history displayed in hybrid evaluator prompts for decision continuity
  - Trading config reference block (execution mode, risk limits) in tick prompts
  - Queued wake signals surfaced between ticks
  - Wake trigger emphasis instruction appended to watch/discovery/regime change contexts
  - Chronological activity timeline interleaving user messages, memory writes, and judge decisions
  - All knobs configurable via `agentRuntime.promptEnrichment.*` in operator config; `promptStyle: 'classic'` bypasses all enrichments for side-by-side regression testing
  - Fixed hardcoded `slice(-10)` judge history limit → configurable `tickMaxDisplayed`

- **LLM Token Optimization** — Three targeted changes to reduce LLM input/output token waste:
  - **Compact number formatting** (`fmtNum`/`fmtUsd`): K/M/B/T suffixes replace verbose `toLocaleString()`/`toFixed()` for USD values ≥10K in agent prompts (~30–40% token reduction in market-data sections).
  - **Output `maxLength` constraints**: `rationaleSummary` capped at 400 chars (schema-level); LLM `reasoning` field truncated to 80 chars with prompt instruction.
  - **`stripEmptyValues()` utility**: Removes `null`/`undefined`/`""` keys from LLM output objects before Zod validation, preventing parse failures when LLMs emit empty optional fields.
- **Agent Bot Mode Escalation Guard** — Shared `checkModeEscalation` helper prevents agents from creating or adjusting bots to an execution mode that outranks the agent's own. Enforced in both the broker (`manage_bot` path) and the direct `adjust_bot_config` tool. Adds `executionMode` to `ToolContext`, stores sanitised tool-call arguments in `agent_messages` for retrospective audits, and notifies agents when a user patches their bot's config via the API. The evaluate-agent skill now includes execution-mode coherence checks and separates policy anomalies (HIGH) from operational anomalies.
- **Style-Based Strategy Presets** — YAML-driven presets with `percent_equity` sizing, backend loader + API (`?style=`), frontend style selector, and DB migration (0029). Economy/Standard/Premium tiers replace hardcoded STRATEGY_PRESETS.
- **Strategy Preset Agent API** — Agent create/update endpoints accept `strategyPreset` to resolve and persist style-based preset config (technical, execution, risk). Explicit user overrides take precedence over preset defaults.
- **Agent Response Metadata** — Agent GET responses now include `strategyPreset` provenance from `unifiedConfig.metadata` for round-trip editing.

### Changed

- **Agent Preset Contract** — `applyPresetToAgent()` now uses `fixedPositionSize` (matching `UnifiedAgentConfigSchema`) instead of `positionSize`. DCA presets are rejected for agent application.
- **DCA Runtime Parity** — DCA strategy supports `amountPerBuyMode: 'percent_equity'` with equity-aware sizing at runtime, matching preset YAML semantics.
- **Web Agent Form** — Backend-driven strategy preset selector is now the single preset surface. The legacy frontend-only `TECHNICAL_PRESETS` system (`technical-presets.ts`) has been removed; `TechnicalConfigSection` is now a pure raw-parameter editor for custom mode. Preset-managed agents round-trip correctly in edit (preset provenance is hydrated from `unifiedConfig.metadata`), the preset tier label reflects the agent's actual style, manual edits flip the form to `custom`, and `PATCH strategyPreset: null` cleanly strips preset-managed `metadata`/`execution` while preserving technical config.

## v0.0.5 - 2026-07-01

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- Improved ux for connecting agents to external platforms

## v0.0.4 - 2026-06-31

### Fixed

- Bug which mis handles min hold duration

## v0.0.3 - 2026-06-31

### Changed

- Improved UX

## v0.0.2 - 2026-06-30

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.
- **Agent Evaluation (Level 2 — Frontend)** — User-facing UI for evaluation history and triggers
  - Added evaluation API methods to `apps/web/src/lib/api-client.ts` (`list`, `get`, `trigger`, `listArtifacts`, `getArtifactUrl`)
  - Created `AgentEvaluations` component with collapsible `<details>` section, run list with status/scores, inline scorecard, findings table, and artifact downloads
  - Created `AgentEvaluationReport` component for inline Markdown report rendering using `react-markdown`
  - Integrated `AgentEvaluations` section into `AgentDetailPage` (after Activity Timeline)
  - Added i18n keys under `agents.evaluations.*` namespace
  - Added `@herobids/domain` as a workspace dependency of `@herobids/web`
- **Agent Evaluation (Level 1)** — Full implementation across 10 phases
  - Phase 0: Extracted reusable data loaders (`loadAgentFills`, `loadAgentJournalEvents`, `loadAgentRuntimeSessions`, `loadAgentPositions`, `loadAgentBotIds`) from `apps/api/src/routes/exports.ts` into `packages/db/src/agent-evidence-loaders.ts`
  - Phase 1: Defined core evaluation contracts in `packages/domain/src/agent-evaluation.ts` (`EvaluationScope`, `EvaluationRunRecord`, `EvaluationScorecard`, `EvaluationArtifactStore`, etc.)
  - Phase 2: Created `agent_evaluations` table (migration 0024), repository (`resolveScope`, `createRun`, `markRunning`, `markSucceeded`, `markFailed`, `markTimedOut`), and shared job contract (`EvaluationJobData`)
  - Phase 3: Built `EvaluationRuntime` class (BullMQ Worker pattern) with no-op handler, wired into worker startup/shutdown
  - Phase 4: Implemented `FsEvaluationArtifactStore` in `packages/db/` (shared by API + worker)
  - Phase 5: Evidence assembler — orchestrates shared loaders and writes artifacts to store
  - Phase 6: Deterministic analyzers — core (session health, tool failures, cost, persistence), trading (drawdown, expectancy, hold time, rate limits), security (secret leakage, thinking traces)
  - Phase 7: Report renderer (pure Markdown from scorecard), redaction layer, `runEvaluation()` orchestrator
  - Phase 8: API routes — `POST /agents/:id/evaluations` (trigger), `GET` (list/status/artifacts/download), scope-aware dedupe (409), `allTime` opt-in gating
  - Phase 9: Structured pino logging throughout pipeline, dead-run reaper (periodic 60s sweep for stale `running` evaluations)
- Configuration: `evaluation` section in `config/default.yaml` with `concurrency`, `maxRuntimeMs`, and `thresholds`
- **Narrative LLM Selection** — Full implementation across 5 phases
  - Phase 1: Extracted `resolveEffectiveLlmSelection` and `resolveAgentCostProfile` from worker into `packages/domain/src/` (shared by API + worker)
  - Phase 2: Extended evaluation request and job contracts with `NarrativeLlmRequest` (caller-facing) and `ResolvedNarrativeLlmConfig` (worker-facing) types
  - Phase 3: Narrative LLM resolution at enqueue time in API — resolves provider/model via agent modelPolicy + user AI defaults + cost profile, validates against providersYaml, derives baseUrl
  - Phase 4: Worker narrative generator (`generateEvaluationNarrative`) — LLM-powered commentary using scorecard + top findings, best-effort with temperature=0 and toolChoice='none'
  - Phase 5: Billing (granular input/output token events with idempotency keys) and provenance metadata (`narrative-metadata.json` artifact)
- **Strategy Presets Expansion & Mechanical Parity** — Full implementation across 6 phases
  - Phase 0: Expanded `MechanicalParamsSchema` with VWAP, Price Action, Sentiment configs, exit targets (`stopLossPct`, `takeProfitPct`, `trailingStopPct`), and `minCandleCount`
  - Phase 1: VWAP and price-action scoring in `scoreCandidate()` with 6 unit tests
  - Phase 2: Removed momentum-to-mechanical translation bridge, simplified both `createStrategy()` factories
  - Phase 3: 7 strategy presets in web UI (momentum-day, momentum-position, swing, range, contrarian, scalper, dca) with mechanical-format params
  - Phase 4: Blueprint presets aligned with mechanical-format params (7 presets including momentum-position)
  - Phase 5: `DcaStrategy` implemented (timer-driven buys with `intervalMs`/`amountPerBuy`)
  - Phase 6: Sentiment threshold gating with hard-veto and boost logic in `MechanicalStrategy`
- `VwapParamsSchema`, `PriceActionParamsSchema`, `SentimentConfigSchema` in domain config
- `DcaStrategy` class with `DcaParamsSchema` in strategy package
- **Per-agent runtime policy controls**: Agent style presets (Careful/Balanced/Bold) with configurable defaults for tool turns, LLM token limits, context budgets, trading hours, and scout hold duration. Overridable per-agent via `runtime_policy_overrides` JSONB column. Resolved policy flows from API → session manager → agent container. Operator ceilings enforced via Zod validation. Frontend style picker shows derived summary (turns × tokens × daily budget). E2E test script at `scripts/shell/tests/runtime-policy-e2e.sh`. Integration tests in `packages/domain/src/config/runtime-policy-propagation.integration.test.ts`. Full i18n coverage (en/ar/hi). Config `default.yaml` updated with per-agent model documentation.

- Birdeye market data provider: opt-in Solana-only provider for token discovery (trending), token overview, and OHLCV candles. Config-driven via `config.birdeye.*`; disabled by default; enabled-without-API-key fails fast at startup. HTTP 400 responses are treated as warn-and-skip (rate limits / unsupported tokens). Runtime failures are isolated via `Promise.allSettled` and do not block other providers.

- Bot lifecycle API endpoints: `DELETE /bots/:id`, `POST /bots/:id/stop`, `POST /bots/:id/start`

- **Tool autocomplete in skill editor (008-tool-autocomplete-skill-ui)**: `TOOL_CATALOG` in domain with all 46 agent tools mapped to categories and descriptions. `GET /api/v1/agent-tools` discovery endpoint with optional `?category=` filter and category summary. `ToolTagPicker` combobox component in shared UI kit — category-grouped multi-select with search filtering, keyboard navigation (arrow keys + Enter), removable pills, sorted output, and i18n-ready label props. Integrated into skill create composer and SkillCard inline edit form. `requiredTools` now surfaced in the UI for the first time.

- Birdeye market data provider: opt-in Solana-only provider for token discovery (trending), token overview, and OHLCV candles. Config-driven via `config.birdeye.*`; disabled by default; enabled-without-API-key fails fast at startup. HTTP 400 responses are treated as warn-and-skip (rate limits / unsupported tokens). Runtime failures are isolated via `Promise.allSettled` and do not block other providers.

- **Broker-side billing notifications**: Telegram and email notification dispatch when agents hit soft-cap (`billing.soft_limit_reached`) or hard-cap (`billing.limit_exceeded`) spending limits. Redis-based deduplication (24h TTL) prevents notification spam — users are notified once per status transition. HTML-escaped message templates include open position context for hard caps. Graceful degradation when Telegram/email/Redis are unavailable.

### Changed

- **Generalize credentials & agent connection assignment (Phase 1.7)** — Provider-driven venue type and credential field derivation
  - Added `venueType` field to `ProviderDefinition` domain type, derived from provider categories in the catalog
  - `GET /providers/catalog` now returns `venueType` ('orderbook' | 'swap' | null) for each provider
  - `AgentsPage` and `EditAgentModal` now derive venue type from the provider catalog API instead of the hardcoded `VENUE_TYPE_MAP`
  - Added `buildVenueTypeMap()` utility in `venue-mapping.ts` to construct a venue-type lookup from catalog data
  - Deprecated hardcoded `VENUE_TYPE_MAP` and `PROVIDER_TEMPLATES` in favor of API-driven data
- **Move Venue to Trading Setup (Phase 1 — Frontend)** — Venue is now derived from trading connections instead of stored in technical config
  - EditAgentModal derives venue/venueType from agent's active trading connection at save time
  - Paper mode venue dropdown shows whenever no connection is selected (not just when no connections exist)
  - Extracted `VENUE_TYPE_MAP` to shared `venue-mapping.ts` module
  - Removed unused `agents.technical.filters.venue.required` i18n key from all locales
- **Merge connections + trading_bindings** — Simplified credential→connection→agent access model
  - Merged `trading_bindings` table into `connections` (absorbed `provider_ref`, `profile` columns)
  - Dropped `agent_credentials` table — agents access credentials exclusively through `capability_grants → connections → user_credentials`
  - Renamed `user_credentials.venue` → `provider` for consistency
  - Renamed `capability_grants.binding_id` → `connection_id` with FK to `connections`
  - Renamed `bots.trading_binding_id` → `connection_id` with FK to `connections`
  - Updated all API routes, worker resolvers, runtime descriptors, domain types, web frontend, scripts, tests, and documentation
  - Simplified user flow: "Create credential → Create connection → Select connection" (no more binding step)
  - Migration: `drizzle/0026_clear_charles_xavier.sql`
- **Exact Connection Routing & Atomic Agent Assignment** — Production-hardened connection-based trading routing
  - Added `providers` table with capability definitions, `agent_connections` table for atomic agent→connection grants
  - Added `resolvedVenueAccountId` FK to `connections` — trading-ready connections carry an explicit venue account
  - Rewired bot creation (API + agent broker) to resolve venue accounts from the selected connection row only
  - Removed provider-based `(userId, provider)` venue account inference — all routing is exact by `connectionId`
  - `POST /agents` accepts `connectionIds` and creates agent + connection assignments in one transaction
  - `PATCH /agents/:id` declaratively syncs `agent_connections` rows (insert missing, revoke removed)
  - Worker startup validates `bot.connectionId` ↔ `connection.resolvedVenueAccountId` consistency; refuses startup on mismatch
  - Readiness and runtime capability descriptors derive capability families from `providers.capabilities` via `agent_connections`
  - Replaced `capability_grants` vocabulary in AGENTS.md with `agent_connections`
  - Cleaned up transition comments, dead `tradingBinding` test assertions, and unused imports from migration phases
- **Delete legacy capability_grants tables** — Safe removal after full migration to agent_connections
  - Migrated capability readiness routes from `capability_grants` to `agent_connections` + `providers.capabilities` joins
  - Deleted `grant-service.ts` and legacy bind/unbind action endpoints (replaced by declarative `PATCH /agents/:id`)
  - Moved connection revoke logic from `capability_grants` to `agent_connections` lookup
  - Fixed UI contract drift: `connectionStatus` → `status` on generic `/capabilities/trading/connections` endpoint
  - Replaced `CapabilityGrant` domain contract with `AgentConnection`; removed old schema exports
  - Dropped `capability_grant_audit` and `capability_grants` tables (migration `0028_burly_fallen_one` — IRREVERSIBLE)
  - Worker sandbox tool-policy `CapabilityGrant` type intentionally preserved (unrelated concept)
- `apps/api/src/routes/exports.ts`: agent routes refactored to use shared data loaders (reduced duplication)
- `candleLimit` default: 100 → 48
- `MechanicalParamsSchema`: `stopLossPct` and `takeProfitPct` now required (no defaults)
- `MechanicalStrategy`: uses `params.minCandleCount` (was hardcoded 20)
- Agent export endpoints (`/agents/:id/export/*`) now include agent-native fills, positions, and journal events alongside bot-owned records; added `actorType` discriminator to agent-native and bot journal queries in export bundle for actor-scope correctness.

- **Dynamic LLM Pricing**: Provider pricing sourced from PostgreSQL (`llm_pricing_snapshots`) + `config/providers.yaml`. Hardcoded `PROVIDER_DEFINITIONS` removed. OpenRouter pricing fetched hourly by worker, static providers seeded on startup. API model catalog reads from DB. Rate card seeding uses DB snapshots instead of build-time constants.

- Bot lifecycle API endpoints: `DELETE /bots/:id`, `POST /bots/:id/stop`, `POST /bots/:id/start`
- Bot lifecycle UI controls: Stop/Start/Delete action buttons on bot detail page with confirmation modals
- E2E bot trade test script (`scripts/ts/bot-trade-test.ts`) and shell wrapper
- DB timestamp invariant unit tests (6 tests)
- API endpoint functional tests for bot lifecycle
- UI interaction tests for bot detail page (11 tests)
- DexScreener boost enrichment pipeline: `fetchDexScreenerTokensByAddress` and `enrichDexScreenerBoostTokens` now enrich zero-liquidity boost/profile tokens with real on-chain pair data before the discovery threshold filter, turning three wasted DexScreener API calls into a useful discovery vector.

- Security auditor agent

- Documented the billing enforcement policy: soft cap warns without changing agent behavior, hard cap stops with explicit open-position notification, and added a public billing limits page, internal technical contract, and ADR-009 to freeze the decision.

### Fixed

- `markBotRunning` now clears `stoppedAt` to prevent inverted lifecycle timestamps on bot restart
- Worker `onStopped` callback now persists `status='stopped'` and `stoppedAt` to the database
- Bug which allowed agents excalate/increase bot execution mode e.g paper agent cannot create bot with exection mode shadow.
- `pnpm install` failure (`ERR_PNPM_NO_MATCHING_VERSION_INSIDE_WORKSPACE`) caused by prerelease version strings in workspace packages — changed all to plain `0.0.1`.

### Removed

- update_own_config tool
- Cost preset from frontend
- `momentum-to-mechanical.ts` and `.test.ts` — translation bridge deleted
- `translateMomentumToMechanicalParams` export from strategy package
This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.0.1-2026.06.26-b

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- UX improvement - agent capability filter (intelligence/hybrid) for trading agents

## 0.0.1-2026.06.26-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Unified agent form (004-unified-agent-form)**: extracted shared `AgentFormBody` component and `AgentFormState` type consumed by both create and edit flows. Field changes happen once; both screens get them. Differences injected as `ReactNode` slots (modelSlot, skillsSlot, tradingBindingSlot, tradingSetupSlot, capabilityWarning, nameAutoHint) — no mode flags in the body. Includes `agentToFormState()` converter with runtime-validated union literal fields and `intentToFormState()` for the create shell. Added UAT cases AG-E01 through AG-E10 for the unified edit form.

- **Per-agent open position escalation to judge policy**: new `openPositionEscalationToJudgePolicy` field configurable per agent (never/uncovered_or_triggered/always). Persona mapping: careful→never, balanced→uncovered_or_triggered, bold→always. Replaces hard-coded blanket escalation in scout-gating with policy-based behavior. Frontend dropdown in create/edit advanced controls with i18n support (en/ar/hi).

## 0.0.1-2026.06.25-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- Improve agent creation UX
- Improve bot management UX
- **LLM token optimization**: three-part optimization to reduce LLM costs and prevent context overflow:
  - **`maxHistoryTokens`**: dual-limit history trimming — token-budget (primary, ~4 chars/token heuristic) replaces message-count-only approach, with message-count as secondary hard ceiling
  - **Stale tool result truncation**: retroactively truncates older tool results in structured tool loops after a configurable retention window (`toolResultFullRetentionTurns`), capped at `toolResultMaxStaleChars` with `...[truncated]` marker
  - **Prompt caching**: top-level `cache_control: { type: 'ephemeral' }` on both OpenRouter and Anthropic native requests; cache-hit detection from `prompt_tokens_details.cached_tokens` (OpenRouter) and `cache_read_input_tokens` (Anthropic)

## 0.0.1-2026.06.24-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Crash telemetry**: agent runtime now writes crash records to `/workspace/crash.log` on `uncaughtException`/`unhandledRejection` with best-effort Redis publish. Includes heap usage, error stack, and agent/session IDs for post-mortem analysis.
- **Runtime block visibility in `get_risk_limits`**: the tool now returns a `runtime` object showing current state against limits — open position count/blocked, daily P&L vs loss limit, and drawdown placeholder. Eliminates the broken "call get_risk_limits → submit → rejected → call get_analytics" pattern.
- **Simplified agent creation flow**: 30+ field form reduced to essential fields (Goal, Skill Preset, Style, Capital, Telegram, Name) with collapsible Advanced Settings. Style selector (Careful/Balanced/Bold) maps to cost preset + risk tolerance + tick interval simultaneously. Agent name auto-generated from style. Inline validation on review with field-specific error messages and scroll-to-error. Capital auto-fills daily loss limit to 5%.
- **Style selector component** (`StyleSelector.tsx`): radio group with Careful/Balanced/Bold options, each with descriptions. Maps to cost preset, tick interval, daily budget, and risk tolerance via `STYLE_CONFIG`.
- **Advanced settings accordion** (`AdvancedSettingsSection.tsx`): slot-based accordion with 4 independently collapsible subsections (AI Configuration, Skills, Trading Setup, Strategy).
- **Form validation** (`form-validation.ts`): validates all fields on Review click and on-blur for numeric constraint fields. Returns field-specific error messages.
- **Style persistence**: agent `style` field (`careful`/`balanced`/`bold`) now persisted through DB schema + API + frontend. Displayed in review step with i18n labels.
- **Config-driven loss-limit ratio**: `dailyLossLimitDefaultRatio` (0.05) now sourced from `config/default.yaml → agentRiskDefaults` instead of hardcoded. Exposed via `/agents/risk-defaults` API.
- **Config-driven cost estimates**: `agentCostEstimates` section in `config/default.yaml` with realistic per-tick LLM cost values (minimal: $0.12, standard: $0.21, premium: $0.31). Exposed via API.
- **Unit tests for agent creation**: 62 new tests across 5 test files covering style mapping, agent naming, form validation, capability mode derivation, and cadence constants.

### Fixed

- **Orphaned container lifecycle**: `AgentRuntimeLauncher.stop()` and `kill()` now fall back to DB lookup → Docker stop when the in-memory handle is missing (e.g. worker restart). Health monitor calls `stop()` instead of removed `removeHandle()`. Prevents stale tick storms from containers surviving session teardown.
- **Reconciliation loop silence**: `Reconciler.runPass()` now logs warnings on null venue state, tracks consecutive null passes with a staleness counter, fires an error alert after 10 consecutive null passes (~5 min), and exposes `ReconcilerHealth` via `getHealth()` for heartbeat integration.

### Changed

- **Agent creation form restructured**: Capability mode now auto-derived from skill selection + goal. Max bots derived from user plan (not user-editable). Shadow execution mode restricted to admin users. Tick intervals aligned across frontend/cost-profile to 60/30/15 min.
- **Tick intervals updated**: preset cadences changed from 30/15/5 min to 60/30/15 min in both `agent-cadence.ts` and `cost-profile.ts` to match new Style mapping.
- **Capital field moved**: capital is now a standalone field in the main form; removed from `TradingGuardrailsFields` and `AgentControlsSection`.
- **Cost-per-tick estimates updated**: frontend `agent-cadence.ts` and worker `cost-profile.ts` now use realistic LLM pricing ($0.12/$0.21/$0.31) instead of unrealistically low heuristics ($0.002–$0.05). Threshold boundaries adjusted to ≥60min/≥30min/<30min tiers.
- **Validation constraints deduplicated**: inline `ValidationConstraints` object in Review button replaced with shared `validationConstraints` variable. `maxPositionSizePct` now enforces platform ceiling.
- **Dead i18n key removed**: `agents.controls.maxBots` (without `.planDerived`) removed from all 3 locale files.
- **`deriveCapabilityMode` extracted** to standalone pure function from `AgentsPage.tsx` for testability.

- **Hybrid agent mode**: agents with both `technical` + `intelligence` config use a single-shot LLM evaluator — scanner gates LLM dispatch, no polling loop.
- **Scanner wake emission**: `AgentTradingActor` emits `agent.wake` with `source: 'scanner'` after technical scan finds entry signals or exit advisories.
- **Advisory mode**: when `hasIntelligenceConfig` is true, the scanner generates signals but does not submit decisions directly — exits respect `autonomousExit` config.
- **Hybrid agent prompt & evaluator**: `hybrid-agent-prompt.ts` builds a constrained prompt from scan signals + portfolio state; `hybrid-agent-evaluator.ts` calls LLM, parses JSON response, submits decisions.

### Changed

- **Wake infrastructure renamed**: `agent.market.wake` → `agent.wake`, `AgentMarketWakePayloadSchema` → `AgentWakePayloadSchema`, `emitAgentMarketWake()` → `emitAgentWake()`. Wake source enum extended with `'scanner'`.
- **Scanner wake schema**: `ScannerWakeContextSchema` added with `signalCount` (min 0 for exit-only wakes), `topSymbol`, `topConfidence`, `regimePass`.
- **Hybrid no-wake guard**: timer ticks on hybrid agents skip LLM dispatch when no wake signal is pending — housekeeping (heartbeats, message ingestion) still runs.

## 0.0.1-2026.06.22-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- **Agent tool schema discovery** (`get_schema`): agents can now fetch JSON Schema Draft 7 definitions for config parameters and tool sub-schemas at runtime. A domain-level registry (`packages/domain/src/tool-schemas.ts`) provides versioned schemas with examples for `update_own_config.*`, `create_bot.config.*`, and `adjust_bot_config.config.*`. Call `get_schema("all")` to list available schemas, then `get_schema("<name>")` to fetch a specific one.
- **Instrument lookup tool** (`find_instrument`): resolves trading symbols to instrument IDs across venues. Accepts an optional `venue` filter (e.g. `"jupiter"` for Solana tokens, `"hyperliquid"` for perpetuals). Backed by a new `InstrumentRepository` with LIKE-based search across symbol, base, and ID columns.
- **Account summary tool** (`get_account_summary`): provides agents with usable capital, open positions (split by agent-direct vs bot-managed), risk limits (`maxOpenPositions`, `maxPositionSizePct`, `stopLossPct`), execution mode, position sizing config, and capital-aware guidance. Reports `warnings` when sub-dependencies (risk contract, agent config, capital lookup) are unavailable — agents can detect degraded data.
- **Entity resolver tools** (`resolve_bot`, `resolve_watch`, `resolve_task`): resolve entities by name/symbol/title instead of requiring UUIDs. `resolve_bot` matches case-insensitively against bot config symbols and IDs — returns a single match directly or multiple candidates for disambiguation.
- **File metadata tool** (`stat_file`): returns `exists`, `isDir`, `isFile`, `size`, `modifiedAt`, and `createdAt` for workspace paths. Use before `read_file` or `delete_file` to avoid errors on missing files. Non-existent paths return `null` for inapplicable properties (`isDir`, `isFile`, `size`).
- **Dry-run modes**: `create_bot` and `submit_decision` now accept `dryRun: true` to validate payloads via Zod schema without executing. The response includes a preview of what would be sent and a note clarifying what validation level ran (schema only — engine validation happens at publish time).
- **API discovery endpoints**: `GET /api/v1/tool-schemas` (schema registry), `GET /api/v1/strategy-schemas` (per-strategy param schemas with safe default presets), and `GET /api/v1/venue-defaults` (venue-specific slippage, fees, and order type recommendations) for external consumers.

### Changed

- **Validation error enrichment**: tool parameter validation failures now include `missingFields`, `invalidFields`, and the full `parameterSchema` in the error response, enabling agents to self-correct malformed payloads without an extra `get_schema` call.
- **`promptGuidance` for new tools**: `create_bot`, `submit_decision`, `get_account_summary`, and `stat_file` now include LLM-facing prompt guidance describing when and how to use each tool.
- **Dry-run note accuracy**: `create_bot` and `submit_decision` dry-run responses now accurately describe the validation level (Zod schema only, not full engine validation).
- **Venue defaults caveat**: the `venue-defaults` endpoint now documents that `feeBps` values are indicative — actual fees vary by volume tier and market conditions.
- **Instrument repository performance note**: documented that the current LIKE `%term%` pattern may cause full table scans on large instrument tables, with a suggestion for a `pg_trgm` GIN index if needed.

### Fixed

- **`get_account_summary` error visibility**: previously-silent sub-dependency failures (risk contract, agent config, capital lookup) now surface as `warnings` in the response — agents can detect when partial data is returned.

## 0.0.1-2026.06.21-d

### Fixed

- **Agent image not rebuilt on deploy**: `reset.sh` now builds `herobids-agent:latest` from `docker/Dockerfile.agent` after every `git pull`, before `docker compose up`. Previously the agent runtime image was stale across deployments, causing all agents to run old code regardless of the version deployed to the compose services.

## 0.0.1-2026.06.21-c

### Fixed

- Bug docs/bug-reports/2026/06/21/002-reset-sh-stale-version-no-git-pull.md

## 0.0.1-2026.06.21-b

### Fixed

- **Tool schema Draft 7 compatibility**: `convertZodToJsonSchema` now normalises Draft 4 boolean `exclusiveMinimum`/`exclusiveMaximum` to Draft 7 numeric form. Fixes DeepSeek (and other strict providers) returning a 400 on any tool whose Zod schema uses `.positive()` / `.negative()` (affected `list_bots`, `get_analytics`, `check_regime`, `search_tokens`, and others).

## 0.0.1-2026.06.21-a

### Changed

- **Agent runtime rate**: default `agent.runtime_ms` rate set to $0.0001 per minute; all default rate card items are now configurable via `usageBilling.defaultRateCardItems` in operator config.
- **LLM model pricing**: static provider definitions (OpenAI, Anthropic, DeepSeek) now include per-model `pricing` (`inputUsdPerM`, `outputUsdPerM`, `reasoningUsdPerM`). The rate card is seeded with per-model items automatically; `computeCharge` prefers the model-specific rate over the catch-all fallback. New domain helpers: `getLlmModelPricing()`, `getLlmModelRateCardItems()`.

## 0.0.1-2026.06.20-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- `extractStrategyFromConfig()` domain helper — type-safe strategy extraction from bot configs
- `decisionMode` and `executionModes` filters on analytics endpoints with Zod enum validation
- Agent tool schemas for `create_bot` and `adjust_bot_config` (`BotConfigInputSchema`, `StrategyInputSchema`)
- `IntelligenceConfigSchema` in `UnifiedAgentConfigSchema` — agents can now update their own intelligence config
- `translateMomentumToMechanicalParams()` — bridges old momentum-style params to the new mechanical engine
- Short signal support in scan engine — dual bullish/bearish confidence tracking produces `go_short` intents

### Changed

- **Strategy schema**: `StrategyConfigSchema` replaced with `StrategySchema` — `type` (trading style) and `decisionMode` (engine: mechanical/llm/hybrid) are now separate fields
- Blueprint `strategyPreset` column dropped (migration `0019_chubby_sway`) — derived at read time via `extractStrategyFromConfig()`
- Bot config `venue`/`venueType` are now optional at parse time — stamped by the broker at creation
- `deriveStrategyPreset` JSDoc documents intentional pass-through for unmapped types
- `agent-message-broker` resolves venue account and venue type from trading binding before creating bots
- **Momentum → Mechanical migration**: `MomentumStrategy`, `MomentumParamsSchema`, and `requireMomentumForMechanical` removed. Momentum bots now route through `MechanicalStrategy` via param translation. Mechanical strategy passes through signal intent (`go_long`/`go_short`) instead of always `go_long`.
- **Venue account resolution**: `venueAccountId` removed from bot start/restart config payloads in `agent-message-broker` — resolved exclusively via `startupContext.sourceVenueAccountId` at job processing time.
- **Startup venue-account check**: conditional on `sourceVenueAccountRequired` (per provider type) instead of unconditional. Switched from generic `Error` to `BotStartupError` with error code `missing_source_venue_account`. Added type-safe narrowing for downstream consumers.

### Fixed

- Blueprint config extraction uses `extractStrategyFromConfig()` instead of inline `as Record<string, unknown>` casts
- `AnalyticsQuery` type now correctly derived from `AnalyticsQuerySchema` (was `AnalyticsBodySchema`)
- `translateMomentumToMechanicalParams` clamps `candleLimit` to schema minimum (20) — prevents `strategy.config_invalid` errors for bots with small `lookbackPeriod` values

## 0.0.1-2026.06.19-g

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- Deepseek models

### Fixed

- LLM provider catalog metadata: preserve `isMultiProvider` on non-OpenRouter catalog responses and clarify that one-line registry additions apply to static providers only.

## 0.0.1-2026.06.19-f
## 0.0.1-2026.06.19-e
## 0.0.1-2026.06.19-d
## 0.0.1-2026.06.19-c
## 0.0.1-2026.06.19-b

### Fixed

- Bug [2026/06/19/002 | workspace resolution](docs/bug-reports/2026/06/19/002-dockerfile-agent-deploy-workspace-resolution-failure.md)

## 0.0.1-2026.06.19-a

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- Discovery diversity (2026-06-18): removes the hardcoded 20-token ceiling from `discoverTokens`. `marketData.discovery.maxResults` (default 50) now controls the limit; agents may request 1–100 per call. GeckoTerminal page-2 support added (opt-in via `geckoTerminalExtraPages: 1`, off by default) expands the raw candidate pool by ~35 tokens per run. Anti-staleness Redis tracking (`antistalenessCooldownHours: 4`, `antistalenessTokenTtlHours: 24`) reorders fresh tokens to the top of each discovery run, preventing the same narrow set from dominating every tick. Redis failure is fail-soft: discovery completes normally with the standard sorted list. See `docs/features/2026/06/18/001-discovery-diversity/`.

- Hetzner production deployment infrastructure (2026-06-17): Caddy reverse proxy with Let's Encrypt TLS, production Docker Compose overlay, Terraform configs for Hetzner Cloud (CPX22, fsn1, Ubuntu 24.04), cloud-init first-boot provisioning (Docker CE, UFW, fail2ban, git clone, backups, systemd), and deploy scripts (provision, push, setup-env, seed-admin, logs, deploy orchestrator). See `infra/hetzner/`.

- Rich Strategy Parity — mechanical and hybrid strategies (2026-06-16): bots can now be configured with `strategy.type: 'mechanical'` (deep technical analysis via RSI, MACD, volume, CHOCH, S/R, regime with no LLM) or `'hybrid'` (mechanical pre-check gating an LLM final-judgment call). Added `CandleFetcher` port and `VenueCandleFetcher` adapter routing Hyperliquid→Binance and Jupiter→GeckoTerminal. Added `SentimentProvider` port (no concrete adapter yet). Extracted named indicator sub-schemas (`RsiParamsSchema` etc.) from `IndicatorConfigSchema`. Consolidated `PriceCandle` to domain.

- Unified Agent Create/Edit UI (2026-06-16): agent creation and editing now supports capability selection (Intelligence / Technical / Both). Technical-only agents use rule-based indicator scanning with no LLM cost. New `TechnicalConfigSection` with preset strategies (Momentum Breakout, Mean Reversion, Conservative, Custom), discovery filters, scan settings, indicator toggles, and confidence weights. Sidebar now has a persistent "New AI Agent" action below the AI Agents nav item. Full API support for `technical` config in create/update/read endpoints.

- Venue validation shell wrappers (2026-06-15): `scripts/shell/tests/validate-jupiter.sh` and `validate-1inch.sh` source credentials from `.env.venue-validation` and run canonical dry-run or live validation with `--execute`.

- Telegram slash commands (2026-06-15): Telegram users can now route `/to` commands to one or more named agents, broadcast to all routable agents, and fall back to automatic delivery when exactly one agent is available.

### Fixed

- 1inch quote response parsing (2026-06-15): The `/quote` endpoint returns `{ dstAmount }`, not `{ srcToken, dstToken, toAmount }`. Adapter now handles both shapes and makes token fields optional.

- Jupiter API URL migration (2026-06-15): Migrated from defunct `quote-api.jup.ag/v6` to `api.jup.ag/swap/v1` across adapter, tests, and config.

- Telegram reply threading (2026-06-15): agent Telegram messages now use reply anchors, new sessions send a first-boot Telegram anchor message, the public webhook routes replies back to the owning agent stream, and user-facing Telegram reply-threading documentation is now published.

- Agent risk configuration UI (2026-06-15): added agent-level open-position, position-size, stop-loss, and stop-loss-cooldown controls across the agent API, worker risk-limit resolution, web create/edit forms, and the agents risk-defaults endpoint.

- Payment provider selection and usage dashboard (2026-06-15): the billing page now always shows provider attribution and usage dashboard empty states even before a usage account exists, with focused render coverage for the no-account path.

- Agent usage billing (2026-06-13): added usage metering, spend caps, included credits, top-up credits, and worker-side billing enforcement for LLM and runtime usage.

- Commercial usage ledger (2026-06-13): added billing usage summary, event, breakdown, and period views on the existing billing surface, separate from trading fill history.

- DB-driven admin access (2026-06-12): `users.is_admin` now controls admin access, with promote/demote endpoints and plan-limit bypass for admins.

- Programming skill parity (2026-06-12): `execute_code` now supports JavaScript and Python with `npm`/`pip` dependency installation; added a separate `file-management` skill for workspace file manipulation (`read_file`, `write_file`, `list_files`, `delete_file`); agents can persist files across ticks within the same runtime.

- Preset naming alignment (2026-06-12): the assistant skill preset is now canonically `personal-assistant` everywhere — `SKILL_PRESET_MAP` in domain, frontend type and option value, API test fixtures, and the domain language glossary. The old `reminder` preset key is removed.

- Non-trading agent tick guard (2026-06-12): `hasTradingCapability` flag derived from resolved skill `capabilityFamilies` now gates all trading-specific tick work — regime evaluation, venue intelligence refresh, performance inputs, and their Binance/Hyperliquid/DexScreener calls — so agents with no trading skills never attempt market-data fetches and cannot be killed by provider timeouts.

- Tick error handling (2026-06-12): `shouldSkipTick` no longer throws for non-critical helper failures — `fetchVolatilityCandles` and `evaluateRegime` errors fall back gracefully and surface `degraded`/`degradationReason` on `TickSkipDecision`. Added `tick-gate` as a first-class `RuntimeFailureSource` (classified as `degraded`, `tick_gate.degraded`). `FailureBackoffController` now tracks per-source consecutive-failure counters; advisory sources (`tick-gate`, `market-data`, `database`, `tool`) back off but never trigger shutdown — only `llm`, `redis`, `sandbox`, and `startup` are shutdown-eligible. `runTick` wraps the tick-gate phase in its own try/catch routed to `handleRuntimeFailure('tick-gate', ...)`.

- Agent observability (2026-06-11): added a canonical agent activity feed, a typed agent timeline, and agent-aware recent activity views in Mission Control and Activity.

- More tools (2026-06-11): added task, reminder, memory, and document-reading tools, plus email fanout for allowed agent messages.

- Always-on market intelligence (2026-06-10): added leader-owned discovery polling, market monitor evaluation, wake coalescing, and market event protocol support.

- Web access tools (2026-06-11): added `search_web` and `browse_url` for Tavily-backed internet search and HTML page reading, plus the `research` skill, capability grants, SSRF/content-type safeguards, and agent runtime config wiring.

- Agent controls and cadence (2026-06-10): added configurable tick interval, capital, and LLM budget handling across API, web, and worker runtime.

- Improved connection and credential handling (2026-06-10): added guided provider-link setup from Mission Control and Create Agent, with a transactional setup endpoint and explicit trading provisioning.
- Web i18n (2026-06-10): full react-intl migration — locale provider, EN/AR/HI catalogs, locale selector in Settings, server-persisted preference, structured API error codes with interpolation params, activity event message keys, shared formatting helpers (`formatShortDate`, `formatCurrencyFromCents`). See ADR 002.
- `preferred_locale` column on `users` table (migration `0001_add_preferred_locale`): stores the user's chosen UI language; synced to client on session bootstrap.

### Changed

- Agent naming for Telegram (2026-06-15): agent create and update validation now reserves `all` and `*` for Telegram broadcast targeting.

- Telegram webhook configuration (2026-06-15): Telegram webhook authentication now uses a dedicated `alerts.telegram.webhookSecret`, and workers can register the configured `alerts.telegram.webhookUrl` with Telegram at startup.

- Agent runtime loop controls (2026-06-15): scout/judge turn caps and temperatures, scout token budget, wake timing, and venue-intelligence fanout caps are now operator-configurable through `agentRuntime` and forwarded into container runtime policy.

- Usage billing activation (2026-06-15): worker usage accounting no longer depends on a routine `USAGE_BILLING_ENABLED` container toggle, and the operator config surface no longer exposes `usageBilling.enabled`.

- Agent wake semantics (2026-06-15): wake payloads now require typed sources end-to-end, reminder wakes no longer use legacy `reminder:` prefixes, and runtime reminder rendering depends on typed source/context instead of migration fallbacks.

- Provider registry for credentials and connections (2026-06-15): the API now publishes a typed provider catalog, credential and connection validation flow through the shared registry, and the web setup/credential/connection forms render from runtime provider metadata instead of hard-coded provider suggestions.

- **Migration squash (2026-06-10):** The 13 incremental migration files `0000_windy_serpent_society` through `0012_execute_code_programming_skill` were replaced with a single baseline (`0000_baseline.sql`) that represents the full schema at this point. Migration `0001_add_preferred_locale` is additive on top.
  - **Fresh databases:** run `pnpm --filter @herobids/db run migrate` as normal.
  - **Existing databases that ran the old migrations:** run `bash scripts/shell/ops/apply-db-squash-fixup.sh` once, then run `pnpm --filter @herobids/db run db:migrate`. The helper records the new baseline hash in `drizzle.__drizzle_migrations` so the squashed baseline is skipped and `0001_add_preferred_locale` can apply safely.

### Fixed

- Swap recovery confirmation handling (2026-06-15): restored filled-quantity and fill-timestamp recovery to match live swap execution semantics.

- Graceful agent deployment (2026-06-15): worker startup now stops existing agent containers before deleting them, giving runtimes a SIGTERM window during redeploys.

- Runtime state alignment (2026-06-15): runtime session retirement now preserves `crashed` vs `stopped`, and Docker fallback handling skips duplicate crash processing once an abnormal end is already recorded.

- System skill sync (2026-06-15): API startup now upserts platform-owned skills and revisions from `SYSTEM_SKILLS`, and functional reseed helpers reuse the same sync path.

- Production readiness hardening (2026-06-15): fail-closed agent grant fallback now rejects missing agent rows, bot and agent config updates validate execution capability at write time, actor health snapshots now cover bots and agents with refreshes instead of expiring to stale state, and decision failures are durably recorded for stale-session, missing-context, missing-position, and pre-execution rejection paths.

- Worker tick reliability (2026-06-12): tightened tick-gate fallback handling, preserved degradation metadata across skip branches, and added agent-level coverage for non-trading tick guard behavior.

- Agent runtime policy (2026-06-09): added a dedicated container runtime policy schema so forwarded LLM retry/scout/thinking settings are validated and preserved inside the agent runtime
- Hyperliquid venue accounts (2026-06-09): account creation now caches the unauthenticated probe result instead of overstating authenticated/live capability when a credential is merely linked

### Added

- **Zero-balance billing enforcement:** Agents can no longer consume paid platform resources when available credit is exhausted. A new shared `canSpendNow` guard in `UsageBillingRepository` checks `availableMicrousd = balanceMicrousd - reservedMicrousd` and blocks paid work when `<= 0`, even if account status is still `active`. Enforcement points: agent session start (`AgentSessionManager`), scout/judge LLM dispatch, and hybrid evaluator LLM dispatch. New reason codes: `billing.insufficient_funds` and `billing.account_suspended`. Assessment pre-check now also uses the shared `canSpendNow` guard. See `docs/features/2026/08/06/002-zero-balance-billing-enforcement/001-plan.md`.

- Agent evolution epics (2026-06-08):
  - **Epic A — Cost reduction:** prompt reordering for cache hits; regime gate; context-hash gate; scout/judge split with cost-profile budgets; incremental context diffing
  - **Epic B — Intelligence:** richer runtime state (portfolio, venue, P&L, drawdown); reworked prompt assembly order; portfolio/position/event context blocks; progress score
  - **Epic C — Market data:** operator-config expansion for all providers; unified `@herobids/market-data` provider registry with request-class model and per-class rate limits; `search_tokens` and `check_regime` agent tools; `GeckoTerminal` and Hyperliquid/Bybit intelligence endpoints
  - **Epic D — Reliability:** LLM error taxonomy; retry with 429-aware backoff; self-healing tick loop with failure-count backoff; capability degradation when dependencies are unavailable; tool circuit breaker across ticks; reasoning-content stripping hardened
- Agent tool improvements (2026-06-08):
  - Bot lifecycle tools wired in-process (create/start/stop/delete); `submit_decision` renamed from `decision_submit`; read tools for analytics and positions; skill definitions updated
- Trading binding — native bot startup (2026-06-08): bots started directly from the engine at decision time without a separate actor dispatch round-trip
- Tool registry (2026-06-09): `ToolDefinition` made provider-neutral (`name`, `description`, `inputSchema`); `ToolRegistry.getDefinitions()` returns the neutral shape; `AgentTool` unchanged
- Structured tool calling (2026-06-09): LLM client extended with provider-neutral tool definitions, tool-call requests/responses, and Anthropic native support; judge path replaced with a bounded `runStructuredToolLoop` helper; prompt JSON-tool-call instruction removed; `provider.invalid_tool_args` error code with `fatal` classification
- Scout tools and runtime hardening (2026-06-09): scout phase wired to the bounded structured tool loop with read-only tool access; agent signal handlers registered before startup awaits and the first tick; `list_positions` restored a non-null bot ID contract with invariant enforcement at the worker tool boundary

- Feature 016 — Agent interactivity:
  - `PUT /agents/:id` — reconfigure a stopped agent (replaces config in-place)
  - `POST /agents/:id/message` — send a freeform message into an agent's inbound Redis stream
  - `GET /agents/:id/memory` — read agent memory from Redis hash (`agent:memory:{id}`); values JSON-parsed on read
  - `GET /agents/:id/prompt` — read the compiled system prompt cached in Redis (`agent:prompt:{id}`)
  - `GET /agents/telegram-bot` — return the operator's Telegram bot username (if configured)
  - `POST /agents/verify-telegram` — verify a Telegram chat link token and bind `telegramChatId` to user
  - `POST /api/telegram/webhook` — public Telegram webhook handler; validates `x-telegram-bot-api-secret-token`
  - Export endpoints: `GET /agents/:id/exports/trades`, `/exports/journal`, `/exports/costs`, `/exports/sessions` (CSV), `/exports/config`, `/exports/bundle` (JSON)
  - Worker: `set_memory` tool added to `BASE_SKILL.requiredTools`; worker stores memory via `JSON.stringify`; compiled system prompt persisted to Redis with 1 h TTL on each tick
- Feature 017 — Analytics, AI endpoints, Skills, and Datasets:
  - `GET /analytics` — aggregated portfolio analytics (PnL by day/week/month, win rate, drawdown, Sharpe); filters: agentId, botId, venue, symbol, sessionId, date range
  - `GET /ai/available-models` — list providers enabled by operator config; respects generic `LLM_API_KEY` + `llm.provider` deployment pattern without advertising all 8 providers
  - `POST /ai/generate-config` — generate blueprint `configData` from freeform text via LLM; rate-limited 10/min per user
  - `POST /ai/analyze-portfolio` — AI narrative summary of open/closed positions and P&L
  - `POST /ai/explain-signal` — AI explanation of a trade signal with optional candle context
  - `PATCH /settings/ai-model` — save per-user `primary`/`fallback1`/`fallback2` model preferences; preferences only applied when the provider has its own dedicated API key
  - `GET /skills`, `POST /skills`, `GET /skills/:id`, `PUT /skills/:id`, `DELETE /skills/:id`, `POST /skills/:id/fork` — skill CRUD and fork; visibility: `private`/`public`/`built-in`
  - `GET /datasets`, `POST /datasets/upload` (CSV/plain), `POST /datasets/fetch`, `DELETE /datasets/:id` — dataset management
  - DB: `users.ai_model_config` JSONB column; `datasets` table with FK cascade and status enum
  - Migration: `0004_features_016_017.sql`
- Feature 5a — Bybit and 1inch venue support
- Feature 5b — Telegram alerting
- Feature 5c — broader auth coverage
- Feature 5d — autonomous agent tooling
- Feature 5e — frontend dashboard
- Feature 5f — billing
- UI simplification
- Full-stack Docker Compose
- Rename `tradingInstanceId`
- Plan quota fix
- Bot data surface
- Agent data surface
- Billing ledger sessions
- Exports
- Admin websocket
- Frontend refresh
- Capability-platform API redesign
- Blueprints: DELETE, publish, and unpublish wrapped in `pg_advisory_xact_lock` transactions to prevent concurrent mutation
- Schemas: `blueprintId` and `config` are mutually exclusive in `CreateInstanceSchema`

- API/worker: pino-pretty dev logging (LOG_FORMAT=pretty or NODE_ENV=development)
- docker-compose: API healthcheck; web depends on api:service_healthy
- docker-compose.dev: LOG_FORMAT=pretty for dev services
- scripts/seed-admin: seeds first admin user; requires ADMIN_EMAIL + ADMIN_PASSWORD;
  ADMIN_PLAN_ID optional (defaults to 'free')
- scripts/rate-limit-load-test: concurrent load test scaffold; ENDPOINT_IS_RATE_LIMITED env flag
- Functional tests: auth + agents API (apps/api/src/__tests__/functional/)
- Worker integration tests: session lifecycle (apps/worker/src/__tests__/integration/)
- E2E: Playwright setup + 6 journey specs (tests/e2e/)
- Web: responsive layout — mobile topbar, sidebar overlay, auth-card, page-shell classes
- vitest: exclude tests/e2e/** from vitest run
- root package.json: test:functional script"
- Initial commit