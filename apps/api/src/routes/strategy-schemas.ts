import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

const StrategySchemasQuerySchema = z.object({
  type: z.string().optional(),
});

/**
 * Per-strategy parameter schemas with presets (safe defaults).
 * These are the params objects that go inside create_bot.config.strategy.params
 * or adjust_bot_config.config.strategy.params.
 *
 * NOTE: The raw JSON Schema forms of these schemas also appear in
 * packages/domain/src/tool-schemas.ts under 'create_bot.config.strategy.params'.
 * That registry is the canonical source for the agent-facing get_schema tool.
 * This route adds presets (safe default values) and per-strategy descriptions
 * that the domain registry does not include. When adding a new strategy type,
 * update both locations.
 */
// Mirrors the mechanical strategy params contract enforced by the trading runtime
// (MechanicalParamsSchema, strict). Unknown keys are rejected, so every key advertised
// here must be a real runtime key. Required: stopLossPct, takeProfitPct, positionSize.
const MECHANICAL_PARAMS_SCHEMA = {
  type: 'object',
  properties: {
    candleInterval: { type: 'string', enum: ['5m', '15m', '1h', '4h', '1d'], default: '15m', description: 'Candle timeframe for signal calculation' },
    candleLimit: { type: 'integer', minimum: 20, maximum: 500, default: 48, description: 'Number of candles to fetch' },
    minCandleCount: { type: 'integer', minimum: 5, default: 20, description: 'Minimum candles required before trading' },
    stopLossPct: { type: 'number', minimum: 0, maximum: 100, description: 'REQUIRED. Stop loss as % from entry (e.g. 2 = 2%)' },
    takeProfitPct: { type: 'number', minimum: 0, description: 'REQUIRED. Take profit as % from entry (e.g. 5 = 5%)' },
    trailingStopPct: { type: ['number', 'null'], minimum: 0, maximum: 100, default: null, description: 'Optional trailing stop as %' },
    positionSize: { type: 'string', minLength: 1, description: 'REQUIRED. Position size as a decimal string. Fixed mode: dollar amount (e.g. "100"). percent_equity mode: % of equity (e.g. "2")' },
    positionSizeMode: { type: 'string', enum: ['fixed', 'percent_equity'], default: 'fixed', description: 'How positionSize is interpreted' },
    signalBias: { type: 'string', enum: ['trend-following', 'mean-reverting'], default: 'trend-following', description: 'Signal interpretation' },
    indicators: {
      type: 'object',
      description: 'Indicator configuration. Each key is an object with its own settings. Unknown top-level keys are rejected.',
      properties: {
        rsi: { type: 'object', description: 'RSI: enabled, period, healthyMin, healthyMax, overbought, weakBelow' },
        macd: { type: 'object', description: 'MACD: enabled, fast, slow, signal' },
        volume: { type: 'object', description: 'Volume: enabled, strongRatio, weakRatio, recentBars, avgBars' },
        choch: { type: 'object', description: 'Change of character: enabled, swingLookback, minSwingPct, minSwings, confirmBars, rejectOnBearish' },
        supportResistance: { type: 'object', description: 'Support/resistance: enabled, lookback, breakoutThreshold' },
        vwap: { type: 'object', description: 'VWAP: enabled, period' },
        priceAction: { type: 'object', description: 'Price action: enabled, minChange24hPct, maxChange24hPct' },
        confidence: { type: 'object', description: 'Confidence weights: rsiWeight, macdCrossoverWeight, macdIncreasingWeight, volumeWeight, breakoutWeight, chochBullishWeight, chochBearishPenalty, priceActionWeight, vwapWeight, minConfidence, minReasons' },
      },
      additionalProperties: false,
    },
    sentiment: {
      type: 'object',
      description: 'Optional sentiment boost. Unknown keys are rejected.',
      properties: {
        enabled: { type: 'boolean', default: false },
        minDataPoints: { type: 'integer', minimum: 1, default: 5 },
        positiveThreshold: { type: 'number', minimum: 0, maximum: 1, default: 0.2 },
        negativeThreshold: { type: 'number', minimum: -1, maximum: 0, default: -0.2 },
        maxBoost: { type: 'number', minimum: 0, maximum: 0.5, default: 0.1 },
      },
      additionalProperties: false,
    },
  },
  required: ['stopLossPct', 'takeProfitPct', 'positionSize'],
  additionalProperties: false,
};

const MECHANICAL_PRESET = {
  candleInterval: '15m',
  candleLimit: 48,
  minCandleCount: 20,
  stopLossPct: 2,
  takeProfitPct: 5,
  positionSize: '2',
  positionSizeMode: 'percent_equity',
};

