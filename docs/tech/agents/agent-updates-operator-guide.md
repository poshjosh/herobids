# Agent Updates: Operator Guide

How an agent is moved to the latest agent version without losing its workspace, what limits apply, which settings exist, and what to do when an update ends in `update_failed`. You do not need the plan to operate this. The design and review history are in [the plan](../../features/2026/11/29/001-agent-update/001-plan.md).

Related: [Agent runtime rollout guide](./agent-runtime-rollout-guide.md) (how to ship runtime changes), [Deploy](../../../infra/hetzner/docs/deploy.md) (the image pin and `release-agent-image.sh`), [File tools](./tools/file-tools.md) (workspace quota).

> **KNOWN LIMITATIONS: two parts of the feature are DEFERRED and NOT built (owner decision 2026-12-01).**
>
> - **No automatic recovery of a paused agent (plan item P4).** An update pauses the agent. If the worker crashes or is redeployed while an update runs, the agent stays paused until the stale update row is failed (15 minutes, at worker start or by the hourly sweep), and a copy interrupted mid-transfer is never failed automatically. **Do not run updates during a worker deploy.** To recover a stuck agent, follow section 7, "Agent left paused". The Resume button is not hidden during an update, and after a held outcome (section 7) the user's own Resume works although an operator should check first.
> - **No clean-up of the session swap (plan item F3).** After an update the agent's user still gets a "your agent is ready" message and one extra skill-usage record. It is not verified whether the agent's saved documents can overwrite files after an update, nor whether the start reconciler can launch a promoted session twice when the agent status is still `starting`. Check these on staging before a wide release.
>
> Acceptable for staging and a limited rollout with an operator on call. Ship P4 before the feature is offered to all users.

## 1. How an update works

A user (or an API client) clicks **Update** on an active agent. The API records an update and the worker runs it in this order:

1. **Pause.** The worker pauses the agent with the same Pause a user has (reason `software_update`, requested by `system`), so the agent stops starting tasks. A short downtime is expected. If the agent is no longer `active`, the update fails with `agent.update_not_running` and changes nothing.
2. **Move system skills to current revisions.** The worker moves the agent's system skill pins to their current revisions and records the moves on the update row, so a rollback or a crash can undo them. Failures here are logged and the update goes on. See [System skill pins during an update](#system-skill-pins-during-an-update).
3. **Start the candidate.** The worker starts a second runtime for the same agent on the latest image, next to the current one. It has its own session and API key. At start-up it reads the agent's status from Postgres and, while the agent is paused, only sends `starting` heartbeats and waits. There is no Redis gate and no standby runtime mode.
4. **Copy and verify.** The worker copies `/workspace` from the current runtime into the candidate (Docker: archive API, container to container; Nomad: `tar` through the Nomad exec API, because the two allocations may be on different nodes). It reads a manifest of the workspace (relative path, size, sha256) before and after the copy, and the candidate's manifest must match. A copy error is retried once. If the two source manifests differ, the agent wrote files during the copy and the update fails with `agent.update_agent_busy`. A busy result is not retried: the update stops, the candidate is discarded, the agent is resumed on its current runtime, and the user repeats the update later (the Update dialog tells users to update only an idle agent).
5. **Promote and retire.** See below.
6. **Resume.** After the old runtime is gone, the worker resumes the agent and the candidate finishes its start-up (scanner flag, stream claims, wake polling, first tick), normally within about 5 seconds of the resume (the wait polls at the heartbeat interval, 5 seconds by default). It resumes only a pause with reason `software_update` requested by `system`, never a user's pause.

A failure before the switch discards the candidate and resumes the agent on the old runtime, so nothing changes for the agent. A failure after the switch starts a reverse handover (below). Some outcomes leave the agent paused for an operator ("held outcomes", section 7): `sourceStillRunning`, `promote_unknown`, a failed reverse handover, `candidate_may_remain`, `reverse_done_source_still_running`, and a crash after the switch.

