# Agent trading bot details (plan)

Date: 2026-11-23
Status: Draft, ready for review

## Goal

Let a user see the bots their agent created, and what each bot is doing, from the agent's Trading capability. The audience is novice users, so the page leads with plain-language status and money outcomes, and puts technical detail below.

- **Trading tab**
  - A **Bots** section listing every bot this agent created. Each row links to the bot's detail page.
  - A **Child agents** section with one row per child agent that owns bots, for example "2 bots by my-first-child". Each row links to that child's Trading tab.
- **Bot detail page**, at `/agents/:agentId/capabilities/trading/bots/:botId`. Breadcrumb: Agent → Capabilities → Trading → Bot.

## Decisions

- **Agent-scoped.** Users cannot create bots directly today, so there is no user-level bot list.
- **Read-only.** No stop, start, or delete on this milestone.
- **No new endpoints.** The Trading presentation feeds are extended. The bot detail page reads from existing `/bots/:id/*` and `/bots/:botId/positions` routes.
- **Show all of the agent's bots, with the venue shown as a column.** Filtering by the selected venue would hide bots a novice expects to see. The venue is a column, not a filter.
- **Server-computed meaning.** The web renders server-provided strings and does not compute status or emphasis.

## Current state (verified)

- The trading presentation is `GET /agents/:agentId/capabilities/:family/presentation` in [trading.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/capabilities/trading.ts) (about line 423). It returns `feeds: [tradesFeed, decisionsFeed, fillsFeed]` (about line 851).
- The wire contract is in [presentation.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/capabilities/presentation.ts). `CapabilityFeedItem` has no link field.
- Bot ownership by agent is `creatorType === 'agent' && creatorId === agentId`. This is the rule in the delete cascade in [agents.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/agents.ts) (about line 784) and in [analytics.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/analytics.ts).
- Child agents are linked by `parentAgentId` (see [agent-create-policy.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/agents/agent-create-policy.ts)).
- The owner-scoped boundary read `list_owner_bots` returns `id`, `status`, `symbol`, `strategyPreset`, `createdAt`, `startedAt`, `venueAccountId`, `creatorType`, and `creatorId`. `strategyPreset` is a lossy label.
- Existing bot read routes, all user-scoped: `GET /bots/:id` (get_owner_bot_status), `GET /bots/:id/costs`, `GET /bots/:id/sessions`, `GET /bots/:id/events`, `GET /bots/:id/journal`, `GET /bots/:id/journal/summary`, and `GET /bots/:botId/positions` (all positions, open and closed). These are in [bots.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/bots.ts) and [views.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/views.ts).
- The old `/bots` and `/bots/:id` pages were removed on 2026-10-02. The web has no bot UI today.

## Plan

### 1. Contract: optional link on feed items

Status: DONE

Outstanding Issues (step 1):
- MEDIUM: `href` is an unvalidated string. Before step 4 renders links, add an app-relative check (single leading `/`, no `//`, no scheme) and fall back to a non-link row when it fails. Add unit tests for `javascript:`, `//host`, `https://`, and a valid `/agents/...` path.
- LOW: Reword the `href` doc comment once the guard exists so it describes a real constraint.
- LOW: The type is duplicated in the API and web files with no drift check. Acceptable for now.

- [presentation.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/capabilities/presentation.ts): add optional `href?: string` to `CapabilityFeedItem`. The server builds an app-relative path. The web follows it and does not build it.
- Mirror the type in the web's presentation types.
- Additive and optional, so existing feeds are unaffected.

### 2. Backend: Bots feed

Status: DONE

Outstanding Issues (step 2):
- MEDIUM: Rows from `list_owner_bots` are cast, not validated. Add a narrowing function (missing or non-string `id`, `status`, `createdAt` should be rejected). Decide whether one bad row drops the whole feed or only that row.
- MEDIUM: Add `emptyMessage?: string` to the web `CapabilityFeed` mirror in `apps/web/src/lib/api-client.ts`. Required before step 4.
- MEDIUM: The venue label is cast without a `typeof` check. Use a string check for `label` and `venue`.
- MEDIUM (plan step 6): i18n keys for bots feed labels and status values are not in the catalog yet.
- MEDIUM: Every presentation poll makes a `list_owner_bots` call plus venue lookups. Caching decision not yet recorded.
- MEDIUM: `list_owner_bots` returns all owner bots; the agent filter runs in memory. Check whether Traderton can filter at source.
- LOW: Use `Object.hasOwn` (or a Map) for the status emphasis lookup to avoid prototype keys.
- LOW: Test gaps: failed `get_venue_account` for one venue, a row missing `id`/`createdAt`, and log assertions for the warn path.
- LOW: Redundant `title`/`detail`/`cells.bot` values. Decide which the web renders in step 4.
- LOW: `userReadBoundary` is built outside the `try`. Harmless today.
- LOW: Status `valueKey` is built from raw status text. Validate before use.

