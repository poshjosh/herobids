# Plan: Make Billing "Usage Filters" Work (Option A + C)

**Status:** Draft — awaiting greenlight
**Created:** 2026-12-23

---

## Problem

On the billing page, the "Usage Filters" section (Meter, Agent, Period, Session ID, From, To) appears not to work.

Root cause (code reading; not yet reproduced in a browser):

| Filter | Usage by Meter / Usage by Agent (all users) | Usage Events table (admin only) |
|---|---|---|
| Period | applied | applied |
| From / To | applied | applied |
| Meter | **ignored** | applied |
| Agent | **ignored** | applied |
| Session ID | **ignored** | applied |

- `BillingPage.tsx` builds `usageBreakdownQuery` from `periodId`, `from`, `to` only.
- `billing.usageBreakdown` (`api-client.ts`), `GET /billing/usage-breakdown` (`apps/api/src/routes/billing.ts`) and `getByMeterBreakdown` / `getByAgentBreakdown` (`packages/db/src/usage-billing-repository.ts`) have no `meterKey`, `agentId` or `sessionId` support.
- The only consumer of those three filters is the Usage Events table, which is wrapped in `isAdmin` (UAT BL-04). For non-admins, three of six filters change nothing visible.
- The Meter dropdown is built from the web `METER_LABELS` (7 keys). The API `BILLABLE_METER_KEYS` has 5. `assessment.request` and `browser.session_ms` return `400 billing.usage.invalid_meter_key` on `/billing/usage-events`.
- `usageEventsQuery` and `ledgerQuery` are `enabled: true` for every user although their tables render only for admins: wasted requests, and errors are silently swallowed.

## Goal

Every filter in "Usage Filters" visibly affects the breakdowns every user can see, with no filter option that leads to an error. Admin-only queries no longer run for non-admins.

## Scope

**In (A):** extend the usage-breakdown path (web client → API → repository) with `meterKey`, `agentId`, `sessionId`; align meter list; tests and docs.
**In (C):** gate `usageEventsQuery` and `ledgerQuery` on admin.
**Out:** admin-gating the API endpoints `/billing/usage-events` and `/billing/ledger-entries` (see Risks). `bySkill` (always `[]`). Any visual redesign of the filters.

## Key Decisions

| # | Decision | Rationale |
|---|---|---|
| 1 | Add the three filters to `/billing/usage-breakdown` rather than hiding them for non-admins. | Filters should work for the users who see them. |
| 2 | Reuse the validation in `/billing/usage-events` (meter key, agent ownership, session ownership) via a shared helper instead of copying it. | Avoids three drifting copies; keeps ownership checks identical. |
| 3 | **Open:** meter list. Either remove `assessment.request` and `browser.session_ms` from the dropdown, or add them to `BILLABLE_METER_KEYS` if they are billable. | Need product input; the dropdown and API must agree. Default: remove from dropdown. |
| 4 | Filtering "Usage by Meter" by Meter collapses it to one row; filtering "Usage by Agent" by Agent collapses it to one row. Accept this. | Expected behaviour of a filter. |
| 5 | C applies to both `usageEventsQuery` and `ledgerQuery`: `enabled: !!user?.isAdmin`. | Both render only for admins. |

## Implementation Plan

### Phase 1 — Repository (`packages/db/src/usage-billing-repository.ts`)

- Extend the `filters` type of `getByMeterBreakdown` and `getByAgentBreakdown` with `meterKey?`, `agentId?`, `sessionId?`.
- Add the matching `eq(billingUsageEvents.…)` conditions, as in `listUsageEvents`.
- Optional: extract the repeated period → date-range resolution (copied in three methods) into one private helper. Only if it stays small.

### Phase 2 — API (`apps/api/src/routes/billing.ts`)

- Add `meterKey`, `agentId`, `sessionId` to the `/billing/usage-breakdown` querystring.
- Validate: meter key against the known set, `agentId` owned by user (404 `billing.usage.agent_not_found`), `sessionId` owned by user (404 `billing.usage.session_not_found`). Use the same error codes as usage-events.
- Extract the shared validation from `/billing/usage-events` into a helper and use it in both routes.
- Pass the filters to both repository calls.

### Phase 3 — Web (`apps/web`)

- `lib/api-client.ts`: add the three fields to `UsageBreakdownFilters`; set the params in `billing.usageBreakdown`.
- `BillingPage.tsx`:
  - Pass `meterKey`, `agentId`, `sessionId` to `billing.usageBreakdown`.
  - Add them to the breakdown `queryKey` (currently only `periodId`, `from`, `to`).
  - C: set `enabled: !!user?.isAdmin` on `usageEventsQuery` and `ledgerQuery`.
- `BillingDetails.tsx`: make the Meter dropdown options match the decision on meter keys.
- Reset `usageEventOffset` behaviour stays unchanged.

### Phase 4 — Tests and docs

- `apps/api/src/routes/billing.test.ts`: breakdown with `meterKey`, `agentId`, `sessionId`; invalid meter key → 400; foreign agent / session → 404.
- Repository test (or integration test if that is where repo SQL is covered): filters narrow the aggregates.
- `BillingPage.render.test.tsx`: update seeded `usage-breakdown` query keys (they currently use `[…, undefined, undefined, undefined]`, which will gain three more entries); assert non-admin does not fire usage-events / ledger requests.
- Update UAT BL-04 (`docs/tech/user-acceptance-tests.md`): filters narrow both breakdowns.
- Add a `CHANGELOG.md` entry.

## Verification

- Targeted vitest runs for `apps/api` billing routes, the repo test and the web `BillingPage` tests; then the repo's standard lint, typecheck and build.
- Browser check as a non-admin and as an admin: pick an agent → "Usage by Meter" and "Usage by Agent" change; pick a meter → both change; pick a session → both change; combine with Period and dates; clear → full data returns.
- Network tab as a non-admin: no `usage-events` or `ledger-entries` requests.
- Confirm every Meter dropdown option returns 200.

## Risks and Catches

- **C is not a security control.** `/billing/usage-events` and `/billing/ledger-entries` remain reachable by any authenticated user through the API. Restricting them is a separate backend change (recommend a follow-up).
- **Admin flag timing.** `user?.isAdmin` is undefined until the session loads, so admin queries start disabled and enable once it resolves (brief delay, no bug).
- **Disabled-query state.** Disabled queries may report pending in some TanStack Query versions; harmless because their tables render only for admins. If non-admins ever get those tables, remove the guard.
- **Query-key change** invalidates cached breakdown data and the render-test seeds (handled in Phase 4).
- Ownership checks on the breakdown route are the data-protection part of A; do not drop them for brevity.

## Effort

A: roughly half a day to a day. C: minutes on top.

## Open Questions

1. Are `assessment.request` and `browser.session_ms` billable? (Drives decision 3.)
2. Should the admin-gating of the two API endpoints be a follow-up task?
