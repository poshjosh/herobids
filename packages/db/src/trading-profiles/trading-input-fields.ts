/**
 * Agent request-body keys that feed the trading profile or the trading-capability check.
 * Single source of truth for the profile-saga gate and the paused-edit refusal (plan 002, D9).
 *
 * A key belongs here only when a read of it reaches deriveTradingProfileFields,
 * deriveProfileScanConfig, the connection bindings, or the trading-family check.
 */
export const TRADING_INPUT_FIELDS = [
  'capital',
  'risk',
  'executionDefaults',
  'style',
  'capabilityMode',
  'hybridMode',
  'technical',
  'strategyPreset',
  'platformAssessment',
  'connectionIds',
  // PUT /agents/:id (agent-interactivity.ts) only. The PATCH schema has no such keys.
  'executionMode',
  'maxDrawdownPct',
] as const;

export type TradingInputField = (typeof TRADING_INPUT_FIELDS)[number];

/**
 * True when the body touches a trading input. `skillIds` is deliberately not in the list:
 * only a change to the trading skill family matters, and that needs the stored skill set,
 * which this pure body check does not have.
 */
export function isTradingInputEdit(body: Record<string, unknown>): boolean {
  return TRADING_INPUT_FIELDS.some((field) => body[field] !== undefined);
}
