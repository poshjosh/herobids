import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentTool, ToolResult, ToolContext } from '@herobids/domain';
import { AGENT_MESSAGE_TYPES, BotRiskSchema } from '@herobids/domain';
import { convertZodToJsonSchema } from './registry.js';
import { mapReadResultToToolResult } from './external-backend-result.js';
import { parseBrokerDenialReply } from './tool-errors.js';
import { createLogger } from '../logger.js';

const logger = createLogger('tools:bots');

/** The broker waits up to 30 s for the trading boundary; the extra 10 s covers stream latency. */
const BOT_REPLY_TIMEOUT_S = 40;

/**
 * Sends a create_and_start or start request and waits for the broker's answer, so the
 * tool reports the boundary's outcome rather than just that the request was queued.
 */
async function submitManageBot(
  ctx: ToolContext,
  action: 'create_and_start' | 'start',
  fields: { botId?: string; connectionId?: string; config?: Record<string, unknown>; rationale?: string },
): Promise<ToolResult> {
  if (!ctx.publishToInbound || typeof ctx.redis.blpop !== 'function') {
    return { success: false, error: 'Broker communication not available in this context', errorCode: 'bot.broker_unavailable', fault: false };
  }

  const requestMessageId = randomUUID();
  try {
    await ctx.publishToInbound(AGENT_MESSAGE_TYPES.MANAGE_BOT, { action, ...fields, requestMessageId });
  } catch (err) {
    logger.error({ err, action }, 'Failed to submit bot action');
    return { success: false, error: 'failed to submit bot action', errorCode: 'bot.submit_failed', fault: false };
  }

  let reply: [string, string] | null;
  try {
    reply = await ctx.redis.blpop(`agent:bot:reply:${requestMessageId}`, BOT_REPLY_TIMEOUT_S);
  } catch (err) {
    // The request was already published, so a failed read leaves the outcome unknown, like a timeout.
    logger.error({ err, action, requestMessageId }, 'Failed to read bot action reply');
    reply = null;
  }
  if (!reply) {
    return {
      success: false,
      error: 'No answer from the trading boundary before the timeout, so the outcome is unknown. Check list_bots before creating again; do not retry blindly.',
      errorCode: 'bot_reply_timeout',
      fault: false,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(reply[1]);
  } catch {
    raw = undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { success: false, error: 'Received malformed reply from broker', errorCode: 'broker.malformed_reply', fault: false };
  }
  const parsed = raw as Record<string, unknown>;

  if (parsed.status === 'accepted') {
    const botId = typeof parsed.botId === 'string' ? parsed.botId : fields.botId;
    const note = action === 'create_and_start'
      ? 'bot created and start queued — confirm it is running with list_bots'
      : 'bot start queued — confirm it is running with list_bots';
    return { success: true, data: { ok: true, ...(botId ? { botId } : {}), note } };
  }

  // Capability denials share the brokered-tool parser (retryable, retryAfterMs); the bot.* prefix is kept.
  const denial = parseBrokerDenialReply(parsed);
  if (denial) return { ...denial, errorCode: `bot.${denial.errorCode ?? 'rejected'}` };

  return {
    success: false,
    error: typeof parsed.message === 'string' ? parsed.message : 'Bot action rejected',
    errorCode: `bot.${typeof parsed.code === 'string' ? parsed.code : 'rejected'}`,
    fault: false,
  };
}

// --- Agent-facing strategy input — discriminated union on strategy type ---

const StrategyInputSchema = z.discriminatedUnion('type', [
  // DCA: timer-driven, no decision mode
  z.object({
    type: z.literal('dca'),
    params: z.record(z.unknown()).optional(),
  }).describe('Dollar-cost averaging — buys on a fixed schedule, no signal required'),

  // Signal-based: decisionMode selects the engine
  z.object({
    type: z.enum(['momentum', 'range', 'contrarian', 'swing', 'scalper']),
    decisionMode: z.enum(['mechanical', 'llm', 'hybrid'])
      .describe('mechanical = indicator rules; llm = LLM decides; hybrid = indicators pre-filter then LLM'),
    params: z.record(z.unknown()).optional(),
  }),
]);

const BotConfigInputSchema = z.object({
  symbol: z.string().describe('Trading symbol, e.g. "HYPE-USDT"'),
  strategy: StrategyInputSchema,
  execution: z.object({
    mode: z.enum(['paper', 'shadow', 'live']).optional(),
    // coerce: LLMs may send numbers as strings
    slippageBps: z.coerce.number().optional(),
  }).optional(),
  risk: BotRiskSchema.optional(),
  // venue and venueType are omitted — injected from the trading connection by the broker
});

// --- create_bot ---

const CreateBotParamsSchema = z.object({
  connectionId: z.string().optional().transform(v => v === '' ? undefined : v).describe('Connection ID to use. You can find this in the Capability Readiness section as "connection=<id>". Omit to use your default trading connection.'),
  config: BotConfigInputSchema.optional().describe('Bot configuration (strategy, symbol, risk params). venue is resolved from your trading connection automatically.'),
  rationale: z.string().max(500).optional().describe('Brief rationale for creating this bot. Used for audit.'),
  dryRun: z.boolean().optional().describe('If true, checks the parameter shapes and returns a preview without creating the bot. Strategy, venue and risk checks run only on a real creation.'),
});

const createBotTool: AgentTool = {
  name: 'create_bot',
  description: 'Create and start a new trading bot. The bot will run independently with its own strategy and risk parameters. Use when you want to delegate a trading opportunity to an automated bot.',
  parametersSchema: CreateBotParamsSchema,
  parameters: convertZodToJsonSchema(CreateBotParamsSchema),
  category: 'execute-trade',
  promptGuidance: 'dryRun=true previews the bot config without creating it. Use find_instrument to look up the correct config.symbol (use the symbol field from the result). get_schema("create_bot.config.strategy"), get_schema("create_bot.config.execution") and get_schema("create_bot.config.risk") show available strategy, execution and risk options. Use only the risk keys listed by get_schema("create_bot.config.risk"); other keys are rejected.',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { connectionId, config, rationale, dryRun } = params as z.infer<typeof CreateBotParamsSchema>;

    // Dry-run: validate and preview without creating.
    // Schema-level validation (shape, types, required fields) has already run
    // via Zod in executeTool(). Full business-logic validation (strategy params
    // validity, venue availability, risk limits) runs at engine publish time.
    if (dryRun) {
      return {
        success: true,
        data: {
          ok: true,
          dryRun: true,
          preview: {
            connectionId: connectionId ?? '(default trading connection)',
            config: config ?? null,
            rationale: rationale ?? null,
          },
          note: 'Dry run — schema-level validation passed. NOT created. Additional engine validation (strategy params, venue, risk) runs at creation time. Remove dryRun=true to execute.',
        },
      };
    }

    return submitManageBot(ctx, 'create_and_start', { connectionId, config, rationale });
  },
};

