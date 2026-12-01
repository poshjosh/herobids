# Implementation Plan: Update Agent to Latest Software Version, Keeping Its Workspace

Status: draft for review. Supersedes the earlier Stop-time download and Start-time restore plan (`docs/features/pending/000-agent-workspace-download/001-plan.md`), which was deleted in work item R4 (section 12) and remains in git history. Parts of that plan are reused (see section 10).

**Revision 2026-12-01 (pending implementation, section 12 items R1 to R5):**
- **No rollback window.** The replaced runtime is removed at retirement, on both backends. Docker no longer keeps a stopped, renamed copy for 24 hours. The `AGENT_UPDATE_ROLLBACK_WINDOW_MS` setting goes away. Reason: the retained container was never used by any code path (the reverse handover copies from the promoted runtime), there is no user-facing rollback, and it cost one workspace-sized disk layer per updated agent on Docker hosts. Nomad already kept nothing.
- **Agent deletion cleans up every runtime of the agent**, including a promoted Nomad candidate whose job ID differs from `agent-<agentId>` (section 8.6).
- **D5 wording tightened:** only Docker renames, and only after the old container is removed. Nomad candidates keep their own job ID and are never renamed.

> ## DEFERRED, NOT PART OF THIS RELEASE (owner decision 2026-12-01)
>
> Two work items are **deliberately postponed**. They are not built and not tested. Do not assume they exist.
>
> - **P4, crash recovery of a paused agent, and the Resume/UI clean-up: DEFERRED.**
>   - **What is missing:** if the worker crashes or is redeployed while an update is running, nothing resumes the agent. It stays `paused` with reason `software_update` until the stale update row is failed by the sweep (15 minutes). A copy that was interrupted mid-transfer is never failed automatically. In that case the agent stays paused until an operator steps in. After an update that ends in a held outcome (see section 5, pause and resume rule), the user's own Resume button works but should not be used before an operator has checked the runtimes. The Resume button is not hidden while an update runs.
>   - **What we do instead until it ships:** the operator recovers a stuck agent by hand (operator guide, section 7, "Agent left paused"). Do not run updates during a worker deploy.
>   - **Release condition:** acceptable for staging and for a limited rollout with an operator on call. Ship P4 before the feature is offered to all users.
> - **F3, session-swap clean-up: DEFERRED.**
>   - **What is missing:** (a) users still get a "your agent is ready" message and one extra skill-usage record after every update; (b) it is not yet checked whether the agent's saved documents can overwrite files after an update; (c) the start reconciler is not yet prevented from launching a promoted session a second time when the agent status is still `starting`, which is a narrow window.
>   - **What we do instead until it ships:** nothing. (a) is noise only. (b) and (c) are unverified and should be checked before a wide release.
>
> Everything else in sections 12 and 13 (P1, P2, a smaller P3, P5, and F4) is in scope.

## 1. Problem and product contract

Agents get new software only by relaunching them on a newer agent image. Every relaunch discards `/workspace`, so an update today means losing the agent's files (`sandbox/`, `web-cache/`, `docs/`, `.agents/skills/`, and any other files the agent wrote). The goal is to let a user move an agent to the latest software version without losing its workspace.

User-visible contract:

- The agent detail page and the agent quick actions show a **Check for updates** action. When a newer version exists, the action becomes **Update**.
- **Update** starts a new runtime on the latest agent image next to the current one, copies the workspace into it, verifies it, and then switches the agent over. The agent is paused for the update (short downtime), and the new runtime waits at start-up and does no work until the update has promoted it and resumed the agent.
- The update does not change the agent's prompt, settings, model policy, tool policy, skills grants, credentials, memory, trading state, positions, reminders, or conversation history. Those already live in Postgres and Redis and are unaffected by a runtime change.
- Stop and Start semantics do not change.
- If the workspace cannot be carried over, the update does not run silently. The user sees a clear reason and chooses whether to continue.

Out of scope: user download and upload of workspaces, user-held backups, and cross-agent cloning.

## 2. Current state (verified in code)

| Area | Docker (local/dev) | Nomad (staging/production) |
|---|---|---|
| Runtime identity | Container `herobids-agent-<agentId>` (`apps/worker/src/agents/docker-agent-manager.ts`). Name is unique per host. | Job `agent-<agentId>` (`apps/worker/src/agents/nomad-runtime-adapter.ts`, line ~138). Job ID is unique per namespace. |
| Workspace storage | Container filesystem. No bind mount or volume for `/workspace`. `/tmp` is tmpfs. | Container filesystem inside the allocation. No volume in `buildNomadJobSpec`. |
| Stop | Container stopped, not removed (`stop()`, line ~389). | Job purged (`DELETE /v1/job/<id>?purge=true`, line ~491). Workspace discarded. |
| Start or relaunch | `start()` force-removes any existing container (line ~235), then creates a new one. Workspace discarded. | New job submitted. Restart attempts set to 0 (line ~289). Workspace discarded. |
| Session identity | Container label `herobids.sessionId` (line ~331). | Job Meta `herobids.sessionId` (line ~243). `stop()` skips purge if the session differs (line ~481). |
| Image source | `AGENT_IMAGE` env, default `herobids-agent:latest` (`apps/worker/src/index.ts`) | `NOMAD_AGENT_IMAGE`. Default in `config/default.yaml` line ~383 is `ghcr.io/poshjosh/herobids-agent:latest`. Staging and production pin it to `sha-<commit>` through `infra/hetzner/scripts/release-agent-image.sh`. |
| Version recorded per agent | No. | No. |

Other facts this plan depends on:

- `AGENT_WORKSPACE_ROOT=/workspace` is set at launch (`runtime-lifecycle.ts` line ~152; `docker-agent-manager.ts` line ~277). `getWorkspacePaths` in `apps/worker/src/tools/workspace.ts` treats `sandbox/` as reserved.
- `apps/worker/src/tools/workspace-quota.ts` already measures workspace usage (`getWorkspaceUsage`, `assertWithinQuota`).
- The `agents` table (`packages/db/src/schema/agents.ts`) has no image or version field. `agent_runtime_sessions` (`packages/db/src/schema/agent-runtime-sessions.ts`) has no image field either.
- **Database constraint:** `uq_agent_runtime_sessions_active_agent` is a partial unique index on `agent_id` where `status NOT IN ('stopped', 'crashed')`. Only one non-terminal runtime session per agent can exist. A second runtime session cannot be inserted as active while the old one is running. This shapes section 5.
- `uq_agent_runtime_sessions_api_key_hash` is unique per key hash. The new runtime needs its own key.
- `release-agent-image.sh` step 5 can relaunch running agents (`--relaunch`), which discards workspaces today (section 8.5).
- Trading state, memory, reminders and conversations survive restart through Postgres and Redis (decision record `docs/decisions/records/D-2026-001-residency-vs-hibernation.md`, E14/E15).

Consequence: the workspace has never survived a runtime change on either backend. This plan adds that durability for the update path only. It does not change Stop.

## 3. Definitions

