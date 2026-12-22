# Plan: Isolate agent chat delivery from market-event backlog

- **Status:** Draft for owner review (2026-12-22). Nothing in this plan is implemented. Sections 3–7 are superseded by the proposal in [002-design.md](./002-design.md).
- **Bug:** [Bug 001 — user chat messages wait behind market discovery events](../../../../../bug-reports/2026/12/22/001-agent-inbox-starved-by-market-discovery-events.md). Read that first. Its evidence and root causes are not repeated here.
- **Repo:** herobids, `/Users/chinomso.ikwuagwu/dev_ai/herobids`. Paths are relative to the repo root.

## 1. Goal and scope

Goal:

1. Market context (discovery, regime) no longer occupies the agent's chat inbox.
2. A user message is read on the next tick regardless of how many market events are queued.
3. Inbox lag is measured per agent and alerts before the stream cap can trim unread entries.

Out of scope: changing the discovery detection logic, changing wake policy semantics, changing the agent's model or prompts, changing the market monitor's rate limits (unless needed for a rollout knob), and any production change without a separate approval.

## 2. Current state (summary)

| Concern | Where | Today |
|---|---|---|
| Discovery emit | [market-intelligence/monitor.ts](../../../../../../apps/worker/src/market-intelligence/monitor.ts) lines ~482, ~541, ~608 | Emitted for every subscribed agent before the wake-mode check |
| Publisher | [agents/instance-event-publisher.ts](../../../../../../apps/worker/src/agents/instance-event-publisher.ts) `publish` (~line 248) | `xadd agent:outbound:<agentId>`, `MAXLEN ~ 1000` |
| Context buffer | [runtime-composition.ts](../../../../../../apps/worker/src/runtime-composition.ts) `pendingMarketContext` (~line 2588) | Capped at 50, oldest shifted out |
| Runtime read | [agent.ts](../../../../../../apps/worker/src/agent.ts) `readOutboundWithinBudget`, `readOutboundMessages`, `maxDrain: 200` (~lines 1820–1860, 2990, 2994) | Oldest first, 200 per tick, fallback re-read reads the same window |
| Group reader | [agents/outbound-inbox.ts](../../../../../../apps/worker/src/agents/outbound-inbox.ts) `fetch`, `completeTick`, `claimStalePending`, `dropHandledUserMessages` | Pending first, then new (`>`), ack on tick completion, handled markers keyed by message id (24 h TTL) |
| Wake consumer | [agent.ts](../../../../../../apps/worker/src/agent.ts) `pollWakeSignals` (~line 1906) | Group `agent-market-wake`, reads `agent.wake` only, buffers it for the next tick |
| User message writers | `apps/api/src/routes/agent-interactivity.ts:662`, `apps/api/src/routes/chat-inbound-router.ts:78`, `apps/worker/src/agents/agent-message-broker.ts:858` (`agent.user.message`) | `xadd agent:outbound:<agentId>` |
| Other outbound writers | `apps/api/src/routes/agent-platform-assessment-reviews.ts:288`, `apps/api/src/services/connection-request-service.ts:142`, `apps/api/src/services/agent-runtime-refresh.ts:47`, `apps/worker/src/market-intelligence/*` (via publisher) | Mixed types (to be audited in phase 0) |
| Existing alerting | [alerting/platform-alert-service.ts](../../../../../../apps/worker/src/alerting/platform-alert-service.ts), [alerting/alert-policy.ts](../../../../../../apps/worker/src/alerting/alert-policy.ts), [alerting/telegram-channel.ts](../../../../../../apps/worker/src/alerting/telegram-channel.ts) | Available; no inbox-lag check exists |

Protocol reference: [docs/tech/agents/wake-signal-and-technical-scan.md](../../../../../tech/agents/wake-signal-and-technical-scan.md) describes the single-stream design. It must be updated by whichever phase changes the stream layout.

## 3. Decisions

Proposed defaults. Items marked **owner** need sign-off before phase 1 starts.