- [trading.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/capabilities/trading.ts): add `botsFeed` (key `bots`), built from `list_owner_bots` with the `loadAgentEvidence` helper and the owner boundary (`userBoundary(userId)`, as in [dashboard.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/dashboard.ts)).
- Filter: `creatorType === 'agent' && creatorId === agentId`. Do not filter by venue.
- Columns, in order: Bot (symbol, with strategy in plain words), Status (badge), Venue (label), Started (timestamp).
- Item `href`: `/agents/{agentId}/capabilities/trading/bots/{botId}`.
- If `list_owner_bots` fails, omit this feed and keep the others. Log the failure.

### 3. Backend: Child agents feed

Status: DONE

Outstanding Issues (step 3):
- LOW: The test evaluator throws no error on unsupported predicates (`or`, `inArray`). Add a clear error if the query is rewritten.
- LOW: Assert the `log.warn` call on the child-lookup failure path.
- LOW: The child section disappears silently on lookup failure. Acceptable for v1.
- LOW: The child query runs serially after the bot read. Could join `Promise.all`.
- LOW: `occurredAt` is set from the child's `createdAt`, not a bot-activity time.
- LOW: Title and `cells.child` repeat the child name.
- Carry-over from step 2 still open: row validation, web `emptyMessage` mirror, i18n keys, caching decision.

- Same endpoint. Add `childBotsFeed` (key `childBots`).
- Find direct children with `parentAgentId === agentId`. Count each child's bots from the same `list_owner_bots` result, where `creatorType === 'agent'` and `creatorId` is that child's id.
- One item per child that owns at least one bot. Title: "N bots by {child name}". Item `href`: that child's Trading tab, `/agents/{childId}/capabilities/trading`.
- Children with zero bots are omitted.
- Direct children only. Grandchildren are out of scope for this milestone.
- Dependencies: step 2 (same boundary read, so the feeds share one call).

### 4. Web: feed rendering

Status: DONE

Outstanding Issues (step 4):
- MEDIUM: A linked cell with an empty or `—` value gives the link no accessible name. Add `aria-label` from the item title.
- MEDIUM: The empty-message fallback does not handle `emptyMessage: ''`. Use `trim() ||` to fall back to the default line.
- Decision (user, final review): the link wraps the first cell, not the whole row. This is approved as the design. Keep it.
- MEDIUM: Test gaps: list layout links, one-link-per-row, timestamp and `—` cell branches, and the empty-string fallback.
- LOW: `CapabilityPresentation.test.tsx` `renderFeeds` has no router, so a future linked fixture would crash. Add a note or shared helper.
- LOW: `capability-href.test.ts` lacks cases for query and hash, and for `\n`, `\r`, `\0`.
- LOW: The `toContain('<a href=...')` assertion depends on attribute order.
- LOW: Check link styling and focus ring visually on the Trading tab.
- LOW: Hoist `linkTarget(item)` out of the per-cell loop.

- [TradingCapabilityPresentation.tsx](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/web/src/features/agents/TradingCapabilityPresentation.tsx) renders the feeds through the existing feed component. When an item has `href`, render the row as a link. Rendering is unchanged when `href` is absent.
- The Bots and Child agents feeds appear above Trades, because a novice's first question is "what is my agent running?" Order is decided by the server, so the web only renders the array order it receives.
- Empty state: when the agent has no bots, show one plain line ("This agent has not created any bots yet.") instead of an empty table. The server sends it as an attribute or a feed-level label.

### 5. Web: bot detail page

Status: DONE

- Route: add `/agents/:agentId/capabilities/trading/bots/:botId` in [router.tsx](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/web/src/app/router.tsx). Confirm it does not clash with `/agents/:agentId/capabilities/:family`.
- Component: new `TradingBotDetailPage.tsx` in `features/agents/`, rendered inside the capability layout.
- Client calls: existing functions in [api-client.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/web/src/lib/api-client.ts) (`bots.get`, `bots.positions`, `bots.journal`, `bots.journalSummary`, `bots.costs`). Check each exists before using it.
- Layout, top to bottom:
  1. **Header:** bot name or symbol, status in plain words ("Running", "Stopped"), and "running since" time.
  2. **Summary cards:** profit or loss, fees paid, number of trades, and what the bot is holding now. Use the server's money values as-is.
  3. **Holdings:** open positions only.
  4. **Recent activity:** the journal as short sentences ("Bought 0.1 BTC at 64,000"), newest first.
  5. **Trades:** all closed positions, with the same columns as the Trades feed.
  6. **Advanced (collapsed by default):** raw config, session list, and cost breakdown.
