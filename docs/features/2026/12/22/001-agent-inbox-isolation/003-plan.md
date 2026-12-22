# Plan: inbox for addressed messages, topics for broadcasts

- **Status:** Draft for owner review (2026-12-22), revised after review the same day. Nothing is implemented.
- **Design:** [002-design.md](./002-design.md). Read it first. Its reasoning is not repeated here.
- **Bug:** [Bug 001](../../../../../bug-reports/2026/12/22/001-agent-inbox-starved-by-market-discovery-events.md).
- **Repo:** herobids. Paths are relative to the repo root. Line numbers are as of 2026-12-22 and are approximate.

Everything ships in one release, with no feature flags and no dual-write period (design section 6).

## 0. Checks before code (read-only)

| # | Check | How | If it fails |
|---|---|---|---|
| 0.1 | Production Redis is 6.2 or later, because the topic read uses an exclusive range (`(id`). | `INFO server` → `redis_version` | Read with an inclusive start and drop the entry equal to the cursor. |
| 0.2 | An agent runtime can read keys outside `agent:*`. No Redis ACL limits it. | Search `infra/` for Redis users and ACLs. Run `ACL LIST` on production. | Grant read access to `market:topic:*` for runtime users. |
| 0.3 | `applyRuntimeMessage` uses only `type` and `payload` of a market envelope, not `agentId`. | Read [runtime-composition.ts](../../../../../../apps/worker/src/runtime-composition.ts) at the two market branches (about line 2575) | Fix the reader. Topic envelopes have no `agentId`. |
| 0.4 | **Wake-count baseline**, for the rate-budget change (design 3.1). | Count `agent_messages` rows of type `agent.tick.started` with `payload->>'trigger' = 'wake'`, per agent per day, for the 7 days before deploy. | None. This is a measurement. |

Record the results in section 5.

## 1. Domain

File: [packages/domain/src/agent-protocol.ts](../../../../../../packages/domain/src/agent-protocol.ts).

1. Add `INBOX_STALLED: 'agent.inbox.stalled'` to `AGENT_RUNTIME_ACTIVITY_TYPES` (about line 612).
2. Add the payload schema and register it in the schema map (about line 839):
   ```ts
   InboxStalledPayloadSchema = z.object({
     streamIds: z.array(z.string().min(1)).min(1).max(10),
     oldestAgeMs: z.number().int().nonnegative(),
     reason: z.enum(['behind', 'skipped']),
   })
   ```
3. Add `export type InboxMessageType`. It covers the values of `INSTANCE_MESSAGE_TYPES`, plus `market.watch.triggered`, `agent.wake` and `agent.technical.scan_completed`. It does not include `market.discovery.detected` or `market.regime.changed`.
4. Add `agent.inbox.stalled` to [message-catalog.md](../../../../../tech/agents/message-catalog.md).
5. If the compiler reports that [agent-activity-mapper.ts](../../../../../../apps/api/src/routes/agent-activity-mapper.ts) maps activity types exhaustively, add an entry titled "Inbox stalled".

## 2. Worker: topics and no fan-out

### 2.1 Market topics module

New file: `apps/worker/src/market-intelligence/market-topics.ts`. All topic knowledge goes here, and nowhere else.

```ts
export const MARKET_TOPIC_SOURCES = ['discovery_delta', 'regime_change'] as const;
export type MarketTopicSource = (typeof MARKET_TOPIC_SOURCES)[number];
export const MARKET_TOPIC_TYPES: ReadonlySet<string>; // market.discovery.detected, market.regime.changed
export const MARKET_TOPIC_MAXLEN = 1000;
export const MARKET_TOPIC_READ_COUNT = 50;

export function marketTopicKey(source: MarketTopicSource): string; // `market:topic:${source}`

/** True when an agent's raw `agent:wake:prefs:<id>` value subscribes it to `source`. Absent or malformed prefs subscribe to all. */
export function isSubscribed(prefsRaw: string | null, source: AgentWakeSource): boolean;

/** One XADD per event. There is no agentId parameter: a broadcast has no recipient. Logs and swallows errors. */
export class MarketTopicPublisher {
  constructor(redis: Redis);
  publish(source: MarketTopicSource, type: string, payload: { eventId: string }): Promise<void>;
}

/** Events since the last read, newest 50 per subscribed topic, oldest first. */
export class MarketTopicReader {
  constructor(redis: Redis, agentId: string);
  read(): Promise<Array<Record<string, unknown>>>;
}
```

