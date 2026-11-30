import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgentUpdateOrchestrator, isAgentUpdateLive } from './agent-update-orchestrator.js';

const logError = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const AGENT = 'agent-001';
const CANONICAL = 'herobids-agent-agent-001';
const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'b'.repeat(64)}`;
const ROLLBACK_WINDOW_MS = 24 * 60 * 60_000;
const ENTRY = { path: 'notes/plan.md', size: 10, sha256: 'c'.repeat(64) };

type Session = {
  id: string;
  agentId: string;
  status: string;
  runtimeRef: string | null;
  imageDigest: string | null;
};

type UpdateRow = {
  id: string;
  agentId: string;
  state: string;
  sourceSessionId: string;
  targetImageRef: string | null;
  rollbackSessionId: string | null;
  failureReason: string | null;
  rollbackUntil: Date | null;
  updatedAt: Date;
  meta: Record<string, unknown>;
};

const PRE_PROMOTION = ['requested', 'quiescing', 'starting_candidate', 'transferring', 'verifying'];
const TERMINAL = ['done', 'failed', 'cancelled', 'update_failed'];
const CURRENT = ['starting', 'launching', 'running', 'unhealthy'];

/** In-memory stand-in for the repository methods the orchestrator and handover call. Mirrors their CAS rules. */
function makeRepository() {
  const sessions = new Map<string, Session>();
  const updates = new Map<string, UpdateRow>();
  const agent = { status: 'active', pauseReason: null as string | null };
  let seq = 0;

  const repo = {
    sessions, updates, agent,
    createSession: vi.fn(async (input: { agentId: string; status: string }) => {
      const id = `sess-${++seq}`;
      sessions.set(id, { id, agentId: input.agentId, status: input.status, runtimeRef: null, imageDigest: null });
      return id;
    }),
    updateSession: vi.fn(async (id: string, patch: Partial<Session>) => {
      const s = sessions.get(id);
      if (s) Object.assign(s, patch);
    }),
    getSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    getCurrentSession: vi.fn(async (agentId: string) =>
      [...sessions.values()].find((s) => s.agentId === agentId && CURRENT.includes(s.status)) ?? null),
    getLatestStoppedSession: vi.fn(async (agentId: string) =>
      [...sessions.values()].filter((s) => s.agentId === agentId && s.status === 'stopped').pop() ?? null),
    pauseAgentForUpdate: vi.fn(async () => {
      if (agent.status !== 'active') return false;
      agent.status = 'paused';
      agent.pauseReason = 'software_update';
      return true;
    }),
    resumeAfterUpdate: vi.fn(async () => {
      if (agent.status !== 'paused' || agent.pauseReason !== 'software_update') return false;
      agent.status = 'active';
      agent.pauseReason = null;
      return true;
    }),
    promoteStandbySession: vi.fn(async (input: { fromSessionId: string; toSessionId: string; imageDigest: string; runtimeRef: string }) => {
      const from = sessions.get(input.fromSessionId);
      if (!from) return { ok: false as const, reason: 'stale_from_session' };
      if (!CURRENT.includes(from.status)) return { ok: false as const, reason: 'stale_from_session' };
      from.status = 'stopped';
      const to = sessions.get(input.toSessionId);
      if (to) Object.assign(to, { status: 'running', imageDigest: input.imageDigest, runtimeRef: input.runtimeRef });
      return { ok: true as const };
    }),
    createAgentUpdate: vi.fn(async (input: { id: string; agentId: string; sourceSessionId: string; targetImageRef: string | null; meta?: Record<string, unknown> }) => {
      const active = [...updates.values()].find((u) => u.agentId === input.agentId && !TERMINAL.includes(u.state));
      if (active) return { update: active, created: false };
      const row: UpdateRow = {
        id: input.id, agentId: input.agentId, state: 'requested', sourceSessionId: input.sourceSessionId,
        targetImageRef: input.targetImageRef, rollbackSessionId: null, failureReason: null, rollbackUntil: null,
        updatedAt: new Date(0), meta: input.meta ?? {},
      };
      updates.set(row.id, row);
      return { update: row, created: true };
    }),
    getAgentUpdate: vi.fn(async (id: string) => (updates.get(id) ? { ...updates.get(id)! } : null)),
    listRequestedAgentUpdates: vi.fn(async () =>
      [...updates.values()].filter((row) => row.state === 'requested' && !row.meta['claimedAt'])
        .map((row) => ({ ...row }))),
    claimRequestedAgentUpdate: vi.fn(async (id: string, claimedAt: Date) => {
      const row = updates.get(id);
      if (!row || row.state !== 'requested' || row.meta['claimedAt']) return false;
      row.meta = { ...row.meta, claimedAt: claimedAt.toISOString() };
      return true;
    }),
    requestAgentUpdateCancel: vi.fn(async (id: string, requestedBy: string) => {
      const row = updates.get(id);
      if (!row || !PRE_PROMOTION.includes(row.state)) return false;
      row.meta = { ...row.meta, cancelRequestedAt: new Date().toISOString(), cancelRequestedBy: requestedBy };
      return true;
    }),
    transitionAgentUpdate: vi.fn(async (
      id: string, from: string, to: string,
      patch: Partial<UpdateRow> & { meta?: Record<string, unknown> } = {},
      options: { refuseIfCancelRequested?: boolean } = {},
    ) => {
      const row = updates.get(id);
      if (!row || row.state !== from) return false;
      if (options.refuseIfCancelRequested && row.meta['cancelRequestedAt']) return false;
      const { meta, ...fields } = patch;
      Object.assign(row, fields, { state: to, updatedAt: new Date() }, meta ? { meta: { ...row.meta, ...meta } } : {});
      return true;
    }),
    listNonTerminalAgentUpdates: vi.fn(async () => [...updates.values()].filter((u) => !TERMINAL.includes(u.state))),
    isSessionRetainedByUpdate: vi.fn(async () => false),
    withAgentLock: vi.fn(async (_agentId: string, fn: (locked: unknown) => Promise<unknown>) => fn(repo)),
  };
  return repo;
}

/** In-memory runtime: each runtimeRef owns a workspace map, and transfer copies it between refs. */
function makeRuntime(workspaces: Map<string, typeof ENTRY[]>) {
  let seq = 0;
  const ok = <T>(data: T) => ({ ok: true as const, data });
  return {
    startCandidate: vi.fn(async (config: { updateShortId: string; image?: string; sessionId?: string }) => {
      const runtimeRef = `herobids-agent-agent-001-${config.updateShortId}`;
      workspaces.set(runtimeRef, []);
      seq += 1;
      return ok({
        runtimeId: runtimeRef, agentId: AGENT, sessionId: config.sessionId ?? '', startedAt: new Date(),
        imageDigest: config.image ?? NEW_DIGEST, runtimeRef,
      });
    }),
    computeWorkspaceManifest: vi.fn(async (ref: string) => ok(workspaces.get(ref) ?? [])),
    transferWorkspace: vi.fn(async (src: string, dst: string) => {
      workspaces.set(dst, [...(workspaces.get(src) ?? [])]);
      return ok({ bytes: 10 });
    }),
    freeze: vi.fn(async () => ok(undefined)),
    thaw: vi.fn(async () => ok(undefined)),
    stop: vi.fn(async () => ok(undefined)),
    retire: vi.fn(async (ref: string, name: string) => {
      workspaces.set(name, workspaces.get(ref) ?? []);
      workspaces.delete(ref);
      return ok(undefined);
    }),
    rename: vi.fn(async (ref: string, name: string) => {
      workspaces.set(name, workspaces.get(ref) ?? []);
      workspaces.delete(ref);
      return ok(undefined);
    }),
    discardCandidate: vi.fn(async (ref: string) => {
      workspaces.delete(ref);
      return ok(undefined);
    }),
    _seq: () => seq,
  };
}

function setup(options: { quiesceTimeoutMs?: number; workspaceQuotaBytes?: number; runtimeBackend?: string } = {}) {
  const workspaces = new Map<string, typeof ENTRY[]>();
  const repository = makeRepository();
  const runtime = makeRuntime(workspaces);
  const redis = { set: vi.fn(async () => 'OK') };
  const buildCandidateConfig = vi.fn((sessionId: string, shortId: string, image?: string) => ({
    agentId: AGENT, sessionId, updateShortId: shortId, image: image ?? NEW_DIGEST,
  }) as never);
  const orchestrator = new AgentUpdateOrchestrator({
    runtime: runtime as never,
    repository: repository as never,
    redis: redis as never,
    buildCandidateConfig,
    quiesceTimeoutMs: options.quiesceTimeoutMs ?? 5_000,
    rollbackWindowMs: ROLLBACK_WINDOW_MS,
    workspaceQuotaBytes: options.workspaceQuotaBytes !== undefined ? () => options.workspaceQuotaBytes! : undefined,
    runtimeBackend: options.runtimeBackend ?? 'docker',
  });

  repository.sessions.set('sess-old', {
    id: 'sess-old', agentId: AGENT, status: 'running', runtimeRef: CANONICAL, imageDigest: OLD_DIGEST,
  });
  workspaces.set(CANONICAL, [ENTRY]);
  return { orchestrator, repository, runtime, redis, buildCandidateConfig, workspaces };
}

describe('AgentUpdateOrchestrator', () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it('runs an active-source update to done and records the rollback window', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(final?.promotedSessionId).toBeTruthy();
    expect(final?.targetImageDigest).toBe(NEW_DIGEST);
    expect(final?.rollbackUntil!.getTime()).toBeGreaterThan(Date.now() + ROLLBACK_WINDOW_MS - 60_000);
    expect(ctx.repository.agent.status).toBe('active');
  });

  it('refuses a second update while one is in flight for the same agent (single-flight)', async () => {
    const first = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-2' });

    expect(second).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_in_progress', updateId: first.data.id }),
    });
  });

  it('cancels a requested update before promotion without pausing or freezing the agent', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    const cancelled = await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');
    expect(cancelled.ok).toBe(true);

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('cancelled');
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.runtime.freeze).not.toHaveBeenCalled();
  });

  it('honours a cancel that arrives during verification and aborts before promotion', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    const updateId = created.data.id;
    // Cancel lands during the transfer stage, so the candidate-manifest and promote gates must refuse.
    let cancelled = false;
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      if (!cancelled) {
        cancelled = true;
        await ctx.orchestrator.cancelUpdate(updateId, 'user-1');
      }
      return { ok: true as const, data: { bytes: 10 } };
    });

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('cancelled');
    expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(ctx.repository.agent.status).toBe('active');
  });

  it('polls a requested update once: claims it, runs it, and skips it on the next tick', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    const execute = vi.spyOn(ctx.orchestrator, 'executeUpdate');

    await ctx.orchestrator.reconcileAgentUpdates();
    await ctx.orchestrator.reconcileAgentUpdates();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(created.data.id);
    expect(ctx.repository.updates.get(created.data.id)!.state).toBe('done');
    expect(ctx.repository.updates.get(created.data.id)!.meta['claimedAt']).toBeTruthy();
  });

  it('ends a requested update that was cancelled before the poll claimed it, without quiescing', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');
    const execute = vi.spyOn(ctx.orchestrator, 'executeUpdate');

    await ctx.orchestrator.reconcileAgentUpdates();

    expect(execute).not.toHaveBeenCalled();
    expect(ctx.repository.updates.get(created.data.id)!.state).toBe('cancelled');
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.runtime.freeze).not.toHaveBeenCalled();
  });

  it('refuses to cancel once the update has promoted', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    ctx.repository.updates.get(created.data.id)!.state = 'promoting';

    const result = await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_cancellable' }),
    });
  });

  it('times out quiescing, leaves the workspace unchanged, and resumes the agent', async () => {
    ctx = setup({ quiesceTimeoutMs: 20 });
    ctx.runtime.freeze.mockImplementationOnce(() => new Promise(() => undefined) as never);
    const before = JSON.stringify([...ctx.workspaces.entries()]);
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_quiescence_timeout');
    expect(ctx.runtime.transferWorkspace).not.toHaveBeenCalled();
    expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(JSON.stringify([...ctx.workspaces.entries()])).toBe(before);
    expect(ctx.repository.agent.status).toBe('active');
  });

  it('thaws a freeze that lands after the quiescence timeout', async () => {
    ctx = setup({ quiesceTimeoutMs: 20 });
    let landLateFreeze: (value: unknown) => void = () => undefined;
    ctx.runtime.freeze.mockImplementationOnce(() => new Promise((resolve) => { landLateFreeze = resolve; }) as never);
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    await ctx.orchestrator.executeUpdate(created.data.id);
    landLateFreeze({ ok: true, data: undefined });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ctx.runtime.thaw).toHaveBeenCalledWith(CANONICAL);
  });

  it('refuses an oversized workspace before quiescing, and never pauses or freezes', async () => {
    ctx = setup({ workspaceQuotaBytes: 5 });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_workspace_too_large');
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.runtime.freeze).not.toHaveBeenCalled();
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
  });

  it('reverse-hands over to the previous digest when the forward rename fails after promotion', async () => {
    // Forward rename fails on every attempt (3 tries), so the candidate is promoted but not yet canonical.
    let forwardRenameFailures = 3;
    ctx.runtime.rename.mockImplementation(async (ref: string, name: string) => {
      if (name === CANONICAL && forwardRenameFailures > 0) {
        forwardRenameFailures -= 1;
        return { ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } };
      }
      ctx.workspaces.set(name, ctx.workspaces.get(ref) ?? []);
      ctx.workspaces.delete(ref);
      return { ok: true as const, data: undefined };
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('rolled_back_after_rename');
    expect(final?.rollbackSessionId).toBeTruthy();
    expect(ctx.buildCandidateConfig).toHaveBeenLastCalledWith(final!.rollbackSessionId, expect.any(String), OLD_DIGEST);
    const rollback = ctx.repository.sessions.get(final!.rollbackSessionId!);
    expect(rollback?.imageDigest).toBe(OLD_DIGEST);
    expect(rollback?.status).toBe('running');
    expect(ctx.repository.agent.status).toBe('active');
  });

  it('reports update_failed and keeps the old runtime when the reverse handover also fails', async () => {
    ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_failed');
    expect(ctx.repository.agent.status).toBe('active');
    expect(ctx.repository.agent.pauseReason).toBeNull();
    expect(final?.meta['errorStage']).toBe('rename');
    expect(final?.meta).not.toHaveProperty('errorMessage');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: created.data.id }),
      expect.any(String),
    );
  });

  it('holds the update for the operator when the reverse handover has no previous digest to roll back to', async () => {
    ctx.repository.sessions.get('sess-old')!.imageDigest = null;
    ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_unavailable');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: created.data.id }),
      expect.any(String),
    );
  });

  it('records update_failed as crashed_after_promotion and alerts when the run throws after promotion', async () => {
    const realTransition = ctx.repository.transitionAgentUpdate.getMockImplementation()!;
    ctx.repository.transitionAgentUpdate.mockImplementation(async (...args: Parameters<typeof realTransition>) => {
      if (args[2] === 'done') throw new Error('connection reset');
      return realTransition(...args);
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    const promotedCandidate = [...ctx.repository.sessions.values()].find((s) => s.status === 'running');
    expect(promotedCandidate?.imageDigest).toBe(NEW_DIGEST);
    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('crashed_after_promotion');
    expect(ctx.repository.updates.get(created.data.id)?.state).toBe('update_failed');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: created.data.id }),
      expect.any(String),
    );
    expect(isAgentUpdateLive(created.data.id)).toBe(false);
  });

  it('tracks an update as live from the start of execution until it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const realStart = ctx.runtime.startCandidate.getMockImplementation()!;
    ctx.runtime.startCandidate.mockImplementationOnce(async (...args: Parameters<typeof realStart>) => {
      await gate;
      return realStart(...args);
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const running = ctx.orchestrator.executeUpdate(created.data.id);
    await vi.waitFor(() => expect(ctx.runtime.startCandidate).toHaveBeenCalled());
    expect(isAgentUpdateLive(created.data.id)).toBe(true);

    release();
    const final = await running;

    expect(final?.state).toBe('done');
    expect(isAgentUpdateLive(created.data.id)).toBe(false);
  });

  it('keeps a user pause in place when the reverse handover fails after the user paused the agent', async () => {
    ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
    // The first freeze is the forward handover's; the second is the reverse's. The user pauses mid-reverse and the freeze fails.
    let freezeCalls = 0;
    ctx.runtime.freeze.mockImplementation(async () => {
      freezeCalls += 1;
      if (freezeCalls === 1) return { ok: true as const, data: undefined };
      ctx.repository.agent.status = 'paused';
      ctx.repository.agent.pauseReason = 'user';
      return { ok: false as const, error: { code: 'docker.freeze_failed', message: 'freeze refused' } };
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_failed');
    expect(ctx.repository.agent.status).toBe('paused');
    expect(ctx.repository.agent.pauseReason).toBe('user');
  });

  it('leaves the source frozen through a failed retire and never thaws it after promotion', async () => {
    ctx.runtime.retire.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.runtime.freeze).toHaveBeenCalledWith(CANONICAL);
    expect(ctx.runtime.stop).toHaveBeenCalledWith(CANONICAL);
    expect(ctx.runtime.thaw).not.toHaveBeenCalled();
    expect(final?.state).toBe('done');
  });

  it('fails closed as update_failed when the done transition loses its compare-and-set', async () => {
    const realTransition = ctx.repository.transitionAgentUpdate.getMockImplementation()!;
    ctx.repository.transitionAgentUpdate.mockImplementation(async (...args: Parameters<typeof realTransition>) =>
      args[2] === 'done' ? false : realTransition(...args));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('done_transition_lost');
  });

  it('fails closed as update_failed when the row is missing at the done transition', async () => {
    const realGet = ctx.repository.getAgentUpdate.getMockImplementation()!;
    let hideOnce = true;
    ctx.repository.getAgentUpdate.mockImplementation(async (id: string) => {
      const row = await realGet(id);
      if (row?.state === 'resuming' && hideOnce) {
        hideOnce = false;
        return null;
      }
      return row;
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.repository.transitionAgentUpdate).not.toHaveBeenCalledWith(created.data.id, expect.anything(), 'done', expect.anything());
    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('done_row_missing');
  });

  it('records the source resolved at execute time, not the one current when the update was requested', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    ctx.repository.sessions.get('sess-old')!.status = 'stopped';
    ctx.repository.sessions.set('sess-new', { id: 'sess-new', agentId: AGENT, status: 'running', runtimeRef: CANONICAL, imageDigest: OLD_DIGEST });
    ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.sourceSessionId).toBe('sess-new');
  });

  it('refuses a stopped-source update before any side effect, with no repository writes and no runtime calls', async () => {
    ctx.repository.sessions.get('sess-old')!.status = 'stopped';
    ctx.repository.agent.status = 'stopped';

    const result = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_stopped_source_unsupported' }),
    });
    expect(ctx.repository.updates.size).toBe(0);
    for (const write of [
      'createAgentUpdate', 'transitionAgentUpdate', 'requestAgentUpdateCancel', 'createSession', 'updateSession',
      'promoteStandbySession', 'pauseAgentForUpdate', 'resumeAfterUpdate',
    ] as const) {
      expect(ctx.repository[write]).not.toHaveBeenCalled();
    }
    for (const call of Object.values(ctx.runtime)) {
      if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled();
    }
    expect(ctx.redis.set).not.toHaveBeenCalled();
  });

  it('accepts a stopped Nomad-source update as done with a no-workspace marker and no runtime work', async () => {
    ctx = setup({ runtimeBackend: 'nomad' });
    ctx.repository.sessions.get('sess-old')!.status = 'stopped';
    ctx.repository.agent.status = 'stopped';

    const result = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.state).toBe('done');
    expect(result.data.meta).toMatchObject({ noWorkspaceToCarryOver: true, sourceKind: 'stopped' });
    expect(ctx.repository.withAgentLock).toHaveBeenCalledWith(AGENT, expect.any(Function));
    for (const call of Object.values(ctx.runtime)) {
      if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled();
    }
  });
});

