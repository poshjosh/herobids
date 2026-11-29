import { describe, it, expect, vi } from 'vitest';
import type { ToolContext, ExternalBackendReadResult } from '@herobids/domain';
import { botManagementTools } from './bots.js';

const adjustBotConfigTool = botManagementTools.find((t) => t.name === 'adjust_bot_config')!;
const listBotsTool = botManagementTools.find((t) => t.name === 'list_bots')!;
const getBotStatusTool = botManagementTools.find((t) => t.name === 'get_bot_status')!;

/** A stubbed externalBackend whose invoke returns a fixed result + records calls. */
function stubBoundary(result: ExternalBackendReadResult) {
  const invoke = vi.fn(async () => result);
  return { boundary: { invoke }, invoke };
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent-1',
    sessionId: 'session-1',
    phase: 'scout',
    executionMode: 'paper',
    redis: {
      hset: vi.fn(async () => 1),
      hget: vi.fn(async () => null),
      hgetall: vi.fn(async () => null),
      hdel: vi.fn(async () => 0),
      publish: vi.fn(async () => 0),
      blpop: vi.fn(async () => null),
    },
    publishToInbound: vi.fn(async () => undefined),
    ...overrides,
  };
}

/** Context whose blpop returns the given broker reply, and which records the reply key it was asked for. */
function makeReplyCtx(reply: Record<string, unknown> | null) {
  const blpop = vi.fn(async () => (reply ? ['key', JSON.stringify(reply)] as [string, string] : null));
  const publishToInbound = vi.fn(async () => undefined);
  const ctx = makeCtx({ publishToInbound, redis: { ...makeCtx().redis, blpop } });
  return { ctx, blpop, publishToInbound };
}

describe('create_bot / adjust_bot_config — risk keys validated before dispatch', () => {
  // Validation runs on parametersSchema (agent.ts executeTool), not on execute.
  const createBotTool = botManagementTools.find((t) => t.name === 'create_bot')!;
  const validRisk = {
    maxPositionSizePct: 25,
    maxOpenPositions: 2,
    stopLossPct: 5,
    stopLossCooldownMs: 60000,
    dailyMaxLossPct: 3,
    maxDrawdownPct: 20,
    maxNewPositionsPerDay: 4,
    avoidParabolicMovePct: 10,
    maxOrderNotional: 500,
  };

  it('create_bot rejects a risk key the boundary does not accept (takeProfitPct)', () => {
    const parsed = createBotTool.parametersSchema.safeParse({
      config: { strategy: { type: 'dca' }, risk: { takeProfitPct: 15 } },
    });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some((i) => i.path.join('.').startsWith('config.risk'))).toBe(true);
  });

  it('create_bot accepts every risk key in BotRiskSchema', () => {
    const parsed = createBotTool.parametersSchema.safeParse({
      config: { symbol: 'HYPE-USDT', strategy: { type: 'dca' }, risk: validRisk },
    });

    expect(parsed.success).toBe(true);
  });

  it('adjust_bot_config rejects an unknown risk key and accepts a partial known one', () => {
    const rejected = adjustBotConfigTool.parametersSchema.safeParse({
      botId: 'bot-1',
      config: { risk: { maxLeverage: 3 } },
    });
    const accepted = adjustBotConfigTool.parametersSchema.safeParse({
      botId: 'bot-1',
      config: { risk: { stopLossPct: 3 } },
    });

    expect(rejected.success).toBe(false);
    expect(accepted.success).toBe(true);
  });
});

