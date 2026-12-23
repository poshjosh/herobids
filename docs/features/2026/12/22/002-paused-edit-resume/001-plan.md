# Plan: Edit a paused agent, apply the edits on resume (MVP)

Status: approved decisions (D1 to D8). Field coverage complete. No code changed yet.

## Goal

Let a user pause an agent, edit its config, and resume it. If there are pending edits, resume rebuilds the agent through the update path, which keeps the workspace. If there are none, resume is the normal resume.

This is a narrow MVP. It does not change Stop or Start (items 2 and 3 of [001-plan.md](/Users/chinomso.ikwuagwu/dev_ai/herobids/docs/features/2026/12/12/001-stop-keeps-workspace/001-plan.md)). Stopped agents still lose their workspace on Start.

## Background (verified)

- Commit `f197b565` ("Allow editing paused agents") added paused editing. A reset dropped it from `feat/redesign-stop`. It survives on `backup-pre-reset` and is not reverted.
- `hasUnappliedAgentChanges` exists only in `f197b565`. It is not on this branch, so it must be written, not restored.
- The update path (`requestAgentUpdate`, `agent-lifecycle-service.ts`) starts only from `active`. It refuses when the agent already runs the target image (`agent.update_not_available`) and when no target pin is configured (`agent.update_no_target`).
- The orchestrator's `pauseAgentForUpdate` is `WHERE status = 'active'`. `resumeAgentAfterUpdate` lifts only `software_update` or `system` pauses, so a user pause is never touched.
- `resumeAgent` has three callers: the agents route (`routes/agents.ts:3100`), Telegram (`telegram-command-handlers.ts:688`) and the trading capability (`capabilities/trading.ts:1571`).
- A paused container keeps its old config loaded, so an edit needs a rebuild to apply.
- Nomad: the update path is in use on production. The [agent-update plan](/Users/chinomso.ikwuagwu/dev_ai/herobids/docs/features/2026/11/29/001-agent-update/001-plan.md) lists release blockers (large-workspace exec truncation, F3(b) document overwrite, no kill switch). They apply to this path until closed.

## Decisions