- **Software version** of an agent: the image identity its runtime was launched with, recorded on each runtime session (section 6.1).
  - Docker identity = the local image ID (stored as the session's digest).
  - Nomad identity = the operator-pinned image ref. The digest is recorded only when the ref carries one (`name@sha256:...`). A tag pin such as `:sha-<commit>` stores a null digest, and the worker never resolves a digest from a registry.
- **Latest software version**: the image a new launch would use right now.
  - Nomad: the worker's configured `NOMAD_AGENT_IMAGE` (the operator pin).
  - Docker: the worker's configured `AGENT_IMAGE`, compared by image ID.
- **Update available**: the agent's recorded identity differs from the latest one. Docker compares the recorded image ID with the latest image ID, falling back to the ref when either ID is unknown. Nomad compares the recorded image ref with the pinned ref.
- **Current runtime**: the one runtime session the database marks non-terminal. Only the current runtime may tick, handle messages, or call tools.
- **Candidate runtime**: the new runtime started by an update. It exists, holds its own session, and does no work until the update resumes the agent after promotion (its start-up waits while the agent is paused, section 8.3).
- **Handover**: copying the workspace from the current runtime to the candidate, verifying it, and promoting the candidate to current.

## 4. Decisions

Each decision has a recommended default. Section 11 lists the ones that still need sign-off.

**D1. Workspace transfer: blue/green handover (replaces the snapshot store).**

The current runtime stays alive during the copy, and the agent is paused so it takes no new work, and the candidate receives the workspace from it directly. Nothing is staged on the control plane disk.

- Docker: the worker streams the archive from the current container (Docker archive API `getArchive`) and writes it into the candidate container (`putArchive`). Both containers are on one host, and nothing is written to disk.
- Nomad: the source and candidate allocations may land on different nodes, so the copy still crosses machines. The transport is the open gate Q3 (section 8.2).

Recommendation: adopt this for v1. It removes the snapshot store, its retention sweep, and its disk sizing. It keeps the old runtime available until promotion, which makes rollback simple (the agent is resumed on it).

**D2. "Latest" version.** Use the image a new launch would use today (section 3). On Nomad this is the operator pin. Do not use a floating `:latest` tag for update decisions (`validateAgentUpdatePin` and the Nomad adapter both refuse untagged and `latest` refs). Docker launches the candidate on the resolved local image ID. Nomad launches the candidate on the operator-pinned ref, a tag or a digest ref, and uses that ref as the version identity. The reverse handover reverts to the previous session's recorded ref on Nomad, and to its recorded image ID on Docker (a Docker tag may already point at the new image).

**D3. Running agents (revised 2026-12-01: the update pauses the agent).** Only agents in the `active` state can be updated. The update pauses the agent with the existing Pause mechanism (reason `software_update`, requested by `system`), so the old runtime stops doing tasks, then starts the candidate, copies the workspace, verifies it, promotes it, retires the old runtime and resumes the agent. A short downtime is accepted. The pause record is the saved state: the update only ever resumes a pause it made itself (reason `software_update` and requested by `system`), never a user's pause. Messages that arrive during the update are not protected. The busy check (M1 versus M2) stays as the safety net, and a busy result is NOT retried: the update stops with the busy message, the agent is resumed, and the confirm dialog warns the user to update only an idle agent (section 5.2).

**D4. Stopped agents.**
- Both backends: an update is accepted only while the agent is `active` with a current session. A stopped, crashed, starting or paused agent is refused before any side effect with `agent.update_not_running` (`GET` reports `updateAllowed: false`). The UI shows no update action for stopped and crashed agents, and a blocked one for a paused agent ("Resume your agent first"): a user's pause is never taken over. There is no no-workspace path and no stopped-source lookup. Stop and Start are unchanged.

**D5. Identity and session fencing.** The candidate gets its own runtime session ID and API key, not the old ones. It is inserted with a new status, `standby`. It is not current until promotion. Promotion is one database transaction: mark the old session `stopped` first, then mark the candidate as current. The unique index is checked per statement, so the old session must be updated before the candidate becomes non-terminal. The `standby` status must be excluded from `uq_agent_runtime_sessions_active_agent`, so a standby session does not block the current one. This needs a migration.

Runtime names do not collide because the candidate uses its own name. The order of events differs by backend:
- Docker: the candidate is created as `herobids-agent-<agentId>-<updateShortId>`. After promotion, retirement stops and removes the old container, which frees the canonical name. Only then is the candidate renamed to `herobids-agent-<agentId>`. Docker is the only backend that renames.
- Nomad: the candidate job is `agent-<agentId>-<updateShortId>`. It keeps that job ID for its whole life and is never renamed, because Nomad job IDs are fixed. After promotion, retirement purges the old job `agent-<agentId>`. The adapter then tracks the candidate as the agent's live job (its `rename` step only records this in memory). The runtime ref (job ID) is stored on the runtime session, because adapters otherwise derive it from `agentId`. Every stop and purge, including the session check in `stop()` and agent deletion (section 8.6), must use the stored ref or find the candidate job by pattern, never assume `agent-<agentId>` is live.

**D6. Rollback (no rollback window).**
- Before promotion: stop the candidate. The source was never stopped, so the agent is resumed on it and nothing else has changed.
- After promotion, if a later step of the same update fails: the orchestrator runs a reverse handover automatically. It starts a fresh candidate on the previous digest, copies `/workspace` from the promoted runtime once (same busy check and single transfer retry as section 5), verifies, then promotes it. The reverse handover never uses the old runtime, so it does not need it to survive.
- Retirement removes the replaced runtime on both backends: Docker stops and force-removes the container, Nomad purges the job. Nothing is kept for later. After retirement only the candidate rename and the session row update remain. If either fails, the reverse handover runs from the promoted runtime and does not need the old one.
- There is no user-facing or operator-triggered rollback after an update completes. A bad new image is handled by shipping a new pin and running another update.
- Held runtimes: if an update ends in `update_failed` (for example `reverse_failed` or `crashed_after_promotion`), the replaced runtime is not removed. It is the only intact copy, and it is held for the operator (section 5, pause and resume rule, and the runbook in section 5.1). The sweep keeps a session referenced by an `update_failed` row until an operator clears it. This is the only retention left, and it has no timer.
- Disk: no extra copy of a workspace remains after a successful update. The two-copy peak exists only during the update itself (source plus candidate).

**D7. Concurrency.** One active update per agent, enforced in the database (section 6.1). A second request returns the existing update. Start, Stop, Pause, Resume, and Delete are refused while an update is active (`agent.update_in_progress`). The update owns the agent's pause for its duration, so a user pause would be indistinguishable from it. The trading capability action routes (`.../capabilities/trading/actions/start|stop|pause|resume`) go through the same guard.

## 5. Update flow

Each state transition is recorded on the update record before the next side effect.

1. **requested**: the user confirms. The API checks ownership, that no update is active, that the agent is `active` with a current session, and that the latest image differs from the agent's version. Any other agent is refused here with `agent.update_not_running`, before any side effect.
1a. **paused**: when the worker runs the update, its first step is the compare-and-set pause (`status = 'active'` to `paused`, `pauseState {reason: 'software_update', requestedBy: 'system'}`). If no row changed (the agent stopped, crashed or was paused since the request), the update fails with `agent.update_not_running` and nothing else has run. The size pre-check and the candidate start come after the pause.
2. **starting_candidate**: insert the candidate session as `standby`. Start the candidate on the resolved image with its own session, key, and runtime name. On Nomad, starting the candidate returns only once its allocation is running and accepts exec, within the operator timeout (section 7). A timeout, or an allocation that ends (`failed`, `complete`, `lost`) before it ran, fails the launch with `LAUNCH_FAILED` at once and purges the candidate job. The purge is retried once, after waiting one `candidateReadyPollIntervalMs`, and if it still fails the error carries the job as `runtimeRef`, so the handover discards it. Each exec probe is capped at the time left before the deadline. The agent is paused, so the candidate's start-up waits for the resume and does no work until then (section 8.3). The source agent is paused by the update (step 1a) and does no new work, although a task already in flight can still write to its workspace (the busy check below).
3. **transferring**: the worker checks the workspace size against the quota, then:
   - reads the source manifest (relative paths, sizes, hashes), call it M1;
   - copies `/workspace` from the source to the candidate (D1), once;
   - reads the source manifest again, M2, and records both on the update record.

   If the copy itself fails (stream cut short, tar error), it is a transfer error. It is retried once automatically, starting again with a clean candidate `/workspace`. The source stays current and unchanged throughout, so the retry is safe.
4. **verifying**: the candidate's manifest must equal M2. If it does not, it is a transfer error and retried as in step 3. If M1 differs from M2, the agent wrote to `/workspace` during the copy, so the copy may be incomplete. This is not retried. The update fails with `agent.update_agent_busy`. The check also covers the window up to promotion: once the candidate is verified and the verify gate has passed, the worker reads the source manifest a third time, M3, immediately before the promote gate. If M3 differs from M2, the agent wrote after the copy was checked, so promotion would lose that write when the source is retired. The update then fails with `agent.update_agent_busy` before promotion, and the candidate is discarded exactly as for an M1 versus M2 difference. A failed M3 read aborts like a failed M1 or M2 read. Verification only fails when the agent was busy or the transfer failed, and both get a specific message (section 5.2).
5. **promoting**: one transaction. Mark the current session `stopped`, then mark the candidate as current (status `starting` or `running`, per the existing lifecycle). Record the new digest on the agent's current session.
6. **retiring**: remove the old runtime on both backends (D6). Docker stops and force-removes the old container, then renames the candidate to the canonical name. Nomad purges the old job after promotion (section 8.2) and then waits up to 30 seconds for the old allocation to exit, so the old runtime has finished shutting down before the agent is resumed. The Nomad candidate is never renamed: it keeps its own job ID and the adapter reports the actual ref. Retire failure keeps today's behaviour: retry, then fall back to a plain stop. A retire that times out waiting for the exit is not retried and has no fallback: the update ends as `sourceStillRunning` and the agent stays paused for the operator (see the table below). If the stop works, the update still completes, the candidate keeps its staged name, and `meta.sourceRetired` is `false`. If the stop also fails, `meta.sourceStillRunning` is `true` and the sweep stops it. In both cases the sweep then removes the leftover old container (section 7), because it is no longer the agent's current session.
7. **done**: record the outcome, including the attempt count and the error code if any.

Failures before promotion roll back by stopping the candidate and resuming the agent on the source, which was never stopped and keeps its current version. A failure during promotion leaves the database unchanged, because the promotion is one transaction. A failure after promotion goes to the reverse handover in D6 (a process crash after promotion is the v1 exception, see 5.1). If that also fails, the agent shows `update_failed`, the promoted runtime keeps running with the workspace, the replaced runtime has usually already been removed at retirement (it is held only if retirement had not yet run), and the operator is alerted. A refusal for an agent that is not `active` (`agent.update_not_running`) happens at `requested`, or at the pause step 1a, before any side effect, so there is nothing to roll back.

**Pause and resume rule (P1).** The orchestrator lifts its pause in one helper, and only when exactly one runtime is safely current. The repository resumes only a pause with reason `software_update` requested by `system`, so a user's pause is never lifted. The resume happens before the update row's terminal transition, so the single-flight lock covers it.

| Exit path | Agent after the update |
|---|---|
| Failure before promotion (any code), cancel, busy, oversized workspace | Resumed (the source is current), unless the candidate could not be removed (next row) |
| Failure before promotion, and the candidate could not be removed (`candidate_may_remain`) | Stays paused, the row is `update_failed`, alerted (a resume would start the leftover candidate) |
| Unexpected exception before promotion | Resumed (the row is left to the startup sweep) |
| Success, old runtime retired or stopped | Resumed, after retirement |
| Success, `sourceStillRunning` (retire and the fallback stop failed, or Nomad retire timed out waiting for the old allocation to exit) | Stays paused, `alert=operator_action_required` |
| Post-promotion failure, reverse handover succeeded | Resumed, unless a replaced runtime may still be running. Then it stays paused, the row is `update_failed` with `reverse_done_source_still_running` (not `failed` / `rolled_back_after_*`), and the operator is alerted |
| Reverse handover failed or unavailable | Stays paused, alerted (no runtime is safely current) |
| `promote_unknown` | Stays paused, alerted (outcome unproven) |
| Crash after promotion (`holdIfPastPromotion`) | Stays paused, alerted |
| Pause refused (agent not `active`) | Untouched, update fails with `agent.update_not_running` |

Recovery of an agent left paused after a worker crash is item P4, which is DEFERRED (see the box at the top of this plan). Until it ships the operator recovers by hand (operator guide, section 7).

The sweep never recovers a row that a live in-process execution still owns. Failure reasons and logs carry codes and stages only, never raw runtime error text.

### 5.2 Failure messages

Every failure before promotion says what happened, whether anything changed, and what the user should do next. The worker writes the code and the attempt count to the update record, so support can match a report to its cause.

| Code | When | User message |
|---|---|---|
| `agent.update_workspace_too_large` | Workspace over the limit, refused before any change | "Your workspace is {size} MB. Updates support up to {limit} MB. Remove some files and try again." |
| `agent.update_agent_busy` | M1 differs from M2: the agent wrote during the copy | "Your agent was busy while we copied its workspace, so the copy may be incomplete. Nothing was changed and your agent is still running on its current version. If your agent is working on a task, wait until it finishes, then try the update again. An update while it is busy may fail and need to be repeated." |
| `agent.update_workspace_transfer_failed` | Copy or candidate check failed after the automatic retry | "We couldn't copy your workspace to the new version. Nothing was changed and your agent is still running on its current version. Try again in a few minutes." |
| `agent.update_not_running` | Agent not `active` (stopped, crashed, paused by the user, or stopped during the update) | "Your agent isn't active, so it couldn't be updated. Nothing was changed. Start or resume it, then update." |

The orchestrator records `workspaceBytes` and `workspaceLimitBytes` in the update row's `meta` when it refuses a workspace for its size (the pre-copy check against the worker's quota), and the API returns them for that failure only (section 6.2). The web app writes whole megabytes into `{size}` (rounded up) and `{limit}` (rounded down), so a refused workspace never reads as within the limit. When either number is absent, it shows the message without numbers: "Your workspace is over the size limit for updates. Remove some files and try again." The Nomad manifest cap knows only the cap, and a size error raised during the transfer is mapped to `agent.update_handover_failed` today (Outstanding Issues, Item 5).

The confirm dialog also says: "If your agent is working on a task, wait until it finishes before updating. An update while it is busy may fail and need to be repeated."

Busy is not retried automatically, because a busy agent usually stays busy. Transfer errors are retried once.

### 5.1 Crash after promotion: operator runbook (v1)

No automatic Redis or rename recovery exists in v1, and the agent is not auto-resumed. A process crash after the promotion transaction commits is recorded as `update_failed` with failure reason `crashed_after_promotion` and an alert with `alert=operator_action_required`. An in-process crash is recorded at once by the orchestrator. A dead process's rows are marked by the startup sweep: a stale `retiring` row gets `crashed_after_promotion`, and a stale `promoting` row whose candidate is already current gets `promoted_before_crash`. Both leave the row for the operator, in `promoting` or `retiring`.

Operator steps. Steps (a) to (c) are read-only.

(a) Find the update row:

```sql
SELECT id, agent_id, state, failure_reason, source_session_id, candidate_session_id,
       promoted_session_id, rollback_session_id, promoted_at, target_image_ref
FROM agent_updates
WHERE agent_id = '<agent-id>' AND state = 'update_failed'
ORDER BY created_at DESC;
```

`failure_reason` is usually `crashed_after_promotion` or `promoted_before_crash`. `promotion_state_unknown` is also possible: the sweep sets it when a stale `promoting` row finds the agent with no current session, and the orchestrator sets it when a post-promotion failure has no candidate or source session. Read the worker log line for it before going on.

(b) Confirm the current session. Expect exactly one row. Its `id` should equal `COALESCE(promoted_session_id, candidate_session_id)` from step (a): `promoted_session_id` and `promoted_at` are written only when the update reaches `done` or when a reverse handover starts, so a row held as `crashed_after_promotion` or `promoted_before_crash` has them NULL, while `candidate_session_id` is recorded when the candidate starts. Its `image_ref` should equal `target_image_ref` (`image_digest` is NULL for a Nomad tag pin, so do not use it). If there are zero or two rows, or the `id` matches neither value, stop and escalate. Change nothing. Expect zero rows for `promotion_state_unknown`, so escalate.

```sql
SELECT id, status, runtime_ref, image_ref, image_digest
FROM agent_runtime_sessions
WHERE agent_id = '<agent-id>' AND status NOT IN ('stopped', 'crashed', 'standby');
```

(c) Confirm the workspace is present in the current runtime with a read-only listing: Docker `docker exec <runtime_ref> ls -la /workspace`, or the same listing in the Nomad allocation for job `<runtime_ref>`. No manifest is stored on the update row (its `meta` holds sizes and stage names only), so there is nothing to compare with; judge the listing by what the agent should hold. Do not copy, edit, or delete files.