| # | Decision | Default |
|---|---|---|
| D1 | Where market context goes | A new per-agent stream `agent:market-context:<agentId>`, trimmed to about 200 entries. It is not a consumer group: the runtime reads the newest N entries with `XREVRANGE` once per tick. N = 50, which matches `pendingMarketContext`. **owner**: confirm 50 is enough context. |
| D2 | Wake events | Unchanged. `agent.wake` stays on `agent:outbound:<agentId>` and is consumed by `agent-market-wake`. Discovery and regime wakes stay as they are. |
| D3 | Where user messages go | A new per-agent stream `agent:user-inbox:<agentId>`, read by its own consumer group before anything else. **owner**: confirm (phase 2). The minimal alternative is in section 5, phase 2 note. |
| D4 | Lag alert thresholds | Warn at inbox lag ≥ 500 entries or ≥ 6 h behind. Critical at ≥ 800 entries or ≥ 12 h behind. The stream cap is 1000. **owner**: confirm. |
| D5 | Alert destination | The existing operator alert channel used by `platform-alert-service`. **owner**: confirm channel. |
| D6 | Rollout | Behind per-phase flags, default off, enabled per agent first. Dual-read during the transition (section 6). |

## 4. Phase 1 — Keep market context out of the chat inbox (option 1) and add lag alerts (option 4)

Phase 1 is the first to ship. It is low risk, because it removes most of the volume from the chat path and adds visibility before any structural change.

### 4.1 Publish market context to `agent:market-context:<agentId>`

Files: `apps/worker/src/market-intelligence/monitor.ts`, `apps/worker/src/agents/instance-event-publisher.ts`, `apps/worker/src/agent.ts`, `apps/worker/src/runtime-composition.ts`.

1. In `instance-event-publisher.ts`, add a method that writes market-context envelopes to `agent:market-context:<agentId>` with `MAXLEN ~ 200`. Keep the envelope shape unchanged. Do not change `emitMarketDiscoveryDetected` or `emitMarketRegimeChanged` callers yet. Add the new method next to `publish`, and route the two market event types through it when a phase flag is on.
2. In `monitor.ts` (the three discovery emit sites and the regime emit site, ~line 721), keep the rate-limit check and the dedupe unchanged. Change only the destination of the emit.
3. Keep `enqueueWake` as it is. Wake-mode discovery still writes `agent.wake` to `agent:outbound`.
4. In `agent.ts`, add a tick-start read of `agent:market-context:<agentId>` with `XREVRANGE ... COUNT 50` (no consumer group, no ack, no pointer). Merge these into `pendingMarketContext` through the existing path, deduplicating by `eventId` as today. Read at most once per tick and under the tick's read budget. A failure logs a warning and the tick continues without it.
5. The runtime keeps the 50-entry cap. The newest-50 read is equivalent to the current cap, because older entries were already being shifted out.
6. Phase-1 flag: `MARKET_CONTEXT_STREAM_ENABLED`, default off. When off, behaviour is exactly as today.

Note on the same-tick rule already in `runtime-composition.ts` (~line 2578): discovery events are skipped when `currentMarketWake.source === 'discovery_delta'`. That rule still applies. Do not change it.

### 4.2 Lag measurement and alerting (option 4)

Files: a new module `apps/worker/src/agents/inbox-lag-monitor.ts` (name is a proposal), wired in the worker's start-up next to the other periodic tasks, plus `apps/worker/src/alerting/alert-policy.ts` for thresholds and dedupe.

1. For each running agent, read `XINFO GROUPS agent:outbound:<agentId>` and take the `agent-runtime` group's `lag` and `last-delivered-id`. Also compute time lag: the millisecond part of `last-delivered-id` compared with now.
2. Emit a gauge-like log line every interval (default 60 s) with `agentId`, `lagEntries`, `lagSeconds`, `streamLength`. Use the worker's logger.
3. Alert policy (D4):
   - warn when `lagEntries ≥ 500` or `lagSeconds ≥ 6 h`;
   - critical when `lagEntries ≥ 800` or `lagSeconds ≥ 12 h`;
   - resolve when back under warn. Dedupe per agent per level for 1 hour (use the existing dedupe in `alert-policy.ts`).