When the copy is verified, one database transaction ends the old session and makes the new one current. The old runtime is then removed (Docker: stopped and force-removed, then the new container is renamed to `herobids-agent-<agentId>`; Nomad: the old job `agent-<agentId>` is purged and the worker waits up to 30 seconds for its allocation to exit, and the new job keeps its own ID `agent-<agentId>-<8 hex>` for good). If the old Nomad allocation has not exited in 30 seconds, the retire is not retried, the agent stays paused and the update ends as `sourceStillRunning` (held outcome, `alert=operator_action_required`). The same 30-second wait applies when Nomad discards a candidate before the switch. If that times out, the agent stays paused (`candidate_may_remain`). If a step after the switch fails, the worker runs a reverse handover from the new runtime onto the previous image. Prompt, settings, model policy, the skill list, credentials, memory, trading state, reminders and conversation history live in Postgres and Redis and are not touched. Running processes, browser state and actions already taken outside the platform are not carried over.

Stop, Start, restart and relaunch (including `release-agent-image.sh --relaunch`) still discard the workspace. Only Update keeps it. On Docker, Stop keeps the stopped container until the next Start or the reconcile removes it.

Only an agent in the `active` state with a current session can be updated. A stopped, crashed, paused (by the user), starting or unhealthy agent is refused with `agent.update_not_running`. Cancel is possible until the switch. Start, Stop, Pause and Resume are refused while an update is active (`agent.update_in_progress`), and Delete checks for one first (a small race remains, plan section 13).

## 2. Image pin (required)

An update needs a fixed version to move to. The API and the worker both refuse a floating ref.

- Accepted: a tagged ref other than `latest` (for example `ghcr.io/poshjosh/herobids-agent:sha-<commit>`), or a digest ref (`name@sha256:...`).
- Refused: no tag, or `:latest`. The API then reports no target (`agent.update_no_target`) and logs an error with `alert=operator_action_required` at startup.
- Nomad: `NOMAD_AGENT_IMAGE`, falling back to `nomad.agentImage` in `config/default.yaml`. The default there is `...:latest`, so an environment that never set `NOMAD_AGENT_IMAGE` has no update target. Staging and production set it through `release-agent-image.sh` (see [Deploy](../../../infra/hetzner/docs/deploy.md)).
- Docker: `AGENT_IMAGE`. If it is unset there is no target. The compose file sets `AGENT_IMAGE: herobids-agent:latest` in the worker's `environment:` block only, which is not a valid target. Compose gives `environment:` precedence over `env_file`, so an `AGENT_IMAGE` set in `.env` reaches the API but is overridden for the worker. On Docker, set the pin in a compose override that covers both services.
- The API reads the variable at startup, as the worker does, so both processes must be recreated after the pin moves. `release-agent-image.sh` now recreates the worker and the API together (`up -d --force-recreate --no-deps worker api`) and checks that both report the new value. If the pin is moved any other way (a hand edit plus `setup-env.sh`, or a release made with a version of the script that recreated only the worker), recreate the API too. The deploy scripts (`deploy.sh`, `push.sh`) run `up -d --build`, which recreates a service whose configuration changed; that is reasoned from compose behaviour and was not run against a live server.
- What a stale API pin does. The API compares by equality with the ref it holds. After a release with the API still on the old pin, an agent still on the old image shows "up to date", and an agent launched after the release (on the new image) is offered an update to the old pin, which would downgrade it. Fix it by recreating the API.
- Manual recreate, on the server. Compose reads `NPM_TOKEN` for the build secret definition even when nothing is built, so export it first (the script does the same). A plain `restart` does not re-read the env file:

```sh
cd /opt/herobids
export NPM_TOKEN="$(grep -E '^NPM_TOKEN=' .env | head -1 | cut -d= -f2- | tr -d '[:space:]')"
docker compose -f docker-compose.yaml -f <overlay> up -d --force-recreate --no-deps worker api
```

- Nomad compares image refs. A tag pin records no digest, and the worker never resolves a digest from a registry. A tag must therefore be immutable (use `sha-<commit>`), or two different images share one identity.
- An agent launched before this feature has no recorded image and shows "version unknown". It is offered the update.

## 3. Limits

| Limit | Value | Where it comes from |
|---|---|---|
| Workspace size (refused before copying) | In the worker process: `AGENT_WORKSPACE_QUOTA_MB` from the worker's own environment, else 100 MiB. YAML `agentRuntime.sandboxDefaults.workspaceDiskMb` is not read there | `getWorkspaceQuotaBytes` in `apps/worker/src/tools/file-limits.ts`. Sum of regular-file sizes in the source manifest. Refused with `agent.update_workspace_too_large` |
| Nomad stream cap | quota + 64 MiB, never above 2,000,000,000 bytes | `workspaceTransferCapBytes` in `nomad-runtime-adapter.ts` |
| Transfer deadline | 10 minutes per exec or archive transfer, Docker and Nomad | Hard-coded (`WORKSPACE_TRANSFER_TIMEOUT_MS`, `WORKSPACE_EXEC_TIMEOUT_MS`) |
| Automatic retries | One transfer retry. A busy agent is never retried | Hard-coded |
| Concurrent updates | One per agent (database unique index). No per-user or global cap | Not configurable |
| Entry count and per-file limits | None | Not implemented |