- Breadcrumb: Agent → Capabilities → Trading → Bot.
- Not found: if the bot is missing or not owned, show a plain "We could not find this bot" state.
- Refresh: poll on the same condition as the Trading tab (every 30s while the agent is active), so the status stays current.
- Dependencies: steps 2 and 4 (the links that lead here).

Outstanding Issues (step 5):
- **Profit or loss is not computed yet.** The web no longer sums realized P&L. The summary card and the Trades table P&L column show "—". Per-currency realized P&L needs a server-computed field, but positions carry no quote currency (`PositionRow` in `exports-traderton.ts`), and deriving it from `symbol` would be a guess. Follow-up: have the Traderton boundary or the journal summary return `realizedPnlByCurrency` as decimal strings, then render it as-is.
- **Fees are not summed on the client.** The fees card lists the server's `feesByCurrency` as-is. `bots.costs` was removed: it returned the same `feesByCurrency` as the journal summary, and nothing used it. The Advanced "Cost breakdown" block is gone for that reason.
- **Page is not nested under the capability layout.** It is a sibling route under `RootLayout`, next to `/agents/:agentId/capabilities/:family`. The reason is that the repo has no nested `Outlet` layout for capabilities, and adding one would restructure routes. Revisit if a capability layout with an `Outlet` is added.
- **Advanced config is not raw JSON.** Bot create accepts an unvalidated `config` record, so the page shows only `symbol`, `venue`, and `venueType` when they are scalars.
- **Run sessions list is a guess at the item shape.** `GET /bots/:id/sessions` exists and is wired through `bots.sessions`, but no contract documents the session item fields. The page reads only `startedAt` and `stoppedAt` when they are strings, and shows a dash otherwise. Confirm the shape against the Traderton boundary.
- **Journal payload keys.** The web reads `symbol`, `side`, `quantity`, `price`, which match the `order.filled` publisher in `apps/worker/src/user-event-publisher.ts`. The Traderton journal row payload lives outside this repo, so this is not fully confirmed.
- **Arabic and Hindi copy is English.** The `agents.tradingBot.*` keys in `ar.ts` and `hi.ts` use the English text because no translator was available. Step 6 owns the final copy.
- **Typed `Agent` fixture not added.** The DOM test still uses `as unknown as Agent` for `makeAgent`, because `Agent` has about 60 required fields and a full fixture is not simple.
- **creatorType/creatorId test.** Covered by a pass-through case in `bots.test.ts` (`GET /bots/:id passes creatorType and creatorId through`).
- LOW: `ACTIVE_AGENT_STATUSES` is duplicated in four web files: `TradingBotDetailPage.tsx`, `AgentDetailPage.tsx`, `AgentConversation.tsx` (as `RUNNING_STATUSES`), and `AgentCapabilityPage.tsx` (inline). Move it to one shared constant. Not fixed in this pass.
- LOW: The breadcrumb "Capabilities" is plain text, not a link. Not fixed in this pass.
- LOW: The run sessions list uses array index keys. Use a stable session id once the item shape is confirmed. Not fixed in this pass.
- LOW: The holding rule assumes the server never returns a flat zero-size position. Open positions are counted by `closedAt === null` only, so a zero-size open row would still count as holding. Not fixed in this pass.
- LOW: Page-level DOM coverage is thin. Holdings, trades, journal sentences, and the non-404 error state have no page test. The api-client URL tests for `bots.journal` and `bots.sessions` are also missing. Not fixed in this pass.
- MEDIUM: `agentQuery` has no `refetchInterval`, so a stop or start while the page is open does not start or stop polling until another refetch. Add a slow refetch (for example 60s) or document it.
- MEDIUM: No test covers the 30s polling gate, the sessions error state, or the owned-bot path that calls `sessions`. Add one case each.
- MEDIUM (open question): The journal is sorted newest first on the client after a `limit: 20` server read. Confirm the boundary orders before limiting. If it does not, change the server query.
- LOW: A not-owned bot keeps polling while the agent is active. Gate `botQuery.refetchInterval` on `botOwned`.
- LOW: The sessions list keys by index. Use a stable id once the item shape is confirmed.
- LOW: The summary test uses `nextElementSibling`. A test id on the value would be sturdier.