// --- list_bots ---

const ListBotsParamsSchema = z.object({
  // coerce: LLMs may send numbers as strings
  days: z.coerce.number().int().positive().optional().describe('Only return bots created within this many days'),
});

const listBotsTool: AgentTool = {
  name: 'list_bots',
  description: 'List bots created by this agent. Optionally filter by creation date (days). Returns bot ID, status, strategy preset, and symbol.',
  parametersSchema: ListBotsParamsSchema,
  parameters: convertZodToJsonSchema(ListBotsParamsSchema),
  category: 'read-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { days } = params as z.infer<typeof ListBotsParamsSchema>;

    // c4.9i: the Traderton boundary is the sole source. `days` is optional and
    // forwarded as-is (undefined when not supplied). Fail-closed when the
    // boundary is absent (the dead in-process botRepo read was removed).
    if (!ctx.externalBackend) {
      return { success: false, error: 'trading boundary not configured', errorCode: 'precondition.not_ready', fault: false };
    }

    const result = await ctx.externalBackend.invoke({ toolName: 'list_bots', payload: { days } });
    return mapReadResultToToolResult(result);
  },
};

// --- get_bot_status ---

const GetBotStatusParamsSchema = z.object({
  botId: z.string().min(1).describe('ID of the bot to query'),
});

const getBotStatusTool: AgentTool = {
  name: 'get_bot_status',
  description: 'Get detailed status for a specific bot. Returns configuration, runtime state, and timestamps. Only works for bots owned by this agent.',
  parametersSchema: GetBotStatusParamsSchema,
  parameters: convertZodToJsonSchema(GetBotStatusParamsSchema),
  category: 'read-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { botId } = params as z.infer<typeof GetBotStatusParamsSchema>;

    // c4.9i: the Traderton boundary is the sole source. Ownership + not-found
    // are enforced boundary-side and surface as typed failures. Fail-closed when
    // the boundary is absent (the dead in-process botRepo read was removed).
    if (!ctx.externalBackend) {
      return { success: false, error: 'trading boundary not configured', errorCode: 'precondition.not_ready', fault: false };
    }

    const result = await ctx.externalBackend.invoke({ toolName: 'get_bot_status', payload: { botId } });
    return mapReadResultToToolResult(result);
  },
};

// --- stop_bot ---

const StopBotParamsSchema = z.object({
  botId: z.string().min(1).describe('ID of the bot to stop'),
});

