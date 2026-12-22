import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgentUpdateOrchestrator, isAgentUpdateLive } from './agent-update-orchestrator.js';
import { BillingRefusedError } from './handover.js';

const logError = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());
const logInfo = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ error: logError, warn: logWarn, info: logInfo, debug: vi.fn() }),
}));

const AGENT = 'agent-001';
const CANONICAL = 'herobids-agent-agent-001';
const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'b'.repeat(64)}`;
const OLD_TAG_REF = 'ghcr.io/poshjosh/herobids-agent:sha-old1234';
const NEW_TAG_REF = 'ghcr.io/poshjosh/herobids-agent:sha-new5678';
const ENTRY = { path: 'notes/plan.md', size: 10, sha256: 'c'.repeat(64) };

type Session = {
  id: string;
  agentId: string;
  status: string;
  runtimeRef: string | null;
  imageRef: string | null;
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
  updatedAt: Date;
  meta: Record<string, unknown>;
};

const MOVED_PIN = { skillId: 'file-management', fromRevisionId: 'file-management:1', toRevisionId: 'file-management:2' };
const PRE_PROMOTION = ['requested', 'starting_candidate', 'transferring', 'verifying'];
const TERMINAL = ['done', 'failed', 'cancelled', 'update_failed'];
const CURRENT = ['starting', 'launching', 'running', 'unhealthy'];

/** In-memory stand-in for the repository methods the orchestrator and handover call. Mirrors their CAS rules. */
function makeRepository() {
  const sessions = new Map<string, Session>();
  const updates = new Map<string, UpdateRow>();
  /** The agent row's pause facts. Pause and resume mirror the repository's compare-and-set rules. */
  const agent: { status: string; pauseState: { reason: string; requestedBy: string; pausedAt?: string } | null } = {
    status: 'active', pauseState: null,
  };
  let seq = 0;

  const repo = {
    sessions, updates, agent,
    pauseAgentForUpdate: vi.fn(async () => {
      if (agent.status !== 'active') return false;
      agent.status = 'paused';
      agent.pauseState = { reason: 'software_update', requestedBy: 'system' };
      return true;
    }),
    repinSystemSkillAssignments: vi.fn(async (_agentId: string, _skillIds: readonly string[]) => [MOVED_PIN]),
    restoreSkillAssignments: vi.fn(async (_agentId: string, moves: readonly (typeof MOVED_PIN)[]) => [...moves]),
    recordSkillPinMoves: vi.fn(async (id: string, moves: readonly (typeof MOVED_PIN)[]) => {
      const row = updates.get(id);
      if (!row) return false;
      row.meta = { ...row.meta, skillPinMoves: moves };
      return true;
    }),
    mergeAgentUpdateMeta: vi.fn(async (id: string, meta: Record<string, unknown>) => {
      const row = updates.get(id);
      if (!row) return false;
      row.meta = { ...row.meta, ...meta };
      return true;
    }),
    resumeAgentAfterUpdate: vi.fn(async () => {
      if (agent.status !== 'paused' || agent.pauseState?.reason !== 'software_update' || agent.pauseState.requestedBy !== 'system') return false;
      agent.status = 'active';
      agent.pauseState = null;
      return true;
    }),
    getUserPauseState: vi.fn(async () => {
      const pause = agent.pauseState;
      if (agent.status !== 'paused' || !pause || pause.requestedBy !== 'user') return null;
      return { ...pause };
    }),
    // Mirrors the repository transaction: the `done` transition and the pause lift apply together or not at all.
    completeApplyEditsUpdate: vi.fn(async (
      id: string, _agentId: string, from: string,
      patch: Partial<UpdateRow> & { meta?: Record<string, unknown> },
      snapshot: { reason: string; requestedBy: string; pausedAt: string },
    ) => {
      const row = updates.get(id);
      if (!row || row.state !== from) return { outcome: 'lost' as const };
      const { meta, ...fields } = patch;
      Object.assign(row, fields, { state: 'done', updatedAt: new Date() }, meta ? { meta: { ...row.meta, ...meta } } : {});
      if (agent.status === 'paused' && JSON.stringify(agent.pauseState) === JSON.stringify(snapshot)) {
        agent.status = 'active';
        agent.pauseState = null;
        return { outcome: 'done' as const, lift: 'lifted' as const };
      }
      return { outcome: 'done' as const, lift: agent.status === 'paused' ? 'pause_changed' as const : 'not_paused' as const };
    }),
    createSession: vi.fn(async (input: { agentId: string; status: string }) => {
      const id = `sess-${++seq}`;
      sessions.set(id, { id, agentId: input.agentId, status: input.status, runtimeRef: null, imageRef: null, imageDigest: null });
      return id;
    }),
    updateSession: vi.fn(async (id: string, patch: Partial<Session>) => {
      const s = sessions.get(id);
      if (s) Object.assign(s, patch);
    }),
    getSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    getCurrentSession: vi.fn(async (agentId: string) =>
      [...sessions.values()].find((s) => s.agentId === agentId && CURRENT.includes(s.status)) ?? null),
    promoteStandbySession: vi.fn(async (input: { fromSessionId: string; toSessionId: string; imageRef: string | null; imageDigest: string | null; runtimeRef: string }) => {
      const from = sessions.get(input.fromSessionId);
      if (!from) return { ok: false as const, reason: 'stale_from_session' };
      if (!CURRENT.includes(from.status)) return { ok: false as const, reason: 'stale_from_session' };
      from.status = 'stopped';
      const to = sessions.get(input.toSessionId);
      if (to) Object.assign(to, { status: 'running', imageRef: input.imageRef, imageDigest: input.imageDigest, runtimeRef: input.runtimeRef });
      return { ok: true as const };
    }),
    createAgentUpdate: vi.fn(async (input: { id: string; agentId: string; sourceSessionId: string; targetImageRef: string | null; meta?: Record<string, unknown> }) => {
      const active = [...updates.values()].find((u) => u.agentId === input.agentId && !TERMINAL.includes(u.state));
      if (active) return { update: active, created: false };
      const row: UpdateRow = {
        id: input.id, agentId: input.agentId, state: 'requested', sourceSessionId: input.sourceSessionId,
        targetImageRef: input.targetImageRef, rollbackSessionId: null, failureReason: null,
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
        // Docker reports an image ID. A Nomad tag or digest ref reports no bare digest here.
        imageRef: config.image ?? NEW_DIGEST,
        imageDigest: (config.image ?? NEW_DIGEST).startsWith('sha256:') ? (config.image ?? NEW_DIGEST) : null,
        runtimeRef,
      });
    }),
    computeWorkspaceManifest: vi.fn(async (ref: string) => ok(workspaces.get(ref) ?? [])),
    transferWorkspace: vi.fn(async (src: string, dst: string) => {
      workspaces.set(dst, [...(workspaces.get(src) ?? [])]);
      return ok({ bytes: 10 });
    }),
    stop: vi.fn(async () => ok(undefined)),
    retire: vi.fn(async (ref: string) => {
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

function setup(options: { workspaceQuotaBytes?: number; runtimeBackend?: string } = {}) {
  const workspaces = new Map<string, typeof ENTRY[]>();
  const repository = makeRepository();
  const runtime = makeRuntime(workspaces);
  const buildCandidateConfig = vi.fn((sessionId: string, shortId: string, image?: string) => ({
    agentId: AGENT, sessionId, updateShortId: shortId, image: image ?? NEW_DIGEST,
  }) as never);
  const orchestrator = new AgentUpdateOrchestrator({
    runtime: runtime as never,
    repository: repository as never,
    buildCandidateConfig,
    workspaceQuotaBytes: options.workspaceQuotaBytes !== undefined ? () => options.workspaceQuotaBytes! : undefined,
    runtimeBackend: options.runtimeBackend ?? 'docker',
  });

  repository.sessions.set('sess-old', {
    id: 'sess-old', agentId: AGENT, status: 'running', runtimeRef: CANONICAL, imageRef: OLD_TAG_REF, imageDigest: OLD_DIGEST,
  });
  workspaces.set(CANONICAL, [ENTRY]);
  return { orchestrator, repository, runtime, buildCandidateConfig, workspaces };
}

/** Makes the forward rename fail on every attempt, so the candidate is promoted but the update must reverse. */
function failForwardRename(ctx: ReturnType<typeof setup>): void {
  let forwardRenameFailures = 3;
  ctx.runtime.rename.mockImplementation(async (ref: string, name: string) => {
    if (name === CANONICAL && forwardRenameFailures > 0) {
      forwardRenameFailures -= 1;
      return { ok: false as const, error: { code: 'rename_failed', message: 'rename refused' } };
    }
    ctx.workspaces.set(name, ctx.workspaces.get(ref) ?? []);
    ctx.workspaces.delete(ref);
    return { ok: true as const, data: name };
  });
}

describe('AgentUpdateOrchestrator', () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it('runs an active-source update to done, removing the replaced runtime and no rollback deadline', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(final?.promotedSessionId).toBeTruthy();
    expect(final?.targetImageDigest).toBe(NEW_DIGEST);
    expect(final?.meta).toMatchObject({ sourceRetired: true });
    expect(ctx.runtime.retire).toHaveBeenCalledWith(CANONICAL);
    expect(ctx.runtime.retire.mock.invocationCallOrder[0]).toBeLessThan(ctx.runtime.rename.mock.invocationCallOrder[0]!);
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

  it('cancels a requested update before promotion without starting a candidate', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    const cancelled = await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');
    expect(cancelled.ok).toBe(true);

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('cancelled');
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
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

  it('ends a requested update that was cancelled before the poll claimed it', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');
    const execute = vi.spyOn(ctx.orchestrator, 'executeUpdate');

    await ctx.orchestrator.reconcileAgentUpdates();

    expect(execute).not.toHaveBeenCalled();
    expect(ctx.repository.updates.get(created.data.id)!.state).toBe('cancelled');
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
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

  it('refuses an oversized workspace before starting a candidate', async () => {
    ctx = setup({ workspaceQuotaBytes: 5 });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_workspace_too_large');
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
    expect(ctx.runtime.transferWorkspace).not.toHaveBeenCalled();
  });

  it('moves system skills to current revisions before the candidate starts', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(ctx.repository.repinSystemSkillAssignments).toHaveBeenCalledTimes(1);
    const [agentId, skillIds] = ctx.repository.repinSystemSkillAssignments.mock.calls[0]!;
    expect(agentId).toBe(AGENT);
    expect(skillIds).toContain('file-management');
    expect(skillIds).not.toContain('base');
    const repinOrder = ctx.repository.repinSystemSkillAssignments.mock.invocationCallOrder[0]!;
    expect(repinOrder).toBeLessThan(ctx.buildCandidateConfig.mock.invocationCallOrder[0]!);
    expect(repinOrder).toBeLessThan(ctx.runtime.startCandidate.mock.invocationCallOrder[0]!);
  });

  it('continues the update when re-pinning system skills fails', async () => {
    ctx.repository.repinSystemSkillAssignments.mockRejectedValueOnce(new Error('db down'));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(ctx.runtime.startCandidate).toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: AGENT, error: expect.anything() }),
      expect.stringContaining('system skills'),
    );
  });

  it('does not re-pin when the workspace is too large', async () => {
    ctx = setup({ workspaceQuotaBytes: 5 });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.repository.repinSystemSkillAssignments).not.toHaveBeenCalled();
    expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
  });

  it('does not re-pin when the agent is not running', async () => {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    ctx.repository.agent.status = 'stopped';

    await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.repository.repinSystemSkillAssignments).not.toHaveBeenCalled();
    expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
  });

  describe('restoring the system skill pins', () => {
    async function runUpdate() {
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
      if (!created.ok) throw new Error('setup failed');
      return { id: created.data.id, final: await ctx.orchestrator.executeUpdate(created.data.id) };
    }

    const failTransfer = () => ctx.runtime.transferWorkspace.mockImplementation(async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy refused' },
    }));

    it('restores the moved pins when the handover fails before promotion', async () => {
      failTransfer();

      const { final } = await runUpdate();

      expect(final?.state).toBe('failed');
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
    });

    it('restores the moved pins when the update is cancelled after the re-pin', async () => {
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
      if (!created.ok) throw new Error('setup failed');
      ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
        ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
        await ctx.orchestrator.cancelUpdate(created.data.id, 'user-1');
        return { ok: true as const, data: { bytes: 10 } };
      });

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.state).toBe('cancelled');
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
    });

    it('restores the moved pins after a successful rollback, and the reverse handover does not re-pin', async () => {
      failForwardRename(ctx);

      const { final } = await runUpdate();

      expect(final?.state).toBe('failed');
      expect(ctx.repository.repinSystemSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
    });

    it('restores the pins before the reverse candidate config is built, and the reverse never re-pins', async () => {
      failForwardRename(ctx);

      const { final } = await runUpdate();

      expect(final?.failureReason).toBe('rolled_back_after_rename');
      expect(ctx.buildCandidateConfig).toHaveBeenCalledTimes(2);
      const restoreOrder = ctx.repository.restoreSkillAssignments.mock.invocationCallOrder[0]!;
      expect(restoreOrder).toBeGreaterThan(ctx.buildCandidateConfig.mock.invocationCallOrder[0]!);
      expect(restoreOrder).toBeLessThan(ctx.buildCandidateConfig.mock.invocationCallOrder[1]!);
      expect(ctx.repository.repinSystemSkillAssignments).toHaveBeenCalledTimes(1);
    });

    it('restores the moved pins when the run crashes after the re-pin, while the update is still live', async () => {
      let liveDuringRestore: boolean | undefined;
      let updateId = '';
      ctx.repository.restoreSkillAssignments.mockImplementationOnce(async (_agentId, moves) => {
        liveDuringRestore = isAgentUpdateLive(updateId);
        return [...moves];
      });
      ctx.buildCandidateConfig.mockImplementationOnce(() => { throw new Error('config build crashed'); });
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
      if (!created.ok) throw new Error('setup failed');
      updateId = created.data.id;

      await ctx.orchestrator.executeUpdate(updateId);

      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
      expect(liveDuringRestore).toBe(true);
      expect(isAgentUpdateLive(updateId)).toBe(false);
    });

    it('leaves the pins when the update succeeds', async () => {
      const { final } = await runUpdate();

      expect(final?.state).toBe('done');
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
    });

    it('leaves the pins and warns when the promotion outcome is unknown', async () => {
      ctx.repository.promoteStandbySession.mockRejectedValue(new Error('connection lost'));
      ctx.repository.getSession.mockRejectedValue(new Error('connection lost'));

      const { final } = await runUpdate();

      expect(final?.failureReason).toBe('promote_unknown');
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'promote_unknown', count: 1, skillIds: ['file-management'] }),
        expect.stringContaining('left system skill pins'),
      );
    });

    it('moves the pins forward again and warns when the reverse handover then fails', async () => {
      ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
      const { final } = await runUpdate();
      expect(final?.failureReason).toBe('reverse_failed');
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(2);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenLastCalledWith(AGENT, [
        { skillId: MOVED_PIN.skillId, fromRevisionId: MOVED_PIN.toRevisionId, toRevisionId: MOVED_PIN.fromRevisionId },
      ]);
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT }),
        expect.stringContaining('re-applied system skill pins'),
      );
      expect(final?.meta?.['skillPinsLeftReason']).toBe('reverse_failed');
    });
    it('warns and keeps the update outcome when moving the pins forward again fails', async () => {
      ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
      ctx.repository.restoreSkillAssignments
        .mockImplementationOnce(async (_agentId, moves) => [...moves])
        .mockRejectedValueOnce(new Error('db down'));
      const { final } = await runUpdate();
      expect(final?.failureReason).toBe('reverse_failed');
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT, error: expect.anything() }),
        expect.stringContaining('could not re-apply'),
      );
    });
    it('records the moved pins on the update row right after the re-pin', async () => {
      let recordedDuringTransfer: unknown;
      ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
        recordedDuringTransfer = [...ctx.repository.updates.values()][0]?.meta['skillPinMoves'];
        ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
        return { ok: true as const, data: { bytes: 10 } };
      });
      const { id, final } = await runUpdate();
      expect(final?.state).toBe('done');
      expect(ctx.repository.recordSkillPinMoves).toHaveBeenCalledWith(id, [MOVED_PIN]);
      expect(recordedDuringTransfer).toEqual([MOVED_PIN]);
      expect(final?.meta?.['skillPinMoves']).toEqual([MOVED_PIN]);
    });
    it('records nothing when no pin was moved', async () => {
      ctx.repository.repinSystemSkillAssignments.mockResolvedValueOnce([]);
      await runUpdate();
      expect(ctx.repository.recordSkillPinMoves).not.toHaveBeenCalled();
    });
    it('undoes the moved pins at once when they cannot be recorded', async () => {
      ctx.repository.recordSkillPinMoves.mockRejectedValueOnce(new Error('db down'));
      const { final } = await runUpdate();
      expect(final?.state).toBe('done');
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT, error: expect.anything() }),
        expect.stringContaining('could not record moved system skill pins'),
      );
    });
    it('restores the pins recorded on the update row, not the ones the repin returned', async () => {
      const recorded = { skillId: 'browser', fromRevisionId: 'browser:1', toRevisionId: 'browser:3' };
      ctx.repository.recordSkillPinMoves.mockImplementationOnce(async (id: string) => {
        const row = ctx.repository.updates.get(id);
        if (row) row.meta = { ...row.meta, skillPinMoves: [recorded] };
        return true;
      });
      failTransfer();
      await runUpdate();
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [recorded]);
    });
    it('stamps the restore on the update row', async () => {
      failTransfer();
      const { id } = await runUpdate();
      expect(ctx.repository.updates.get(id)?.meta['skillPinsRestoredAt']).toEqual(expect.any(String));
    });
    it('ignores recorded pins in an invalid shape and warns', async () => {
      ctx.repository.recordSkillPinMoves.mockImplementationOnce(async (id: string) => {
        const row = ctx.repository.updates.get(id);
        if (row) row.meta = { ...row.meta, skillPinMoves: [{ skillId: 7 }] };
        return true;
      });
      failTransfer();
      const { final } = await runUpdate();
      expect(final?.state).toBe('failed');
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT }),
        expect.stringContaining('malformed recorded skill pin moves'),
      );
    });
    it('logs a restore failure and keeps the update outcome', async () => {
      ctx.repository.restoreSkillAssignments.mockRejectedValueOnce(new Error('db down'));
      failTransfer();

      const { final } = await runUpdate();

      expect(final?.state).toBe('failed');
      expect(final?.failureReason).toBe('agent.update_workspace_transfer_failed');
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: AGENT, error: expect.anything() }),
        expect.stringContaining('restore system skill pins'),
      );
      expect(ctx.repository.agent).toMatchObject({ status: 'active', pauseState: null });
    });
  });

  it('records the workspace size and the limit on the row when it refuses an oversized workspace', async () => {
    ctx = setup({ workspaceQuotaBytes: 5 });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.meta).toMatchObject({ workspaceBytes: ENTRY.size, workspaceLimitBytes: 5 });
  });

  it('records no size on a failure that is not about the workspace size', async () => {
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
      return { ok: true as const, data: { bytes: 10 } };
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.failureReason).toBe('agent.update_agent_busy');
    expect(final?.meta).not.toHaveProperty('workspaceBytes');
    expect(final?.meta).not.toHaveProperty('workspaceLimitBytes');
  });

  it('fails with agent.update_agent_busy when the agent writes during the copy, without retrying', async () => {
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
      return { ok: true as const, data: { bytes: 10 } };
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_agent_busy');
    expect(ctx.runtime.transferWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.runtime.startCandidate).toHaveBeenCalledTimes(1);
    expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(ctx.repository.sessions.get('sess-old')!.status).toBe('running');
  });

  it('records the candidate session on the update row as soon as the candidate starts, so recovery can end it after a crash', async () => {
    // The run is mid-transfer when it reads this, as it is when a worker dies.
    let midTransfer: { state: string; candidateSessionId: string | null; standbyId: string | undefined } | null = null;
    ctx.runtime.transferWorkspace.mockImplementationOnce(async () => {
      const [row] = [...ctx.repository.updates.values()];
      const standby = [...ctx.repository.sessions.values()].find((session) => session.status === 'standby');
      midTransfer = { state: row!.state, candidateSessionId: row!.candidateSessionId ?? null, standbyId: standby?.id };
      return { ok: true as const, data: { bytes: 10 } };
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(midTransfer).toEqual({ state: 'transferring', candidateSessionId: expect.any(String), standbyId: expect.any(String) });
    expect(midTransfer!.candidateSessionId).toBe(midTransfer!.standbyId);
    expect(final?.state).toBe('done');
    expect(final?.candidateSessionId).toBe(final?.promotedSessionId);
  });

  it.each([
    ['the size pre-check read', 'preCheck'],
    ['the copy itself', 'transfer'],
  ])('fails with agent.update_agent_busy when the source tar reports a changed file during %s', async (_where, where) => {
    const changed = {
      ok: false as const,
      error: { code: 'runtime.workspace_changed', message: 'workspace changed while it was read' },
    };
    if (where === 'preCheck') ctx.runtime.computeWorkspaceManifest.mockResolvedValueOnce(changed as never);
    else ctx.runtime.transferWorkspace.mockResolvedValueOnce(changed as never);
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');
    const final = await ctx.orchestrator.executeUpdate(created.data.id);
    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_agent_busy');
    expect(ctx.runtime.transferWorkspace).toHaveBeenCalledTimes(where === 'preCheck' ? 0 : 1);
    expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(ctx.repository.sessions.get('sess-old')!.status).toBe('running');
  });
  it('retries a failed copy once with a clean candidate and completes', async () => {
    ctx.runtime.transferWorkspace.mockImplementationOnce(async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy interrupted' },
    }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(ctx.runtime.startCandidate).toHaveBeenCalledTimes(2);
    expect(ctx.runtime.discardCandidate).toHaveBeenCalledTimes(1);
  });

  it('fails with agent.update_workspace_transfer_failed when the copy fails twice', async () => {
    ctx.runtime.transferWorkspace.mockImplementation(async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy refused' },
    }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_workspace_transfer_failed');
    expect(ctx.runtime.transferWorkspace).toHaveBeenCalledTimes(2);
    expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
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
    expect(ctx.runtime.startCandidate).toHaveBeenLastCalledWith(
      expect.objectContaining({ updateShortId: expect.stringMatching(/^[0-9a-f]{8}$/) }),
    );
  });

  it('reports update_failed and keeps the old runtime when the reverse handover also fails', async () => {
    ctx.runtime.rename.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_failed');
    expect(final?.meta['errorStage']).toBe('rename');
    expect(final?.meta).not.toHaveProperty('errorMessage');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: created.data.id }),
      expect.any(String),
    );
  });

  it('holds the update for the operator when the reverse handover has no previous image to roll back to', async () => {
    ctx.repository.sessions.get('sess-old')!.imageDigest = null;
    ctx.repository.sessions.get('sess-old')!.imageRef = null;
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

  it('reverse-hands over on Docker by the image ref when the previous session recorded no digest', async () => {
    ctx.repository.sessions.get('sess-old')!.imageDigest = null;
    failForwardRename(ctx);
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.failureReason).toBe('rolled_back_after_rename');
    expect(ctx.buildCandidateConfig).toHaveBeenLastCalledWith(final!.rollbackSessionId, expect.any(String), OLD_TAG_REF);
  });

  describe('a source session launched before runtime refs were recorded (runtimeRef is null)', () => {
    it.each([
      ['docker', CANONICAL],
      ['nomad', `agent-${AGENT}`],
    ])('derives the %s ref and hands it to the handover instead of failing as unreadable', async (backend, derivedRef) => {
      ctx = setup({ runtimeBackend: backend });
      ctx.repository.sessions.get('sess-old')!.runtimeRef = null;
      ctx.workspaces.delete(CANONICAL);
      ctx.workspaces.set(derivedRef, [ENTRY]);
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.state).toBe('done');
      expect(ctx.runtime.computeWorkspaceManifest).toHaveBeenCalledWith(derivedRef);
      expect(ctx.runtime.transferWorkspace).toHaveBeenCalledWith(derivedRef, expect.any(String));
      expect(ctx.runtime.retire).toHaveBeenCalledWith(derivedRef);
      expect(ctx.repository.agent).toMatchObject({ status: 'active', pauseState: null });
    });

    it('still fails as unreadable when the backend has no canonical name to derive', async () => {
      ctx = setup({ runtimeBackend: 'stub' });
      ctx.repository.sessions.get('sess-old')!.runtimeRef = null;
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.failureReason).toBe('agent.update_source_unreadable');
      expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
    });
  });

  describe('on Nomad, where the image ref is the version identity', () => {
    beforeEach(() => {
      ctx = setup({ runtimeBackend: 'nomad' });
    });

    it('promotes a tag-pinned update, recording the ref on the session and no digest', async () => {
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1', targetImageRef: NEW_TAG_REF });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.state).toBe('done');
      const promoted = ctx.repository.sessions.get(final!.promotedSessionId!);
      expect(promoted).toMatchObject({ status: 'running', imageRef: NEW_TAG_REF, imageDigest: null });
    });

    it('reverts a tag-pinned source to its recorded ref when the forward update fails after promotion', async () => {
      const source = ctx.repository.sessions.get('sess-old')!;
      source.imageDigest = null;
      failForwardRename(ctx);
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1', targetImageRef: NEW_TAG_REF });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.state).toBe('failed');
      expect(final?.failureReason).toBe('rolled_back_after_rename');
      expect(ctx.buildCandidateConfig).toHaveBeenLastCalledWith(final!.rollbackSessionId, expect.any(String), OLD_TAG_REF);
      expect(ctx.repository.sessions.get(final!.rollbackSessionId!)).toMatchObject({ status: 'running', imageRef: OLD_TAG_REF });
    });

    it('reverts a digest-pinned source to its ref, never to the bare digest', async () => {
      const digestRef = `ghcr.io/poshjosh/herobids-agent@${OLD_DIGEST}`;
      const source = ctx.repository.sessions.get('sess-old')!;
      source.imageRef = digestRef;
      failForwardRename(ctx);
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1', targetImageRef: NEW_TAG_REF });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.failureReason).toBe('rolled_back_after_rename');
      expect(ctx.buildCandidateConfig).toHaveBeenLastCalledWith(final!.rollbackSessionId, expect.any(String), digestRef);
    });

    it('holds the update for the operator when the source session recorded no ref', async () => {
      ctx.repository.sessions.get('sess-old')!.imageRef = null;
      failForwardRename(ctx);
      const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1', targetImageRef: NEW_TAG_REF });
      if (!created.ok) throw new Error('setup failed');

      const final = await ctx.orchestrator.executeUpdate(created.data.id);

      expect(final?.state).toBe('update_failed');
      expect(final?.failureReason).toBe('reverse_unavailable');
    });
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

  it('falls back to stop when retire fails after promotion, and still completes', async () => {
    ctx.runtime.retire.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.runtime.stop).toHaveBeenCalledWith(CANONICAL);
    expect(final?.state).toBe('done');
    expect(final?.meta['sourceStillRunning']).toBe(false);
  });

  it('completes as done with sourceStillRunning when both retire and stop fail after promotion', async () => {
    ctx.runtime.retire.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } }));
    ctx.runtime.stop.mockImplementation(async () => ({ ok: false as const, error: { code: 'docker.stop_failed', message: 'docker down' } }));
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(final?.meta['sourceStillRunning']).toBe(true);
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
      if (row?.state === 'retiring' && hideOnce) {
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

  it('refuses an update for a stopped agent with agent.update_not_running and no writes or runtime calls', async () => {
    ctx.repository.sessions.get('sess-old')!.status = 'stopped';

    const result = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'agent.update_not_running' }),
    });
    expect(ctx.repository.updates.size).toBe(0);
    for (const write of [
      'createAgentUpdate', 'transitionAgentUpdate', 'requestAgentUpdateCancel', 'createSession', 'updateSession',
      'promoteStandbySession',
    ] as const) {
      expect(ctx.repository[write]).not.toHaveBeenCalled();
    }
    for (const call of Object.values(ctx.runtime)) {
      if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled();
    }
  });
});


describe('AgentUpdateOrchestrator pause during an update', () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    logError.mockClear();
    ctx = setup();
  });

  async function request(targetImageRef?: string): Promise<string> {
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1', targetImageRef });
    if (!created.ok) throw new Error('setup failed');
    return created.data.id;
  }

  const expectResumed = () => expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
  const expectStillPausedByUpdate = () => {
    expect(ctx.repository.agent.status).toBe('paused');
    expect(ctx.repository.agent.pauseState).toEqual({ reason: 'software_update', requestedBy: 'system' });
  };
  const expectOperatorAlert = (updateId: string, reason: string) =>
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId, agentId: AGENT, reason }),
      expect.any(String),
    );

  it('pauses the agent before the size pre-check and before any candidate starts', async () => {
    const statusAt: Record<string, string> = {};
    const realManifest = ctx.runtime.computeWorkspaceManifest.getMockImplementation()!;
    ctx.runtime.computeWorkspaceManifest.mockImplementationOnce(async (...args: Parameters<typeof realManifest>) => {
      statusAt['preCheck'] = ctx.repository.agent.status;
      return realManifest(...args);
    });
    const realStart = ctx.runtime.startCandidate.getMockImplementation()!;
    ctx.runtime.startCandidate.mockImplementationOnce(async (...args: Parameters<typeof realStart>) => {
      statusAt['startCandidate'] = ctx.repository.agent.status;
      return realStart(...args);
    });

    await ctx.orchestrator.executeUpdate(await request());

    expect(statusAt).toEqual({ preCheck: 'paused', startCandidate: 'paused' });
    expect(ctx.repository.pauseAgentForUpdate).toHaveBeenCalledTimes(1);
    expect(ctx.repository.pauseAgentForUpdate).toHaveBeenCalledWith(AGENT);
  });

  it.each([
    ['stopped', null],
    ['paused', { reason: 'user', requestedBy: 'user-1' }],
  ])('fails with agent.update_not_running before any side effect when the agent is %s, leaving it untouched', async (status, pauseState) => {
    ctx.repository.agent.status = status;
    ctx.repository.agent.pauseState = pauseState;
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_not_running');
    expect(ctx.repository.agent).toEqual({ status, pauseState });
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.createSession).not.toHaveBeenCalled();
    for (const call of Object.values(ctx.runtime)) {
      if (vi.isMockFunction(call)) expect(call).not.toHaveBeenCalled();
    }
  });

  it('resumes the agent after the old runtime is retired when the update succeeds', async () => {
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('done');
    expectResumed();
    const [resumeOrder] = ctx.repository.resumeAgentAfterUpdate.mock.invocationCallOrder;
    expect(resumeOrder).toBeGreaterThan(ctx.runtime.retire.mock.invocationCallOrder[0]!);
    expect(ctx.repository.resumeAgentAfterUpdate).toHaveBeenCalledTimes(1);
  });

  it('resumes the agent when the update fails before promotion', async () => {
    ctx.runtime.transferWorkspace.mockImplementation((async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy refused' },
    })) as never);

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.failureReason).toBe('agent.update_workspace_transfer_failed');
    expectResumed();
  });

  it('resumes the agent when an oversized workspace is refused', async () => {
    ctx = setup({ workspaceQuotaBytes: 5 });

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.failureReason).toBe('agent.update_workspace_too_large');
    expectResumed();
  });

  it('resumes the agent when the agent was busy during the copy', async () => {
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
      return { ok: true as const, data: { bytes: 10 } };
    });

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.failureReason).toBe('agent.update_agent_busy');
    expectResumed();
  });

  it('resumes the agent when the update is cancelled mid-run', async () => {
    const updateId = await request();
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      await ctx.orchestrator.cancelUpdate(updateId, 'user-1');
      return { ok: true as const, data: { bytes: 10 } };
    });

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('cancelled');
    expectResumed();
  });

  it('resumes the agent when the run throws before promotion', async () => {
    ctx.runtime.computeWorkspaceManifest.mockRejectedValueOnce(new Error('docker socket closed'));

    const updateId = await request();
    await ctx.orchestrator.executeUpdate(updateId);

    expect(ctx.repository.updates.get(updateId)?.state).toBe('requested');
    expectResumed();
  });

  describe('when the candidate could not be removed before promotion', () => {
    const discardFails = (async () => ({ ok: false as const, error: { code: 'docker.discard_failed', message: 'daemon down' } })) as never;
    const makeBusy = () => ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
      return { ok: true as const, data: { bytes: 10 } };
    });

    it('keeps the agent paused, holds the update as update_failed and alerts the operator', async () => {
      makeBusy();
      ctx.runtime.discardCandidate.mockImplementation(discardFails);
      const updateId = await request();
      const final = await ctx.orchestrator.executeUpdate(updateId);
      expect(final?.state).toBe('update_failed');
      expect(final?.failureReason).toBe('candidate_may_remain');
      expect(final?.meta).toMatchObject({ errorCode: 'agent.update_handover_failed', errorStage: 'verify' });
      expectStillPausedByUpdate();
      expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
      expectOperatorAlert(updateId, 'candidate_may_remain');
      // The source was never touched and nothing was promoted.
      expect(ctx.runtime.retire).not.toHaveBeenCalled();
      expect(ctx.repository.promoteStandbySession).not.toHaveBeenCalled();
    });

    it('keeps the agent paused when a start error names a candidate job that cannot be discarded', async () => {
      ctx.runtime.startCandidate.mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'runtime.launch_failed', message: 'not ready', context: { runtimeRef: 'agent-agent-001-abcd1234' } },
      } as never);
      ctx.runtime.discardCandidate.mockImplementation(discardFails);
      const updateId = await request();
      const final = await ctx.orchestrator.executeUpdate(updateId);
      expect(final?.state).toBe('update_failed');
      expect(final?.failureReason).toBe('candidate_may_remain');
      expectStillPausedByUpdate();
      expectOperatorAlert(updateId, 'candidate_may_remain');
    });

    it('still resumes the agent when the discard succeeds', async () => {
      makeBusy();
      const final = await ctx.orchestrator.executeUpdate(await request());
      expect(final?.state).toBe('failed');
      expect(final?.failureReason).toBe('agent.update_agent_busy');
      expectResumed();
    });
  });
  it('resumes the agent when a failed handover is rolled back to the previous image', async () => {
    failForwardRename(ctx);

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('rolled_back_after_rename');
    expectResumed();
  });

  it('keeps the agent paused and alerts the operator when the reverse handover fails', async () => {
    ctx.runtime.rename.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.rename_failed', message: 'rename refused' } })) as never);
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.failureReason).toBe('reverse_failed');
    expectStillPausedByUpdate();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expectOperatorAlert(updateId, 'reverse_failed');
  });

  it('keeps the agent paused and alerts the operator when no reverse handover is possible', async () => {
    const source = ctx.repository.sessions.get('sess-old')!;
    source.imageDigest = null;
    source.imageRef = null;
    failForwardRename(ctx);
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.failureReason).toBe('reverse_unavailable');
    expectStillPausedByUpdate();
    expectOperatorAlert(updateId, 'reverse_unavailable');
  });

  it('keeps the agent paused and alerts the operator when the promotion outcome is unknown', async () => {
    ctx.repository.promoteStandbySession.mockRejectedValue(new Error('connection lost'));
    ctx.repository.getSession.mockRejectedValue(new Error('connection lost'));
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.failureReason).toBe('promote_unknown');
    expectStillPausedByUpdate();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expectOperatorAlert(updateId, 'promote_unknown');
  });

  it('keeps the agent paused and alerts the operator when the replaced runtime may still be running', async () => {
    ctx.runtime.retire.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } })) as never);
    ctx.runtime.stop.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.stop_failed', message: 'docker down' } })) as never);
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('done');
    expect(final?.meta?.['sourceStillRunning']).toBe(true);
    expectStillPausedByUpdate();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expectOperatorAlert(updateId, 'source_still_running');
  });

  it('keeps the agent paused and alerts the operator when the old allocation did not exit in time', async () => {
    ctx.runtime.retire.mockImplementation((async () => ({ ok: false as const, error: { code: 'runtime.stop_timeout', message: 'did not exit' } })) as never);
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('done');
    expect(final?.meta?.['sourceStillRunning']).toBe(true);
    expect(ctx.runtime.stop).not.toHaveBeenCalled();
    expectStillPausedByUpdate();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expectOperatorAlert(updateId, 'source_still_running');
  });

  it('resumes the agent when the old runtime was stopped though it could not be removed', async () => {
    ctx.runtime.retire.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } })) as never);

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('done');
    expect(final?.meta?.['sourceRetired']).toBe(false);
    expectResumed();
  });

  it('never resumes a user pause that replaced the update pause', async () => {
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.repository.agent.pauseState = { reason: 'user', requestedBy: 'user-1' };
      return { ok: true as const, data: { bytes: 10 } };
    });

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('done');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: { reason: 'user', requestedBy: 'user-1' } });
  });

  /** Call order of the first transition into `to`, to compare against the resume. */
  const transitionOrder = (to: string): number => {
    const index = ctx.repository.transitionAgentUpdate.mock.calls.findIndex((call) => call[2] === to);
    expect(index, `no transition to ${to}`).toBeGreaterThanOrEqual(0);
    return ctx.repository.transitionAgentUpdate.mock.invocationCallOrder[index]!;
  };
  const expectResumedBeforeTerminal = (to: string) => {
    expect(ctx.repository.resumeAgentAfterUpdate).toHaveBeenCalledTimes(1);
    const [resumeOrder] = ctx.repository.resumeAgentAfterUpdate.mock.invocationCallOrder;
    expect(resumeOrder).toBeLessThan(transitionOrder(to));
  };

  it('resumes the agent before the row goes failed when the update fails before promotion', async () => {
    ctx.runtime.transferWorkspace.mockImplementation((async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy refused' },
    })) as never);

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('failed');
    expectResumedBeforeTerminal('failed');
  });

  it('resumes the agent before the row goes done when the update succeeds', async () => {
    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('done');
    expectResumedBeforeTerminal('done');
  });

  it('resumes the agent before the row goes failed when the update is rolled back', async () => {
    failForwardRename(ctx);

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.failureReason).toBe('rolled_back_after_rename');
    expectResumedBeforeTerminal('failed');
  });

  /** The promotion commits but the call throws, so the old runtime was never touched and may still run. */
  const commitThenThrowOnForwardPromotion = () => {
    const realPromote = ctx.repository.promoteStandbySession.getMockImplementation()!;
    ctx.repository.promoteStandbySession.mockImplementationOnce(async (...args: Parameters<typeof realPromote>) => {
      await realPromote(...args);
      throw new Error('connection lost after commit');
    });
  };

  it('keeps the agent paused and alerts when the forward promotion committed with the old runtime possibly running, though the reverse handover succeeded', async () => {
    commitThenThrowOnForwardPromotion();
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.meta?.['forwardFailedStage']).toBe('promote');
    expect(final?.rollbackSessionId).toBeTruthy();
    expect(ctx.repository.sessions.get(final!.rollbackSessionId!)?.status).toBe('running');
    expectStillPausedByUpdate();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expectOperatorAlert(updateId, 'source_still_running');
  });

  it('records a held update_failed, not a rollback, when the reverse handover succeeded but the old runtime may still run', async () => {
    commitThenThrowOnForwardPromotion();

    const final = await ctx.orchestrator.executeUpdate(await request());

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_done_source_still_running');
    expect(final?.failureReason).not.toMatch(/^rolled_back_after_/);
    expect(final?.rollbackSessionId).toBeTruthy();
    expectStillPausedByUpdate();
  });

  it('records a held update_failed when the reverse handover leaves the promoted runtime running', async () => {
    failForwardRename(ctx);
    // Retire works for the forward source, then fails for the promoted runtime the reverse handover replaces.
    const realRetire = ctx.runtime.retire.getMockImplementation()!;
    ctx.runtime.retire.mockImplementationOnce(realRetire);
    ctx.runtime.retire.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.retire_failed', message: 'docker down' } })) as never);
    ctx.runtime.stop.mockImplementation((async () => ({ ok: false as const, error: { code: 'docker.stop_failed', message: 'docker down' } })) as never);
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('reverse_done_source_still_running');
    expectStillPausedByUpdate();
    expectOperatorAlert(updateId, 'source_still_running');
  });

  it('ends an update cancelled before it started without pausing the agent', async () => {
    const updateId = await request();
    await ctx.orchestrator.cancelUpdate(updateId, 'user-1');

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('cancelled');
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
    expect(ctx.runtime.computeWorkspaceManifest).not.toHaveBeenCalled();
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
  });

  it('judges a crash during promotion against the source resolved at execute time, not the one at request time', async () => {
    const updateId = await request();
    // The agent was relaunched after the request, so the source resolved at execute time is a different session.
    ctx.repository.sessions.get('sess-old')!.status = 'stopped';
    ctx.repository.sessions.set('sess-new', {
      id: 'sess-new', agentId: AGENT, status: 'running', runtimeRef: CANONICAL, imageRef: OLD_TAG_REF, imageDigest: OLD_DIGEST,
    });
    // The promotion is refused (nothing commits), then the run crashes while the row is still `promoting`.
    ctx.repository.promoteStandbySession.mockResolvedValueOnce({ ok: false as const, reason: 'stale_from_session' });
    const realGet = ctx.repository.getAgentUpdate.getMockImplementation()!;
    let crashOnce = true;
    ctx.repository.getAgentUpdate.mockImplementation(async (id: string) => {
      const row = await realGet(id);
      if (row?.state === 'promoting' && crashOnce) {
        crashOnce = false;
        throw new Error('connection reset');
      }
      return row;
    });

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.sourceSessionId).toBe('sess-new');
    expect(final?.state).toBe('promoting');
    expect(final?.failureReason).not.toBe('crashed_after_promotion');
    expectResumed();
  });

  it('still closes the update when the resume itself fails, leaving the agent paused with an alert', async () => {
    ctx.repository.resumeAgentAfterUpdate.mockRejectedValue(new Error('db down'));
    const updateId = await request();

    const final = await ctx.orchestrator.executeUpdate(updateId);

    expect(final?.state).toBe('done');
    expectStillPausedByUpdate();
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId }),
      'agent resume failed; agent left paused',
    );
  });

  describe('system skill pins on paths that end in a hold', () => {
    it('restores the pins when the candidate may remain', async () => {
      ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
        ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
        ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
        return { ok: true as const, data: { bytes: 10 } };
      });
      ctx.runtime.discardCandidate.mockImplementation((async () => ({
        ok: false as const, error: { code: 'docker.discard_failed', message: 'daemon down' },
      })) as never);

      const final = await ctx.orchestrator.executeUpdate(await request());

      expect(final?.failureReason).toBe('candidate_may_remain');
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledTimes(1);
      expect(ctx.repository.restoreSkillAssignments).toHaveBeenCalledWith(AGENT, [MOVED_PIN]);
    });

    it('leaves the pins and logs when the run crashes after promotion', async () => {
      const realTransition = ctx.repository.transitionAgentUpdate.getMockImplementation()!;
      ctx.repository.transitionAgentUpdate.mockImplementation(async (...args: Parameters<typeof realTransition>) => {
        if (args[2] === 'done') throw new Error('connection reset');
        return realTransition(...args);
      });

      const final = await ctx.orchestrator.executeUpdate(await request());

      expect(final?.failureReason).toBe('crashed_after_promotion');
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'crashed_after_promotion', count: 1, skillIds: ['file-management'] }),
        expect.stringContaining('left system skill pins'),
      );
    });

    it('leaves the pins and logs when no reverse handover is possible', async () => {
      const source = ctx.repository.sessions.get('sess-old')!;
      source.imageDigest = null;
      source.imageRef = null;
      failForwardRename(ctx);

      const final = await ctx.orchestrator.executeUpdate(await request());

      expect(final?.failureReason).toBe('reverse_unavailable');
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'reverse_unavailable', count: 1 }),
        expect.stringContaining('left system skill pins'),
      );
    });

    it('alerts, logs the pins left and returns null when the crash handler itself throws', async () => {
      const realTransition = ctx.repository.transitionAgentUpdate.getMockImplementation()!;
      ctx.repository.transitionAgentUpdate.mockImplementation(async (...args: Parameters<typeof realTransition>) => {
        if (args[2] !== 'done') return realTransition(...args);
        ctx.repository.getCurrentSession.mockRejectedValue(new Error('db down'));
        throw new Error('connection reset');
      });
      const updateId = await request();

      const final = await ctx.orchestrator.executeUpdate(updateId);

      expect(final).toBeNull();
      expect(ctx.repository.restoreSkillAssignments).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ alert: 'operator_action_required', updateId, agentId: AGENT, error: expect.anything() }),
        expect.stringContaining('crash handler failed'),
      );
      expect(logWarn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'crash_handler_failed', count: 1 }),
        expect.stringContaining('left system skill pins'),
      );
      expect(isAgentUpdateLive(updateId)).toBe(false);
    });
  });
});

describe('AgentUpdateOrchestrator apply-edits from a user pause', () => {
  const USER_PAUSE = { reason: 'user', requestedBy: 'user', pausedAt: '2026-12-22T10:00:00.000Z' };
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
    ctx.repository.agent.status = 'paused';
    ctx.repository.agent.pauseState = { ...USER_PAUSE };
  });

  /** Creates the row the API writes for an apply-edits request: the user's pause snapshot, no pause of the update's own. */
  async function requestApplyEdits(pausedUserState: typeof USER_PAUSE | null = USER_PAUSE): Promise<string> {
    const id = 'update-edits-1';
    await ctx.repository.createAgentUpdate({
      id, agentId: AGENT, sourceSessionId: 'sess-old', targetImageRef: NEW_TAG_REF,
      meta: {
        requestedBy: 'user-1', sourceKind: 'paused', runtimeBackend: 'docker', reason: 'apply_edits',
        ...(pausedUserState ? { pausedUserState } : {}),
      },
    });
    return id;
  }

  it('does not run the billing check for a user-facing update, so a billing refusal of the apply-edits kind never reaches it', async () => {
    ctx.repository.agent.status = 'active';
    ctx.repository.agent.pauseState = null;
    ctx.buildCandidateConfig.mockImplementation((sessionId: string, shortId: string, _image?: string, options?: { checkBilling?: boolean }) => {
      if (options?.checkBilling) throw new BillingRefusedError('billing.insufficient_funds', 'Insufficient billing credit');
      return { agentId: AGENT, sessionId, updateShortId: shortId } as never;
    });
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(ctx.buildCandidateConfig).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined, { checkBilling: false });
    expect(final?.state).toBe('done');
    expect(final?.failureReason).toBeFalsy();
  });

  it('leaves the active update path unchanged: a software_update pause and no edit marker', async () => {
    ctx.repository.agent.status = 'active';
    ctx.repository.agent.pauseState = null;
    const created = await ctx.orchestrator.requestUpdate({ agentId: AGENT, requestedBy: 'user-1' });
    if (!created.ok) throw new Error('setup failed');

    const final = await ctx.orchestrator.executeUpdate(created.data.id);

    expect(final?.state).toBe('done');
    expect(ctx.repository.pauseAgentForUpdate).toHaveBeenCalledWith(AGENT);
    expect(ctx.repository.getUserPauseState).not.toHaveBeenCalled();
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
    expect(final?.meta).not.toHaveProperty('pausedUserState');
    expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
  });

  it('keeps the user pause untouched while the update runs and never writes the update pause', async () => {
    const seen: Record<string, unknown> = {};
    const realManifest = ctx.runtime.computeWorkspaceManifest.getMockImplementation()!;
    ctx.runtime.computeWorkspaceManifest.mockImplementationOnce(async (...args: Parameters<typeof realManifest>) => {
      seen.preCheck = ctx.repository.agent.pauseState;
      return realManifest(...args);
    });
    const realStart = ctx.runtime.startCandidate.getMockImplementation()!;
    ctx.runtime.startCandidate.mockImplementationOnce(async (...args: Parameters<typeof realStart>) => {
      seen.startCandidate = ctx.repository.agent.pauseState;
      return realStart(...args);
    });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(seen).toEqual({ preCheck: USER_PAUSE, startCandidate: USER_PAUSE });
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.getUserPauseState).toHaveBeenCalledWith(AGENT);
    expect(final?.meta).toMatchObject({ pausedUserState: USER_PAUSE });
  });

  it('returns a pre-promotion failure to the user pause with its original record', async () => {
    ctx.runtime.transferWorkspace.mockImplementation((async () => ({
      ok: false as const, error: { code: 'docker.copy_failed', message: 'copy refused' },
    })) as never);

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('agent.update_workspace_transfer_failed');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
  });

  it('refuses an apply-edits candidate that billing refuses before it starts, keeping the user pause and the edits pending', async () => {
    ctx.buildCandidateConfig.mockImplementation((sessionId: string, shortId: string, _image?: string, options?: { checkBilling?: boolean }) => {
      if (options?.checkBilling) throw new BillingRefusedError('billing.insufficient_funds', 'Insufficient billing credit');
      return { agentId: AGENT, sessionId, updateShortId: shortId } as never;
    });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(ctx.buildCandidateConfig).toHaveBeenCalledWith(expect.any(String), expect.any(String), NEW_TAG_REF, { checkBilling: true });
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('billing.insufficient_funds');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
  });

  it('ends active and lifts the user pause when the edited runtime is promoted', async () => {
    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('done');
    expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
    expect(ctx.repository.completeApplyEditsUpdate).toHaveBeenCalledWith(
      final!.id, AGENT, 'retiring', expect.objectContaining({ promotedSessionId: expect.any(String) }), USER_PAUSE,
    );
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    // The done write and the lift share one transaction, so no separate done transition runs on this path.
    expect(ctx.repository.transitionAgentUpdate).not.toHaveBeenCalledWith(final!.id, expect.anything(), 'done', expect.anything());
    expect(logInfo).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('nothing to lift'));
  });

  it('runs an apply-edits update whose target equals the source image, without refusing it', async () => {
    await ctx.repository.createAgentUpdate({
      id: 'update-same-image', agentId: AGENT, sourceSessionId: 'sess-old', targetImageRef: OLD_TAG_REF,
      meta: { requestedBy: 'user-1', sourceKind: 'paused', runtimeBackend: 'docker', reason: 'apply_edits', pausedUserState: USER_PAUSE },
    });

    const final = await ctx.orchestrator.executeUpdate('update-same-image');

    expect(final?.state).toBe('done');
    expect(final?.failureReason).toBeFalsy();
    expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
    expect(ctx.repository.completeApplyEditsUpdate).toHaveBeenCalledWith(
      'update-same-image', AGENT, 'retiring', expect.objectContaining({ promotedSessionId: expect.any(String) }), USER_PAUSE,
    );
  });

  it('logs at info, not as an operator alert, when a user resumed the agent before the lift', async () => {
    const realComplete = ctx.repository.completeApplyEditsUpdate.getMockImplementation()!;
    ctx.repository.completeApplyEditsUpdate.mockImplementationOnce(async (...args: Parameters<typeof realComplete>) => {
      ctx.repository.agent.status = 'active';
      ctx.repository.agent.pauseState = null;
      return realComplete(...args);
    });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('done');
    expect(logInfo).toHaveBeenCalledWith(expect.objectContaining({ updateId: final!.id }), expect.stringContaining('nothing to lift'));
    expect(logError).not.toHaveBeenCalledWith(expect.objectContaining({ alert: 'operator_action_required', updateId: final!.id }), expect.anything());
  });

  it('does not lift the user pause when a promoted apply-edits update is rolled back to failed', async () => {
    // The forward rename fails after promotion on every attempt, so the reverse handover runs and the row ends failed.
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

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('failed');
    expect(final?.failureReason).toBe('rolled_back_after_rename');
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
  });

  it('keeps the user pause and refuses the run when the row carries no user-pause snapshot', async () => {
    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits(null));

    expect(final).toMatchObject({ state: 'failed', failureReason: 'agent.update_not_running' });
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
  });

  it('leaves a pause that replaced the user pause during the update in place', async () => {
    const other = { reason: 'user', requestedBy: 'user-2', pausedAt: '2026-12-22T11:00:00.000Z' };
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      ctx.repository.agent.pauseState = other;
      return { ok: true as const, data: { bytes: 10 } };
    });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('done');
    expect(ctx.repository.completeApplyEditsUpdate).toHaveBeenCalledWith(final!.id, AGENT, 'retiring', expect.anything(), USER_PAUSE);
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: other });
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: final!.id }), expect.stringContaining('changed'),
    );
  });

  it('keeps the user pause and fails closed when the done write loses its compare-and-set', async () => {
    ctx.repository.completeApplyEditsUpdate.mockImplementationOnce(async () => ({ outcome: 'lost' as const }));

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('done_transition_lost');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
  });

  it('holds the row and keeps the user pause when the applied baseline cannot be published', async () => {
    ctx.repository.completeApplyEditsUpdate.mockImplementationOnce(async (id: string) => {
      const row = ctx.repository.updates.get(id);
      if (row) Object.assign(row, { state: 'update_failed', failureReason: 'baseline_unpublished', promotedSessionId: 'sess-promoted' });
      return { outcome: 'held' as const, failureReason: 'baseline_unpublished' as const };
    });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('baseline_unpublished');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ alert: 'operator_action_required', updateId: final!.id, reason: 'baseline_unpublished' }), expect.any(String),
    );
  });

  it('keeps the user pause and holds the row when the combined write throws', async () => {
    ctx.repository.completeApplyEditsUpdate.mockImplementationOnce(async () => { throw new Error('connection reset'); });

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final?.state).toBe('update_failed');
    expect(final?.failureReason).toBe('crashed_after_promotion');
    expect(ctx.repository.agent).toEqual({ status: 'paused', pauseState: USER_PAUSE });
  });

  it('refuses an apply-edits update for an agent with no user pause, with no side effect', async () => {
    ctx.repository.agent.status = 'active';
    ctx.repository.agent.pauseState = null;

    const final = await ctx.orchestrator.executeUpdate(await requestApplyEdits());

    expect(final).toMatchObject({ state: 'failed', failureReason: 'agent.update_not_running' });
    expect(ctx.repository.agent).toEqual({ status: 'active', pauseState: null });
    expect(ctx.repository.pauseAgentForUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.createSession).not.toHaveBeenCalled();
    expect(ctx.repository.completeApplyEditsUpdate).not.toHaveBeenCalled();
    expect(ctx.repository.resumeAgentAfterUpdate).not.toHaveBeenCalled();
  });
});