4. Add a second counter: the number of `User message flagged by wake poll but missing from tick read` events per agent per day. Alert at ≥ 1 on the day. This is the user-visible symptom and should be alerted even if the lag number looks fine.
5. The check is read-only. It must not `XACK`, `XDEL`, `XTRIM` or change any group.
6. Use the existing alert delivery (D5). Do not add a new channel.

Documentation to update in phase 1: `docs/tech/agents/wake-signal-and-technical-scan.md` (new stream key and what goes where). Add the lag thresholds to the runbook that covers agent alerts, if one exists (check `docs/runbooks/`).

### 4.3 Phase 1 tests

- `apps/worker/src/market-intelligence/monitor.test.ts`: with the flag on, a context-mode agent receives its discovery event on `agent:market-context:<id>`, not on `agent:outbound:<id>`. A wake-mode agent still gets both the context event and the wake on the correct streams. Rate-limit behaviour is unchanged.
- `apps/worker/src/agents/instance-event-publisher-market.test.ts`: the publisher writes market types to the new key with `MAXLEN ~ 200` when the flag is on, and to `agent:outbound` when it is off.
- `apps/worker/src/agents/outbound-inbox.integration.test.ts` (Redis): unchanged behaviour when no market events are present (regression).
- New test for the lag monitor (`inbox-lag-monitor.test.ts`): thresholds, dedupe, and that it issues only read commands (assert no `xack`, `xdel`, `xtrim`, `xgroup` calls on a mock).
- `apps/worker/src/alerting/alert-policy.test.ts`: warn/critical/resolve transitions and dedupe window.

## 5. Phase 2 — Read user messages before anything else (option 2)

Files: all user-message writers listed in section 2, `apps/worker/src/agents/outbound-inbox.ts` (or a sibling class), `apps/worker/src/agent.ts` (read order and fallback), `apps/worker/src/tick-gate-state.ts` (`USER_MESSAGE_TYPE`, `AGENT_USER_MESSAGE_TYPE`).

1. **Writers.** Add one helper, for example `writeUserInbox(redis, agentId, envelope)`, that writes to `agent:user-inbox:<agentId>` with `MAXLEN ~ 1000`. Switch these writers to it, and only the writers that emit `user.message` or `agent.user.message`:
   - `apps/api/src/routes/agent-interactivity.ts:662`
   - `apps/api/src/routes/chat-inbound-router.ts:78`
   - `apps/worker/src/agents/agent-message-broker.ts:858`
   Audit the other writers in phase 0 and leave them on `agent:outbound` if they carry `agent.wake`, `agent.technical.scan_completed` or other platform messages.
2. **Reader.** Add a second `OutboundInbox`-style reader on `agent:user-inbox:<agentId>` with its own consumer group (`agent-runtime-user`). It uses the same handled-marker, ack and dead-letter rules as today (`completeTick`, `dropHandledUserMessages`, `releaseFailed`). Reuse the class; do not copy it.
3. **Order in a tick.** Read the user inbox first, with no fixed cap, until it is empty or the tick's read budget is reached. Then read `agent:outbound` as today. Messages already in `agent:outbound` are still read until drained (see section 6).
4. **The fallback re-read** (`agent.ts` ~2994) is no longer needed for user messages. It can be removed in this phase, or kept as a metric with no behaviour change. Choose one; do not keep both.
5. **Ordering.** A user message can now be surfaced before an `agent.wake` that was published earlier. Confirm that no code assumes the two are ordered (grep for `forced_user_message` and `pendingUserMessage`).

Minimal alternative (if D3 is rejected): keep one stream, and after phase 1 the outbound stream holds only wakes, platform messages and user messages. Change the fallback re-read to keep reading (bounded by the budget) until the flagged user message is seen or the budget runs out. This is smaller but leaves user messages behind any future burst.

### 5.1 Phase 2 tests