(d) If the current runtime is healthy and its workspace is intact, no action is needed on the runtime, because the source was never stopped. An agent that these failures left paused with reason `software_update` is resumed by an operator only once the current runtime is confirmed (Resume works because an `update_failed` row is terminal, so check steps (a) to (c) first). Resume works only on a paused agent. A stopped or crashed agent can only be Started, and Start discards its workspace. If anything in it is needed, copy it out first (Docker: `docker cp <runtime_ref>:/workspace <dir>`, which also works on a stopped container; Nomad: `nomad alloc fs` or `nomad alloc exec` on the allocation, while it still exists), and only then Start the agent.

(e) Keep the replaced runtime (`rollback_session_id`, or `source_session_id` if null) and its `runtime_ref` while the row is `update_failed`. It is held for you and the sweep will not remove it. There is no timer.

(f) Remove leftover runtimes by `runtime_ref`, and only after a human confirms. Remove a held replaced runtime only after you have confirmed the current runtime's workspace is intact (step c). Never remove the current session's `runtime_ref`.

Never delete `agent_updates` or `agent_runtime_sessions` rows, never delete workspace data, and do not hand-edit the update `state`.

## 6. Backend changes

### 6.1 Data

- `agent_runtime_sessions`:
  - add `image_ref text`, `image_digest text`, and `runtime_ref text` (Docker container name, or Nomad job ID). Set at launch, and rewritten at promotion for a promoted candidate (`image_ref`, `image_digest`, `runtime_ref`). `image_digest` is null for a Nomad tag pin. Existing rows keep nulls and show "version unknown". Adapters use `runtime_ref` for stop, purge, and lookups, and so do the launcher's stop and kill when a worker restart leaves no in-memory handle.
  - add the `standby` status, and exclude it from `uq_agent_runtime_sessions_active_agent` (migration).
- New table `agent_updates`: `id`, `agent_id` (fk, cascade), `state`, `from_image_digest`, `to_image_digest`, `from_session_id`, `candidate_session_id`, `manifest` (jsonb: relative path, size, hash), `error_code`, `error_message`, `requested_by`, `created_at`, `updated_at`, `finished_at`. Partial unique index on `agent_id` where `state` is non-terminal. This is the single-flight lock (D7).
- No snapshot table and no archive storage.

### 6.2 API

Under the existing agents routes (`apps/api/src/routes/agents.ts`, next to the lifecycle routes):

- `GET` update status: current digest, latest digest, `updateAvailable`, `updateAllowed` (false unless the agent is `active` with a current session, with `updateBlockedReason: 'agent.update_not_running'`), and `update`: the active update, else the agent's latest one, else `null`. A reload in the middle of an update, or a failure that ended while the page was closed, can then show progress or the outcome (`AgentRepository.getActiveOrLatestAgentUpdate`).
- `POST` start an update: idempotent. Returns the active update if one exists.
- `GET` update record by ID, for progress. `POST .../cancel` returns the cancelled record.

Every route that returns an update (the status `update`, POST start, GET by ID, cancel) returns the same allow-listed DTO, never the table row: `{ id, agentId, state, failureReason, createdAt, updatedAt, finishedAt, workspaceBytes?, workspaceLimitBytes? }`. `meta`, session IDs, image refs and digests, and `transferredBytes` stay server-side. `workspaceBytes` and `workspaceLimitBytes` are returned only when `failureReason` is `agent.update_workspace_too_large` and the worker recorded them in `meta` (section 5.2). `failureReason` is a bounded code, never runtime error text.

Authorization is per owner, as for lifecycle routes. Errors use the existing `agent.*` error-code convention.

Lifecycle service: add `updateAgent` in `apps/api/src/services/agent-lifecycle-service.ts`. It claims the agent in a transaction the same way `startAgent` claims `stopped` to `starting`.

### 6.3 Worker

- Runtime interface: add `startCandidate`, `transferWorkspace(sourceRef, candidateRef)`, `promote`, and `retire` to the seam used by both adapters.
- Docker adapter: `transferWorkspace` streams `getArchive` from the source container into `putArchive` on the candidate. No disk staging. Use backpressure.
- Nomad adapter: `transferWorkspace` uses the transport chosen in Q3 (section 8.2).
- Launch path: `runtime-lifecycle.ts` and `agent-runtime-launcher.ts` accept `imageDigest` and `runtimeRef`. There is no runtime mode: a candidate is started while the agent is paused and its start-up waits for the resume (section 8.3).

### 6.4 Web

- `AgentDetailPage.tsx` and `AgentQuickActions.tsx` in `apps/web/src/features/agents/`: one shared hook and one confirmation dialog. The dialog shows the current and new version, whether the workspace carries over, expected downtime, and what does not change.
- Progress comes from the update record, polled every 2 seconds for the first 30 seconds, every 5 seconds until 5 minutes, then every 15 seconds, up to a ceiling of 30 minutes. After the ceiling the page stops polling and says the update is taking longer than expected and to check back later (the update keeps running). A 404 on the record shows "update not found" and offers to start over. A page that loads while an update is active (status `update`) follows it. A recent failed or rolled-back update (under 24 hours) from the status is shown once and can be dismissed (remembered per update ID for the browser session). A finished success is never restored from the status. Show the short image digest on the agent detail page.
- Relaunch wording that implies the workspace is kept must change. Only the update path claims that.
- Update lifecycle help strings.

## 7. Limits and cleanup

- Copy streams with backpressure. No whole-workspace buffering in API, worker, or browser.
- Nomad candidate readiness: `nomad.candidateReadyTimeoutMs` (default 180000) and `nomad.candidateReadyPollIntervalMs` (default 2000) in `config/default.yaml`. Like the other Nomad timing settings, they have no environment override.
- Operator config in `config/default.yaml` with environment overrides: maximum workspace bytes (default equal to the workspace quota), maximum entry count, per-file limit, and concurrent updates per user and globally. There is no rollback window setting (D6). The transfer retry is fixed at one automatic retry, with no setting.
- Clean up candidates on failure, cancellation, and worker restart. A startup sweep stops candidates that no non-terminal update references. On Docker this is the container sweep below. On Nomad it is the candidate job sweep (`sweepNomadCandidateJobs`), which runs at worker start and hourly, right after `recoverInterruptedUpdates` has failed stale update rows. It purges a candidate job (`agent-<id>-<8 hex>`, never the canonical `agent-<id>`) only when the job's Meta `herobids.agentId` names the agent in the job name (a job with absent or different Meta is skipped and counted), the job is older than the 15-minute stale threshold (a job with no known submit time is never purged), the agent has no non-terminal update, no non-terminal session and no session held by a non-terminal or `update_failed` update records the job as its `runtime_ref`, and either (the agent row exists, the job is not the agent's current session ref, and this database positively shows the job is abandoned, meaning the session named by the job's Meta `herobids.sessionId` exists, belongs to the same agent, and is `stopped`/`crashed` and not retained by an update, or `standby` while the agent has no non-terminal update; a job whose Meta session is missing, unknown, another agent's, or in any other status is skipped and counted as `skippedUnknownSession`, so a stale or restored database that has the agent row but not its sessions cannot purge a live promoted job), or the agent row no longer exists and the operator set `nomad.candidateSweep.purgeOrphans`. That orphan purge (the job of a delete whose cleanup signal was lost) is **off by default** (YAML only, no env override). A worker whose database lacks the agent (a fresh local DB pointed at a shared cluster or namespace, a restored or empty DB) cannot tell "deleted" from "unknown", and would purge a live promoted job. Enable it only where this worker's database is the sole authority for `nomad.namespace`. While it is off, such a job is logged at `warn` with its IDs and left alone. While it is on, one run makes at most `nomad.candidateSweep.maxOrphanPurgesPerRun` (default 5) orphan purges, then skips the rest and logs `operator_action_required` at `error` with the count, because a mass of orphans means the database is probably wrong, not that that many agents were deleted. The sweep reads each candidate job once for its Meta (agent and session) and age.
- Recovery of a failed pre-promotion update also ends its candidate session. The `start_candidate` gate records `candidateSessionId` on the update row, and `recoverInterruptedUpdates` marks that session `crashed` (conditional on `standby`, so a promoted session is never touched) when it fails the row as `interrupted`. A row from before this change has no recorded candidate session, and its session stays `standby`.
- The Docker sweep also removes a leftover replaced container (the retire fallback in step 6). The rule: a container whose session is not the agent's current session, while the agent does have a different current session, is superseded and is stopped if live and then discarded. This replaces the old "retained until `rollbackUntil`" rule. Sessions referenced by an `update_failed` row are still retained (D6). A canonical stopped container for an agent with no current session is still kept, so Docker Start works for a user-stopped agent.
- Workspace contents may hold secrets the agent wrote. Do not log contents. Log IDs, counts, and byte sizes only.
- If the workspace exceeds the limit, refuse before copying. Do not trim files to fit.
- Disk and capacity: during an update the host or Nomad node holds two runtimes. Check spare CPU, memory, and disk before starting the candidate.

**Operator notes (v1).** The operator-facing doc is [`docs/tech/agents/agent-updates-operator-guide.md`](../../../../../tech/agents/agent-updates-operator-guide.md): how an update works, the image pin, limits, settings, sweeps, capacity, and the section 5.1 runbook copied in full. It is the doc to link from runbooks. Summary:
- `AGENT_UPDATE_ROLLBACK_WINDOW_MS` / `agentUpdate.rollbackWindowMs` are removed. Operators who set the variable can delete it, and the worker ignores it if still set. The replaced runtime is removed at retirement. The `agent_updates.rollback_until` column stays in the schema (migration 0095 is already on `main`), is no longer written, and is dropped in a later cleanup migration.
- Workspace size ceiling: derived from the `AGENT_WORKSPACE_QUOTA_MB` quota (`getWorkspaceQuotaBytes`). Keep the quota below about 2.14 GB, the Nomad exec truncation point (Q3). An over-limit workspace is refused before copying.
- Crash after promotion: runbook in section 5.1. Search worker logs for `alert=operator_action_required`.

## 8. Runtime-specific design

### 8.1 Docker (local/dev)

- Single host. The worker uses the Docker socket. Copy is container-to-container through the worker's archive API.
- Stopped agents are not update sources in v1 (D4).
- Candidate container name: `herobids-agent-<agentId>-<updateShortId>`. Canonical name after retirement.
- Local `herobids-agent:latest` builds are compared by image ID. Record it on create (label `herobids.imageDigest`).
- Sandbox rules are unchanged (tmpfs `/tmp`, restart policy `no`).

### 8.2 Nomad (staging and production)

- The candidate may land on a different node from the current allocation. The copy must cross machines. Two options:
  - T1, agent pull: the candidate pulls the workspace from the current allocation's agent over a platform endpoint, using a one-time transfer token bound to the update ID, the source session, and the candidate session. Pro: no Nomad exec. Con: depends on the source agent being healthy and on sandbox egress rules.
  - T2, Nomad exec: the worker runs `tar` in the source allocation through the Nomad exec API and streams the output into the candidate. Pro: works if the source agent is unhealthy. Con: more Nomad API surface and websocket handling.
- Recommendation: T2 as the transport, because the source allocation keeps running during the copy and needs no change. Use T1 only if T2 cannot stream reliably. Decide in Q3.
- No freeze on Nomad. The agent is paused by the update (D3), but the source runtime and its processes keep running during the copy (a task already in flight can still write), and the busy check in section 5 (steps 3 and 4) decides whether the copy is consistent. SIGSTOP is not used because `scripts/agent-entrypoint.sh` ends with `exec "$@"`, which makes the node agent PID 1, and the kernel ignores SIGSTOP on PID 1. The agent image and the job spec are unchanged, so no running agent's process tree changes.
- Candidate job: `agent-<agentId>-<updateShortId>` on the pinned ref (tag or digest). `Attempts: 0` is kept. The adapter waits for one running allocation and a successful no-op exec before the transfer starts, because a freshly submitted job is `pending` and a running allocation may not accept exec yet. The candidate's Meta carries its own `herobids.sessionId`.
- Purge: the update's retirement purges the old job only after promotion. `stop()` must use the stored `runtime_ref`, so a stale update cannot purge the current session.
- Placement: no node pin in v1.
- Alternative: Nomad's canary deployment would run both allocations for one job. Using it would need the job ID to stay the same, which conflicts with the session identity in D5. Not recommended unless Q3 chooses it.