Nomad exec truncates a streamed `tar` silently at about 2.14 GB (2,147,483,648 bytes). Keep `AGENT_WORKSPACE_QUOTA_MB` below that. The worker's stream cap tops out at 2,000,000,000 bytes (a quota of about 1,843 MiB plus the 64 MiB overhead), so a quota above that adds nothing, and a workspace near it fails as a transfer error. The manifest check turns any truncation into a failed update, never a corrupted workspace.

The limit is the worker's quota, not the agent's own tier quota. The fallback to `sandboxDefaults.workspaceDiskMb` in `getWorkspaceQuotaBytes` reads `AGENT_RUNTIME_CONFIG_JSON`, a variable the worker injects into agent containers and does not have itself. In the worker process the fallback is therefore the built-in 100 MiB, whatever the YAML says. Agents on the pro tier have a 500 MiB quota (`resourceProfiles.pro.workspaceDiskMb`), so a 150 MiB workspace is refused with a limit of 100 MB. To allow the largest tier, set `AGENT_WORKSPACE_QUOTA_MB=500` in the worker's environment: on the servers, in `infra/hetzner/.env.<env>` (uploaded as `/opt/herobids/.env` and read through the compose `env_file`), then recreate the worker. The worker process reads it for update limits only. Containers get their own per-tier value from the launcher. The size and limit shown to the user are this worker quota. Using each agent's own tier quota in the orchestrator and in the Nomad stream cap is a follow-up (plan, Outstanding Issues, Item 7).

## 4. Settings

Nomad only, in `config/default.yaml` under `nomad:`. YAML only: none has an environment override.

| Key | Default | Meaning |
|---|---|---|
| `nomad.candidateReadyTimeoutMs` | `180000` (min 5000) | How long the update waits for the new allocation to run and accept exec. On timeout, or if the allocation ends first, the launch fails and the candidate job is purged |
| `nomad.candidateReadyPollIntervalMs` | `2000` (min 100) | How often readiness is checked |
| `nomad.candidateSweep.purgeOrphans` | `false` | Also purge a candidate job whose agent row is missing from this worker's database. See the risk below |
| `nomad.candidateSweep.maxOrphanPurgesPerRun` | `5` (min 1) | Most orphan purges per sweep run. Only applies with `purgeOrphans: true` |

Risk of `purgeOrphans: true`: a worker whose database does not know an agent cannot tell "deleted" from "unknown". A fresh local database pointed at a shared cluster or namespace, or a restored or empty database, sees every live promoted job as an orphan and would purge it. Enable it only where this worker's database is the sole authority for `nomad.namespace`. With it off, such a job is logged at `warn` with its IDs and left alone. With it on, a run that finds more orphans than `maxOrphanPurgesPerRun` skips the rest and logs `alert=operator_action_required` at `error`, because a mass of orphans means the database is probably wrong. Treat that line as "stop and check which database this worker uses".

There is no `agentUpdate` block and no rollback window. Docker has no update settings.

Not configurable (constants in the code): the sweep interval (60 minutes), the stale-row age (15 minutes), the candidate purge attempts (2), the update poll cadence.

## 5. Sweeps and recovery

The worker runs these at start and then every 60 minutes. They read the database, so they hold across restarts. A row that a live in-process update still owns is skipped.