describe('adjust_bot_config — L3c: boundary routing (mode-rank gate moved behind the boundary)', () => {
  // B1: the local mode-escalation gate is DROPPED — the boundary's
  // adjust_bot_config re-enforces mode-escalation (drive-target.ts adjustConfig
  // runs checkModeEscalation). The tool now publishes MANAGE_BOT unconditionally
  // (herobids owns no bot state; ownership + mode-rank are enforced boundary-side).

  // ── Mode escalation is no longer rejected locally (publish IS called) ──

  it('publishes MANAGE_BOT for paper agent adjusting bot to shadow mode (boundary enforces mode-rank)', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'paper', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { execution: { mode: 'shadow' } } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
    const [type, payload] = publishToInbound.mock.calls[0]!;
    expect(type).toBe('agent.manage_bot');
    expect(payload).toEqual({ action: 'adjust_config', botId: 'bot-1', config: { execution: { mode: 'shadow' } } });
  });

  it('publishes MANAGE_BOT for paper agent adjusting bot to live mode (boundary enforces mode-rank)', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'paper', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { execution: { mode: 'live' } } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
    const [type, payload] = publishToInbound.mock.calls[0]!;
    expect(type).toBe('agent.manage_bot');
    expect(payload).toEqual({ action: 'adjust_config', botId: 'bot-1', config: { execution: { mode: 'live' } } });
  });

  it('publishes MANAGE_BOT for shadow agent adjusting bot to live mode (boundary enforces mode-rank)', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'shadow', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { execution: { mode: 'live' } } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
    const [type, payload] = publishToInbound.mock.calls[0]!;
    expect(type).toBe('agent.manage_bot');
    expect(payload).toEqual({ action: 'adjust_config', botId: 'bot-1', config: { execution: { mode: 'live' } } });
  });

  // ── Allowed adjustments publish MANAGE_BOT adjust_config ────────────────

  it('allows paper→paper and publishes MANAGE_BOT adjust_config', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'paper', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { execution: { mode: 'paper' } } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
    const [type, payload] = publishToInbound.mock.calls[0]!;
    expect(type).toBe('agent.manage_bot');
    expect(payload).toEqual({ action: 'adjust_config', botId: 'bot-1', config: { execution: { mode: 'paper' } } });
  });

  it('allows live agent adjusting bot to any mode', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'live', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { execution: { mode: 'live' } } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
  });

  it('publishes MANAGE_BOT when execution.mode is absent from the adjustment', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ executionMode: 'paper', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { symbol: 'BTC/USDC' } },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledTimes(1);
  });

  it('surfaces a publish failure as a non-fault tool failure', async () => {
    const publishToInbound = vi.fn(async () => { throw new Error('redis down'); });
    const ctx = makeCtx({ executionMode: 'paper', publishToInbound });

    const result = await adjustBotConfigTool.execute(
      { botId: 'bot-1', config: { symbol: 'BTC/USDC' } },
      ctx,
    );

    expect(result.success).toBe(false);
    expect(result.fault).toBe(false);
  });
});

describe('stop_bot / start_bot — L3c: boundary routing via MANAGE_BOT', () => {
  const stopBotTool = botManagementTools.find((t) => t.name === 'stop_bot')!;
  const startBotTool = botManagementTools.find((t) => t.name === 'start_bot')!;

  it('stop_bot publishes MANAGE_BOT stop (no direct botRepo write)', async () => {
    const publishToInbound = vi.fn(async () => undefined);
    const ctx = makeCtx({ publishToInbound });

    const result = await stopBotTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(true);
    expect(publishToInbound).toHaveBeenCalledWith('agent.manage_bot', { action: 'stop', botId: 'bot-1' });
  });

  it('start_bot publishes MANAGE_BOT start with a requestMessageId and waits for the broker reply', async () => {
    const { ctx, blpop, publishToInbound } = makeReplyCtx({ status: 'accepted', botId: 'bot-1' });

    const result = await startBotTool.execute({ botId: 'bot-1', rationale: 'resume' }, ctx);

    expect(result.success).toBe(true);
    const [type, payload] = publishToInbound.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(type).toBe('agent.manage_bot');
    expect(payload).toMatchObject({ action: 'start', botId: 'bot-1', rationale: 'resume' });
    const requestMessageId = payload.requestMessageId as string;
    expect(requestMessageId).toEqual(expect.any(String));
    expect(blpop).toHaveBeenCalledWith(`agent:bot:reply:${requestMessageId}`, 40);
  });

  it('stop_bot surfaces a publish failure as a non-fault failure', async () => {
    const publishToInbound = vi.fn(async () => { throw new Error('redis down'); });
    const ctx = makeCtx({ publishToInbound });

    const result = await stopBotTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(false);
    expect(result.fault).toBe(false);
  });
});