### 6. Copy

Status: DONE

- Add labels using the existing `capability.trading.*` key pattern. Update the text inventory in `docs/features/2026/10/02/002-frontend-trading-text-inventory.md` if it is kept current.
- Keep all user-facing words plain. Avoid terms like "reconciliation", "ledger", or "frontier".

Outstanding Issues (step 6):
- MEDIUM: ar/hi copy for the bots and child agents feeds, the empty message, and the `agents.tradingBot.*` detail page was drafted in this pass without a native reviewer. Get a native review before release.
- LOW: The child feed item `title` ("N bots by {name}") is English and not localized. The table layout does not render it, so users do not see it. Localize it if a list layout is ever used for this feed.
- LOW: The bot cell shows the raw strategy preset as English words (for example "Momentum breakout"). The web cannot translate arbitrary Traderton presets. Map known presets to keys when the preset list is fixed.
- LOW: Status values for statuses outside running, starting, stopping, stopped, and crashed fall back to English words. Add a key when a new status appears.
- LOW: The approval labels in `TradingCapabilityPresentation.tsx` ("Target size", "Order type", "Dismiss", and others) are inline English and predate this step. Move them to keys in a separate pass.
- Text inventory `docs/features/2026/10/02/002-frontend-trading-text-inventory.md` is a dated snapshot with no `capability.trading` coverage, so it is stale. It was not updated.
- MEDIUM: No test covers the localized `emptyMessageKey` branch, the missing-key fallback, or a bot with no strategy preset. Cover these in step 7.
- MEDIUM: The i18n regression test asserts only English. Add an ar and hi parity check for `SERVER_EMITTED_TRADING_KEYS`.
- LOW: `CapabilityPresentation.tsx` renders a blank message if `emptyMessageKey` is unknown and `emptyMessage` is absent. Nest `capability.feed.empty` as the inner fallback.
- LOW: "Venue" is trader jargon. Consider "Exchange" or "Platform" for plain language.
- LOW: Arabic and Hindi wording needs a native pass: "الروبوتات" over "البوتات"; "مركز طويل/قصير" may read clearer than "شراء/بيع"; "एक्सचेंज" or "प्लेटफ़ॉर्म" over the transliteration "वेन्यू".
- LOW: The removed "Custom strategy" fallback means a bot with no preset shows no strategy text, so the user cannot tell it was unset. Accepted trade-off.

### 7. Tests

Status: DONE

Write each case once, in existing test files.

- API, [trading-presentation.test.ts](/Users/chinomso.ikwuagwu/dev_ai/herobids/apps/api/src/routes/capabilities/trading-presentation.test.ts):
  - Bots feed includes only this agent's bots, and includes bots on any venue.
  - Child agents feed counts only direct children's bots, and omits children with zero bots.
  - Item `href` values are correct for both feeds.
  - If `list_owner_bots` fails, both feeds are omitted and the other feeds still return.
- Web:
  - Feed rows render as links when `href` is set.
  - The detail page renders the not-found state.
  - Advanced section is collapsed by default.
- Visual check: one browser pass on the Trading tab, a child agent link, and the detail page, using a novice-style walkthrough.

Step 7 implementation note:
- API `trading-presentation.test.ts`: the empty bots feed also asserts `emptyMessageKey` (extended existing case); the with-bots case asserts `emptyMessageKey` is absent (extended existing case); new case: a null `strategyPreset` gives a symbol-only bot cell with no detail.
- Web `CapabilityPresentation.test.tsx`: new case: an unknown `emptyMessageKey` with no `emptyMessage` falls back to the localized `capability.feed.empty`.
- Web `i18n-regressions.test.ts`: new case: every `SERVER_EMITTED_TRADING_KEYS` entry exists and is non-empty in ar and hi.
- Web `TradingBotDetailPage.dom.test.tsx`: new cases: owned bot reads sessions with `limit: 10`; sessions read failure shows the section error in Advanced; bot polls every 30s only while the agent is active (`it.each`, active and stopped).