**Envelope.** It has the same shape as `InstanceEventPublisher.publishStrict`: `schemaVersion`, `messageId`, `correlationId` (the payload's `eventId`), `initiatorType: 'system'`, `type`, `createdAt` and `payload`. It has no `agentId` and no `initiatorId`.

**`read()`:**

1. **First call in the process only:** for each topic, set its cursor to `XREVRANGE <key> + - COUNT 1`, or `0-0` when the topic is empty. Return `[]`. Never use the local clock.
2. **Read.** One pipeline: `GET agent:wake:prefs:<agentId>`, plus `XREVRANGE <key> + (<cursor> COUNT 50` for each topic.
3. **Filter and parse.** Keep subscribed topics only. Parse like `OutboundInbox.parse` and skip malformed entries.
4. **Order.** Reverse each topic to oldest first, and merge the topics by stream id.
5. **Advance.** Set each topic's cursor to the newest id read.
6. **Truncation.** When a topic returns exactly 50 entries, log `Market topic context truncated` with the source.
7. **Errors.** On any error, return `[]` and leave the cursors where they were.

### 2.2 Monitor

File: [monitor.ts](../../../../../../apps/worker/src/market-intelligence/monitor.ts).

1. Replace the `publisher` market calls with a new dependency, `topics: MarketTopicPublisher`, in `MonitorDeps` (about line 120). Wire it in [index.ts](../../../../../../apps/worker/src/index.ts) where `createMarketMonitor` is called (about line 1139).
2. `getSubscribedAgentIds` (about line 937) uses `isSubscribed` from 2.1. Its behaviour does not change, and the monitor and the runtime now apply one rule.
3. At the three discovery sites (about lines 479, 538 and 605) and the regime site (about line 718), after `recordDedupe`:
   - call `await topics.publish(source, type, payload)` once;
   - remove the `publisher.emitMarket*` calls;
   - reduce the agent loop to wake work only:

```ts
for (const agentId of agentIds) {
  const mode = scannerGatedAgentIds.has(agentId) ? 'context' : getWakeMode(source);
  if (mode === 'context') continue;
  if (await checkRateLimit(agentId, source)) continue;
  await enqueueWake(...);
  await incrementRateCounter(agentId, source);
}
```

   The rate budget now counts wakes only. This is the deliberate change in design 3.1.
4. If the four loops become identical apart from their wake arguments, extract one `wakeSubscribers(agentIds, scannerGated, source, eventId, reason, context)` helper. Do not change anything else in the monitor.

### 2.3 Publisher

File: [instance-event-publisher.ts](../../../../../../apps/worker/src/agents/instance-event-publisher.ts).

1. Remove `emitMarketDiscoveryDetected` and `emitMarketRegimeChanged`.
2. Change the `type` parameter of `publish` and `publishStrict` from `string` to `InboxMessageType`. Fix any call site the compiler reports.

## 3. Runtime

### 3.1 Inbox reader drops market entries

File: [outbound-inbox.ts](../../../../../../apps/worker/src/agents/outbound-inbox.ts).

1. Add an option `dropTypes?: ReadonlySet<string>`. `agent.ts` passes `MARKET_TOPIC_TYPES`.
2. Extend `dropHandledUserMessages` into one drop step. It acknowledges and removes:
   - entries whose `type` is in `dropTypes`;
   - handled user messages, as today.
3. In `fetch`, loop: if a round's entries were all dropped and the round was full, read again without blocking. Stop when:
   - a round keeps at least one entry;
   - a round is not full;
   - 10 rounds are done (2,000 entries).

   The caller's existing time budget (`readOutboundWithinBudget`) still applies. Dropped entries are acknowledged as they are found, so an overrun loses nothing.
4. In `logFetch`, add `dropped` (a count), and log a warning `Inbox backlog` when the entries kept fill a whole `maxDrain` batch.
5. Add an option `onCompleted?: (streamIds: string[]) => void`. `completeTick('completed')` calls it with the settled stream ids, after the acknowledgement succeeds. Nothing calls it for `failed` or `held`.

### 3.2 Topic read in the tick

File: [agent.ts](../../../../../../apps/worker/src/agent.ts).

1. Create `const marketTopics = new MarketTopicReader(redis, AGENT_ID)` next to `outboundInbox` (about line 1821). Pass `dropTypes: MARKET_TOPIC_TYPES` to the `OutboundInbox` options.
2. In `runActiveTick`, after the inbox read (about line 2990) and before `peerReceiveGate.filter`, add:
   ```ts
   const topicMessages = await withTimeout(marketTopics.read(), OUTBOUND_READ_TIMEOUT_MS, []);
   ```
   Append the result to `freshMessages`. Topic messages are not inbox entries: do not call `handOff` for them.
3. Remove the fallback re-read block (about lines 2993–3020).

### 3.3 Stall tracker

New file: `apps/worker/src/agents/inbox-stall-tracker.ts`. It is a pure class with no Redis, so it can be tested on its own.

```ts
export const INBOX_STALL_AFTER_MS = 300_000;
export const INBOX_STALL_CHECK_MS = 60_000;

export class InboxStallTracker {
  constructor(now?: () => number);
  /** The wake poller saw a user message. Keeps the first time seen. Cap 50; the oldest is evicted. */
  seen(streamId: string): void;
  /** A completed tick settled these stream ids. Clears exactly these, and nothing by position. */
  completed(streamIds: string[]): void;
  /** On resume from a pause, every tracked id's time is reset to now. */
  resumed(): void;
  /** Ids older than the threshold and not reported yet. Marks them reported. */
  takeStalled(): { streamIds: string[]; oldestAgeMs: number } | null;
}
```

Wiring in `agent.ts`:

1. **Tracking.**
   - Replace `pendingUserMessageStreamIds` and `rememberPendingUserMessageStreamId` (about lines 2624–2632) with `tracker.seen(msgId)` at their two call sites in `pollWakeSignals`.
   - Remove `pendingUserMessageStreamIds = []` (about line 3303).
   - The `pendingUserMessage` flag stays as it is.
2. **Clearing.** Pass `onCompleted: (ids) => tracker.completed(ids)` in the `OutboundInbox` options.
3. **Resume.** Call `tracker.resumed()` where `resumedPendingFullEvaluation = true` is set (about line 2883).
4. **Check.** Run a 60 s timer, started with the wake polling and cleared on shutdown. While `pauseTracker.isPaused()`, it does nothing. Otherwise, if `takeStalled()` returns a result:
   - Read the `agent-runtime` group position with `readGroupLastDeliveredId`.
   - Set `reason` to `skipped` if the oldest stalled id is at or below that position (`compareStreamIds`), otherwise `behind`.
   - Call `emitActivityEvent(AGENT_RUNTIME_ACTIVITY_TYPES.INBOX_STALLED, { streamIds, oldestAgeMs, reason })`.
   - If the position cannot be read, use `behind`.

Keep `readGroupLastDeliveredId` and `compareStreamIds` in `outbound-inbox.ts`. They are now used by the stall check.

## 4. Broker: send the stall event to the operator

File: [agent-message-broker.ts](../../../../../../apps/worker/src/agents/agent-message-broker.ts).

1. Add `case AGENT_RUNTIME_ACTIVITY_TYPES.INBOX_STALLED:` next to `TOOL_RESULT` (about line 446).
2. It logs at error level with `agentId`, `streamIds`, `oldestAgeMs` and `reason`.
3. If `operatorNotifier` is set, it calls:
   ```ts
   operatorNotifier.reportPlatformFault({
     agentId,
     agentName,
     toolName: 'inbox',
     errorCode: `inbox_stalled_${reason}`,
     summary: 'User message not read for <n> min',
   })
   ```
   It never throws, like the existing `reportPlatformFault` helper.
4. The event is persisted to `agent_messages` through the existing activity path. Do not add a special case.

## 5. Tests

| Test | File | Asserts |
|---|---|---|
| **Bug regression** (Redis) | `outbound-inbox.integration.test.ts` | 300 `market.discovery.detected` entries and then one `user.message` in the inbox. One `fetch` returns the user message, and the 300 entries are acknowledged (group lag 0). The test fails without `dropTypes`. |
| Drop loop | `outbound-inbox.test.ts` | Full rounds of only dropped entries make `fetch` read again. A partial round stops the loop. It stops after 10 rounds. Handled user messages are still dropped. |
| `onCompleted` | `outbound-inbox.test.ts` | Called with the settled ids on `completed`. Not called on `failed` or `held`. Not called when the acknowledgement fails. |
| Topic publisher | `market-topics.test.ts` (new) | One `xadd` to `market:topic:<source>` with `MAXLEN ~ 1000`. The envelope has no `agentId`. An error is logged, not thrown. |
| Topic reader | `market-topics.test.ts` | The first call sets cursors from Redis's last id and returns `[]`. After that, only entries after the cursor, at most 50, newest kept, oldest first across topics. Unsubscribed topics are ignored. Absent prefs subscribe to all. Truncation is logged at 50. On error, `[]` is returned and the cursors do not move. |
| Topic reader (Redis) | `market-topics.integration.test.ts` (new, same setup as `outbound-inbox.integration.test.ts`) | Events published between two reads are returned once. Events published before the first read are not returned. |
| Monitor | `monitor.test.ts` | Each discovery and regime event calls `topics.publish` exactly once, whatever the number of agents. Context-mode and scanner-gated agents get no per-agent write and use no rate budget. Wake-mode agents get `agent.wake`, rate-limited. Update the existing `emitMarket*` assertions to `topics.publish`. Update the fixtures in `coordinator.test.ts` and `wake-scheduler.test.ts`. |
| Publisher | `instance-event-publisher-market.test.ts` | Delete the market cases and keep the rest. |
| Stall tracker | `inbox-stall-tracker.test.ts` (new) | `completed` clears only the given ids: a lower, unlisted id stays. Reports after 5 minutes, once per id. `resumed` resets ages. Cap and eviction at 50. |
| Stall reason | `agent.ts` unit test, or a small exported helper | An id at or below the group position gives `skipped`, above gives `behind`, and an unreadable position gives `behind`. |
| Broker | `agent-broker-platform-fault.test.ts` | `agent.inbox.stalled` calls `reportPlatformFault` with `errorCode: 'inbox_stalled_<reason>'`. Without a notifier it only logs. |

## 6. Docs

- **[wake-signal-and-technical-scan.md](../../../../../tech/agents/wake-signal-and-technical-scan.md):**
  - Add the rule from design section 2, the topic keys, the reader and the market-type drop.
  - Correct the statement that Redis "delivers each message to only ONE consumer group". Each group receives every entry.
- **[CHANGELOG](../../../../../../CHANGELOG.md):** add an entry.
- **[Bug 001](../../../../../bug-reports/2026/12/22/001-agent-inbox-starved-by-market-discovery-events.md):** add the resolution and the commit.
- **Design:** update its status to implemented.

## 7. Verification

**Local:**

1. Run `pnpm lint`.
2. Run the targeted tests:
   ```
   pnpm vitest run apps/worker/src/market-intelligence apps/worker/src/agents/outbound-inbox apps/worker/src/agents/inbox-stall-tracker apps/worker/src/agents/agent-broker-platform-fault apps/worker/src/agents/instance-event-publisher packages/domain
   ```
3. Run the two Redis integration tests, then the full `pnpm test`.

**Production, read-only, after deploying the worker and the agent image:**

1. `XLEN market:topic:discovery_delta` grows and stays around 1,000 or below.
2. On the affected agent, after the first tick on the new image:
   - `XINFO GROUPS agent:outbound:<id>` shows `agent-runtime` lag at about 0;
   - `XLEN` stops growing;
   - the tick prompt still has a market context section.
3. An owner's test message is listed in the next tick's `userMessageIds`.
4. No `agent.inbox.stalled` alert appears for 24 hours.
5. After 7 days, compare wake counts per agent per day with the 0.4 baseline. Record the result. If wakes grew enough to matter for cost, tune the per-source wake cooldown. Do not bring context events back into the rate budget.

## 8. Rollback

Revert the release. Agent runtimes on the reverted image read market events from the inbox again. The topics are ignored and are trimmed by `MAXLEN`. No data is deleted at any step.

## 9. Not in scope

- Recovering user messages that are already stranded or trimmed (a separate operational decision).
- Renaming `agent:outbound`.
- Detection logic, wake policy and tick scheduling.

## 10. Done when

- Every step in section 7 passes, and the 7-day wake comparison is recorded.
- The bug regression test passes, and it fails when `dropTypes` is removed.
- Bug 001 is closed with the commit.

## 11. Results log

| Item | Date | Result |
|---|---|---|
| 0.1 Redis version | | |
| 0.2 ACL | | |
| 0.3 `applyRuntimeMessage` fields | | |
| 0.4 Wake baseline (7 days) | | |
| Deployed (worker and agent image) | | |
| 24 h with no stall alert | | |
| Wake comparison (7 days after) | | |