### 8.3 The candidate waits while the agent is paused (both backends)

- There is no restore gate. The update pauses the agent (D3) before the candidate starts, so the candidate's start-up (`apps/worker/src/agent.ts` `main()`, `waitWhileAgentPaused` in `runtime-pause.ts`) reads `agents.status` from Postgres and, while it is `paused`, only sends `starting` heartbeats and polls. It publishes the scanner flag, claims stale stream entries, creates the consumer group, starts wake polling, installs external skills, discovers MCP tools and runs its first tick only after the agent is resumed. A normal start is not paused and is unchanged. Test this on both backends (section 9).
- A failed status read keeps the candidate waiting. A candidate that cannot be removed before promotion (`candidateMayRemain`) keeps the agent paused, because a resume would start it next to the source.
- An empty workspace is a valid transfer. A missing source or a mismatched manifest is an error.

### 8.4 Preserving the workspace layout

- Copy everything: `sandbox/`, `web-cache/`, `docs/`, `.agents/skills/`, and all other files. Nothing is excluded automatically.
- The candidate does not change current authorization. Restored skill files do not re-grant skills or connections.

### 8.5 Existing relaunch path

`release-agent-image.sh` step 5 relaunches agents to the new image and wipes workspaces. Until it uses the update path, the script must warn that relaunch discards workspaces, and `--relaunch` must not be the default. Live-mode agents keep their current skip behaviour.

### 8.6 Agent deletion cleanup (both backends)

Problem found in code review (not yet reproduced against a live cluster): `DELETE /agents/:id` publishes `agent:cleanup:<agentId>` after the agent row is gone. The worker handler calls `stopByAgentId`, which stops `agent-<agentId>` (Nomad) or `herobids-agent-<agentId>` (Docker). After a Nomad update the canonical job was purged at promotion and the live runtime is `agent-<agentId>-<updateShortId>`. The call finds nothing and returns success, so the live job leaks. The runtime sessions are already deleted by cascade, so the stored `runtime_ref` cannot be used.

Decision: `stopByAgentId` discovers the agent's runtimes itself and removes all of them. It uses neither the database nor the Redis payload.

- **Nomad:** list the agent jobs, select those whose job ID is exactly `agent-<agentId>` or exactly `agent-<agentId>-<8 hex>` (the existing candidate-ID format), and purge each. The match is strict: agent `abc` must never match agent `abcd`, and a non-candidate suffix must not match. Where a job carries `herobids.agentId` in its Meta, require it to equal the agent ID as a second check.
- **Docker:** list containers labelled `herobids.role=agent` for the agent ID. Stop each if live and force-remove it, whatever its name: canonical, candidate, or a container held by an `update_failed` row. The agent is deleted and its update rows are gone by cascade, so there is nothing left to hold it for, and the container's env holds a raw API key. Today the stop leaves the canonical container stopped but present, and the sweep keeps stopped canonical containers, so a deleted agent's container may linger. This change removes it. This is not yet confirmed on a running stack.
- A failure on one runtime is logged with IDs only and does not stop the others. The existing 1-second debounce stays.
- If a delete wins a race against an in-flight update, cleanup removes the candidate too, and the update fails cleanly because its agent is gone.

## 9. Verification and acceptance criteria

Automated:

- Round-trip: a workspace with `sandbox/`, `web-cache/`, `docs/`, `.agents/skills/`, hidden files, binary and empty files, empty directories, and executable bits. Compare relative paths and hashes before and after the update, on Docker and Nomad. Prove no automatic exclusions.
- Session fencing: at no point do two non-terminal sessions exist for one agent. Promotion is atomic. A standby session cannot tick, handle messages, or call tools. Events from a non-current session are refused.
- Start-up wait: no scanner flag, stream claim, wake poll, tick, message or tool call runs on the candidate while the agent is paused, and the candidate keeps sending `starting` heartbeats.
- Busy check: a writer that changes the workspace during the copy makes the source manifests M1 and M2 differ, and a writer that changes it after the copy check makes M3 (read just before promotion) differ from M2. The update fails with `agent.update_agent_busy`, is not retried, and the source runtime is left unchanged (the agent is paused for the update, then resumed).
- Transfer retry: a transfer or manifest-mismatch error on the candidate is retried once with a clean candidate `/workspace`. Busy is never retried.
- Failure paths: candidate start failure, transfer failure, manifest mismatch, candidate never healthy, worker restart mid-update, and concurrent Start, Stop, Resume, and Delete. Each completes or rolls back, and the current runtime is intact.
- Rollback: before promotion, the old runtime was never stopped, and the agent is resumed on it (it is paused for the update, section 5, pause and resume rule). After promotion, a failed rename or row update triggers the reverse handover, which restores the previous digest with the same workspace, copying from the promoted runtime and not from the old one.
- Retirement removes the replaced runtime: Docker force-removes the container and renames the candidate to the canonical name, Nomad purges the old job and the candidate keeps its job ID. No stopped copy of the old runtime remains after a successful update. A retire failure falls back to stop, and the sweep then removes the superseded container. A session referenced by an `update_failed` row is still held.
- Agent deletion: after a completed update on each backend, the cleanup signal stops and removes every runtime of that agent (section 8.6). On Nomad this includes the promoted candidate job.
- Authorization: cross-owner access, stale update IDs, and reused or expired transfer tokens (Nomad) are refused.
- Version recording: each session records its digest. `updateAvailable` is correct for matching and differing digests.
- Targeted unit tests first, then the required lint and build checks for changed API, worker, web, and DB code.

Manual and end to end (disposable environments only, per the existing rollout gates; this plan authorizes no shared infrastructure change):

- Create files in each folder, update, confirm exact contents and that the agent works on the new version. Repeat on local Docker and on a staging Nomad environment.
- Update of a stopped or crashed agent is refused on both backends with `agent.update_not_running`. The UI shows no update action for these agents.
- UI: up to date, update available, unknown version, blocked by size, in progress, failed with rollback, succeeded, plus keyboard access and mobile layout.

## 10. What is reused from the old workspace-download plan

The old plan (Stop-time download, Start-time restore) was deleted and is no longer in the tree. These ideas carry over into this plan:

- Verification philosophy: no silent partial success, explicit errors, no trimming to fit.
- Authorization per owner and agent, and refusal of cross-owner or stale references.
- Streaming with backpressure, size and entry limits, and concurrency limits.
- Cleanup after success, cancellation, failure, and worker restart.
- Logging IDs and byte counts only, never contents.
- A new runtime does no work before the update has resumed the agent. The first design used a Redis restore gate for this. It was replaced by the pause wait (section 8.3, item P2).
- `execute_code` can clear `sandbox/`, so the copy includes it and nothing is excluded.
- The Nomad transfer transport as the open gate (section 8.2).

Not carried over: the Stop and Start download and upload dialogs, the user-facing archive format, upload and download endpoints, and document conflict handling. These belong to a later backup feature.

## 11. Open decisions

Status: all decisions below are recommended defaults, approved for planning. Implementation starts only after the user gives the go-ahead.

- Q1. **Decided: blue/green handover with direct copy.** A persistent per-agent volume would pin the agent to one Nomad node, block rescheduling, and lose the workspace if the node is lost. Revisit durable volumes under a separate backup feature.
- Q2. **Decided: `standby` status plus an additive migration.** The migration excludes `standby` from `uq_agent_runtime_sessions_active_agent`. Before shipping, audit every "current session" lookup so `standby` is never treated as current.
- Q3. **Decided (revised): T2, Nomad exec. T1 is not implemented.** Spike result: streaming a `tar` through Nomad exec truncates silently at about 2.14 GB. Consequences: (a) the workspace is capped below that ceiling, derived from `AGENT_WORKSPACE_QUOTA_MB` (see `getWorkspaceQuotaBytes` in `apps/worker/src/tools/file-limits.ts`); (b) an update over the cap is refused before copying, with `agent.update_workspace_too_large`; (c) the manifest check stays, so any truncation fails the update as a transfer error instead of corrupting the workspace.
- Q4. **Decided (revised): updates are for running agents only, on both backends.** Stopped and crashed agents are refused with `agent.update_not_running`. The no-workspace path is removed. A stopped agent's workspace is not part of the update flow. Nomad Stop still discards the workspace, which is unchanged in v1 (see section 13).
- Q5. **Decided: keep the image resolution as it is today.** The default in `config/default.yaml` and `NOMAD_AGENT_IMAGE` / `AGENT_IMAGE` resolution are unchanged. The worker remains the only resolver. The update target is the operator pin, and `validateAgentUpdatePin` refuses untagged or `latest` refs. Image comparison uses the image reference on Nomad and the local image ID on Docker. On Nomad the session records the ref, and records a digest only when the ref carries one. Nomad never resolves a digest from a registry, so a tag pin is a complete identity. An agent with no recorded `image_ref` (launched before Phase 1) shows "version unknown" and offers the update. Nomad job and infra changes need extra care: no change to `infra/hetzner/deploy.sh`, and none to `release-agent-image.sh` beyond Q7 and one deliberate exception (added in the Item 7 review): the script now recreates the API together with the worker (`up -d --force-recreate --no-deps worker api`) and verifies that both report the new pin. The API reads `NOMAD_AGENT_IMAGE` / `AGENT_IMAGE` at its own startup to choose the update target, and `requestAgentUpdate` compares by equality, so an API left on the old pin calls agents on the old image "up to date" and offers agents launched after the release a downgrade to the old pin. Documenting a manual API recreate was not enough: the script is the one command operators are told to run. No other deploy path needed a change (`push.sh` and `maintenance-restart.sh` run `up -d --build`, and `.env` reaches both services through `env_file`).
- Q8. **Decided: the candidate launches without the billing gate, for every update.** An update replaces a session that is already running and billed, so it is a continuation, not a start. Billing applies as it does today, at Start and through the existing checks on the running agent after promotion. Stopped agents cannot be updated (Q4), so there is no start case to gate.
- Q6. **Decided (revised 2026-12-01): no rollback window.** The replaced runtime is removed at retirement on both backends. The earlier 24-hour window was dropped because no code path used the retained container and it cost disk on Docker hosts. There is no quiescence step: the update pauses the agent (D3) and does not wait for in-flight work, which is what the busy check is for. Cancel is allowed until promotion only. After promotion, a failed step in the same update triggers the automatic reverse handover (D6).
- Q7. **Decided, in two steps.** In this release, `release-agent-image.sh --relaunch` refuses by default and requires an explicit `--discard-workspaces` flag. Switching it to the update path is a follow-up once the update path exists.

## 12. Delivery order

1. **Done (commit 3d2be32b).** Session model: add `image_ref`, `image_digest`, `runtime_ref`, and the `standby` status with the index change (migration). Record digests on new sessions. Expose update status read-only. This alone is useful and low risk.
2. **Done (commit 89eb1b7a; restore gate replaced by the pause wait, item P2).** Docker handover: candidate start in standby, container-to-container copy, promotion, retirement, and rollback. The first version included restore-gate tests; the gate was later replaced by the pause wait (item P2), and its tests were removed or rewritten for the pause flow.
3. **Done (commit a4f11f1c, running-only change uncommitted; pause and resume added by item P1).** Update record, lifecycle service, row-lock guards (`SELECT ... FOR UPDATE` on the agent row, taken by Start, Stop, Resume and update creation), running-only check (Q4), and reverse handover on Docker. Route tests cover the guards, cancel, GET by ID, POST idempotency, the `agent.update_not_running` refusal, and GET `updateAllowed`. Docker reconcile deletes only canonical `exited`/`dead` containers, skips agents with a non-terminal update, and treats `paused` as live. Known gap: the Delete guard (section 13).
4. **In progress (uncommitted).** Nomad: the exec transfer (T2, Q3) with a byte cap and the workspace manifest are implemented. Purge-on-promotion (option A), retire, rename tracking, reverse handover, and candidate job recognition are implemented, and the Nomad suites pass. Still open: a round trip on a disposable local Linux Nomad (never the `herobids-nomad-dev` cluster on port 4646), including the busy case. Freeze and thaw are removed from the design (section 8.2). The busy check and single-retry behaviour (section 5) apply to both backends.
5. **DONE.** Web check-for-updates and Update flow, shared between detail page and quick actions.
6. **Done (uncommitted).** `release-agent-image.sh --relaunch` refuses unless `--discard-workspaces` is passed, and the prompt path does not relaunch without it. Documented in `infra/hetzner/docs/deploy.md`.
7. **DONE.** Documentation: lifecycle help strings, `CHANGELOG.md` (updates keep the workspace; relaunch still discards it until step 6), and operator notes for the new limits.

