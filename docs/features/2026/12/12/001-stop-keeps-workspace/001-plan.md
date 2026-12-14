# Stop keeps the workspace; Shutdown is the destructive action

## Goal

Make the simplest change that lets a user stop an agent, edit its config, and start it again with the workspace intact. Every decision below favours the simpler option. If a choice adds complexity that is not needed for this goal, drop it and document the gap.

## Problem

Users press **Stop** expecting to pause, then start the agent later and find its workspace gone. Stop currently removes the container and clears `/workspace`. Editing is also blocked unless the agent is stopped, so users stop, edit, and start, and lose the workspace on the way.

## Decisions

- **Stop** keeps the workspace. It is the normal, user-facing way to turn an agent off.
- **Shutdown** is the old destructive stop. It removes the container and clears the workspace. It is hidden from the UI and used only by **Delete**, which runs Shutdown and then deletes the records.
- **Start** and **Stop** both use one primitive: build a fresh container from the current database config and move the workspace into it. Start leaves the new container running. Stop leaves it stopped.
- Because every Stop and Start rebuilds from the database, edits made while stopped apply on the next Start, and edits made while active apply on the next Stop. No edit-while-paused path is needed.
- Pause, Resume, and Reset workspace are out of scope. Pause keeps its current meaning. Resume is unchanged.
- The rebuild reuses the existing update pipeline (`buildUpdateCandidateConfig`, `startCandidate`, `transferWorkspace`, promote, and cleanup) where that keeps the code simple. Where the update pipeline gets in the way, write the simpler path instead.

## Scope

### 1. Rename the current Stop to Shutdown — PENDING

- Rename the existing stop action (`stopAgent`, `agent.stop`, UI label) to **Shutdown**. Keep the behaviour unchanged.
- Hide Shutdown from the normal UI. Delete calls Shutdown first when the agent is not already stopped, then deletes.
- Update all tests that assert the old stop behaviour.

### 2. New Stop: rebuild stopped, keep workspace — PENDING

- API: `stopAgent` calls the rebuild primitive with end state `stopped`.
- Skip the update gate that refuses agents already on the latest image. Stop is not an update.
- Image: the implementer chooses. Simplest is to keep the running image. If Stop moves to the latest image, document it.
- Source: the active container. Copy `/workspace` into the candidate, promote it, then remove the old container. The agent row ends `stopped` with the candidate's runtime ref recorded.
- Failure: abort before promotion leaves the source running, as the update path already does.

### 3. Start: rebuild running, keep workspace — PENDING

- `startAgent` accepts a `stopped` agent that has a retained workspace. It builds a fresh container from the current database config, copies the retained workspace, and starts it.
- The first start after a Shutdown has no retained workspace and keeps today's behaviour.
- Documents are skipped in this release (see Resolved Decisions).

### 4. Sweeps and cleanup — PENDING

- Container sweeps currently treat standby or stopped containers as abandoned. Teach them that the container of a stopped agent with a retained workspace is live, and must not be discarded.
- Shutdown and Delete purge the retained container and workspace.

### 5. Telegram and docs — PENDING

- `/stop` becomes the new Stop. Do not add `/shutdown` to Telegram.
- Update the FAQ, slash-command docs, `platform-docs-data.ts`, CHANGELOG, and en/ar/hi strings. Keep key parity.
- Document the rebuild approach as a temporary design that reuses the update pipeline, so future maintainers know why Stop goes through it.

## Estimates (rough, not measured)

| Item | Effort |
|---|---|
| 1. Rename to Shutdown, wire Delete to it | about 2 days |
| 2. New Stop via rebuild | about 4–6 days |
| 3. Start via rebuild with retained workspace | about 2–3 days |
| 4. Sweeps and cleanup | about 2 days |
| 5. Telegram, docs, and tests | about 1–2 days |
| **Total (documents skipped and documented)** | about 2–3 weeks |

Adding document materialization later is a separate item, estimated at about 3–5 days.

Docker and Nomad testing is extra. Nomad currently skips document materialization entirely.

## Open risks

- The update candidate path does not call `materializeStagedDocuments`. Documents are out of scope for this release (see Resolved Decisions). Document this gap in the user-facing docs.
- Documents keep `materializedSessionId` pointing at the old session, so re-materialization needs checking.
- Stop and Start both rely on copying `/workspace` between containers. Large workspaces may hit the size limit (`WORKSPACE_TOO_LARGE`). Decide what happens then.
- A stopped agent now holds a container and a workspace. Health, sweeps, and billing must treat it as stopped, not crashed.

## Resolved Decisions

1. **Image on Stop:** the implementer chooses the simplest option. If Stop moves an agent to the latest image, document that clearly. Otherwise, keep the running image.
2. **Telegram:** `/stop` becomes the new Stop. Do not add `/shutdown` to Telegram.
3. **Documents:** skip them in this release and document the gap.
4. **Large workspaces:** the implementer chooses the simplest behaviour (fail or fall back to Shutdown with a warning), then documents it.

Guiding rule for the implementer: follow the simpler path. If a choice needs extra machinery, drop it.