Outstanding Issues (step 7):
- MEDIUM: `CapabilityPresentation.test.tsx` covers only the unknown-key fallback. Add cases for a known `emptyMessageKey` winning over `emptyMessage`, and for an unknown key keeping the English `emptyMessage`.
- MEDIUM: The owned-bot sessions test name claims an ownership gate that it does not check. Rename it to a request-contract name, or remove it.
- MEDIUM: `afterEach` in `TradingBotDetailPage.dom.test.tsx` uses `clearAllMocks`, so mock implementations leak between tests. Switch to `resetAllMocks`.
- LOW: The polling test covers only `bots.get` and the `active` status. Also assert the other reads, the `starting`, `paused` and `unhealthy` statuses, and comment `shouldAdvanceTime: true`.
- LOW: The sessions error test hard-codes English. Use `messages['agents.tradingBot.section.error']`.
- LOW: The i18n ar/hi case duplicates the en loop. Fold into one `it.each` over locales.
- LOW: API tests `omits the bots feed when list_owner_bots fails` and `... rejects` cover the same path. Merge in a follow-up.
- LOW: `CapabilityPresentation.tsx` uses `??`, so an empty-string `emptyMessage` still renders blank. Use `||` if hardening.
- LOW: The step 7 note does not map each plan bullet to an existing test. Map them in a follow-up.
- Visual browser pass for the Trading tab, child agent link and detail page is still required (see step 8 or the final visual check).

### 8. Docs

Status: DONE

- [CHANGELOG.md](/Users/chinomso.ikwuagwu/dev_ai/herobids/CHANGELOG.md): add an entry.
- [user-acceptance-tests.md](/Users/chinomso.ikwuagwu/dev_ai/herobids/docs/tech/user-acceptance-tests.md): the Bots and Bot Detail sections are marked retired. Add cases for the new surface.
- Keep this plan as `001-plan.md`. Add a short implementation note when done.

## Order

1 → 2 → 3 → 4 → 5 → 6 → 7 → 8. Steps 2 and 3 share one boundary read and should be built together.

## Risks

- **Traderton availability.** If the boundary is down, the bot and child feeds are omitted and the agent page still loads. The detail page shows an unavailable message.
- **Polling cost.** The Trading tab polls every 30s. Adding `list_owner_bots` adds one boundary read per poll. The detail page adds up to five reads per poll. Confirm this is acceptable, or cache briefly server-side.
- **Ownership on the detail page.** Without a new endpoint, the agent check on the bot detail is not enforced on the server. The existing routes only enforce that the bot belongs to the signed-in user. The page can check `creatorId` client-side, but a user who edits the URL to another bot of their own would still see it. Confirm this is acceptable, because the bot belongs to the same user either way.
- **Lossy strategy label.** `strategyPreset` from the list is a label. The detail page should use the raw status from `bots.get`.
- **Created-bot lag.** Traderton's `POST /bots` returns 202 with no id, so a bot may take a moment to appear. The worker's `create_bot` success message says the user "will see it in the bot list". That is misleading and out of scope; track it separately.
- **Money and time values.** Whether profit, fees, and trade count are available in the existing responses still needs checking against the payloads in step 5.

## Open items to check during implementation

- Whether `GET /bots/:id` returns `creatorType` and `creatorId`. If not, the detail page relies on the list's values passed through the link.
- Whether there is a profit or loss total per bot. If not, the summary card uses the sum of closed positions.

## Implementation note

Step 8 (docs) is done. Changes:
- [CHANGELOG.md](/Users/chinomso.ikwuagwu/dev_ai/herobids/CHANGELOG.md): an "Added" entry under [Unreleased] covers the Trading tab bots and child agents sections, the read-only bot detail page, and the en/ar/hi copy (ar/hi pending native review).
- [user-acceptance-tests.md](/Users/chinomso.ikwuagwu/dev_ai/herobids/docs/tech/user-acceptance-tests.md): new section 6.0c with cases AG-B01 to AG-B08. Sections 4 and 5 stay retired.
- This plan: step 8 is DONE.

Commits for steps 1 to 7: `a227fb98` (optional href on feed items), `09ac2545` (Bots feed), `832599db` (Child agents feed), `664f677e` (feed link rendering and empty state), `824cebc9` (bot detail page), `3b20fec5` (localized copy), `d11007cd` (tests).

Open items are not repeated here. They are in the Outstanding Issues block of each step (1 to 7). The browser pass is not run (user decision). Follow-up: run the visual pass later.

### Final review decisions (user)

- **Profit or loss is out of scope for this release.** The summary card and Trades P&L column stay "—". Requirement removed from this feature. A per-currency server field is a follow-up (see step 5 Risks).
- **Row link:** the link wraps the first cell only. Approved.
- **Client-side labels:** the web may map known enum codes (status, side) and build the journal and fee sentences from raw payload fields. Server-computed strings remain the rule for everything else. This amends the "server-computed meaning" constraint.
- **Visual browser pass:** skipped for this run.