### Revision work items (2026-12-01), to run before steps 5 and 7

Nothing below has been implemented. Implementation starts only after the user gives the go-ahead. Items R1 to R3 change code and run in order. Each leaves `pnpm lint` green.

- **R0 [DONE]. Baseline commit.** (Committed by the user as `ce440abb`; HIGH findings H1 to H3 from its review fixed in the follow-up commit, see Outstanding Issues for the rest.) Review and commit the existing uncommitted Phase 4 (Nomad) and Phase 6 (release script) work, so R1 to R3 start from a clean tree. No behaviour change.
- **R1 [DONE]. Drop the rollback window.**
  - Docker retirement stops and force-removes the old container (reuse `discardCandidate`), then renames the candidate to the canonical name. Remove the rename-to-retired step and the `retiredName` generation in `apps/worker/src/agents/handover.ts`. Drop the `retiredName` parameter from the `retire` port in `packages/domain/src/ports/runtime.ts`, the Docker adapter and manager, and the stub. The Nomad adapter already ignores it.
  - `agent-update-orchestrator.ts`: remove `rollbackWindowMs` and both `rollbackUntil` writes (after promotion and after a reverse handover).
  - `agent-repository.ts`: `isSessionRetainedByUpdate` loses its `rollbackUntil` clause and keeps non-terminal and `update_failed` rows. Stop accepting `rollbackUntil` in the transition input. Leave the DB column (migration 0095 is on `main`) and note the later drop.
  - Config: remove `agentUpdate.rollbackWindowMs` from `packages/domain/src/config/schema.ts` (and the `agentUpdate` block if it becomes empty), `config/default.yaml`, the `AGENT_UPDATE_ROLLBACK_WINDOW_MS` mapping in `apps/worker/src/config.ts`, the wiring in `apps/worker/src/index.ts`, and the commented entry in `.env.example`.
  - Update the tests: orchestrator (drop the `rollbackUntil` assertion and window constant), handover, sweep, Docker manager and adapter, repository integration.
- **R2 [DONE]. Sweep: superseded containers.** In `agent-container-sweep.ts`, replace the "retained until `rollbackUntil`" branch with the rule in section 7: discard a container whose session is not current while the agent has a different current session, and keep `update_failed`-held sessions. Tests: retire-fallback leftover is discarded, a user-stopped agent's canonical container is kept, an `update_failed` source is kept, and an agent with a non-terminal update is skipped.
- **R3 [DONE]. Candidate-aware `stopByAgentId`** (section 8.6). Implement discovery and removal for Docker and Nomad, with tests:
  - Nomad: purges `agent-<id>` and `agent-<id>-<8 hex>`, never a different agent's job, including an `abc` versus `abcd` case and a non-hex suffix.
  - Nomad: delete after promotion purges the live candidate job.
  - Docker: removes the canonical, candidate and held containers of the agent, and none of another agent's.
  - One runtime failing does not stop the others.
- **R4 [DONE]. Housekeeping.** (Old plan deleted; no rollback-window mentions found in `infra/hetzner/docs` or `docs/`.)
  - Delete `docs/features/pending/000-agent-workspace-download/001-plan.md`. `git grep "agent-workspace-download"` (checked 2026-12-01) finds only this plan, so no other reference needs fixing. Re-run it just before deleting.
  - Check `infra/hetzner/docs` and `docs/` for mentions of the rollback window or `AGENT_UPDATE_ROLLBACK_WINDOW_MS`.
- **N1 [DONE]. Wire the update orchestrator on Nomad.** Found while reviewing R0: `AgentUpdateOrchestrator` and its poll are created only inside the Docker branch of `apps/worker/src/index.ts`, so on Nomad a requested update is never executed. Scope:
  - Construct the orchestrator with the Nomad adapter in the Nomad branch, with the same poll and sweep wiring as Docker, and a Nomad-appropriate sweep (the container sweep is Docker-only; the Nomad equivalent is the recovery sweep of stale update rows plus discard of unreferenced candidate jobs).
  - Seed promoted-candidate tracking on worker start so crash detection, `list`, `reconcile` and `inspect` see `agent-<id>-<hex>` jobs (derive the agent ID from the candidate pattern or call `rename` on recovery). Add a test.
  - `awaitCandidateReady`: retry the purge once after a readiness timeout, cap the exec probe at the remaining deadline, and fail fast on a terminal allocation (`failed`, `complete`, `lost`).
  - Map a source `tar` "file changed as we read" exit (busybox exit code, verify first) to `agent.update_agent_busy` instead of a transfer error.
- **R5 [DONE]. Verification and the rest of the delivery.** (Postgres 16 integration suites, the Docker handover fidelity test, and the Nomad round trip on a disposable local Nomad 1.9.7 all ran; see the R5 group in Outstanding Issues for the findings.)
  1. Run `pnpm lint`, `pnpm build` and the worker, db, domain and api test suites.
  2. Run the `code.test.ts` npm-install timeout on a clean `HEAD` first, to record it as a baseline failure or not, before calling it unrelated.
  3. Run the DB integration tests on `postgres:16` (docker compose).
  4. Run the Nomad round trip on a disposable local Linux Nomad only, never `herobids-nomad-dev` on port 4646 and never any shared infrastructure. Cover the busy case, the byte cap, retirement purge, and agent delete after promotion.
  5. Then Phase 5 (web UI, its own commit) and Phase 7 (CHANGELOG, help strings, operator notes).
  6. The web UI, production image checks and the Nomad round trip are not yet verified. The final report must say so for anything not run.

## 13. Caveats

- **Deferred recovery (P4).** A worker crash or redeploy during an update leaves the agent paused with reason `software_update` until the stale row is failed (15 minutes), and a stale `transferring` row is never failed automatically. The operator resumes the agent by hand (operator guide, section 7). Do not run updates during a worker deploy. This must be fixed before the feature is offered to all users.
- **Deferred clean-up (F3).** After an update the user still gets a "your agent is ready" message and an extra skill-usage record. Whether saved documents can overwrite files after an update, and whether the start reconciler can launch a promoted session twice, are unverified.

- The workspace is copied, not running processes, browser state, or external actions that already happened.
- A crash before promotion cannot be recovered by the candidate. The current runtime stays the source of truth until promotion.
- A process crash after promotion commits has no automatic recovery in v1. The update is marked `update_failed` (`crashed_after_promotion` or `promoted_before_crash`), the agent is not auto-resumed, and the operator runbook in section 5.1 applies.
- Unlabelled containers (no session label) are never reclaimed by the sweep. They have no session to match against an update, and no safe discard rule exists for them in v1. Remove them by hand after checking the runtime_ref, as in section 5.1 step (f). This is a documented gap, not a silent leak.
- Stopped and crashed agents cannot be updated on either backend (Q4). Docker reconcile deletes only the canonical container when it is `exited` or `dead` and no update is in flight for that agent. Containers in the Docker `paused` state and candidate containers are never deleted by reconcile. Superseded containers are removed by the sweep (section 7), and held `update_failed` containers are left for the operator. Stopped containers hold the raw API key in env, which is why they are removed.
- Known gap: the Delete guard in `DELETE /agents/:id` checks for an active update outside a transaction, and the check spans external bot teardown calls. An update created between that check and the platform-row delete is not blocked by the row lock. Start, Stop, Resume and update creation are locked. Closing this needs the teardown to take the same row lock, which is a separate change.
- Large workspaces take time to copy. The confirm dialog says larger workspaces take longer. It does not show the size limit before confirmation: the limit depends on the worker's quota and the API cannot know it before an attempt. The size and the limit are shown when the update is refused for its size (section 5.2).
- Worker restart: the Nomad adapter learns a promoted candidate in memory (`rename` at promotion). Nomad jobs carry no live or standby marker, so after a restart only the database knows which candidate is live. The worker re-seeds the adapter from the database: `registerRecoveredRuntime` hands each surviving session's stored `runtime_ref` to the adapter (`trackRecoveredRuntime`), at start and on a session's first heartbeat. List, reconcile, inspect and crash polling report a candidate job only once it is tracked, so a standby candidate dying never marks the agent crashed. Between a restart and a session's registration its promoted candidate is not reported. The sweep and the operator runbook (section 5.1) rely on the database rows, not on Nomad job state.
- A busy agent on Nomad: the source `tar` runs through a small shell wrapper that maps tar's "file changed as we read it", "File shrank" and "File removed before we read it" (GNU tar, exit 1) and `tar: short read` (busybox tar, exit 1) to a dedicated exit code, which becomes `agent.update_agent_busy`. The wrapper matches whole stderr lines only (`tar: short read`, or `tar: <path>: <message>` with the message at the end of the line), so a file whose name contains the phrase, such as busybox's `tar: can't open 'workspace/short read.txt': Permission denied`, does not read as busy. A file name with a literal newline can still fake a line on busybox, which does not escape names. The effect is a false "busy" on that agent's own update. The wrapper removes its stderr temp file on exit and on HUP, INT and TERM. busybox tar (the agent image) exits 1 for every error and has no changed-file detection, so only a file that shrinks mid-read is seen. A file that grows during the read is copied cut at its old size, silently, and only the manifest check (M1 versus M2) catches it. Checked on `node:22-alpine` (busybox 1.37) and `node:22-slim` (GNU tar 1.34).
- A missed `agent:cleanup` message: by default nothing reclaims it later. Only when the operator enables `nomad.candidateSweep.purgeOrphans` does the Nomad candidate job sweep (above) purge anything, and only `agent-<id>-<8 hex>` jobs of a deleted agent, at most `maxOrphanPurgesPerRun` per run. A canonical `agent-<id>` job or a Docker container left by a missed or failed cleanup stays until an operator removes it. A failed removal is logged at `error`, and with `purgeOrphans` off the sweep logs each orphan job at `warn`, so an operator can find and remove it.
- Crash tracking on Nomad is dormant in production. The adapter polls allocations and tracks promoted candidates for `onTermination` subscribers, but no production code registers one (`git grep "onTermination("` outside tests finds only the port and its adapters), so the poll's crash events reach nobody. List, reconcile and inspect do see the tracked jobs. Wiring a subscriber is a separate change (see Outstanding Issues, N1).
- A stale `transferring` row (a worker died mid-copy) is held as `update_failed` for the operator, not failed automatically. A long copy does not refresh `updatedAt`, so the row may still be live on another replica.
- `release-agent-image.sh --relaunch` still loses workspaces. Step 6 of section 12 added the guard: it refuses unless `--discard-workspaces` is also passed. Moving the script to the update path is a separate follow-up (Q7). Stop, Start, restart and relaunch (including `maintenance-restart*.sh`) all discard the workspace, and only Update keeps it.

### Final review follow-ups (2026-12), to run before release

Found by the final gap review of the whole feature (commits `a234d59b` to `f4ebc93a`). F1 to F4 fix the findings that block release. Items still open after them are listed under "Final review" in Outstanding Issues.