5. **Delete cleanup (item 1):** Delete waits for the worker to confirm the runtime is removed before purging rows, bounded by a timeout. On timeout, Delete returns 503 and keeps the rows, so a retry is safe. Applies to Docker and Nomad. Documented as a known wait.
6. **Delete ordering (item 1):** checks first (bot teardown, reconciliation, update gate), then Shutdown, then confirm, then purge. A refused Delete never stops an agent.
7. **Fail fast (item 1):** while a Shutdown or Delete runs for an agent, Start, Edit, Update and a second Delete return 409 at once. No locks or queues. One in-progress flag per agent, checked on entry.
8. **Timeouts (item 1):** nginx `/api/` `proxy_read_timeout` reverts to the original 60s. The confirmation wait is about 45s. A slower Delete gets a 504 from nginx; the server finishes, and a retry gets 409 while the first attempt runs, then succeeds.
9. **Nomad (item 1):** the worker runs as one replica. The purge-tracking map is in-process. Document the limit.
10. **E2E (item 1):** add a worker-driven active path so journeys 05 and 14 can assert Pause and Stop-free behaviour on an active agent.
11. **Timed-out or failed Delete (item 1):** a refused Delete may leave agents stopped, and the response lists them in `shutdown`. On failure the teardown flag stays set, so Start and Edit stay blocked until a Delete retry succeeds. The 503 message warns the user that the agent may be stopped with its Traderton trading profile cleared (Traderton then has no risk limits for that account), and tells them to retry Delete before doing anything else. Decision 6 is reworded to match: "A Delete refused after Shutdown may leave agents stopped; the response lists them."

## Verification

- API and worker unit tests for the rebuild primitive, Stop, Start, Shutdown, and Delete.
- Functional test: active → Stop → edit → Start, and confirm the workspace file and edit are both present.
- Manual Docker check of the same flow, plus Delete removes everything.
- Manual Nomad check, if Nomad is used for this release.

## Outstanding Issues

Left open after the review round on item 1 (Shutdown and Delete).

- **Interim UI gap (accepted).** The detail page hides both Stop and Shutdown. Delete is shown only for stopped or crashed agents. A running agent therefore cannot be stopped or deleted from the UI until item 2 lands. The API accepts Delete for a running agent and shuts it down first. The Delete UI gate is deliberately not widened.
- **M3. Stale window against worst case.** An in-progress claim older than 10 minutes (`TEARDOWN_STALE_AFTER_MS`) stops blocking, and a newer Delete takes it over. A failed claim does not expire (see the next note). A Delete that runs longer than 10 minutes can therefore overlap a newer one. A release clears only the claim it set, so the newer claim survives. The worst case is not measured.
- **Failed-state flag does not expire (Decision 11).** A Delete that fails with a 5xx sets `teardown_failed_at` and keeps its claim, so Start, Edit, Update and the writers stay refused past the 10-minute window until a Delete retry succeeds. The reason is that a failed Delete may already have cleared the agent's Traderton trading profile, which removes its risk limits, so an expiring flag would unblock an agent with no limits. A retry takes the failed claim over. The gap that remains: if the retry itself dies before it records an outcome (for example, the API crashes), its claim is an in-progress claim and expires like any other, so the same risk returns after 10 minutes. Not fixed in this release.
- **M4. Nomad restart loses suffixed-candidate waits.** A worker restart during a Nomad Delete drops the in-process wait for an update candidate job. The API returns 503 at its timeout, and a retry succeeds. Add this to the single-replica note (Resolved Decision 9).
- **M5. Writers not guarded by the teardown flag.** Child-limit and grant-scope PUTs, worker `updateUnifiedConfig`, prompt writes, and pause and resume can commit during a Delete's wait. Blueprint sync is exempt.
- **M6. Onboarding copy.** `en.ts` `msgEditInfo` and `OnboardingPage.tsx` still describe editing as stopped-only.
- **M7. E2E coverage.** No journey covers Shutdown or Delete of a running agent. Resolved Decision 10 covers only the worker-driven active path.
- **M8. Telegram `/restart`.** It still stops destructively. Item 5 owns this.
- **M2 (partly open).** The purge re-check message no longer promises that shut-down agents stay stopped. `activateAgentUnlessPaused` guards only `paused`, so a runtime promotion after Shutdown can set the agent back to `active`. The guard is unchanged.
- **Residual H1 window.** In a subtree Delete, each reconciliation checks connections before it is finalised. A change to an agent that was already finalised is caught only by the purge re-check, after finalisation.
- **L3, L5, L7.** Not changed this round. Recorded by ID only, because their descriptions were not in the round's brief.
- **M1. Subtree Delete failure blocks its children.** A subtree Delete that fails marks its children failed, and a narrower retry does not clear them. They stay blocked until each is deleted individually.
- **M2. Capability `stop` action not renamed.** The capability action named `stop` (`apps/api/src/routes/capabilities/trading.ts` around line 1551) still calls `shutdownAgent` and is not renamed. `shutdownAgent` itself has no teardown check.
- **Low. 504 from nginx has no warning body.** A Delete that outlives the nginx `/api/` read timeout gets a 504 from nginx with no `warning` key, so the user does not see the not-finished warning.
- **Failed-state write fails twice (High, documented gap).** If `markTeardownFailed` fails twice, the 5xx and warning still go out, but the claim has no failed marker and expires after 10 minutes. Start and Edit can then proceed for an agent whose Traderton profile may already be cleared. A fix needs the DB to accept the write, so it is recorded here rather than fixed in this release. Failures are logged at error level.
- **Empty-plan over-marking (Medium).** `profilesCleared` is set after `executeStaged` resolves, even when the plan was empty and nothing was cleared. A later 409 from Shutdown then marks the claim failed and the warning wrongly says a profile was cleared. Fix: set the flag from `onOperationStaged`, which fires only for non-empty plans.
- **Release failure on a pre-clear refusal (Medium).** If `endTeardown` fails after a refusal that happened before any profile clear, the claim blocks Start for up to 10 minutes with no warning. No profile was cleared, so there is no safety gap.
