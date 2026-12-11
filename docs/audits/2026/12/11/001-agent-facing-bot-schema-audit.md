# Audit: agent-facing bot schemas vs. runtime contract

**Date:** 2026-12-11
**Scope:** What the agent is told to send for `create_bot` and `adjust_bot_config`, compared with what Traderton actually validates.
**Status:** Audit only. No code changed for this document.

## Summary

The advertised contract in `get_schema` and the Zod parameters the LLM actually sees have drifted apart. Both have gaps against the runtime contract. The agent is not reliably told what is required, and the symbol format is undocumented or contradictory.

Differences are large enough that this is a document, not a patch list.

## Sources compared

| # | Source | Role |
|---|--------|------|
| A | `herobids/apps/worker/src/tools/bots.ts` (`CreateBotParamsSchema`, `BotConfigInputSchema`, `StrategyInputSchema`, `AdjustBotConfigParamsSchema`) | Zod parameters. The JSON schema the LLM receives as the tool signature. |
| B | `herobids/packages/domain/src/tool-schemas.ts` (~L154–300) | `get_schema` registry the agent can read on demand. |
| C | `traderton/packages/domain/src/config/schema.ts` | Runtime contract. `MechanicalParamsSchema` (strict), `BotRiskSchema` (strict), `ExecutionDefaultsSchema`, `SentimentConfigSchema`, `IndicatorConfigSchema`. |
| D | `traderton/packages/strategy/src/dca-strategy.ts` (`DcaParamsSchema`) | Runtime contract for DCA. |
| E | `herobids/apps/worker/src/tools/find-instrument.ts` | Symbol guidance the agent gets from the instrument lookup. |
| F | `herobids/apps/worker/src/runtime-composition.ts` (~L984–988) | Venue hints shown to the agent. |
| G | `herobids/apps/api/src/routes/strategy-schemas.ts` | Shared `MECHANICAL_PARAMS_SCHEMA` and `MECHANICAL_PRESET`. |

## Findings

### 1. Symbol format is contradictory and undocumented (large)

- A: `symbol: z.string().describe('Trading symbol, e.g. "HYPE-USDT"')`. The example uses a dash and `USDT`. Nothing else in the platform uses that form.
- E: perps use the base ticker (`"ZEC"`), swaps use the pair (`"SOL/USDC"`).
- F: trade instruments use pair symbols (`"ETH/USDC"`).
- C: Traderton's bot symbol is the unified form (`ETH/USDC:USDC` in the live market list).
- Evidence from the agent run (agent `3f1e3560-…`): it passed `ETH`. `fetchTicker` failed with `hyperliquid does not have market symbol ETH`.

No schema states which symbol form the agent must pass, so the agent is guessing. Answer to the user's question: **No**, the schema does not make the expected symbol clear.

### 2. `create_bot` Zod parameters carry no strategy param contract (large)

- A: `strategy.params` is `z.record(z.unknown())`. The LLM sees a free-form object with no required keys.
- C: `MechanicalParamsSchema` requires `stopLossPct`, `takeProfitPct`, `positionSize`, and rejects unknown keys (strict).
- Result: an agent can submit `{adxMin, emaFast, ...}` (the regime keys from the failing run), the Zod layer accepts it, and the halt happens later at runtime.

### 3. Registry (B) and Zod (A) have drifted (large)

- B describes `create_bot.config.strategy.params` with required keys, `additionalProperties: false`, version 1.1.0.
- A does not match B. The agent may read B on demand but the tool signature it always sees is A.
- Two sources of truth for the same contract will drift again. Only one should remain.

### 4. Herobids `StrategySchema` lacks the Traderton `superRefine` (medium)

- C: `MechanicalStrategySchema` calls `validateStrategyParams` for non-DCA types.
- Herobids' copy of `StrategySchema` (`herobids/packages/domain/src/config/schema.ts` ~L2693) does not. Any check that uses it does not enforce per-strategy params.

### 5. `DCA` registry is wrong (medium)

- B / `strategy-parameters.ts`: the DCA entry is an empty strict schema.
- D: `DcaParamsSchema` requires `amountPerBuy` (decimal string). `intervalMs` has a 60 000 ms minimum.
- The `superRefine` skips DCA, so an empty DCA config passes the advertised schema and fails at runtime.

### 6. `execution` bounds differ (small)

- C: `slippageBps` is a nullable number ≥ 0. `mode` is paper/shadow/live, default paper.
- B: matches, except it advertises a max of 10000. C has no max.
- Fix is trivial if the max should be removed from B, or added to C. Decide which is intended before editing.

### 7. `sentiment` key list not verified against runtime (unknown)

- G advertises `sentiment` with `additionalProperties: false`.
- C `SentimentConfigSchema` is a plain `z.object` (not strict) with `enabled`, `minDataPoints`, `positiveThreshold`, `negativeThreshold`, `maxBoost`. Unknown keys are stripped silently there, not rejected.
- So the advertised schema is stricter than the runtime. This is not a correctness bug, but it is a drift to note.

### 8. `indicators` shape is shared but only partly strict (small)

- C: `IndicatorConfigSchema` is shared with the agent-side `TechnicalConfigSchema`. Only the mechanical copy (`MechanicalParamsSchema.indicators`) is strict.
- G advertises the indicator sub-keys. Not compared key by key in this audit.

### 9. Halt detail not visible to the agent (fixed earlier, verify after rebuild)

- The `errorCode` and `errorMessage` path was added to the status relay and `instance.status` text. It only reaches the agent after the boundary image is rebuilt. Not verified live.

### 10. Validation errors have no remediation text (missing)

- Zod messages such as `strategy.params.stopLossPct: Required` reach the agent in the halt message only, and only after the bot has started. The agent is not told how to fix each path.

## Decision required

1. Choose one canonical symbol form for `create_bot` and `adjust_bot_config`. Then add it to the Zod `describe` and to the registry.
2. Choose one source of truth for the strategy param contract, either generated from Traderton's schema or a shared artifact. Until then, the Zod parameters should reference the registry or the same schema.
3. Map each validation error path to a short fix instruction (user's item 4).
4. Fix DCA in the registry to match `DcaParamsSchema`.
5. Add the `superRefine` (or a shared import) to herobids' `StrategySchema`.

## Out of scope for this audit

- Creating-time symbol validation against the live market list (needs a live check; deferred).
- Synchronous `create_bot` (deferred per the user).
- Rate limit on `manage_bot` (parked).

## Verification

Read-only. No tests run. Per the user's instruction, the full suite and live testing are theirs to run.