- **F1 [DONE]. Promoted candidate must not be killed by the start-timeout check (review H1).** `promoteStandbySession` (`packages/db/src/agent-repository.ts` ~953) does not write `startedAt`, so a promoted session inherits the standby session's `started_at`. The health monitor (`agent-health-monitor.ts` ~114-121) selects `starting` sessions older than `startTimeoutMs` (60 s default) and `handleStartTimeout` then stops the new session and the agent. Any update where candidate creation to promotion took over 60 s (normal on Nomad image pulls or large workspaces) kills the freshly promoted agent. Fix: in the promotion write `startedAt = now` and `lastHeartbeatAt = null`. Tests: a DB integration test for the promoted row, and a health-monitor test that a session promoted from a standby row created minutes ago is not timed out.
- **F2 [SUPERSEDED].** Replaced by the Pause-based design in items P1 to P5 (owner decision 2026-12-01). The earlier restore-gate hardening (scanner-flag keeper, tick slot, billing deferral, step factory) was discarded unmerged. A copy of that work is in `/tmp/f2-discarded`, outside the repo.
- **F3 [DEFERRED. NOT BUILT. NOT IN THIS RELEASE.] Session swap side effects.** Planned scope, for later: (a) suppress the "session started" announcement and the skill-usage recording for a session promoted by an update (`agent-session-manager.ts` ~964 and ~1030), because the update is a continuation (Q8); (b) check whether the agent's materialized documents can overwrite the user's files after promotion (`refreshLiveDocuments`, `materializedSessionId` stay on the stopped source session) and fix it only if user files can be lost or overwritten; (c) add `isNull(agentRuntimeSessions.runtimeRef)` to `getLaunchableStartingSessions` (`agent-repository.ts` ~845) so the start reconciler cannot relaunch a promoted session, with a DB integration test. **Until this ships:** (a) is noise only; (b) and (c) are unverified and must be checked before a wide release.
- **F4 [DONE]. D7 guard bypass (review M3).** `apps/api/src/routes/capabilities/trading.ts` (~1249-1345) re-implements start/stop/pause/resume with no active-update check and no row lock. Route them through `startAgent`/`stopAgent`/`resumeAgent` (and the matching pause) in `agent-lifecycle-service.ts`, or add the same guard, and add route tests that these actions are refused while an update is active. Also audit any other code path that changes a session's status without the lifecycle service (Q2 audit) and list what you find.
- **P1 [DONE]. Pause and resume inside the update (owner decision).** Restore the compare-and-set helpers that existed in commit `a4f11f1c` and were removed in `ce440abb` (`pauseAgentForUpdate`: set `paused` with `pauseState {reason: 'software_update', requestedBy: 'system'}` only `WHERE status = 'active'`; `resumeAfterUpdate`: set `active` and clear `pauseState` only `WHERE status = 'paused' AND reason = 'software_update' AND requestedBy = 'system'`). The orchestrator pauses first (a failed pause refuses the update with a clear message) and resumes on EVERY exit path: failure before promotion, cancel, busy, success after retirement, and the reverse handover (resume once the old runtime is gone or the source is the current runtime again). Requesting an update is allowed only for an `active` agent (API `requestAgentUpdate`, `GET /agents/:id/update` `updateAllowed`, and the web `agentCanBeUpdated` whitelist). The existing user Resume stays refused while an update is active; route the trading capability pause/resume/start/stop routes through the guarded lifecycle functions (F4).
- **P2 [DONE]. The new runtime waits while the agent is paused, replacing the restore gate.** At the top of start-up, after the heartbeat timer is running, a runtime that finds its agent paused (read from Postgres through the existing pause tracker, not the API) waits until the agent is resumed, and only then runs the rest of its normal start-up (scanner flag, stale-entry claim, consumer group, wake polling, external-skill install, MCP discovery, first tick). Start-up while paused does not happen for a normal start, so this changes nothing for normal starts. Remove the Redis restore gate (`restore-gate.ts`, `openRestoreGate` in `handover.ts`, `redis` from `HandoverDeps`, the three gate checks in `agent.ts`, `restoreGateKey`), the `AGENT_RUNTIME_MODE=standby` runtime env and the `mode` plumbing in the Docker and Nomad launch paths, and the matching tests and docs. The `standby` session status stays (database uniqueness and heartbeat handling).
- **P3 [DONE]. SMALLER SCOPE (owner decision 2026-12-01): retirement waits for the old runtime to be gone, plus a clearer busy warning.** (a) Nomad `retire` purges the job and returns before the allocation has exited, so the old runtime can still run its shutdown (including its unconditional deletion of the scanner flag) after the agent is resumed. Make Nomad `retire` wait until the old allocation is terminal, with a bounded timeout (a named constant, not a new setting), and fail the retire (so the existing fallback and held-outcome handling apply) if it does not exit in time. Docker already blocks until the container is removed. (b) Strengthen the warning in the Update confirm dialog and in the `agent.update_agent_busy` message (en, ar, hi): if the agent is working on a task, wait until it finishes, because an update while it is busy may fail and need to be repeated. (c) The same wait applies when Nomad discards a candidate before promotion (`discardCandidate`), because the agent is resumed right after a failed update and a candidate that is still shutting down would otherwise see the resume and start up; on timeout the discard returns an error, which already keeps the agent paused through `candidateMayRemain`. **NOT in scope (dropped): any automatic retry of a busy copy.** A busy result keeps today's behaviour: the update stops with `agent.update_agent_busy`, nothing is changed, and the agent is resumed. Reason: retry loops add waiting and counting logic that we chose not to take on, and a user can simply repeat the update.
- **P4 [DEFERRED. NOT BUILT. NOT IN THIS RELEASE.] Crash and cleanup recovery.** Planned scope, for later: `recoverInterruptedUpdates` (and the startup sweep) resumes an agent that an update paused (reason `software_update`, requested by `system`, ideally matching an update id stored in `pauseState`) when it fails or holds a stale update row and exactly one runtime can be current: before promotion the source is current, so resume; after promotion resume only when the old runtime is confirmed gone, otherwise keep the agent paused and log `alert=operator_action_required`; a stale `transferring` row needs a liveness signal so it can be failed; the user Resume is refused for held outcomes until an operator has checked; the UI hides or disables Resume while an update is active and shows the paused-by-update state as updating. **Until this ships:** an agent left paused by an update is recovered by the operator by hand (operator guide, section 7, "Agent left paused"), and updates must not be run during a worker deploy.
- **P5 [DONE]. Docs, tests and verification (scope reduced to match the deferrals).** Update the plan sections that describe the gate (D5, 5, 8.3, 9), the operator guide (sections 1 and 7, the P4 and F3 limitations) and the CHANGELOG (including a "known limitations" line for the deferred items). Re-run the Docker handover integration tests, the Postgres integration tests and the Nomad round trip (`scripts/shell/tests/run-nomad-it.sh`) against the pause flow, including: pause then busy fails safely and resumes the agent; a failure before promotion resumes the agent; the user's own pause is never resumed (an update is refused for a paused agent). Not tested, because deferred: a crash mid-update leaving the agent resumed by the sweep (P4).

## Outstanding Issues

Non-blocking findings from code reviews. Grouped by item.

### R0 (baseline `ce440abb` plus H1 to H3 fixes)
- MEDIUM: M2. Transfer and manifest tests run the host `tar`, but the agent image (`docker/Dockerfile.agent`, `node:22-alpine`) uses busybox `tar`. `--strip-components`, exit codes on changing files, long names, and ownership and mode restore are unverified. Cover with an alpine-based run or the Nomad round trip (R5).
- MEDIUM: M4. The transfer size cap uses the worker-wide `getWorkspaceQuotaBytes()` (default 100 MiB), not the agent's tier quota (up to 500 MiB), and the 2,000,000,000 ceiling and 10-minute exec deadline are hard-coded. An agent on a larger tier can be refused with the wrong limit. Pass the agent's effective quota and move the constants to operator config. The per-file and entry-count limits in section 7 are not in config yet.
- MEDIUM: M5. No recovery for agents or `agent_updates` rows left in the removed states (`quiescing`, `resuming`, a `paused` agent with reason `software_update`) by a build that ran `a4f11f1c`. Add an operator SQL note or migration, or confirm no environment ran that build.
- LOW: `transferWorkspace` in the adapter purges the candidate itself and swallows the purge error with `.catch(() => undefined)`. Handover already discards it, so remove the adapter cleanup.
- LOW: `startCandidate` returns raw Nomad response bodies in its error message. Redact as the launch path does.
- LOW: `execInAllocation` is not `async`, so a bad URL throws synchronously. Callers are inside `try`.
- LOW: `rename()` records a candidate-shaped ref without checking the job exists.
- LOW: the workspace manifest covers regular files only (path, size, sha256). Symlinks, empty directories and mode bits are not compared, although section 9 asks for them in the round trip.
- LOW: `release-agent-image.sh`. Answering `y` at the prompt without `--discard-workspaces` prints "Not relaunched". `RED` is empty so the warning has no colour.
- LOW: `@types/ws` is a caret range while `ws` is pinned exactly.
- LOW: the "truncated stream" test in `nomad-runtime-adapter-workspace.test.ts` passes on any failure. Assert the specific manifest mismatch. Add a `WORKSPACE_TOO_LARGE` test for `transferWorkspace`.
- LOW: `GET` update status on Docker parses `latestImageDigest` from the ref (`split('@')[1]`) and never resolves the local image ID, so a digest-form `AGENT_IMAGE` makes GET report `updateAvailable: true` while POST refuses with "already latest". Existing behaviour. Either skip the digest compare on Docker unless both sides are image IDs, or reword section 3.
- LOW: stale "previous digest" wording in plan D6 and section 5 and in comments in `nomad-runtime-adapter.ts`, `agent-update-orchestrator.ts` and the orchestrator test title. The meta key `reverseHandoverDigest` could become `reverseHandoverImage`.
- LOW: add a Docker test that `registerRecoveredRuntime(agentId, sessionId, 'herobids-agent-x')` followed by `stop` calls `stop('herobids-agent-x')`. Recovered Docker handles used to hold the agent ID, so the stop was a no-op. They now act on the container.

### R1 (drop the rollback window)
- MEDIUM: the DB integration test `packages/db/src/agent-repository-updates.integration.test.ts` was not run (no Postgres). Run it on `postgres:16` in R5.
- LOW: on the first sweep after deploy, retained `-retired-` containers still inside their old 24-hour window are discarded once. Resolved in the Item 7 review: the rollback copy never shipped in a tagged release, so there is no release note. The operator guide has one sentence for dev and staging environments deployed from `main`.
- LOW: add a sweep test that an `update_failed` source with a canonical name is kept while stopped (R2 reworks this branch).
- LOW: the `rollbackUntil` schema comment should reference the later cleanup migration that drops `rollback_until`.
- LOW: re-flow an overlong comment at `docker-agent-manager.ts:538-540`, and restore two deleted blank lines (`agent-repository.ts` near the compare-and-set JSDoc, `handover.test.ts`).

### R2 (sweep superseded containers)
- MEDIUM: a promoted runtime that kept its staged name (retire failed, so no canonical rename) is discarded by the sweep if its agent later has no current session (user stop or crash). `isSessionRetainedByUpdate` also does not hold `candidateSessionId` or `promotedSessionId` of `update_failed` rows. Not a regression, and Docker Start recreates the container anyway. Either retain those sessions or pin the behaviour with a test and a section 13 note.
- MEDIUM: no test pins the active-update skip against the new superseded branch. Add one with `inFlightAgents: ['x']`, a different current session and a superseded canonical container, stopped and running.
- LOW: a live non-canonical leftover with no current session is force-removed without a graceful stop, unlike the superseded case.
- LOW: no tests for a superseded container with status `crashed` or `unknown`, or a retained live superseded container.
- LOW: `counts.stopped` and `counts.discarded` both increment for one stopped-then-discarded container. Note it in the `SweepCounts` comment.

### R3 (candidate-aware `stopByAgentId`, section 8.6)
- MEDIUM (owner decision): the cleanup is unconditional. Any `agent:cleanup:<id>` message now force-removes the agent's containers and purges its jobs, and `stopByAgentId` does not check that the agent row is gone (section 8.6 says no database). A stray or replayed publish would remove a live agent's runtime. Suggested guard: look up `getAgent(agentId)` first and skip with a warning if the row exists or the lookup fails. This needs a plan decision because it adds a DB read to a path the plan says is DB-free.
- MEDIUM: a failed removal is logged once at `warn` and never retried. The comment at the cleanup publish in `apps/api/src/routes/agents.ts` claims reconciliation covers missed deliveries, which is not true today (the Docker sweep ignores containers whose agent row is gone, and the Nomad recovery sweep is N1). Log failures at `error`, reword the comment, and give the orphan sweep (agent row missing) to N1.
- LOW: for the suffixed Nomad form (`agent-<id>-<8hex>`), require Meta `herobids.agentId === agentId`. Today an absent Meta passes on the name match alone.
- LOW: add the empty-`agentId` guard to the Docker removal, as Nomad has.
- LOW: add a Docker test where the fake daemon ignores the label filter and returns another agent's container, to exercise the client-side label check. Add a test for "delete wins a race with an in-flight update".