- Stale update rows (not touched for 15 minutes): a pre-promotion row is failed as `interrupted` and its `standby` candidate session is ended. A `promoting` row whose source is still current is failed. A `promoting` row whose candidate is already current is held as `update_failed` (`promoted_before_crash`), a `promoting` row whose agent has no current session at all is held as `promotion_state_unknown`, and a stale `retiring` row is held as `update_failed` (`crashed_after_promotion`). Both log `alert=operator_action_required`. A stale `transferring` row is left alone (a long copy does not refresh the row, so it may be live on another replica) and logs the same alert. Use section 7 for all of them.
- Docker container sweep. Keeps the current session's container, whatever its name. Skips an agent with an active update. Stops a container held by an `update_failed` row and keeps it. Stops and removes a container whose session is not current while the agent has a different current session (for example the old container when retirement could only stop it). Keeps a stopped canonical container of an agent with no current session, so Start works. Removes other leftovers (candidates). Containers without a session label are never touched. Remove them by hand after checking the container (section 7, step f). Development and staging environments deployed from `main` before this release may hold `herobids-agent-<id>-retired-...` containers, a 24-hour rollback copy that never shipped in a tagged release. The first sweep removes them.
- Nomad candidate job sweep. Looks only at `agent-<id>-<8 hex>` jobs, never the canonical `agent-<id>`. It purges one only if its Meta `herobids.agentId` matches the name, it is older than 15 minutes, nothing references it (no active update, no non-terminal session, no session or update row that records it as `runtime_ref`), and this database shows it abandoned (its Meta session exists, belongs to the agent, and is `stopped`, `crashed` or `standby`). A job whose Meta session is unknown is skipped and counted, so a stale or restored database cannot purge a live promoted job. Missing-agent jobs follow `purgeOrphans` (section 4).
- Deleting an agent: the cleanup signal removes every runtime of the agent. Docker: every container labelled for the agent (canonical, candidate, held), stopped if live, then removed. Nomad: every job named exactly `agent-<id>` or `agent-<id>-<8 hex>`. A failure on one runtime is logged and does not stop the others. If the signal is lost, nothing reclaims a canonical Nomad job or a Docker container later. Only the `purgeOrphans` sweep covers candidate jobs. Find leftovers with the commands in section 7 and remove them by hand.

## 6. Capacity

During an update the host (Docker) or the Nomad node holds two runtimes of one agent: the old one and the new one, each with its own workspace copy. Before running updates for many agents at once, check spare CPU, memory and disk. Nothing limits how many agents update at the same time, so a large batch needs room for as many extra runtimes. On Nomad, a candidate that cannot be placed stays pending until `candidateReadyTimeoutMs`, then the update fails with nothing changed (`infra/hetzner/scripts/check-nomad-capacity.sh` shows free slots). After a successful update no extra copy remains.

## 7. Failed update runbook (`update_failed`)

An update that failed before the switch needs no action: the agent was resumed on its current version, and the user sees a message with a code (`agent.update_workspace_too_large`, `agent.update_agent_busy`, `agent.update_workspace_transfer_failed`, `agent.update_handover_failed`, `agent.update_source_unreadable`, `agent.update_not_running`). The sweep removes any leftover candidate. One exception is `failure_reason = 'candidate_may_remain'` (state `update_failed`): the worker could not remove the candidate runtime, and the candidate starts working as soon as the agent is resumed, so the agent stays paused. Search the worker log for `operator_action_required` and `failed to discard candidate` (it names the candidate session and runtime), remove that candidate runtime by hand, confirm the current runtime is healthy, then Resume the agent.

This runbook is for `update_failed`: a process crash after the switch committed, or a reverse handover that also failed. No automatic recovery exists for these, and the agent is not auto-resumed. Search worker logs for `operator_action_required` (the log field is `alert`), for example `docker compose logs worker | grep operator_action_required`. The same alert is also logged by the API at startup for a bad image pin and by the Nomad sweep for too many orphans, so read the message.

Steps (a) to (c) are read-only.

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

(c) Confirm the workspace is present in the current runtime, with a read-only listing. Docker: `docker exec <runtime_ref> ls -la /workspace`. Nomad: `nomad alloc exec -namespace herobids-agents -job <runtime_ref> -task agent ls -la /workspace`. No manifest is stored on the update row (its `meta` holds sizes and stage names only), so there is nothing to compare with; judge the listing by what the agent should hold. Do not copy, edit or delete files.

(d) If the current runtime is healthy and its workspace is intact, no action is needed. Resume works only on a paused agent. A stopped or crashed agent can only be Started, and Start discards its workspace. If anything in it is needed, copy it out first (Docker: `docker cp <runtime_ref>:/workspace <dir>`, which also works on a stopped container; Nomad: `nomad alloc fs` or `nomad alloc exec` on the allocation, while it still exists), and only then Start the agent.

(e) The replaced runtime (`rollback_session_id`, or `source_session_id` if that is null) and its `runtime_ref` are held for you while the row is `update_failed`. The sweep will not remove it, and there is no timer. It is usually already gone, because retirement removes it, and it is held only if retirement had not run.