describe('create_bot / start_bot — synchronous outcome from the broker reply', () => {
  const createBotTool = botManagementTools.find((t) => t.name === 'create_bot')!;
  const startBotTool = botManagementTools.find((t) => t.name === 'start_bot')!;
  const config = { symbol: 'HYPE-USDT', strategy: { type: 'dca' } };

  it('create_bot reports success with the botId when the boundary accepts', async () => {
    const { ctx } = makeReplyCtx({ status: 'accepted', botId: 'bot-7' });

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ ok: true, botId: 'bot-7' });
  });

  it('create_bot returns the boundary error code when the boundary rejects', async () => {
    const { ctx } = makeReplyCtx({ status: 'error', code: 'bot_action_failed', message: 'Insufficient funds' });

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot.bot_action_failed');
    expect(result.error).toBe('Insufficient funds');
    expect(result.fault).toBe(false);
  });

  it('create_bot reports an unknown outcome on timeout and does not mark it retryable', async () => {
    const { ctx } = makeReplyCtx(null);

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot_reply_timeout');
    expect(result.error).toContain('outcome is unknown');
    expect(result.retryable).toBeFalsy();
  });

  it('create_bot fails without a reply wait when the publish throws', async () => {
    const publishToInbound = vi.fn(async () => { throw new Error('redis down'); });
    const { ctx, blpop } = makeReplyCtx(null);

    const result = await createBotTool.execute({ config }, { ...ctx, publishToInbound });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot.submit_failed');
    expect(blpop).not.toHaveBeenCalled();
  });

  it('create_bot reports an unknown outcome when reading the reply throws', async () => {
    const blpop = vi.fn(async () => { throw new Error('redis down'); });
    const ctx = makeCtx({ publishToInbound: vi.fn(async () => undefined), redis: { ...makeCtx().redis, blpop } });

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot_reply_timeout');
    expect(result.error).toContain('outcome is unknown');
    expect(result.fault).toBe(false);
  });

  it('create_bot reports a malformed reply when the reply is not an object', async () => {
    const blpop = vi.fn(async () => ['key', 'null'] as [string, string]);
    const ctx = makeCtx({ publishToInbound: vi.fn(async () => undefined), redis: { ...makeCtx().redis, blpop } });

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('broker.malformed_reply');
  });

  it('create_bot surfaces a capability denial with its retry hint and the bot. prefix', async () => {
    const { ctx } = makeReplyCtx({ status: 'rejected', code: 'rate_limit_exceeded', message: 'Too many bot actions', retryAfterMs: 5000 });

    const result = await createBotTool.execute({ config }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot.rate_limit_exceeded');
    expect(result.error).toBe('Too many bot actions');
    expect(result.retryable).toBe(true);
    expect(result.data).toMatchObject({ retryAfterMs: 5000 });
  });

  it('start_bot reports an error from the boundary', async () => {
    const { ctx } = makeReplyCtx({ status: 'error', code: 'bot_action_failed', message: 'bot not stopped' });

    const result = await startBotTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot.bot_action_failed');
  });

  it('start_bot reports an unknown outcome on timeout', async () => {
    const { ctx } = makeReplyCtx(null);

    const result = await startBotTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('bot_reply_timeout');
  });
});

describe('list_bots — Traderton boundary (L3b)', () => {
  it('routes over the boundary forwarding { days } and returns the payload as data', async () => {
    const { boundary, invoke } = stubBoundary({ kind: 'success', data: { ok: true, bots: [] } });
    const ctx = makeCtx({ externalBackend: boundary });

    const result = await listBotsTool.execute({ days: 30 }, ctx);

    expect(invoke).toHaveBeenCalledWith({ toolName: 'list_bots', payload: { days: 30 } });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ ok: true, bots: [] });
  });

  it('forwards { days: undefined } when days is omitted', async () => {
    const { boundary, invoke } = stubBoundary({ kind: 'success', data: { ok: true, bots: [] } });
    const ctx = makeCtx({ externalBackend: boundary });

    await listBotsTool.execute({}, ctx);

    expect(invoke).toHaveBeenCalledWith({ toolName: 'list_bots', payload: { days: undefined } });
  });

  it('fails closed with a typed precondition when the boundary is absent', async () => {
    const ctx = makeCtx();

    const result = await listBotsTool.execute({}, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('precondition.not_ready');
    expect(result.fault).toBe(false);
  });
});

describe('get_bot_status — Traderton boundary (L3b)', () => {
  it('routes over the boundary forwarding { botId } and returns the payload as data', async () => {
    const { boundary, invoke } = stubBoundary({ kind: 'success', data: { ok: true, id: 'bot-1', status: 'running' } });
    const ctx = makeCtx({ externalBackend: boundary });

    const result = await getBotStatusTool.execute({ botId: 'bot-1' }, ctx);

    expect(invoke).toHaveBeenCalledWith({ toolName: 'get_bot_status', payload: { botId: 'bot-1' } });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ ok: true, id: 'bot-1', status: 'running' });
  });

  it('maps a not_found failure to a non-fault failure', async () => {
    const { boundary } = stubBoundary({
      kind: 'failure',
      code: 'not_found.resource',
      message: 'bot bot-9 not found',
      retryable: false,
    });
    const ctx = makeCtx({ externalBackend: boundary });

    const result = await getBotStatusTool.execute({ botId: 'bot-9' }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('not_found.resource');
    expect(result.fault).toBe(false);
  });

  it('maps transport_error to a retryable fault', async () => {
    const { boundary } = stubBoundary({ kind: 'transport_error', message: 'down', retryable: true });
    const ctx = makeCtx({ externalBackend: boundary });

    const result = await getBotStatusTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.errorCode).toBe('boundary.transport_error');
    expect(result.fault).toBe(true);
    expect(result.retryable).toBe(true);
  });

  it('maps in_progress to a retryable non-fault failure', async () => {
    const { boundary } = stubBoundary({ kind: 'in_progress' });
    const ctx = makeCtx({ externalBackend: boundary });

    const result = await getBotStatusTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('boundary.in_progress');
    expect(result.retryable).toBe(true);
    expect(result.fault).toBe(false);
  });

  it('fails closed with a typed precondition when the boundary is absent', async () => {
    const ctx = makeCtx();

    const result = await getBotStatusTool.execute({ botId: 'bot-1' }, ctx);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('precondition.not_ready');
    expect(result.fault).toBe(false);
  });
});
