# Design: inbox for addressed messages, topics for broadcasts

- **Status:** Proposal for owner review (2026-12-22), revised after review the same day. Replaces sections 3–7 of [001-plan.md](./001-plan.md). Nothing is implemented. Implementation plan: [003-plan.md](./003-plan.md).
- **Bug:** [Bug 001](../../../../../bug-reports/2026/12/22/001-agent-inbox-starved-by-market-discovery-events.md).
- **Repo:** herobids. Paths are relative to the repo root.

## 1. The actual defect

The bug is a category error, not a priority problem. Two kinds of data share one per-agent queue:

| | Addressed message | Broadcast fact |
|---|---|---|
| Examples | `user.message`, `agent.user.message`, `instance.*` (decisions, fills, status), `market.watch.triggered` (the agent's own watch), `agent.technical.scan_completed`, `agent.wake` | `market.discovery.detected`, `market.regime.changed` |
| Recipient | One agent | Every subscribed agent. The payload, including `eventId`, is the same for all of them. |
| Volume driven by | That agent and its owner | The market. It does not depend on the agent. |
| Delivery | At least once, in order, none may be lost | Lossy by design. The runtime keeps the newest 50 and clears them every tick (`buildTickUserContext`). |

[monitor.ts](../../../../../../apps/worker/src/market-intelligence/monitor.ts) copies each broadcast into every subscriber's durable inbox. This gives four problems from one cause:

1. **Starvation.** Broadcasts are 99% of inbox entries, so addressed messages wait behind them (the bug).
2. **Loss.** The inbox cap trims unread entries. Those are addressed messages that must not be lost.
3. **Write fan-out.** Each event costs about 4 sequential Redis round trips per subscribed agent (rate-limit check, `XADD`, counter, wake check). That is O(agents × events). At 10,000 agents that is about 40,000 sequential calls for every discovery event.
4. **Memory fan-out.** Each agent keeps up to 1,000 copies of the same events. At an estimated 0.5 KB per envelope and 10,000 agents, that is about 5 GB of duplicated data in Redis.

Moving user messages to a second per-agent stream (plan D3) fixes 1 for user messages only. A per-agent market-context stream (plan D1) fixes 1 and 2 but keeps 3 and 4. Both add streams and do not remove the cause.

## 2. The rule

> **A per-agent inbox carries only messages addressed to that agent. A fact that many agents may want is published once, to a topic, and each agent reads it.**

All of the design below follows from this rule. The rule is also enforced in code (section 3.3), so a future feed cannot repeat the mistake.

## 3. Design

### 3.1 Topics: write once, read by cursor

- **Write.** One stream per broadcast source: `market:topic:discovery_delta` and `market:topic:regime_change`. These are the units agents already subscribe to (`agent:wake:prefs:<agentId>`). The monitor does one `XADD ... MAXLEN ~ 1000` per event, whatever the number of agents. The envelope shape is unchanged.
- **Read.** At tick start, the runtime reads each subscribed topic in one pipeline: `XREVRANGE <topic> + (<cursor> COUNT 50`. It reverses the result, feeds it through the existing `applyRuntimeMessage` path and sets the cursor to the newest id. There is no consumer group, no acknowledgement and no per-agent Redis state. The cursor is in memory.
- **Initial cursor.** On the first read in a process, the cursor is set to the topic's newest id from Redis (`XREVRANGE <topic> + - COUNT 1`), or `0-0` when the topic is empty. Stream ids come from the Redis clock, so the worker's clock must not be used: clock skew would hide context without any error.
- **Semantics.** This gives "events since the last tick, newest 50", which is what `pendingMarketContext` gives today: it is capped at 50 and cleared every tick. The rule that a discovery wake takes precedence in the same tick still applies, unchanged. When a read returns exactly 50 entries, the runtime logs that context was truncated (today this is the `console.warn` on the cap).
- **Wakes.** The monitor still decides wakes per agent (wake mode, `scanner_gated`, cooldown, coalescing) and writes `agent.wake` to the agent's inbox. A wake is addressed: it means "*you* should run now". The per-agent loop now runs only for agents that can be woken, and it does no context write.
- **Rate budget (a deliberate change).** Today every context emit also counts against the per-agent budget of 20 events a minute (`incrementRateCounter`), so a busy market can suppress wakes. After this change, the budget counts wakes only. Wakes are still limited by the per-source cooldown and by coalescing. Context volume is limited at read time (50 per tick). Wakes may fire more often, so wake counts are measured before and after (section 6).

### 3.2 Inbox: unchanged mechanism, smaller job

`agent:outbound:<agentId>`, [OutboundInbox](../../../../../../apps/worker/src/agents/outbound-inbox.ts), both consumer groups, handled markers, attempts and dead letters all stay. With broadcasts removed, the inbox carries only addressed traffic. For the affected agent that is about 1–2 entries a day, mostly user messages, and the volume is set by the agent's own activity.

One reader change: `fetch` acknowledges and drops market-type entries (`market.discovery.detected`, `market.regime.changed`), the way it drops handled user messages today. While a read returns only dropped entries, `fetch` reads again, within the tick's read budget. Two cases need this:

- **The existing backlog** (875 entries for the affected agent) drains on the first tick after deploy, instead of being re-added as hours-old context. De-duplication by `eventId` cannot catch this, because the context buffer is cleared every tick.
- **Entries a runtime still receives from an older worker** during the deploy are dropped. The runtime gets market context only from topics.

What is removed:

- The per-agent fan-out in `monitor.ts` and the market branches of `InstanceEventPublisher` (`emitMarketDiscoveryDetected`, `emitMarketRegimeChanged`).
- The fallback re-read in [agent.ts](../../../../../../apps/worker/src/agent.ts) (`User message flagged by wake poll but missing from tick read; re-read`). It re-reads the same window, so it can never succeed. Section 3.4 turns its diagnostic into a check.

No user-inbox stream is added. No per-agent market-context stream is added.

### 3.3 Enforcement in code

- A new `MarketTopicPublisher.publish(source, type, payload)` has **no `agentId` parameter**. A broadcast has no recipient, so the signature cannot express a per-agent copy.
- The inbox publisher accepts an `InboxMessageType` union that excludes topic event types. Once the market types are removed from that union, the compiler lists every remaining fan-out site.
- Adding a future broadcast feed (news, price levels, job listings for job-search agents) means adding a topic key and a subscription source. It does not touch the inbox, the runtime read path or the alerting.

### 3.4 One alert, on the outcome that users see

Entry-count lag thresholds (plan D4) measure the mechanism. After 3.1, the inbox is too small for them to mean anything. Measure the user's outcome instead, where it is already known.

- **Track.** The wake poller records each user message's stream id, and the time it saw it, as soon as the message is written (`rememberPendingUserMessageStreamId`).
- **Clear.**
  - An id is cleared only when a tick **completes** (`settleTick` outcome `completed`) with that exact id in the batch it was handed.
  - A `failed` or `held` tick clears nothing.
  - Clearing by position ("everything at or below the batch's highest id") is not used, because it assumes nothing was skipped. That is the failure this check must catch. For example, an entry trimmed while pending comes back with no fields and is acknowledged as malformed.
- **Alert.**
  - If an id stays uncleared for more than **5 minutes** while the agent is not paused, the runtime emits a runtime activity event, `agent.inbox.stalled`, once for that id. This is the same persisted path as `agent.tool.result`.
  - The worker's broker passes it to the existing [OperatorNotifier](../../../../../../apps/worker/src/alerting/operator-notifier.ts), which already throttles per agent and error code.
  - The event has a `reason`:
    - `behind`: the runtime group's position has not reached the message.
    - `skipped`: the group has passed it, but no completed tick received it.
- **One check covers every way a message goes missing:** backlog, skipped or trimmed entries, repeated failed ticks, and dead-lettering. A dead-lettered message is acknowledged and never handed over again, so it stays uncleared and the check fires. No separate dead-letter alert is needed.
- On resume from a pause, the ages of tracked ids are reset. A message held through a pause is not stalled.
- A runtime that is down is already covered by the heartbeat-lost alert.

Cost: no poller, no `XINFO` on the normal path (only once, to set `reason` when an alert fires), and no Redis calls that grow with the number of agents. Each runtime checks its own in-memory list.

## 4. Scale

| Per discovery event | Today | Proposed |
|---|---|---|
| Redis writes | about 4 × subscribed agents, sequential | 1 `XADD`, plus wake work for wake-mode agents only |
| Redis memory for market events | 1,000 entries × agents | 1,000 entries per topic in total |
| Runtime read per tick | up to 200 inbox entries, mostly market | 1 pipelined `XREVRANGE` per subscribed topic (O(log n + 50)), plus a small inbox read |
| Lag monitoring | `XINFO` per agent per minute (plan 4.2) | none from a central poller; each runtime checks itself |

Inbox volume no longer depends on market activity or on the number of agents. Topic cost does not depend on the number of agents.

## 5. Answers to the open questions (plan section 9)

1. **Is the newest 50 enough?** Yes. This is not a new limit. It is the current behaviour: the buffer is capped at 50 and cleared every tick. The topic read gives the same 50 and logs when it truncates. If the prompt ever needs more, it is one constant at read time, with no effect on storage or other agents.
2. **Full user-inbox isolation or the minimal alternative?** Neither. Once broadcasts leave the inbox, user messages are no longer buried. The inbox holds only addressed traffic, about 1–2 entries a day for the affected agent. A second stream would duplicate the `OutboundInbox` state (group, handled markers, attempts, dead letters), change three writers and create a new ordering question between wakes and user messages. That is cost with no remaining benefit. The minimal alternative, a longer re-read, is also unnecessary, and the re-read is removed.
3. **Lag thresholds (500/800 entries, 6/12 h)?** Replaced by one time-based check: a user message that no completed tick has received 5 minutes after the runtime saw it (section 3.4). This is the delay users notice, and it does not depend on stream caps. It is also the only check that can detect a message the group passed without delivering it, which is the question the investigation left open.
4. **Alert channel?** The operator channel through `OperatorNotifier` (`alerts.operator.telegramChatId`). This is a platform fault, so it is not sent to the user's `PlatformAlertService` channel. No new channel.
5. **Ship before the 17 Dec deployment question is resolved?** Yes. The design does not depend on that answer. The 17 Dec 08:15 message has already been trimmed and cannot be traced either way. Recovery of messages that are already stranded is a separate, one-off operational decision.

## 6. Rollout: one release, no flags

The worker change (topics, no fan-out) and the runtime change (topic read, market entries dropped from the inbox, stall check) ship together:

- **Runtimes on the new image** get context from topics, drain their old inbox backlog on the first tick and ignore any stray market entries.
- **Runtimes still on the old image** get no market context until their next restart. Context is lossy by design, so this is accepted. Their inboxes also stop growing, so the starvation stops for them as well.
- There is no image gate and no dual-write period.

**Rollback** is a revert of both changes. No data is deleted at any step.

**Verification in production (read-only):**

- `XLEN market:topic:discovery_delta` stays around 1,000 or below.
- On the affected agent, `XLEN agent:outbound:<id>` stops growing, the `agent-runtime` group lag reaches about 0 after the first tick, and an owner's test message appears in the next tick's `userMessageIds`.
- **Wake counts:** count `agent.tick.started` with `trigger: wake` per agent per day for a week before and a week after (section 3.1, rate budget).

## 7. Changes

| Area | Change |
|---|---|
| `apps/worker/src/market-intelligence/` | New `market-topics.ts`: publisher, reader and the shared subscription check. In `monitor.ts`, the three discovery emit sites and the regime emit site publish once, before the agent loop. The loop does wake work only, and the rate budget counts wakes only. |
| `apps/worker/src/agents/instance-event-publisher.ts` | Remove the market emitters. Narrow `publish` to `InboxMessageType`. |
| `apps/worker/src/agents/outbound-inbox.ts` | Drop and acknowledge market-type entries. Keep reading while a read returns only dropped entries, within the budget. |
| `apps/worker/src/agents/inbox-stall-tracker.ts` | New: tracks user-message ids, clears them on completed ticks by membership, reports them after 5 minutes. |
| `apps/worker/src/agent.ts` | Topic read at tick start, before `applyRuntimeMessage`. Wire the stall tracker to the wake poller, to `settleTick` and to a 60 s timer. Remove the re-read. |
| `apps/worker/src/agents/agent-message-broker.ts` | Route `agent.inbox.stalled` to `OperatorNotifier`, as `agent.tool.result` platform faults are today. |
| `packages/domain` | `agent.inbox.stalled` runtime activity type. `InboxMessageType` union. |
| `docs/tech/agents/wake-signal-and-technical-scan.md` | Document topics compared with the inbox, and the rule in section 2. |

## 8. Tests

- **Bug regression, against Redis:**
  - Setup: 300 discovery events already in the inbox (the old backlog), then one `user.message`.
  - The first tick's batch contains the user message, and the market entries are acknowledged.
  - After the monitor runs, the inbox gets no new discovery entries.
  - This fails on today's code.
- **Topic read:**
  - The cursor starts at the topic's last id in Redis, not the local clock.
  - Only events after the cursor are returned, at most 50, newest kept, and truncation is logged at 50.
- **Fan-out:** with N subscribed context-mode agents, one discovery event gives exactly one `XADD` and no per-agent inbox writes. Wake-mode agents still get `agent.wake`, and context events do not use the wake budget.
- **Stall tracker:**
  - Clears only ids handed to a completed tick.
  - Does not clear on failed or held ticks.
  - An id the group passed without handing over is reported with `reason: skipped`.
  - A dead-lettered user message is reported.
  - Reports once per id after 5 minutes, and is silent while paused.

## 9. Not in scope

Renaming `agent:outbound` (the name reflects the platform's point of view and is confusing, but renaming is churn with no effect on behaviour). Changing detection logic, wake policy, or tick scheduling. Recovering messages that are already stranded.