### R4 (housekeeping)
- MEDIUM: section 8.4 does not say how symlinks, hard links, devices, sockets, empty directories, ownership and setuid/setgid bits are handled in the copy. The old plan required rejecting unsafe links and special entries and dropping host ownership and setuid bits. The manifest covers regular files only, so a dropped link or empty directory passes verification while section 9 promises "no automatic exclusions". Add a rule to 8.4 and either extend the manifest or state that it does not compare them. Verify tar extraction flags (`--no-same-owner`, mode handling) in the round trip (R5).
- MEDIUM: the plan does not say what happens to documents when the old session ends and the promoted session id takes over. `AgentSessionManager` refreshes live documents and `cleanupSessionDocuments` resets documents to staged when a session ends, which could re-materialize over the copied `docs/`. Not traced to a confirmed bug. State the intended behaviour in 8.4 or section 13, add a test in R5, and narrow the section 10 "not carried over" wording to upload-time document conflict handling.
- LOW: section 9 has no step to measure memory, disk and network during concurrent transfers (the old plan had one).

### N1 (wire the update orchestrator on Nomad)

Fixed in the N1 review round: the orphan purge is now off by default and capped (`nomad.candidateSweep`), Meta `herobids.agentId` is required before the sweep acts on a candidate job, the busy-tar message match is anchored, the wrapper traps its temp file, a failed pre-promotion update ends its `standby` candidate session, the purge retry waits one poll interval, and `.env.example` says `NOMAD_AGENT_IMAGE` needs a pin. Not fixed:

- LOW (L2): `readExitCodeAfterFailure` awaits `session.exitCode` with no bound. A source exec that never exits after its stdout failed holds the transfer until the 10-minute exec deadline. Race it against a short timeout.
- LOW (L3): `onTermination` has no production consumer. The Nomad adapter polls allocations only once a handler is registered (`pollTerminations` returns at once with none), so crash polling, and the promoted-candidate tracking that feeds it, are dormant in production until the worker subscribes (see section 13).
- LOW (L7): the sweep interval (`AGENT_RECOVERY_SWEEP_INTERVAL_MS`), the stale age (`UPDATE_STALE_AFTER_MS`, 15 minutes) and the candidate purge attempts (`CANDIDATE_PURGE_ATTEMPTS`) are hard-coded constants, not operator config.
- LOW (L9): the remaining small review items (naming, comment wording) were not itemised or changed.
- LOW: `recoverStalePromotion` (source still current) and `recoverPromoteUnknown` also fail a row whose candidate session is still `standby`, and do not end it. Only the pre-promotion branch does. A row created before the `start_candidate` gate recorded `candidateSessionId` keeps its `standby` session.
- LOW: `discardCandidate` checks the job name pattern only, not Meta. The sweep now checks Meta before calling it, but another caller does not.
- LOW: `listCandidateJobs` reads every candidate job once (one request each), so a large namespace costs one request per candidate job per run.
- LOW: from R3, still open: the Docker removal has no empty-`agentId` guard (Nomad has one), and there is no test where the fake Docker daemon ignores the label filter and returns another agent's container.
- From R2, all MEDIUM and LOW items remain open (the promoted runtime that kept its staged name, the missing in-flight skip test against the superseded branch, the live non-canonical leftover removed without a graceful stop, the missing `crashed`/`unknown` tests, the `SweepCounts` double count).
- From R3, the MEDIUM owner decision (unconditional `agent:cleanup` removal) remains open. The orphan sweep it asked for now exists but is off by default.

### N1 (orchestrator on Nomad), final review round
- LOW: the SOURCE tar wrapper was run on real busybox ash (`node:22-alpine`): exit 0 and stdout byte-identical to plain tar, an unreadable file named `short read.txt` exits 1 (not 75), and a TERM sent to the shell alone exits 143 with tar killed and no temp file left. A shrink during the read was not reproduced on busybox in the final check; growth and shrink are still covered by the M1 versus M2 manifest comparison.
- LOW: the Nomad sweep may leave a `standby` session row after it purges a standby candidate job. It has no `runtimeRef`, so it pins nothing. Consider ending it in the sweep.
- LOW: tar's own stderr is kept in a temp file and never logged, so a transfer error reads only "tar exited with source=1". Log a truncated first line if this makes support harder.
- LOW: the test "keeps a job recorded by a standby session" is unrealistic (a real standby session has a null `runtimeRef`). Add a test with a null-ref standby session and an active update.

### Item 7 (documentation)

Done: `CHANGELOG.md` (Unreleased), the operator guide `docs/tech/agents/agent-updates-operator-guide.md` (linked from `infra/hetzner/docs/README.md`, `infra/hetzner/docs/deploy.md` and the rollout guide), FAQ entry "How do I update my agent to the latest version?" in the en, ar and hi public help, Stop and restart wording in the Telegram help, the public Telegram slash-commands page, the platform docs index (lifecycle text), the file-tools and sandboxing docs, and the MC-24 row of `docs/tech/user-acceptance-tests.md`. Resolves the two Item 5 LOW items about the MC-24 tooltip text and the Telegram `/stop` and `/restart` help (both now say workspace files are cleared and Update keeps them). Not done:

- MEDIUM: `release-agent-image.sh` recreated only the worker. Fixed in the Item 7 review (see Q5): it now recreates the worker and the API and verifies both.
- MEDIUM: the size limit is the worker's `AGENT_WORKSPACE_QUOTA_MB`, which defaults to 100 MiB, while pro agents have a 500 MiB quota (R0 M4). The guide tells operators to set it to 500 in the worker environment. The worker builds each container's env from an explicit list, so its own value does not reach agents; this was read in the code and not checked on a running stack.
- LOW: the FAQ entry in Arabic and Hindi was written without a native-speaker review (same as Item 5 L8).
- LOW: no UAT row was added for the Update flow in `docs/tech/user-acceptance-tests.md`. Only MC-24 was corrected.
- LOW: the 15-minute stale age, the 60-minute sweep interval and the 10-minute transfer deadline are documented as hard-coded (L7, R0 M4).
- LOW: the Telegram command list descriptions (`Stop an agent`, `Stop then start an agent`) in `apps/api/src/routes/telegram-slash-commands.ts` and `apps/worker/src/index.ts` (bot menu) were left short. Only the detailed `/help stop` and `/help restart` text and the public docs say that the workspace is cleared.

### Item 7 (review)

Fixed: the API pin recreate (script, `deploy.md`, guide, Q5), the FAQ markup (a blank line between heading, paragraph, list and the bold line, with a test), the guide's description of the worker size limit (the YAML `sandboxDefaults.workspaceDiskMb` is not read in the worker process), `AGENT_WORKSPACE_QUOTA_MB` in both `.env` examples, the runbook (steps a to d here and in the guide), the CHANGELOG `-retired-` bullet, and the LOW wording items. Not done:

- MEDIUM (follow-up): the update size check and the Nomad stream cap use one worker-wide quota. The orchestrator has a `workspaceQuotaBytes` dependency seam that `apps/worker/src/index.ts` never passes. Use the agent's own tier quota there (and in `workspaceTransferCapBytes` in the Nomad adapter), then the `AGENT_WORKSPACE_QUOTA_MB` setting for the worker becomes a ceiling only. Until then operators set it to the largest tier quota.
- LOW: no UAT row for the Update flow in `docs/tech/user-acceptance-tests.md`. Only MC-24 was corrected.
- LOW: the Arabic and Hindi FAQ entries have not had a native-speaker review. The Arabic entry now uses the UI word for crashed (`status.crashed`).
- LOW: the Telegram command-list descriptions (`Stop an agent`, `Stop then start an agent`) in `apps/api/src/routes/telegram-slash-commands.ts` and the bot menu in `apps/worker/src/index.ts` do not say the workspace is cleared. Only `/help stop`, `/help restart` and the public docs do.
- LOW: on the Docker backend, compose sets `AGENT_IMAGE: herobids-agent:latest` in the worker's `environment:`, which overrides an `AGENT_IMAGE` from `.env`, while the API reads it from `.env`. A Docker pin therefore needs a compose override for both services. Documented in the guide, not changed.
- LOW: the FAQ says a stopped or crashed agent must be started before an update, but Start clears the workspace. The next line of the entry says so; reword if users are confused.
- LOW: the `release-agent-image.sh` change was checked with `bash -n`, `shellcheck` and a mocked `ssh` run of the already-pinned path. There is no repository test for the script, and it was not run against a server.

### Item 5 (web check-for-updates and Update flow)

Fixed in the review round: the status `update` field and the update DTO (H1), the reload and restored-failure behaviour, reset on close and an explicit status refetch when an update ends (M1), fixed messages for unknown errors (M2), polling backoff, ceiling and the not-found message (M3), the size and limit in the too-large message (M4), and L1 to L5 and L7. Not done:

