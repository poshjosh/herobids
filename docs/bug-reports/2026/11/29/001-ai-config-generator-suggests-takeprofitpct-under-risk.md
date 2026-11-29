# Bug Report: AI config generator suggests `takeProfitPct` under `risk`, which Traderton rejects

- **Status:** FIXED (2026-11-29). Prompt corrected; not yet checked against live LLM output.
- **Severity:** Medium. Generated configs fail at bot creation in Traderton, and the user has to hand-edit them. A workaround exists.
- **Date:** 2026-11-29
- **Summary:** The `/ai/generate-config` system prompt told the model to put `takeProfitPct` under `risk`. Traderton's `BotRiskSchema` is strict and has no take-profit key there, so the generated config is rejected when the bot is created.
- **Companion:** `traderton/docs/bug-reports/2026/11/29/001-create-bot-advertised-risk-keys-rejected-by-boundary.md` (the same drift, on the Traderton side).

## Root Cause
- `apps/api/src/routes/ai.ts` (system prompt, `POST /ai/generate-config`) listed `risk: { maxPositionSizePct, stopLossPct, takeProfitPct }`.
- In Traderton, take-profit is a strategy parameter: `strategy.params.takeProfitPct` (`packages/domain/src/config/schema.ts` ~L541). `BotRiskSchema` (~L739-750) is `.strict()` and has no take-profit key.
- The route does not validate risk keys against the Traderton schema. It only checks that the `strategy`, `risk` and `execution` sections exist, so the wrong key passes through unchanged.

## Fix
- `apps/api/src/routes/ai.ts`: `takeProfitPct` is removed from the `risk` line and listed under `strategy.params`. The `risk` line now lists only keys that `BotRiskSchema` accepts (`maxPositionSizePct`, `stopLossPct`, `dailyMaxLossPct`).

## Files Changed
- `apps/api/src/routes/ai.ts`

## Verification
- `apps/api`: `npx vitest run src/routes/ai.test.ts`: 46/46 pass.
- `apps/api`: `npx tsc --noEmit` exit 0. Repo root `pnpm lint` (`tsc --noEmit`) exit 0.
- Not verified against live LLM output.

## Follow-ups
- The route still does not validate generated risk keys. Validating against the Traderton `BotRiskSchema` (or a shared schema) would catch future drift.
- `apps/api/src/routes/ai.test.ts` fixtures (~L14, ~L1058) still return `takeProfitPct` under `risk`. They are mocked LLM output, and the route does not check it, so I left them unchanged.