- `outbound-inbox.integration.test.ts` (Redis): with 300 entries in `agent:outbound` and one `user.message` in `agent:user-inbox`, a tick includes the user message. Without phase 2, the same setup fails (this is the bug reproduction in the bug report, now as a regression test).
- Handled-marker behaviour: a user message handled once is not handed to a second tick (existing `dropHandledUserMessages` test cases must still pass for the new reader).
- Dead-letter behaviour: a user message that fails `maxAttempts` times is moved to the dead-letter stream for the user inbox.
- Writer tests: the three writers above write to `agent:user-inbox:<id>` when the flag is on, and to `agent:outbound:<id>` when it is off.

## 6. Rollout, dual-read and rollback

- **Flags.** `MARKET_CONTEXT_STREAM_ENABLED` (phase 1) and `USER_INBOX_STREAM_ENABLED` (phase 2). Both default off. Enable per agent first, then globally.
- **Dual-read during phase 2.** When `USER_INBOX_STREAM_ENABLED` turns on, messages already in `agent:outbound` are still read by the existing reader until that stream has no user messages left. Do not drop the old reader in the same release.
- **Rollback.** Turn the flag off. Writers return to `agent:outbound`, the old reader still runs, and the new streams are ignored. Nothing is deleted, so no data is lost. Entries left in the new streams can be read later or expired by `MAXLEN`.
- **Verification in production (read-only, after each flag change):**
  - `XINFO GROUPS agent:outbound:<id>` lag should stop growing once market context is off the stream (phase 1).
  - `XLEN agent:market-context:<id>` stays around 200.
  - In phase 2, `XINFO GROUPS agent:user-inbox:<id>` lag should be near 0 after each tick.
  - A test message sent by the owner should be listed in the next tick's `userMessageIds` within one tick.
- **No staging environment exists** (staging was torn down 2026-12-05). Verification is local (Redis and worker tests) and then production, enabled on one agent first.

## 7. Phase 0 — Before any code change (short)

1. Audit every `xadd` to `agent:outbound:*` (listed in section 2) and record its message types. Confirm which ones are user messages.
2. Confirm the stream `MAXLEN` behaviour: `~` trims in whole macro nodes, so the length can exceed 1000 briefly. Confirm the cap that matters for lag is the trim point, not the `XLEN` snapshot.
3. Confirm whether `enqueueWake` writes only `agent.wake` to `agent:outbound` (monitor.ts), or also context events.
4. Confirm the production worker and runtime version that is deployed (the bug report's measurements are from the current production image). Record the image digest for the phase-1 baseline.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Context-mode agents lose market events they used to see | Phase 1 reads the newest 50 from the new stream, which matches the current cap. Compare `pendingMarketContext` size and tick prompts before and after on one agent. |
| Ordering change between user messages and wakes (phase 2) | Phase 0 grep; explicit test in section 5.1. |
| A writer is missed in phase 2 and its messages stay on the old stream | Dual-read until the old stream has no user messages; phase 0 audit list. |
| Market-context stream gets trimmed too aggressively | It is context, not a queue. Trim at 200 is intentional. Missing context is logged, not an error. |
| Lag alert noise | Dedupe per agent per level; thresholds in D4 are owner-confirmed. |
| Added Redis reads for lag monitoring | One `XINFO GROUPS` per agent per minute. Read-only. Batch or stagger if the agent count grows. |

## 9. Open questions for the owner

1. D1: is the newest 50 market-context events enough for context-mode agents?
2. D3: do you want full user-inbox isolation (phase 2 as written) or the minimal alternative in section 5?
3. D4: are the lag thresholds (500 / 800 entries, 6 h / 12 h) right?
4. D5: which channel should lag alerts use?
5. Should phase 1 ship before the production investigation's unanswered question about deployments on 17 Dec is resolved?

## 10. Done when

- Phase 1: the flag is on for one production agent; its `agent:outbound` lag stops growing; `agent:market-context` stays near 200; the lag alert fires in a test on a non-production Redis; the tests in 4.3 pass.
- Phase 2: a user message sent during a 300-entry market burst is listed in the next tick; the regression test in 5.1 passes; the old reader is removed only after dual-read is no longer needed.
- Bug 001 is updated with the resolution and the commit that closed it.