const stopBotTool: AgentTool = {
  name: 'stop_bot',
  description: 'Stop a running bot. The bot will cease trading and its positions will remain open unless manually closed. Only works for bots owned by this agent.',
  parametersSchema: StopBotParamsSchema,
  parameters: convertZodToJsonSchema(StopBotParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { botId } = params as z.infer<typeof StopBotParamsSchema>;

    // L3c: route the side effect through the broker's rewired MANAGE_BOT path
    // (consistent with create_bot/start_bot), which invokes the Traderton
    // boundary. The direct botRepo write + `bot:stop` redis signal are removed —
    // herobids owns no bot state. Ownership is enforced boundary-side via the
    // injected subject. See 004-l3d-plan.md §C.
    try {
      await ctx.publishToInbound(AGENT_MESSAGE_TYPES.MANAGE_BOT, {
        action: 'stop',
        botId,
      });
    } catch (err) {
      logger.error({ err, botId }, 'Failed to submit bot stop');
      return { success: false, data: { ok: false, botId, note: 'failed to submit bot stop' }, fault: false };
    }

    return { success: true, data: { ok: true, botId, note: 'bot stop submitted' } };
  },
};

// --- start_bot ---

const StartBotParamsSchema = z.object({
  botId: z.string().min(1).describe('ID of the bot to start'),
  rationale: z.string().max(500).optional().describe('Brief rationale for restarting this bot'),
});

const startBotTool: AgentTool = {
  name: 'start_bot',
  description: 'Start a stopped bot. The bot will resume trading according to its configuration. Only works for bots owned by this agent.',
  parametersSchema: StartBotParamsSchema,
  parameters: convertZodToJsonSchema(StartBotParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { botId, rationale } = params as z.infer<typeof StartBotParamsSchema>;

    return submitManageBot(ctx, 'start', { botId, rationale });
  },
};

// --- adjust_bot_config ---

/**
 * Partial strategy input for adjust_config — allows partial updates without requiring
 * the full strategy object (type, decisionMode etc.). Full validation happens at merge time.
 */
const StrategyPartialInputSchema = z.object({
  type: z.enum(['momentum', 'range', 'contrarian', 'swing', 'scalper', 'dca']).optional(),
  decisionMode: z.enum(['mechanical', 'llm', 'hybrid']).optional(),
  params: z.record(z.unknown()).optional(),
});

const AdjustBotConfigParamsSchema = z.object({
  botId: z.string().min(1).describe('ID of the bot to reconfigure'),
  config: z.object({
    strategy: StrategyPartialInputSchema.optional().describe('Updated strategy fields (partial merge)'),
    execution: z.object({
      mode: z.enum(['paper', 'shadow', 'live']).optional(),
      // coerce: LLMs may send numbers as strings
      slippageBps: z.coerce.number().optional(),
    }).optional(),
    risk: BotRiskSchema.optional(),
    symbol: z.string().optional(),
  }).describe('Partial config object to merge with existing bot config'),
});

// L3c: deepMergeConfig removed — the bot-config merge moved behind the boundary
// (Traderton owns the config). See 004-l3d-plan.md §C.

const adjustBotConfigTool: AgentTool = {
  name: 'adjust_bot_config',
  description: 'Update configuration for a specific bot. Changes are merged with existing config and take effect on the next bot tick. Only works for bots owned by this agent.',
  parametersSchema: AdjustBotConfigParamsSchema,
  parameters: convertZodToJsonSchema(AdjustBotConfigParamsSchema),
  category: 'write-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { botId, config } = params as z.infer<typeof AdjustBotConfigParamsSchema>;

    // B1: the local mode-rank pre-check is DROPPED — the boundary's
    // adjust_bot_config re-enforces mode-escalation (drive-target.ts adjustConfig
    // runs checkModeEscalation). See plans/B1-herobids-drops-local-capability-prechecks.md.

    // L3c: route the config change through the broker's rewired MANAGE_BOT path,
    // which invokes the boundary. The base-config read + deep-merge + botRepo
    // write are removed — Traderton owns the bot config and performs the merge.
    // Ownership is enforced boundary-side. See 004-l3d-plan.md §C.
    try {
      await ctx.publishToInbound(AGENT_MESSAGE_TYPES.MANAGE_BOT, {
        action: 'adjust_config',
        botId,
        config,
      });
    } catch (err) {
      logger.error({ err, botId }, 'Failed to submit bot config adjustment');
      return { success: false, data: { ok: false, botId, note: 'failed to submit config adjustment' }, fault: false };
    }

    return { success: true, data: { ok: true, botId, note: 'config adjustment submitted — takes effect on next bot tick' } };
  },
};

export const botManagementTools: AgentTool[] = [
  createBotTool,
  listBotsTool,
  getBotStatusTool,
  stopBotTool,
  startBotTool,
  adjustBotConfigTool,
];