- **D1. Image (Accepted).** Pending-edit resume targets the latest image when a pin exists. With no pin (Docker default), it targets the session's current image ref. This makes the rebuild work without a pin. The user chose "latest image" earlier. This fallback is the only addition.
- **D2. Trading-profile edits (Accepted, simplest).** Apply immediately, as `f197b565` does. The refresh push is already skipped while paused in that commit. No extra code.
- **D3. Pause record (Accepted: keep the user's pause).** The user's pause stays in place. The update records its own marker, keyed by update id, in the pause state. The orchestrator's resume lifts only that marker. The user's pause reason and requester are never overwritten. This also stops an agent from forging a `system` requester.
- **D4. Pre-promotion failure (Accepted).** The agent returns to the user's pause. Pending edits stay pending. The failure reason is shown. The user can retry, or resume without applying edits (D5). Post-promotion held outcomes follow the update plan's rules and stay paused for an operator.
- **D5. Escape hatch (Accepted).** A "Resume without applying edits" action runs the normal resume on the old container. The edits stay pending, so the next pending-edit resume applies them. Nothing is discarded.
- **D6. Blueprint publish (Accepted).** A successful pending-edit update publishes the blueprint revision in the same transaction as promotion. Without this, the pending check stays true and every resume rebuilds.
- **D7. Edits during an update (Accepted).** Block edits while an update is active, returning `agent.update_in_progress`, as Start, Stop and Resume already do.
- **D8. Billing gate (Accepted).** The pending-edit path runs the same checks Start runs, including the billing gate. The update plan's Q8 rationale does not cover this path.
- **D10. Nomad pin guard (Accepted).** Nomad's candidate launch refuses an unpinned image. On Nomad, an apply-edits update with no operator pin and an unpinned running image is refused up front with `agent.update_no_target`, before any update row is created. The user's pause and pending edits stay in place. Docker keeps the D1 fallback. The Nomad round trip (pause, edit, resume) must run on a disposable cluster before release (see n3 under Amendment progress).

## Changes

1. **Restore and adapt `f197b565`** onto `feat/redesign-stop`. Item 1 is committed (`6f0fcd41`). Resolve conflicts where both touch the same files.
2. **Write `hasUnappliedAgentChanges`** (it is not in this branch). Enumerate the editable fields first (see Field coverage). If an agent has no blueprint or revision, treat edits as pending so they are applied, not silently dropped.
3. **Keep `f197b565` behaviour for trading profiles and the paused refresh skip (D2).** No change needed beyond restoring the commit.
4. **Resume branch** (`resumeAgent`):
   - Pending edits: start the update path from `paused`, with the pause marker from D3. Return 202 with the update id.
   - No pending edits: run the normal resume.
5. **Update path accepts `paused`:**
   - `requestAgentUpdate` allows `paused` when the resume branch asks for it.
   - The orchestrator's pause step accepts `paused` as the start state and sets the D3 marker.
   - Pre-promotion failures return to the user's pause (D4). Post-promotion outcomes follow the update plan.
6. **Target ref (D1):** when no pin is configured, use the session's current image ref. Confirm the orchestrator does not treat source ref equal to target ref as a no-op for this path.
7. **Blueprint publish (D6)** in the promotion transaction.
8. **Edits blocked during an update (D7).**
9. **Callers:**
   - The route returns 202 with the update id. The web UI follows progress with the existing update polling.
   - Telegram and trading say "applying edits, update started" instead of "resumed".
   - The trading and Telegram callers handle the 202 response.
10. **Billing gate (D8)** on this path.
11. **Escape hatch (D5):** a "Resume without applying edits" action in the API and UI.
12. **Documentation:** update the paused-edit copy (`agent.detail.pendingChanges`, `agent_not_editable`), the FAQ, and the CHANGELOG. Document the upgrade on pending-edit resume, and the failure choices.

## Field coverage

Classification:

- **In fingerprint:** `hasUnappliedAgentChanges` compares it, so an edit makes resume take the update path.
- **Applied live:** written somewhere the runtime or API reads directly. No rebuild needed.
- **Needs rebuild, not in fingerprint:** the running container reads it at start, but the fingerprint does not see it. Must be added, or the edit is silently not applied.

| Field (PATCH) | Stored in | Class |
|---|---|---|
| name, prompt, style, strategy | `agents` row (projected) | In fingerprint |
| toolPolicy, modelPolicy, runtimePolicyOverrides | `agents` row (projected) | In fingerprint |
| provider, lightModel, heavyModel, costPreset, dailySpendBudgetUsd, dexWatchlistSymbols | `modelPolicy` (built in the PATCH handler) | In fingerprint. Confirm the merge in the handler |
| maxBots, tickIntervalMs, openPositionEscalationToJudgePolicy | `agents` row (projected) | In fingerprint |
| wakePreferences | `agents` row (projected) and Redis key | In fingerprint. Redis key rebuilt on start |
| capabilityMode, hybridMode, technical, platformAssessment, authorizationMode | `unified_config` (projected) | In fingerprint |
| skillIds, focusSkillId | `agent_skills` (projected) | In fingerprint |
| capital, risk (incl. dailyLossLimit, maxDrawdownPct), executionDefaults (incl. mode) | Traderton profile. Not on the row, so the projection reads null | Applied live (D2). Not in fingerprint, by design |
| **connectionIds** | `agent_connections` | **Needs rebuild, not in fingerprint. Add** |
| **notificationPolicy** | `agents.notification_policy` (not projected) | **Needs rebuild, not in fingerprint. Add** |
| **permissionLevel** | `agents.permission_level` (not projected) | **Needs rebuild, not in fingerprint. Add** |
| chatAddresses | Chat address tables | Applied live (API routing). Verify |
| childAgentLimit, grantAnySkillToChildren, grantAnyConnectionToChildren | `agents` row | Applied live (API enforces on child creation) |

Gap found while mapping: connection and notification and permission edits would not trigger the update path under the current fingerprint. Step 2 must add them, either to the fingerprint or to a separate "config changed since last start" marker.

## Tests

- Pending-edit resume runs the update path. The agent ends `active` with its workspace intact and the edits applied.
- No-edit resume runs the normal resume and does not rebuild.
- Resume, edit nothing, resume again: the second resume is a plain resume (D6).
- Pre-promotion failure returns the agent to the user's pause with edits pending (D4). Retry succeeds.
- "Resume without applying edits" keeps the edits pending (D5).
- Edit during an active update is refused (D7). Double-click resume is safe.
- Agent with no blueprint revision: edits are applied, not dropped.
- Same-image rebuild with no pin (D1).
- Telegram and trading resume with pending edits return the 202 path.
- Trading-profile edit made while paused applies immediately (D2), and the refresh push is still skipped while paused.

## Verification

- Unit and route tests for the changes above.
- Manual Docker run: pause, edit a non-profile field and a trading-profile field, resume. Confirm the edits apply and the workspace file survives. Then run the failure path and the escape hatch.

## Release gate

- P4 (crash recovery) applies. A worker crash during a pending-edit resume leaves the agent paused until an operator intervenes.
- The update plan's release blockers apply to this path: large-workspace exec truncation (R5), F3(b) document overwrite, and the missing kill switch.
- Limit this path to staging or an operator-supervised rollout until these are closed.

## Effort (rough, not measured, revised after review)

| Work | Effort |
|---|---|
| Restore `f197b565` and resolve conflicts | 0.5–1 day |
| Write `hasUnappliedAgentChanges` and field coverage | 1 day |
| Resume branch and 202 responses, including Telegram and trading | 1–1.5 days |
| Update path accepts `paused`, target ref, blueprint publish, edit lock | 2 days |
| Failure exits and escape hatch (D4, D5) | 1 day |
| Billing gate (D8) | 0.5 day |
| Tests | 1.5 days |
| Docker manual check | 0.5 day |
| **Docker-only total** | **about 8–9.5 days** |

Nomad: about 1 day for a paused-start round trip on a disposable cluster, plus the blockers above.

## Resolved questions

All decisions D1 to D8 are accepted. Field coverage is complete; it adds three fields to the fingerprint (connections, notification policy, permission level).

## Progress

- **p1 (restore f197b565): DONE.** Committed with conflicts resolved against item 1. Review rounds fixed: wake-pref gate uses the locked status; editable check re-checked under the row lock (409 `agent_not_editable`); FAQ, platform docs and CHANGELOG say "Stop and restart clear the workspace files".

## Outstanding Issues (from p1 review, to address in later items)

- **Pending-changes note hides on Resume.** `AgentDetailPage.tsx` shows the note only while `status === 'paused'` (review item 5). Deferred to p3 or p8.
- **Pending-changes copy is inconsistent.** `agents.detail.pendingChanges` says "Trading profile changes apply immediately. Other changes apply on next start." That wording is wrong for the MVP, where other edits apply on the next resume through the update path. Fix in p10.
- **CHANGELOG line ~84** (Changed entry on Stop, Start, restart and relaunch) still says Start clears the workspace. Outside the paused-edit entry. Fix in p10.
- **Paused guard covers connection pushes.** `agent-runtime-refresh.ts` skips connection grant and revoke pushes while paused. Confirmed safe: start reads active connections from the database (`agent-session-manager.ts:538`, `agent-runtime-descriptor.ts:262`). Connections are in the p2 fingerprint.
- **Pending-change flag missing from PATCH response.** `hasPendingConfigChanges` is not returned by PATCH. The UI refetches, so it is harmless.
- **No UI test for the paused Edit button or the pending note.** Needs visual verification in p12.

- **p2 (pending-change detection): DONE.** Start-time snapshot column `started_config_snapshot` (migration 0100) stores connections, notification policy and permission level at start. `hasUnappliedAgentChanges` returns true for no blueprint, no revision, a null snapshot, or any difference. The snapshot is stripped from every agent response in `decorateAgentResponse`. Migration 0100 only adds the column; it does not backfill. Release note: paused agents started before this deploy keep a null snapshot. Their first resume after this deploy goes through the apply-edits update path once (one rebuild on the current image). A backfill would record today's connection, permission and notification values as the baseline, so edits made before the migration would be marked applied and skipped. The pending-edit resume branch stays gated until p6 is verified in Docker.

- **p4 (update path accepts a user pause): DONE.** `requestAgentUpdate` takes `applyPendingEdits`, which accepts only a pause with `requestedBy === 'user'` (guardrail, agent and system pauses are refused). The snapshot of the user's pause is stored in the update row (`meta.pausedUserState`), and `agents.pauseState` is never written on this path. The lift and the `done` transition run in one transaction (`completeApplyEditsUpdate`). Postgres integration tests passed for the repository and the orchestrator (before the final lift-site predicate change, which is unit-tested only; rerun in p12).

- **p6 (blueprint publish on apply-edits done, D6): DONE, Docker run pending.** `requestAgentUpdate` captures the baseline (blueprint payload, skill refs, start snapshot) under the agent lock into `meta.appliedBaseline`. `completeApplyEditsUpdate` publishes it in the same transaction as `done` and the pause lift (new revision, blueprint pointers, `started_config_snapshot`). There is no crash window between done and publish. Live skill revisions replace the captured ones, because system skills are repinned during the update. If the live skill set differs, nothing is published and the agent stays pending, so the next resume applies the edits again. Also in this change: the resume pending check runs under the row lock (review B). Residual: an update requested before this deploy has no baseline, so its completion publishes nothing. The next pending resume fixes it with one extra rebuild. Legacy paused agents (null snapshot, no baseline) take the same path once: their first resume after deploy runs apply-edits, one rebuild, and the completion publishes the baseline. No backfill runs. Blueprint skill-portability validation is not repeated on this path. Tests: 3 repository integration tests and the resume → done → resume flow, run against Postgres 17. The mutation check fails when the publish step is removed.

- **p3 (resume branch): DONE.** A paused agent with pending edits resumes through the update path (202 `applying_edits`). Otherwise the normal resume runs. The check runs under the resume row lock. Telegram and trading return the applying state, not "resumed".
- **p5 (target ref): DONE.** Pending-edit resume skips the same-image refusal, and uses the current image when no pin is configured. User-facing Update keeps both refusals.
- **p6 (blueprint publish): DONE.** A successful apply-edits update publishes the baseline (blueprint revision and start snapshot) in the same transaction as the done write and the pause lift. A held baseline keeps the pause (`baseline_unpublished`). Migration 0100 does not backfill: a legacy paused agent takes the apply-edits path once on its first resume (one rebuild).
- **Not verified:** the Docker manual run, and the Postgres DB integration suite for the last change set.

- **p7 (edit lock): DONE.** PATCH and PUT return 409 `agent.update_in_progress` while an update is active. The check runs inside the locked transaction.

- **p8 (failure exit and escape hatch): DONE.** A failed apply-edits update leaves the user's pause in place. "Resume without applying edits" (`skipPendingEdits`) runs the normal resume, refused for non-user pauses, and leaves edits pending. The web Resume shows "Applying your edits" while the update runs. The escape hatch shows only for a user pause with pending edits.
- **Open decision:** a user-paused agent with pending edits and no runtime session now takes the plain resume and becomes active with no container. HEAD's plain resume has the same effect, but the update path used to refuse it. Needs a decision: keep the 409 or accept the plain resume.

- **p9 (billing gate, D8): DONE.** The billing check runs in the worker's candidate launch for apply-edits updates only (`meta.reason === 'apply_edits'`). A refusal before promotion keeps the user's pause and the pending edits. A user-paused agent with pending edits and no runtime session is refused with 409 `agent.update_not_running`, including with `skipPendingEdits`. Billing refusal codes show their own message on the web. Arabic and Hindi billing strings need a native-speaker check.
- **Resolved decisions:** billing placement is in the worker candidate launch; no-session agents are refused (not plain-resumed).
- **Known gap:** the web escape-hatch button still shows for a no-session user pause, and gets the 409.

- **p10 (copy and docs): DONE.** Pending-changes copy, onboarding copy, FAQ, platform docs and CHANGELOG (Unreleased) match the MVP. The released v0.12.0 CHANGELOG line is unchanged. Arabic and Hindi strings need native review.

## Verification result (p11, p12)

- Lint, typecheck and build: pass.
- Unit suite (`pnpm test`): 11,523 passed, 2 failed, 1,003 skipped. The 2 failures are `capability-policy.test.ts` rate-limit tests, which also fail at `eac29219`.
- DB integration (Postgres 16, migrations applied): agent-repository-updates 59, agent-repository-startup 29, agent-update-orchestrator 8, all pass.
- Not run: Docker manual run, Nomad full-stack round trip, web e2e (`test:functional`), the full `test:integration` script.
- Nomad: the adapter-level disposable suite passes 17 of 17 (see n2 in the amendment progress). The full-stack round trip is not run (n3).
- Open: no-session refusal and the web escape-hatch button (the button still shows for a no-session user pause and gets the 409); native review of Arabic and Hindi strings.

## Amendment (2026-12-23): trading-input edits and the profile saga

**Trigger found.** Editing the prompt and tick interval of a paused agent crashed it (session `eea61e15`, agent `b5cbae04`). Every PATCH runs the trading-profile saga. The saga bumped the Traderton profile to revision 2, Traderton rebuilt the live actor, and the actor's private stream closed. The actor-event relay then ended the session. Tick interval and prompt are not trading inputs, so the saga should not have run for them.

**D2 is amended.** Trading-profile edits are no longer applied while the agent is paused. They are refused with 409 while paused, and apply on a running or stopped agent as before. Other paused edits are unchanged.

**D9. Trading-input set (single source of truth).** One exported list of agent fields that feed the trading profile: anything read by `deriveTradingProfileFields`, `deriveProfileScanConfig`, the connection bindings, or the trading-capability check. Tick interval, prompt, skills (unless they change trading capability, to be verified), models and notifications are not in the list. Both D9 rules use this list.

**Changes**

- **Q1 (saga gate).** On PATCH, run the profile saga only when the body touches the trading-input set. Skip it otherwise. The agent row is still written. Verify the list against the code before relying on it.
- **Q2 (paused refusal).** While the agent is paused, a PATCH that touches the trading-input set returns 409 `agent.trading_edit_while_paused`. The check runs in the pre-check and again in the locked re-check, so a Resume that commits in between cannot slip past it.
- **Q3 (UI).** In the edit form, disable trading inputs while the agent is paused, and leave them out of the payload. Show one line that says trading settings can be changed after the agent is stopped. Add the copy in en, ar and hi.
- **Q4 (docs).** Update the pending-changes note, FAQ, platform docs and CHANGELOG to match D2 as amended.

**Known gaps (not in scope)**

- Traderton can still be edited by other routes while paused (for example the trading capability route). Check separately.
- The Traderton actor rebuild crash itself is a Traderton bug. File it in the Traderton repo with the revision 2 log and the "Private stream closed permanently" stack.
- Whether the saga reaches Traderton on a non-trading save depends on whether the derived snapshot already differed before the save. Reproduce on a test agent (tick interval only, then prompt only) and read the profile revision after each.

## Amendment progress (2026-12-23)

- **a1 (D9 trading-input set): DONE.** `packages/db/src/trading-profiles/trading-input-fields.ts`. skillIds is handled by the API trading-family rule.
- **a2 (Q1 saga gate): DONE.** PATCH and PUT run the Traderton saga only for a trading edit (including a trading-family skill change). A guard runs before the Traderton write, under a short lock. Residual window: a pause that lands after the guard and before the forward write is not caught; the forward write is then undone by rollback.
- **a3 (Q2 paused refusal): DONE.** A paused agent gets 409 `agent.trading_edit_while_paused` for trading edits, in the pre-check, the guard and the locked re-check.
- **a4 (Q3 UI): DONE.** Trading inputs are disabled and omitted while paused. Trading limits are not validated on locked fields. Arabic and Hindi copy needs native review.
- **a5 (Q4 docs): DONE.** Copy, FAQ, platform docs and CHANGELOG (Unreleased) describe the amended rule.
- **n1 (Nomad pin guard, D10): DONE.** `startAgentUpdateInTx` refuses an apply-edits update on Nomad with an unpinned target image. Three unit tests in `agent-lifecycle-service.test.ts`; the file passes.
- **n2 (Nomad adapter suite): DONE.** `scripts/shell/tests/run-nomad-it.sh` against a disposable local Nomad: 17 of 17 pass, including the same-image launch, copy, promote and retire path used by apply-edits.
- **n3 (Nomad round trip, full stack): DONE (local).** On a disposable Nomad 1.9.7 (datacenter dc1, namespace herobids-agents) with the API and worker on the host and the real agent image. Create, start (active), pause, prompt edit while paused (hasPendingConfigChanges true), resume (202 applying_edits), update reached done, candidate job running, final status active, pending cleared. Staging and production were not touched.
- **a6 (verification): PARTIAL.** Unit suite 11,551 pass, 2 fail (the pre-existing capability-policy tests). Lint and typecheck pass. The Docker reproduction (tick-only and prompt-only save, then read the Traderton profile revision) is NOT done: the running local stack has the old images, so it must be rebuilt first.

## Open decisions for the user

- **Start-path drift.** Non-trading saves no longer call the saga. A stopped agent whose Traderton profile has drifted is now repaired only by a trading edit, a bind, or go-live. `/agents/:id/start` does not reconcile. Decide whether that is acceptable or whether start should reconcile.
- **Traderton read on every save.** PATCH and PUT still read the remote profile before the gate. A non-trading save still needs Traderton reachable. Decide whether to move the read behind the gate.
- **Traderton rebuild bug.** The actor rebuild that closes the private stream still needs a Traderton fix and a bug report.
- **PUT style bug (pre-existing).** PUT writes `style` to the row but the saga reads `agent.style`, so a PUT style change does not reach the profile.