(f) Remove leftover runtimes by `runtime_ref`, only after a human confirms. Remove a held replaced runtime only after step (c) shows the current workspace intact. Never remove the current session's `runtime_ref`. Docker: `docker rm -f <runtime_ref>`. Nomad: `nomad job stop -purge -namespace herobids-agents <runtime_ref>`. This applies equally to unlabelled Docker containers and to canonical Nomad jobs or Docker containers left by a missed delete cleanup.

Never delete `agent_updates` or `agent_runtime_sessions` rows, never delete workspace data, and do not hand-edit the update `state`. Shared infrastructure (a staging or production cluster) is changed only with the owner's approval.

### Agent left paused (the deferred recovery, plan item P4)

Use this when an agent shows as paused with the reason `software_update` and no update is actually running (a worker crash or redeploy during an update, or a held outcome above).

(1) Find the agent and its latest update. Read-only:

```sql
SELECT a.id AS agent_id, a.status, a.pause_state,
       u.id AS update_id, u.state AS update_state, u.failure_reason, u.updated_at
FROM agents a
LEFT JOIN agent_updates u ON u.agent_id = a.id
  AND u.created_at = (SELECT max(created_at) FROM agent_updates WHERE agent_id = a.id)
WHERE a.status = 'paused'
  AND a.pause_state->>'reason' = 'software_update'
  AND a.pause_state->>'requestedBy' = 'system';
```

(2) Read `update_state`.
- `requested`, `starting_candidate`, `verifying`, `promoting`, `retiring`, or `transferring`, and `updated_at` is under 15 minutes old: an update may still be running. Wait, and check the worker log.
- The same states, `updated_at` over 15 minutes old, no worker running the update (the worker was restarted): the worker's start-up sweep fails the row, and the hourly sweep does too, for every state except `transferring`. Restart the worker or wait up to 60 minutes. The sweep also removes the leftover candidate runtime.
- `transferring`, stale: the sweep never fails it automatically (a long copy does not refresh `updated_at`). The agent cannot be resumed while the row is open, because Resume and Stop are refused during an update. This needs engineering. Last resort, with the owner's approval only: confirm no worker process is running the update, that the candidate runtime is removed (section 5.1 step (f)) and that the current runtime (the `source_session_id` one) is healthy with its workspace in place; then set the row to `failed` with `failure_reason = 'operator_cleared'`, and resume the agent through the normal Resume.
- `failed` or `cancelled` (the update ended before the switch): the old runtime is still the current one. The user's Resume is safe. Resume it for them if they ask.
- `done`: the update finished but the resume did not happen. Check that the current runtime is the new one, then Resume.
- `update_failed`: a held outcome (crash after the switch, an unconfirmed promotion, a reverse handover that failed, or a runtime that may still be running). Do NOT Resume until the steps in this section (a) to (f) above show exactly one healthy current runtime and no stray old or candidate runtime.

(3) Resume with the normal Resume (the agent page, or `POST /agents/<id>/resume` as the owner). Do not edit `agents.status` by hand.

## 8. No rollback window

The replaced runtime is removed at retirement on both backends. There is no rollback window, no setting for one, and no user or operator command to roll an agent back after an update completes. A bad new image is handled by shipping a new pin and running another update. The only retention is a runtime held for an `update_failed` row (section 7), and it has no timer.

`AGENT_UPDATE_ROLLBACK_WINDOW_MS` and `AGENT_UPDATE_QUIESCE_TIMEOUT_MS` never appeared in a tagged release. If a development environment still sets either, delete it: the worker ignores it. The `agent_updates.rollback_until` column (migration 0095) is no longer written and is dropped by a later migration.

## 9. Relaunch scripts

`release-agent-image.sh --relaunch` and `maintenance-restart*.sh` stop and restart agents, which discards every workspace. `release-agent-image.sh` relaunches agents only when `--relaunch` is passed; it never asks. To move agents to a new image without losing files, release without `--relaunch` and have users (or an API client) run Update per agent. Moving the update path into the script is a separate follow-up.

## 10. Manual check of the pause flow (staging)

Run this on a staging environment, with an agent that has a few files in its workspace and a pin that differs from the agent's current image. Do not use a shared or production cluster without the owner's approval.