- LOW (L6): no tests for focus return to the trigger after the dialog closes, or for the dialog and row layout on a narrow screen.
- LOW (L8): the Arabic and Hindi strings (including the new ones for size and limit, taking longer, not found and still starting) have not had a native-speaker review.
- LOW (L9): a success from an update the page followed (started here, or picked up from the status after a reload) stays visible until the user resets it (closing the ended update's dialog, or "try again"). The notice has no Dismiss button for it. A success from the status that the page did not follow is never restored.
- LOW (re-review L4): the sessionStorage key of the dismissed update id (`agent-update-dismissed:<agentId>`) is not scoped by user, so two users of one browser session share it. Cosmetic, as agent ids are not shared between users.
- LOW (re-review L6): the dismissed state is per hook instance (in memory, plus the session key for reloads). The detail page and the quick actions row each have their own hook, so putting an update away in one does not hide it in the other until that one remounts or refetches.
- LOW (L10): two dialog implementations are in use, the Radix dialog in `AgentUpdateDialog` and the shared `Modal`. They share the `modal-*` layout classes, not code.
- LOW: `docs/tech/user-acceptance-tests.md` MC-24 still has the old Stop tooltip text.
- LOW: the Telegram `/restart` help text and docs still need a note that a relaunch discards the workspace and Update keeps it.
- LOW: `apps/web/src/features/agents/edit-agent-oauth-draft.test.ts(163)` has a typecheck error (`runtimePolicyOverrides`) that predates this work.
- LOW: a failure restored from the status is not shown for a stopped or crashed agent, because their update status is never fetched (an `update_failed` row that leaves the agent crashed shows no notice).
- LOW: the restored-failure age limit (24 hours) and the polling schedule are web constants, not operator config.
- LOW: when the polling ceiling is reached the page offers no "check now". The user reloads or reopens the page, which follows the update again from a fresh clock.
- LOW: a size error raised during the transfer (`WORKSPACE_TOO_LARGE` from `transferWorkspace`) ends as `agent.update_handover_failed`, and the Nomad manifest cap error has the cap but not the size, so neither shows the numbered message. Only the pre-copy quota check records both numbers.
- LOW: the size limit in the message is the worker-wide quota (see R0 M4), not the agent's tier quota.
- LOW: the `update` field of the status is a second read per status request (`getActiveOrLatestAgentUpdate`), one extra indexed query on `idx_agent_updates_agent_id`.

### Item 7 (final review)
- MEDIUM: `release-agent-image.sh` `verify_service` only checks the pin reported by `printenv`, so a crash-looping API can pass. Poll `curl -sf http://localhost:3000/health` on the server for about 40 s afterwards, as `push.sh` does.
- MEDIUM: no automated test for `release-agent-image.sh`. The fake `ssh`/`scp` harness the reviewer used could be committed under `infra/hetzner/scripts/tests/`. Also warn operators to check for non-terminal `agent_updates` rows before recreating the worker (an in-flight update is held as `update_failed` after 15 minutes). Add this to `deploy.md` step 4 and the operator guide.
- LOW: the header comment of `release-agent-image.sh` (lines 13 to 16) is garbled; reuse the `deploy.md` wording. `up --force-recreate` has no `--no-build`, so a pruned image would be built on the control plane. `.env.example` still shows `AGENT_IMAGE=herobids-agent:latest` with no note that compose overrides it for the worker. A comment in `env-example-drift.test.ts` is stale. Plan Q5's "no other deploy path needed a change" rests on compose recreating on env change, which was not run on a live server.
- Not verified against a live server: recreating the worker and API together (downtime of seconds to about 30 s for the API), and `push.sh`/`maintenance-restart.sh` recreating on an env change.

### R5 (verification)
- Ran on 2026-12: `pnpm test:integration` 245/245 and `packages/db` 692 passed on a throwaway `postgres:16`; the Docker handover tests (3) against the local daemon; the gated Nomad test (16 tests) against a disposable Nomad 1.9.7 in Docker Desktop, three clean runs, via `scripts/shell/tests/run-nomad-it.sh` (opt-in, never part of `pnpm test`).
- **MEDIUM (needs a Linux check before relying on it): Nomad exec can drop the tail of a large stdout stream while reporting exit 0.** Seen on Docker Desktop (Apple Silicon, Nomad dev agent in a container): through the adapter, a manifest read of 12, 24 and 48 MiB truncated in 9 to 10 of 10 tries; the official `nomad alloc exec` CLI was short once at 32 MiB; `docker exec` was always complete. herobids failed safe every time (the manifest check refused the copy with "workspace archive truncated", nothing was promoted), but on an affected host updates of workspaces of about 12 MiB and up would fail. Not tested on a Linux host or a real Nomad server/client split, so it is unknown whether production is affected. Test an update with a 50 MB+ workspace on a staging Nomad before enabling the feature for users. If production is affected, the transport needs a fix (for example per-chunk length framing, retries, or the T1 pull transport), which the plan lists as not implemented.
- LOW: the tar listing check, the symlink/empty-directory/mode comparison, and ownership are covered by the Docker and Nomad integration tests, but `manifestsEqual` still compares regular files only (see R0 outstanding issues).
- LOW: the gated Nomad shrink-during-transfer test creates its big file just before the transfer, because the M1 manifest of a large stream is often truncated on this host (see above).
- LOW: per-run image tags in `run-nomad-it.sh` accumulate; run `--cleanup --remove-images` to clear them.
- Not run: the web UI in a browser, production image checks, an ACL-enabled Nomad, a multi-node cluster.

### Final review (2026-12)
Open after F1 to F4; each needs an owner decision or ticket.
- Note: findings in this group that mention the restore gate (the Redis key, the first tick after the gate opens) describe the removed gate. Item P2 removed it; the candidate now waits while the agent is paused (section 8.3). They are kept as history.
- Block enabling the feature for users until done: a staging Nomad update with a 50 MB+ workspace passes (Nomad exec tail-drop, R5 MEDIUM; unknown whether Linux production is affected); the web UI is checked in a browser (keyboard, mobile, RTL); a stopped/crashed refusal is checked on live infrastructure.
- MEDIUM M4: the section 7 limits are not implemented (per-file limit, entry-count limit, concurrent updates per user and globally, capacity pre-check). `reconcileAgentUpdates` runs updates serially per worker, so one long copy (up to 10 minutes) delays other agents. The worker-wide quota (R0 M4) refuses an agent on a larger tier.
- MEDIUM M5: on Docker the API cannot resolve a local image ID, so "update available" cannot be computed. The default `herobids-agent:latest` gets `agent.update_no_target`, and a same-tag rebuild is never offered. Docker updates need a tagged pin on both API and worker.
- MEDIUM M10: no kill switch. The feature is live wherever a tagged pin exists, which production gets through `release-agent-image.sh`. Add a flag (`agentUpdate.enabled`, default decided by the owner) or hold the pin until staging passes.
- LOW: the 500 responses of the three update routes return raw `error.message`; `runtimeRef` is exposed by the session projection; standby and aborted-candidate sessions show in session history and analytics; `agent:sessions:count` gets one extra increment per update; the restore-gate Redis key is never deleted; the first tick after the gate opens waits for the next scheduled tick; a name-based recovered Docker handle for the source could stop the renamed new container if the health monitor runs after the rename (unverified).
- Plan gaps: the manifest jsonb on the update row is not stored (section 6.1, 5 step 3); the manifest compares regular files only and the symlink/hard-link/empty-directory/mode policy of section 8.4 is undefined; reverse handover and concurrent-lifecycle locking are tested only with mocks, not against real Docker, Nomad or Postgres.

### F1 (promoted session start time)
- LOW: the new health-monitor tests seed `startedAt` directly and pass on the old code too; the DB integration test is the real regression guard. Rename the unit tests or add an integration case that evaluates the monitor's predicate on a promoted 10-minute-old standby row.
- LOW: the fake-DB `rowMatches` helper in `agent-health-monitor.test.ts` throws on a null `lastHeartbeatAt` for `lt`; it only works because `eq(status,'running')` short-circuits first.

### P1 and F4 (pause during the update, trading routes guard)
- To do in P4 (found by review): (a) a worker crash after the pause leaves the agent paused and the update row non-terminal, so Resume, Stop, Start and Pause are all refused until the sweep fails the row after 15 minutes, and a stale `transferring` row is never auto-failed; (b) after the held outcomes (`sourceStillRunning`, `promote_unknown`, `reverse_failed`, crash after promotion, `reverse_done_source_still_running`) the update row is terminal, so the user's own Resume works and the web copy invites it ("Resume your agent first"), although an operator should check the runtimes first; (c) the pause record carries no update id, and an agent can write `requestedBy: 'system'` itself through the pause request payload. Put the update id in `pauseState` and match on it when resuming.
- To do in P2: a failed candidate discard before promotion leaves a candidate alive while the orchestrator resumes the agent. With the restore gate removed, that candidate would start working after the resume. Report the discard failure from the handover and keep the agent paused (or keep the update failed and alerted) when the candidate may still exist.
- LOW: `AgentUpdateOrchestrator.requestUpdate` is test-only dead code with an outdated "running" check. Trading `stop` now goes through `stopAgent` (early return for an already-stopped agent, blueprint recompute, 500 body shape). The row locks added to the user pause and the trading start routes have no real-database test. Worker paths that set `stopped` or `crashed` (crash-loop guard, billing refusal, docker stop, health monitor) do not clear `pauseState`, so a stale software-update pause record can sit on a stopped agent; the resume helper's status guard makes this harmless. A guardrail or agent self-pause during an update is dropped when the agent is already paused, and the guardrail should re-fire on the new runtime. The ar and hi strings for the new keys (`agents.update.paused`, `agents.update.notHealthy`) have no native-speaker review.

### P2 (the new runtime waits while paused)
- LOW: no test guards the position of `waitWhileAgentPaused` in `main()` (moving it after the scanner-flag publish keeps every test green). Add a test that reads `agent.ts` and asserts the order, or extract the start-up step list.
- LOW: on a normal start, an unreachable Postgres leaves the runtime waiting silently (fail closed). The log warns; escalate the log after N consecutive failures or send a degraded heartbeat.
- LOW: the wait releases on any status other than `paused`, including `stopped` and `crashed`. If the source crashes mid-update the candidate starts up while the update is failing; the orchestrator then discards it.
- LOW: user pause during a normal start, or a restart of a paused agent's container, now makes the runtime wait (it used to start in held mode). The user sees a paused agent and start-up continues within about 5 seconds of Resume.
- Fixed in P2 after review: the Docker candidate start error names the candidate container so a runtime that started before the error is discarded; `scannerFlagPublished` is set before the write.

### P3 (retire waits for the old runtime)
- A retire that times out after promotion is not retried and the fallback stop is skipped: the agent stays paused with `sourceStillRunning` (held outcome, operator alert). Worst case a failed Nomad `discardCandidate` waits about 90 seconds across its three call sites before the agent is left paused for an operator.
- LOW: if a candidate is purged before its allocation is placed, the allocation list is empty and the wait returns at once (a race that already existed). Each Nomad sweep discard can take up to 30 seconds.
- LOW: the Arabic and Hindi copy of the stronger idle note and busy message has no native-speaker review.

### P5 (verification of the Pause-based flow)
- Ran against real services: `postgres:16` (packages/db integration 221/221; `pnpm test:integration` 184 of 245 passed, the 61 failures are all in three files that hardcode Redis port 6379 and were not re-run against a Redis on that port), the Docker handover integration tests (3/3), a new real-database orchestrator test (5/5: success, busy, candidate start failure, user pause refused, retire timeout keeps the agent paused), and the Nomad round trip on a disposable Nomad 1.9.7 (16/16, twice).
- LOW: the new `agent-update-orchestrator.integration.test.ts` imports the scratch-database helper from `packages/db/src/test-helpers` by relative path across packages.
- LOW: three API integration files (`agent-child-create`, `agent-audit`, `agent-creator-actions`) create `new Redis()` on the default port, so they cannot run against a non-default throwaway Redis. Not caused by this feature.
- Not verified: the web UI in a browser (keyboard, mobile, RTL); a real agent container waiting while paused; an update of a 50 MB+ workspace on a staging Nomad on Linux (see the R5 Nomad exec note); P4 and F3 (deferred).

### Final review of the Pause-based flow (2026-12)
Fixed after this review: agents launched before the feature (null `runtime_ref`) now use the canonical container name or job id instead of failing after the pause; the busy check now also compares the source workspace just before promotion (M3), so writes made after the copy are no longer lost silently. Nomad round trip re-run after these changes: 16/16.

**Before the feature is ENABLED for users, in priority order (P4 and F3 are deferred, so start with staging or a supervised rollout):**
1. Test an update of a 50 MB+ workspace on a Linux staging Nomad (the Nomad exec tail-drop seen on Docker Desktop may make large updates always fail; fail-safe, but unusable).
2. Add a kill switch (`agentUpdate.enabled`, owner decides the default) or hold the image pin until staging passes, because P4 is deferred.
3. Check F3(b): the stopped source session's document clean-up may re-materialize documents over the copied files. Possible data loss; unverified.
4. Make `release-agent-image.sh` refuse or warn when non-terminal `agent_updates` rows exist (it recreates the worker, which is the P4 crash case).
5. Run the pause flow in a real agent container and check the web UI in a browser (keyboard, mobile, RTL).
6. Ship P4.

**MEDIUM, not fixed:**
- Docker: the launcher's runtime handle for the promoted container keeps the staged name after the rename, so a later Stop posts to a name that no longer exists (404 accepted) and the container keeps running until the hourly sweep. Update the handle at rename or let stop prefer the stored `runtimeRef`.
- `agent:sessions:count` is incremented again on the promoted session's first boot and the source is never decremented, so after Stop the count stays at 1 or more and the agent's ephemeral Redis keys are never cleaned.
- A failed update shows a false "Runtime crashed" entry in the activity feed (aborted candidates are marked `crashed`), and a "Session started" entry for standby rows. Exclude candidate sessions from the session readers (`sessions.ts`, `dashboard.ts`, `analytics.ts`).
- An unexpected exception before promotion resumes the agent even if a candidate may exist (`holdIfPastPromotion`); the candidate then runs next to the source until the sweep.
- The worker launches the API's `targetImageRef` without checking it against its own pin; if only one service was recreated the agent moves to the API's image.
- The update routes put `cause.message` in 500 responses (DB error text can reach users). Child delete with `stopFirst` returns update-in-progress as a 500.
- The section 7 limits (per-file, entry count, concurrency, capacity pre-check) are not implemented; `reconcileAgentUpdates` runs updates one at a time per worker, so a 10-minute copy delays other agents; the worker-wide quota refuses agents on larger tiers.

**LOW:** the UI shows a stale `paused` until it refetches (no event at pause or resume); Telegram handlers refuse correctly but say only "failed"; no test for agent-key rejection or cross-owner access on POST update and cancel; `activatedSessions` leaks one id per update; the update row does not store the manifest; the manifest compares regular files only and the symlink, hard-link, empty-directory and mode policy (section 8.4) is undefined; reverse handover and lock behaviour are covered only by mocks.

