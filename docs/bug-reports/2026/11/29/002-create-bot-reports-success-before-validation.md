# Bug Report: `create_bot` reports success before the trading boundary validates the bot, so rejections never reach the agent

- **Status:** OPEN (2026-11-29). `create_bot` and `start_bot` now wait for the boundary's result (Option A). `stop_bot` and `adjust_bot_config` keep the async path with the Option B status. Stays OPEN until tested live.
- **Severity:** High. Core coordinator action fails silently. The agent is told the bot was submitted, so it keeps retrying `create_bot` and polling `list_bots`. In the 2026-11-29 incident the coordinator made 15 `create_bot` calls and 83 `list_bots` calls in one tick.
- **Date:** 2026-11-29
- **Environment:** local docker compose stack. Agent `crypto-trading-bot-coord` (`4530be90-88a7-47ab-88fa-79b402e8e2f1`).
- **Summary:** `create_bot` returns `success: true` as soon as the `MANAGE_BOT` message is queued. The boundary's rejection happens later in the broker and is only logged. The agent never sees it.
- **Companion:** `traderton/docs/bug-reports/2026/11/29/001-create-bot-advertised-risk-keys-rejected-by-boundary.md` (the schema drift that caused the rejections in this incident).

## Root Cause
1. **The tool returns success at publish time.**
   - `apps/worker/src/tools/bots.ts` (`create_bot`, ~L78-87): publishes `MANAGE_BOT` (`action: 'create_and_start'`) and returns `{ success: true, data: { ok: true, note: 'bot creation submitted — you will see it in the bot list on the next tick' } }`.
2. **The real call happens asynchronously in the broker.**
   - `apps/worker/src/agents/agent-message-broker.ts`: `handleManageBot` (~L929) calls `invokeBotLifecycle('create_bot', ...)` (~L1047). `invokeBotLifecycle` (~L895-917) throws `Bot ${toolName} rejected by trading boundary: ...` when the boundary rejects.
3. **The error goes nowhere the agent can read.**
   - The throw reaches the outer catch (~L466-468), which logs `Message processing failed` and stops. No failure result is sent back to the agent's inbox.
4. **Same pattern for the other bot actions.** `start_bot`, `stop_bot` and `adjust_bot_config` in `tools/bots.ts` (~L164-274) return `ok: true` with a "submitted" note after publishing. Their boundary rejections have the same fate.

## Why it was not caught
- The success note is accurate for the publish step, so every check of the tool's return value passes.
- The only failure signal is in the worker log. Nothing in the agent loop reads it.
- The agent recovers only by polling `list_bots`, which shows nothing for the failed bot. Repeated attempts look like progress.

## Fix
- **Option A, for `create_bot` and `start_bot`.** The tool publishes `MANAGE_BOT` with a `requestMessageId`, then blocks on `blpop` for `agent:bot:reply:<requestMessageId>` (40s; the boundary deadline is 30s). The broker pushes the reply when the boundary has accepted or rejected the action:
  - Accepted: `success: true` with `botId` when the boundary returns one. The note says the bot was created and its start queued, and to confirm it with `list_bots`.
  - Rejected or failed: `success: false` with `bot.<code>` and the boundary message.
  - No reply within 40s: `bot_reply_timeout`, marked as outcome unknown. The agent must not retry blindly. The `messageId` idempotency key protects the boundary against a duplicate of the same message.
  - Rejections before the boundary call (`invalid_payload`, `missing_session_id`, `stale_session`, capability denial) also reply, so the tool does not wait for the timeout.
- **Limit:** "accepted" means the boundary created the bot and queued its start. It does not confirm the bot is running. Traderton's `createAndStart` and `startBot` enqueue the actor start and return without waiting for it.
- **Option B, for `stop_bot` and `adjust_bot_config`.** Still async. A boundary rejection reaches the agent as a `bot_<action>_failed` platform status on the next tick.
- Code: `apps/worker/src/tools/bots.ts` (`submitManageBot`), `apps/worker/src/agents/agent-message-broker.ts` (`replyManageBot`, `pushDenialReply`), `apps/worker/src/agents/instance-event-publisher.ts` (`publishManageBotReply`), `packages/domain/src/agent-protocol.ts` (`requestMessageId`).
- Why the create path was async: no documented reason was found. The 06/08 tool-improvement note lists `create_bot` as "Brokered … unchanged from today". The sync change is a deliberate choice to report the boundary's result to the agent.

## Files Involved
- `apps/worker/src/tools/bots.ts` (`create_bot` ~L78-87; `start_bot`/`stop_bot`/`adjust_bot_config` ~L164-274)
- `apps/worker/src/agents/agent-message-broker.ts` (`invokeBotLifecycle` ~L895-917, `handleManageBot` ~L929-1100, outer catch ~L466-468)

## Verification
- Reproduced from logs only (boundary and worker logs for the same incident). Not reproduced in a test.
- Option B: `apps/worker/src/agents/agent-message-broker.ts` (`notifyManageBotFailed`, MANAGE_BOT dispatch) emits `instance.status` with `reason: bot_<action>_failed: <message>` on any manage_bot failure, then rethrows.
- `pnpm lint` (herobids root, `tsc --noEmit`) passes. `apps/worker` `src/agents` tests: 895 passed, 6 skipped.
- Not yet tested live. The agent-side path is confirmed in code only: `runtime-composition.ts` pushes `instance.status` into `recentEvents` as `Platform status: <reason>`.

## Follow-ups
- Check whether the coordinator prompt should tell the agent to treat `create_bot` success as "submitted, not confirmed" until `list_bots` shows the bot. This is a workaround only.