/**
 * Per-strategy parameter schemas with presets (safe defaults).
 * These are the params objects that go inside create_bot.config.strategy.params
 * or adjust_bot_config.config.strategy.params.
 *
 * NOTE: The raw JSON Schema forms of these schemas also appear in
 * packages/domain/src/tool-schemas.ts under 'create_bot.config.strategy.params'.
 * That registry is the canonical source for the agent-facing get_schema tool.
 * This route adds presets (safe default values) and per-strategy descriptions
 * that the domain registry does not include. When adding a new strategy type,
 * update both locations.
 */
const STRATEGY_PARAM_SCHEMAS: Record<string, {
  schema: Record<string, unknown>;
  preset: Record<string, unknown>;
  description: string;
}> = {
  momentum: {
    schema: MECHANICAL_PARAMS_SCHEMA,
    preset: { ...MECHANICAL_PRESET, signalBias: 'trend-following' },
    description: 'Momentum strategy — follows directional trends using RSI, MACD, and price action. Uses the mechanical params contract.',
  },
  range: {
    schema: MECHANICAL_PARAMS_SCHEMA,
    preset: { ...MECHANICAL_PRESET, signalBias: 'mean-reverting' },
    description: 'Range strategy — trades support/resistance bounces. Uses the mechanical params contract. Best in sideways markets.',
  },
  contrarian: {
    schema: MECHANICAL_PARAMS_SCHEMA,
    preset: { ...MECHANICAL_PRESET, signalBias: 'mean-reverting' },
    description: 'Contrarian strategy — trades against extremes using RSI. Uses the mechanical params contract.',
  },
  swing: {
    schema: MECHANICAL_PARAMS_SCHEMA,
    preset: { ...MECHANICAL_PRESET, candleInterval: '1h', signalBias: 'trend-following' },
    description: 'Swing strategy — captures short-to-medium term price swings. Uses the mechanical params contract.',
  },
  scalper: {
    schema: MECHANICAL_PARAMS_SCHEMA,
    preset: { ...MECHANICAL_PRESET, candleInterval: '5m', stopLossPct: 0.5, takeProfitPct: 1, signalBias: 'trend-following' },
    description: 'Scalper strategy — very short-term trades on 5m candles with tight stops. Uses the mechanical params contract.',
  },
  dca: {
    schema: {
      type: 'object',
      properties: {
        intervalMs: { type: 'integer', minimum: 60000, default: 3600000, description: 'Time between DCA buys in milliseconds (default: 1 hour)' },
        amountPerBuy: { type: 'string', default: '100', description: 'Buy amount as decimal string. When amountPerBuyMode is "fixed", this is a dollar amount (e.g. "100" = $100). When "percent_equity", this is a percentage of account equity (e.g. "5" = 5%).' },
        amountPerBuyMode: { type: 'string', enum: ['fixed', 'percent_equity'], default: 'fixed', description: 'How to interpret amountPerBuy — as a fixed dollar amount or a percentage of account equity.' },
        maxTotalAllocation: { type: 'string', description: 'Maximum total allocation as decimal string. Stops DCA when reached.' },
      },
      additionalProperties: false,
    },
    preset: {
      intervalMs: 3600000,
      amountPerBuy: '100',
      amountPerBuyMode: 'fixed',
    },
    description: 'DCA (Dollar-Cost Averaging) strategy — buys at fixed intervals regardless of price. Supports fixed-amount and percent-of-equity sizing. No signal required. Good for long-term accumulation.',
  },
};

/**
 * GET /api/v1/strategy-schemas
 * GET /api/v1/strategy-schemas?type=momentum
 *
 * Returns per-strategy parameter schemas and safe default presets.
 * Use these to populate create_bot.config.strategy.params when
 * creating or adjusting a bot.
 */
export async function strategySchemaRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/strategy-schemas', async (request, reply) => {
    const query = StrategySchemasQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({
        ok: false,
        error: 'invalid_query',
        details: query.error.issues,
      });
    }

    const { type } = query.data;

    if (type) {
      const strategySchema = STRATEGY_PARAM_SCHEMAS[type.toLowerCase()];
      if (!strategySchema) {
        return reply.status(404).send({
          ok: false,
          error: 'strategy_not_found',
          message: `No schema found for strategy type "${type}"`,
          availableTypes: Object.keys(STRATEGY_PARAM_SCHEMAS),
        });
      }

      return reply.send({
        ok: true,
        type,
        params: {
          schema: strategySchema.schema,
          preset: strategySchema.preset,
          description: strategySchema.description,
        },
      });
    }

    // List all strategy schemas with their presets
    const schemas = Object.entries(STRATEGY_PARAM_SCHEMAS).map(([strategyType, entry]) => ({
      type: strategyType,
      description: entry.description,
      preset: entry.preset,
    }));

    return reply.send({
      ok: true,
      strategies: schemas,
      guidance: 'Use get_schema("create_bot.config.strategy") for the full StrategySchema. Then use strategy-schemas?type=<type> to get the params schema and preset for that specific strategy type.',
    });
  });
}
