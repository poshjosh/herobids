I'll check the relevant code so the plan references the real components, flags and tests. 

Search for `tradingInputsLocked|tradingLocked|hasPendingConfigChanges|pendingChanges`

 

Search for `tradingLockedWhilePaused|pendingChanges|agents\.update\.paused|updateBlocked|...`

# Plan: Simplify paused-agent messaging

## Goal

Reduce the paused-agent copy to two signals:

- **Status row:** a short "Edits pending" label when there are queued changes.
- **Trading section:** a short lock notice, with the trading controls disabled.

The update button keeps its existing tooltip and doesn't show inline copy.

## Current state

| Location | Current behaviour |
|---|---|
| `AgentDetailPage.tsx` (~line 385) | Shows the long `agents.detail.pendingChanges` text next to the status badge when `hasPendingConfigChanges` is true. |
| `AgentQuickActions.tsx` (~line 131) | Uses `agents.update.paused` as the tooltip on the disabled update action. This is already hidden. |
| `EditAgentModal.tsx` (~lines 576–580) | Shows `agents.edit.tradingLockedWhilePaused` at the top of the modal. |
| EditAgentModal.tsx (~line 76, 737, 899, 942) | `tradingInputsLocked = status === 'paused'` already disables some trading inputs through a `fieldset`. |
| `agent-payloads.ts` (~lines 318–388) | Strips trading fields from the update payload when locked. This is the backend-facing safety net and stays as is. |

## Changes

### 1. Status row (AgentDetailPage.tsx)

- Replace the long copy with a short label: **"Edits pending"**.
- Keep the existing condition: `agent.status === 'paused' && agent.hasPendingConfigChanges`.
- Rename the i18n key from `agents.detail.pendingChanges` to something like `agents.detail.editsPending`, so the old long text is removed rather than left behind.
- No info icon or popover, since the short label is the only copy.

### 2. Update action (AgentQuickActions.tsx and the update notice)

- Keep the disabled update button and its existing tooltip (`agents.update.paused`).
- **Verify:** check whether `AgentUpdateNotice` (rendered on the detail page, ~line 381) also shows the paused message inline. If it does, hide the paused case there so the message appears only in the tooltip.

### 3. Trading settings lock (EditAgentModal.tsx and AgentFormBody.tsx)

- Remove the top-of-modal notice at ~line 577.
- Add a single short notice in the trading section header: **"Stop the agent to change trading settings."** Link it to the disabled controls with `aria-describedby`.
- Disable these controls while `tradingInputsLocked` is true:
  - Capital
  - Risk limits (`TradingGuardrailsFields`)
  - Execution mode (~line 899)
  - Trading capability
- Keep the existing `fieldset` pattern and the `agent-payloads.ts` stripping. The UI and the payload logic will share the same `tradingInputsLocked` flag.
- **Open point:** the connections picker (~line 550) is also locked in the payload. Decide whether it goes in the disabled group. I'd include it, because the payload drops it anyway.

### 4. Locale files (en.ts, ar.ts, hi.ts)

- Add the new keys: `agents.detail.editsPending` and the short trading-lock message.
- Remove the old keys (`agents.detail.pendingChanges`, and `agents.edit.tradingLockedWhilePaused` if it's no longer used).
- Arabic and Hindi strings need a native-speaker review before release.

## Tests

| File | Change |
|---|---|
| `AgentDetailPage.test.tsx` | Assert "Edits pending" shows only when paused with pending changes. Assert the long copy is gone. |
| `agent-update.test.ts` (line 139) | The test checks the `agents.update.paused` text. Keep it if the tooltip stays. |
| `EditAgentModal.tickInterval.dom.test.tsx` (lines 304, 338) | Update to the new trading-lock text. Add a check that the trading controls are disabled when paused. |
| i18n regression tests | Confirm the new keys exist in all three locales and the removed keys are gone. |

No backend changes are needed. `hasPendingConfigChanges` already exists in `agents.ts`.

## Validation

Run the web app's test, lint and typecheck scripts from `apps/web/package.json`, plus the i18n tests. Then check the paused agent in the browser to confirm the status row and trading section look right.

## Questions & Answers

1. Should connections be disabled along with the other trading controls? NO.

2. Is "Stop the agent to change trading settings." the right wording for the trading notice? YES.

3. Should I remove the old keys from `ar` and `hi` now, or leave them until the translations are reviewed? REMOVE THEM.

