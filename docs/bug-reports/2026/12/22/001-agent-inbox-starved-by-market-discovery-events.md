# Bug 001 — User chat messages wait behind market discovery events in the agent inbox stream

- **Status:** Open. Not fixed. Fix plan: [agent-inbox-isolation plan](../../../../features/2026/12/22/001-agent-inbox-isolation/001-plan.md).
- **Severity:** High. Chat messages reach the agent hours late and are not in the tick they wake. Unread entries can be trimmed before they are read, which would lose user messages without an error.
- **Date:** 2026-12-22
- **Environment:** production. Agent `3ebd94a7-17bf-4d8e-be33-0c3e9cfc3092`.
- **Found by:** user report that messages sent from 17 Dec onward show one tick and never get a reply. Investigated read-only on production with the management token and Redis stream reads (`XLEN`, `XINFO`, `XRANGE` with counts only; no bodies printed; no writes).
- **Summary:** The agent's inbound stream `agent:outbound:<agentId>` is shared by user messages, wake signals and market-discovery events. Discovery events are about 99% of entries. The runtime reads that stream oldest first, at most 200 entries per tick, and only during ticks. When a user message arrives, the wake poll starts a tick, but the message is behind the backlog. The tick's read and its fallback re-read both start from the same position and both stop at 200 entries, so the message is not included. The stream is capped at 1,000 entries, and the unread backlog is 875 entries, so the cap is close.

## Impact

- **Who:** every agent that is subscribed to `discovery_delta` market events. Every such agent receives every discovery event on its inbound stream, even when its wake policy is `context` (see Root cause 1).
- **What:** user messages are stored as `sent` and the wake fires, but the agent doesn't act on them until the runtime's read position reaches them. The UI shows one tick (saved, not read by the agent). Observed delay: 6 to 25 hours in 17–22 Dec.
- **Data loss risk:** once the unread region is longer than the stream cap, Redis trims the oldest unread entries. Those can include user messages, and the runtime never sees them. Not observed yet. The current lag is 875 of 1,000.
- **Not an API or browser fault:** the API accepted and stored these messages. The defect is in the agent's inbound path.

## Evidence (production, 2026-12-22, read-only)

Stream `agent:outbound:3ebd94a7-17bf-4d8e-be33-0c3e9cfc3092`:

| Measure | Value |
|---|---|
| `XLEN` | 1,000 (the cap is `AGENT_STREAM_MAXLEN` = 1000, trimmed with `MAXLEN ~`) |
| `entries-added` since the stream was created (11 Dec) | 13,288 |
| Group `agent-runtime` `last-delivered-id` | `1797902595699-0` (22 Dec 01:23 UTC) |
| Group `agent-runtime` `lag` / `pending` / `entries-read` | 875 / 0 / 12,413 |
| Group `agent-market-wake` `lag` | 0 |
| Oldest retained entry | 21 Dec 23:51 UTC |
| Unread backlog content (875 entries) | 874 `market.discovery.detected`, 1 `agent.wake`, 0 user messages |
| Dead-letter stream and attempt counters | empty |

Runtime log lines (`agent-runtime`):

- `User message flagged by wake poll but missing from tick read; re-read` (level 40). Logged on 14 Dec, 20 Dec and 21 Dec. Each has `seenAtOrBeforePointerBefore: [false]` (the message is after the read position), `rereadUserMessages: 0`, `rereadCount: 200`.
- `outbound-inbox` batches: the batch end is 18.7 h behind the log time on 17 Dec, 25.3 h on 19 Dec, 6.0 h on 21 Dec and 12.5 h on 22 Dec. Each batch is exactly 200 entries.

Ticks for this agent (`agent_messages`, `agent.tick.started`):

- 12 tick-started rows between 16 and 22 Dec. Every user-message tick since 17 Dec has `trigger: wake`, `hasWakeSignal: true`, and `userMessageIds` either empty or listing an older message.
- Each tick that does list a user message lists one that was sent days earlier. Example: the 17 Dec 13:50 UTC tick lists a 16 Dec 17:37 UTC message.

Affected user messages (stored as `sent`, not listed in any tick):

| Sent (UTC) | Channel |
|---|---|
| 17 Dec 08:15 | web |
| 20 Dec 18:14 | Telegram |
| 21 Dec 12:07 | web |
| 21 Dec 15:27 | web |

The 17 Dec 08:15 message is older than the stream's retained window, so its path through the stream can't be traced from current data.

## Root cause

1. **Market events are written to the agent inbox stream for every subscribed agent.** In [monitor.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/market-intelligence/monitor.ts:482), `evaluateDiscoveryDeltas` calls `publisher.emitMarketDiscoveryDetected(agentId, payload)` before it reads the wake mode. The publisher writes to `agent:outbound:<agentId>` ([instance-event-publisher.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/agents/instance-event-publisher.ts:248)). So a `context`-only agent gets every discovery event on the same stream as its chat. The same applies at the other two emit sites (about lines 541 and 608). The rate limit is 20 events per agent per minute (`MAX_EVENTS_PER_AGENT_PER_MINUTE`, line 48), which allows far more than the observed volume.
2. **The runtime keeps very little of this data.** Context events go into `pendingMarketContext`, which is capped at 50 entries ([runtime-composition.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/runtime-composition.ts:2588)). Everything beyond 50 is shifted out, so most of the stream's market content is discarded after it is read.
3. **Reads are oldest first, bounded, and tied to ticks.** The runtime's drain is `maxDrain: 200` ([agent.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/agent.ts:1830)). `OutboundInbox.fetch` returns pending entries first, then new ones from the group position ([outbound-inbox.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/agents/outbound-inbox.ts:70)). It only runs when a tick runs.
4. **The wake path cannot see past the backlog.** The `agent-market-wake` group sees a user message as soon as it is written and starts a tick. That tick reads from the `agent-runtime` group position, 200 entries at a time ([agent.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/agent.ts:2990)). The fallback re-read calls `readOutboundMessages(0)`, which is the same fetch and returns the same window ([agent.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/worker/src/agent.ts:2994)). A message more than 200 entries behind the position is never in the batch. The re-read logs this and does nothing else.
5. **Intake is higher than the runtime can clear.** Intake was about 1,200 entries a day (13,288 in about 11 days). Consumption is bounded by 200 entries per tick and by tick frequency. The observed lag rose and fell between 6 and 25 hours with no sign of catch-up. The exact consumption rate is not measured.
6. **Nothing alerts on lag.** The lag is visible only in Redis and in the runtime's warnings. No alert fires before the stream cap is reached.

## Reproduction

Local, against the worker and Redis (no production access needed):

1. Create an agent inbox stream with the same cap (1000).
2. Publish 300 `market.discovery.detected` envelopes with the agent's `agent-runtime` group at the start.
3. Publish one `user.message` envelope after them.
4. Run one tick (`readOutboundWithinBudget`, then `fetch`), and then the re-read path.

Expected: the user message is in the tick's batch. Actual: it is not in the batch, the re-read returns the same 200 market entries, and `rereadUserMessages` is 0.

## Fix direction

See the [plan](../../../../features/2026/12/22/001-agent-inbox-isolation/001-plan.md). In summary: remove market context from the chat inbox (1), move user messages to a path that is read before anything else (2), and alert on inbox lag before the cap (4).

## Resolution

Open. No code changed for this report. No production change was made during the investigation.