1. **During the update.** Click Update. The agent shows as paused, and its record has `status = 'paused'` and `pause_state` with `reason = 'software_update'` and `requestedBy = 'system'`. The agent does not start new tasks.
2. **Candidate waits.** The candidate runtime's log shows `Agent is paused — runtime start-up is waiting for resume` and, while it waits, only `starting` heartbeats. It shows no scanner, stream or tick activity. For a scanner-gated hybrid agent, the Redis key `agent:scanner_gated:<agentId>` is not written by the candidate while the agent is paused. (The old runtime removes the key when it shuts down, and the candidate sets it only after the resume.)
3. **After the resume.** The agent returns to `active` and `pause_state` is cleared. The candidate logs `Agent resumed — continuing runtime start-up` followed by its normal start-up lines (for a scanner-gated hybrid agent `Agent is scanner-gated — published flag to Redis`), and ticks normally. The files in the workspace are the same as before. Only one non-terminal runtime session exists for the agent, and the old runtime is gone (Docker: `docker ps -a`; Nomad: only `agent-<agentId>-<8 hex>` for the agent).
4. **A failed update returns the agent to active.** Repeat with an update that fails before the switch, for example a workspace over the size limit, or a writer that changes a file during the copy (`agent.update_agent_busy`). The agent shows `paused` while the update runs and `active` again when it fails. No candidate runtime remains and the old runtime is unchanged. Repeating a busy update works once the agent is idle.
5. **The user's own pause is refused.** Pause the agent by hand, then click Update: the update is refused with `agent.update_not_running` and the agent stays paused, with the user's pause untouched. Resume it, start an update and try Pause, Resume, Stop or Start while it runs: each is refused with `agent.update_in_progress`.

If any check fails, or an agent stays paused after the update ended, use section 7 ("Agent left paused"). Not covered by this check, because the feature is deferred: recovery after a worker crash mid-update (P4).

## System skill pins during an update

- Only in-place updates re-pin. A Stop/Start or a relaunch onto a new image does not. User-authored and external skills stay pinned.
- Pins move to `skills.current_revision_id`, which `syncSystemSkills` sets when the API starts. The API and the agent image pin (`NOMAD_AGENT_IMAGE` or the operator pin) must therefore come from the same release. If the API is ahead of the image, the candidate can get skill revisions newer than its own image.
- The moves are stored in `agent_updates.meta.skillPinMoves` (skill, from revision, to revision). A restore stamps `meta.skillPinsRestoredAt`; a decision to leave the pins stamps `meta.skillPinsLeftReason`. The repin writes `agent_repinned` usage events and the restore writes `agent_repin_restored` events (metadata `source` is `agent_image_update` / `agent_image_update_restore`), so skill popularity counts, which read `session_started` and `fork_created`, are not affected.
- **Restored** (the old image is current again): failure before the switch, cancel, a successful rollback (the pins go back before the reverse candidate starts, so the old image never launches with the newer pins), and `promote_unknown` once the sweep proves the source is current. The startup sweep restores the recorded pins of an update a crashed worker left before the switch, before it fails the row. If the restore itself fails, it is logged and the update outcome stands; the pins then stay on the newer revisions until the next skill-list save.
- **Left on the newer revisions** (the new image is or may be current; the worker logs a warning): `promote_unknown` before the sweep proves the source, a crash after the switch, no reverse handover possible. If a rollback's reverse handover fails, the pins are moved forward again so the new image runs with the newer pins.
- The restore only puts a pin back while it still holds the revision the re-pin set. It cannot tell the re-pin from a skill-list save that pinned the same current revision. `PATCH /agents/:id` is refused unless the agent is `stopped` or `crashed`, and an updating agent is `active` or `paused` (Stop and Start are refused with `agent.update_in_progress`), so such a save cannot happen during an update. The one gap is an agent that crashes mid-update: a save then, followed by a failed update, can revert a system skill to its older revision. The next skill-list save fixes it.
- What remains: a live runtime refresh during the update window (for example after a connection change) may push a descriptor built from the newer pins to the still-running old image; after a restore the old image keeps that descriptor in memory until its next restart. A crash between the repin and the recording of the moves is covered only when the recording failed in-process (the pins are undone at once); a hard kill in that instant leaves unrecorded newer pins.
- After a re-pin, the next Start of a blueprint-linked agent creates a new blueprint revision, because the blueprint fingerprint includes `skillRevisionId`. A skill-list save does the same.
