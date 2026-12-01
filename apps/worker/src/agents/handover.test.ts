import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';
import {
  handoverAgentRuntime,
  UPDATE_AGENT_BUSY_CODE,
  UPDATE_TRANSFER_FAILED_CODE,
  type HandoverDeps,
  type HandoverInput,
} from './handover.js';

const INPUT: HandoverInput = {
  agentId: 'agent-001',
  sourceSessionId: 'sess-old',
  sourceRuntimeRef: 'herobids-agent-agent-001',
  updateShortId: 'upd1234',
};

const CANDIDATE_SESSION = 'sess-new';
const CANDIDATE_REF = 'herobids-agent-agent-001-upd1234';
const CANONICAL = 'herobids-agent-agent-001';
const DIGEST = `sha256:${'e'.repeat(64)}`;
const IMAGE_REF = 'ghcr.io/poshjosh/herobids-agent:sha-0123abc';
const MANIFEST = [{ path: 'notes/plan.md', size: 3, sha256: 'a'.repeat(64) }];
const CHANGED_MANIFEST = [{ path: 'notes/plan.md', size: 3, sha256: 'b'.repeat(64) }];

const OK_VOID = { ok: true as const, data: undefined };

function makeDeps(log: string[]) {
  const runtime = {
    startCandidate: vi.fn(async () => {
      log.push('start');
      return {
        ok: true as const,
        data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageRef: IMAGE_REF, imageDigest: DIGEST, runtimeRef: CANDIDATE_REF },
      };
    }),
    computeWorkspaceManifest: vi.fn(async (ref: string) => {
      log.push(`manifest:${ref === CANDIDATE_REF ? 'candidate' : 'source'}`);
      return { ok: true as const, data: MANIFEST };
    }),
    transferWorkspace: vi.fn(async () => {
      log.push('transfer');
      return { ok: true as const, data: { bytes: 3 } };
    }),
    retire: vi.fn(async () => {
      log.push('retire');
      return OK_VOID;
    }),
    // On Docker the rename returns the canonical name. Tests that need a different ref override this.
    rename: vi.fn(async (_from: string, to: string) => {
      log.push('rename');
      return { ok: true as const, data: to };
    }),
    discardCandidate: vi.fn(async () => {
      log.push('discard');
      return OK_VOID;
    }),
    stop: vi.fn(async () => {
      log.push('stop');
      return OK_VOID;
    }),
  };
  const repository = {
    createSession: vi.fn(async () => {
      log.push('create-session');
      return CANDIDATE_SESSION;
    }),
    updateSession: vi.fn(async (_id: string, update: { runtimeRef?: string }) => {
      log.push(update.runtimeRef ? 'update-runtime-ref' : 'mark-candidate-crashed');
    }),
    promoteStandbySession: vi.fn(async () => {
      log.push('promote');
      return { ok: true as const };
    }),
    getSession: vi.fn(async () => ({ status: 'standby' })),
  };
  const deps = {
    runtime,
    repository,
    buildCandidateConfig: vi.fn(() => ({ agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, updateShortId: INPUT.updateShortId }) as any),
  };
  return { deps: deps as unknown as HandoverDeps & typeof deps, runtime, repository };
}

const SUCCESS = {
  ok: true,
  data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANONICAL, imageRef: IMAGE_REF, imageDigest: DIGEST, sourceRetired: true, sourceStillRunning: false },
};

describe('handoverAgentRuntime', () => {
  let log: string[];

  beforeEach(() => {
    log = [];
  });

  it('copies once without touching the source, then verifies, promotes, retires and renames in order', async () => {
    const { deps, runtime, repository } = makeDeps(log);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual(SUCCESS);
    expect(log).toEqual([
      'create-session',
      'start',
      'manifest:source',
      'transfer',
      'manifest:source',
      'manifest:candidate',
      'manifest:source',
      'promote',
      'retire',
      'rename',
      'update-runtime-ref',
    ]);
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(repository.promoteStandbySession).toHaveBeenCalledWith({
      agentId: INPUT.agentId,
      fromSessionId: INPUT.sourceSessionId,
      toSessionId: CANDIDATE_SESSION,
      imageRef: IMAGE_REF,
      imageDigest: DIGEST,
      runtimeRef: CANDIDATE_REF,
    });
    expect(runtime.retire).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
  });

  it('removes the source before renaming the candidate to the canonical name', async () => {
    const { deps, runtime } = makeDeps(log);
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result).toEqual(SUCCESS);
    expect(runtime.retire).toHaveBeenCalledTimes(1);
    expect(runtime.retire).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.rename).toHaveBeenCalledWith(CANDIDATE_REF, CANONICAL);
    expect(log.indexOf('retire')).toBeLessThan(log.indexOf('rename'));
  });
  it('hands the stage gate the candidate session at every stage, since the session exists before the first gate', async () => {
    const { deps } = makeDeps(log);
    const onStage = vi.fn(async () => true);

    await handoverAgentRuntime({ ...deps, onStage }, INPUT);

    expect(onStage.mock.calls.map(([stage]) => stage)).toEqual(expect.arrayContaining(['start_candidate', 'transfer', 'verify', 'promote']));
    for (const [, context] of onStage.mock.calls as unknown as Array<[string, { candidateSessionId?: string }]>) {
      expect(context).toEqual({ candidateSessionId: CANDIDATE_SESSION });
    }
  });

  it('fails with the busy code and does not retry when the source manifest changes during the copy', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.computeWorkspaceManifest
      .mockResolvedValueOnce({ ok: true as const, data: MANIFEST })
      .mockResolvedValueOnce({ ok: true as const, data: CHANGED_MANIFEST });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: false,
      error: { stage: 'verify', promoted: false, message: 'agent wrote to its workspace during the copy', code: UPDATE_AGENT_BUSY_CODE },
    });
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(1);
    expect(runtime.startCandidate).toHaveBeenCalledTimes(1);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  describe('the source manifest read just before promotion (M3)', () => {
    // Calls 0-1 are M1 and M2, call 2 is the candidate manifest, call 3 is M3.
    const mockUntilM3 = (runtime: ReturnType<typeof makeDeps>['runtime']) => {
      for (let call = 0; call < 3; call++) {
        runtime.computeWorkspaceManifest.mockResolvedValueOnce({ ok: true as const, data: MANIFEST });
      }
    };

    it('aborts as busy, discarding the candidate, when the source wrote after the copy check', async () => {
      const { deps, runtime, repository } = makeDeps(log);
      mockUntilM3(runtime);
      runtime.computeWorkspaceManifest.mockResolvedValueOnce({ ok: true as const, data: CHANGED_MANIFEST });

      const result = await handoverAgentRuntime(deps, INPUT);

      expect(result).toEqual({
        ok: false,
        error: { stage: 'verify', promoted: false, message: 'agent wrote to its workspace before promotion', code: UPDATE_AGENT_BUSY_CODE },
      });
      expect(runtime.transferWorkspace).toHaveBeenCalledTimes(1);
      expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
      expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
      expect(repository.promoteStandbySession).not.toHaveBeenCalled();
      expect(runtime.retire).not.toHaveBeenCalled();
    });

    it('aborts without promoting when the read fails', async () => {
      const { deps, runtime, repository } = makeDeps(log);
      mockUntilM3(runtime);
      runtime.computeWorkspaceManifest.mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED, message: 'exec failed' },
      } as never);

      const result = await handoverAgentRuntime(deps, INPUT);

      expect(result).toEqual({
        ok: false,
        error: { stage: 'source_manifest', promoted: false, message: 'exec failed', code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED },
      });
      expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
      expect(repository.promoteStandbySession).not.toHaveBeenCalled();
      expect(runtime.retire).not.toHaveBeenCalled();
    });

    it('maps a source that changed under the read to the busy code', async () => {
      const { deps, runtime } = makeDeps(log);
      mockUntilM3(runtime);
      runtime.computeWorkspaceManifest.mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.WORKSPACE_CHANGED, message: 'workspace changed while it was read' },
      } as never);

      const result = await handoverAgentRuntime(deps, INPUT);

      expect(result).toMatchObject({ ok: false, error: { stage: 'source_manifest', code: UPDATE_AGENT_BUSY_CODE, promoted: false } });
    });

    it('promotes when it equals the manifest the candidate was verified against', async () => {
      const { deps, runtime, repository } = makeDeps(log);
      mockUntilM3(runtime);
      runtime.computeWorkspaceManifest.mockResolvedValueOnce({ ok: true as const, data: [...MANIFEST] });

      const result = await handoverAgentRuntime(deps, INPUT);

      expect(result).toEqual(SUCCESS);
      expect(runtime.computeWorkspaceManifest).toHaveBeenCalledTimes(4);
      expect(repository.promoteStandbySession).toHaveBeenCalledTimes(1);
    });
  });

  it('fails with the busy code, without a retry, when the source tar reports a changed file during the copy', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValueOnce({
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.WORKSPACE_CHANGED, message: 'workspace changed while it was read' },
    } as never);
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result).toEqual({
      ok: false,
      error: { stage: 'transfer', promoted: false, message: 'agent wrote to its workspace during the copy', code: UPDATE_AGENT_BUSY_CODE },
    });
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(1);
    expect(runtime.startCandidate).toHaveBeenCalledTimes(1);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });
  it.each([
    ['before the copy', 0],
    ['after the copy', 1],
  ])('fails with the busy code when the source manifest read reports a changed file %s', async (_when, callIndex) => {
    const { deps, runtime } = makeDeps(log);
    for (let call = 0; call < callIndex; call++) {
      runtime.computeWorkspaceManifest.mockResolvedValueOnce({ ok: true as const, data: MANIFEST });
    }
    runtime.computeWorkspaceManifest.mockResolvedValueOnce({
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.WORKSPACE_CHANGED, message: 'workspace changed while it was read' },
    } as never);
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.stage).toBe('source_manifest');
      expect(result.error.code).toBe(UPDATE_AGENT_BUSY_CODE);
      expect(result.error.promoted).toBe(false);
    }
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });
  it('discards the job named in the start error when the adapter could not purge it itself', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.startCandidate.mockResolvedValueOnce({
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.LAUNCH_FAILED, message: 'not ready', context: { jobId: CANDIDATE_REF, runtimeRef: CANDIDATE_REF } },
    } as never);
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result.ok).toBe(false);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
  });
  it('discards nothing when the start error names no leftover job', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.startCandidate.mockResolvedValueOnce({
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.LAUNCH_FAILED, message: 'not ready', context: { jobId: CANDIDATE_REF } },
    } as never);
    await handoverAgentRuntime(deps, INPUT);
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
  });
  it('discards the job named in the error when the restart on the retry path cannot purge it', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValueOnce({
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED, message: 'exec failed' },
    } as never);
    runtime.startCandidate
      .mockImplementationOnce(async () => ({
        ok: true as const,
        data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageRef: IMAGE_REF, imageDigest: DIGEST, runtimeRef: CANDIDATE_REF },
      }))
      .mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.LAUNCH_FAILED, message: 'not ready', context: { runtimeRef: CANDIDATE_REF } },
      } as never);
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result.ok).toBe(false);
    // Once for the clean restart, once for the leftover job named in the second start error.
    expect(runtime.discardCandidate).toHaveBeenCalledTimes(2);
  });
  describe('candidateMayRemain (a candidate that could not be removed before promotion)', () => {
    const DISCARD_FAILED = { ok: false as const, error: { code: RUNTIME_ERROR_CODES.STOP_FAILED, message: 'nomad down' } };
    const launchFailedWithRef = {
      ok: false as const,
      error: { code: RUNTIME_ERROR_CODES.LAUNCH_FAILED, message: 'not ready', context: { runtimeRef: CANDIDATE_REF } },
    } as never;

    it('is not set when the candidate was discarded', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.computeWorkspaceManifest
        .mockResolvedValueOnce({ ok: true as const, data: MANIFEST })
        .mockResolvedValueOnce({ ok: true as const, data: CHANGED_MANIFEST });
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({ ok: false, error: { promoted: false } });
      if (!result.ok) expect(result.error).not.toHaveProperty('candidateMayRemain');
    });

    it('is set when the discard fails after a busy copy, and the candidate session is still marked crashed', async () => {
      const { deps, runtime, repository } = makeDeps(log);
      runtime.computeWorkspaceManifest
        .mockResolvedValueOnce({ ok: true as const, data: MANIFEST })
        .mockResolvedValueOnce({ ok: true as const, data: CHANGED_MANIFEST });
      runtime.discardCandidate.mockResolvedValue(DISCARD_FAILED as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toEqual({
        ok: false,
        error: { stage: 'verify', promoted: false, message: 'agent wrote to its workspace during the copy', code: UPDATE_AGENT_BUSY_CODE, candidateMayRemain: true },
      });
      expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
    });

    it('is set when the discard fails after a stale promotion', async () => {
      const { deps, runtime, repository } = makeDeps(log);
      repository.promoteStandbySession.mockResolvedValueOnce({ ok: false, reason: 'stale_from_session' } as never);
      runtime.discardCandidate.mockResolvedValue(DISCARD_FAILED as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({ ok: false, error: { stage: 'promote', promoted: false, candidateMayRemain: true } });
    });

    it('is set when the start error names a job that cannot be discarded', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.startCandidate.mockResolvedValueOnce(launchFailedWithRef);
      runtime.discardCandidate.mockResolvedValue(DISCARD_FAILED as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({ ok: false, error: { stage: 'start_candidate', promoted: false, candidateMayRemain: true } });
    });

    it('is not set when the start error names a job that is discarded', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.startCandidate.mockResolvedValueOnce(launchFailedWithRef);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
      if (!result.ok) expect(result.error).not.toHaveProperty('candidateMayRemain');
    });

    it('is not set when the start failed and names no runtime', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.startCandidate.mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.LAUNCH_FAILED, message: 'image unavailable' },
      } as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(runtime.discardCandidate).not.toHaveBeenCalled();
      if (!result.ok) expect(result.error).not.toHaveProperty('candidateMayRemain');
    });

    it('is set when a start succeeds without naming its runtime, because nothing can discard it', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.startCandidate.mockResolvedValueOnce({
        ok: true as const,
        data: { runtimeId: 'x', agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageRef: IMAGE_REF, imageDigest: DIGEST },
      } as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({
        ok: false,
        error: { stage: 'start_candidate', promoted: false, message: 'candidate has no runtime ref', candidateMayRemain: true },
      });
      expect(runtime.discardCandidate).not.toHaveBeenCalled();
    });

    it('is set when the first candidate cannot be discarded for the transfer retry', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.transferWorkspace.mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED, message: 'exec failed' },
      } as never);
      runtime.discardCandidate.mockResolvedValue(DISCARD_FAILED as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({ ok: false, error: { stage: 'transfer', promoted: false, candidateMayRemain: true } });
      expect(runtime.startCandidate).toHaveBeenCalledTimes(1);
    });

    it('is not set when the retry discard fails once but the final discard succeeds', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.transferWorkspace.mockResolvedValueOnce({
        ok: false as const,
        error: { code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED, message: 'exec failed' },
      } as never);
      runtime.discardCandidate.mockResolvedValueOnce(DISCARD_FAILED as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(runtime.discardCandidate).toHaveBeenCalledTimes(2);
      if (!result.ok) expect(result.error).not.toHaveProperty('candidateMayRemain');
    });

    it('is never set after promotion', async () => {
      const { deps, runtime } = makeDeps(log);
      runtime.rename.mockResolvedValue({ ok: false, error: { code: 'runtime.rename_failed', message: 'daemon down' } } as never);
      const result = await handoverAgentRuntime(deps, INPUT);
      expect(result).toMatchObject({ ok: false, error: { promoted: true } });
      if (!result.ok) expect(result.error).not.toHaveProperty('candidateMayRemain');
    });
  });
  it('retries once with a clean candidate when the copy fails and the second copy succeeds', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValueOnce({ ok: false, error: { code: 'runtime.workspace_transfer_failed', message: 'stream reset' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual(SUCCESS);
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(2);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(runtime.startCandidate).toHaveBeenCalledTimes(2);
    expect(repository.promoteStandbySession).toHaveBeenCalledTimes(1);
  });

  it('retries once when the candidate manifest does not match, then fails with the transfer code if it still mismatches', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.computeWorkspaceManifest.mockImplementation(async (ref: string) => ({
      ok: true as const,
      data: ref === CANDIDATE_REF ? CHANGED_MANIFEST : MANIFEST,
    }));

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: false,
      error: {
        stage: 'transfer',
        promoted: false,
        message: 'workspace manifest mismatch between source and candidate',
        code: UPDATE_TRANSFER_FAILED_CODE,
      },
    });
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(2);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(runtime.retire).not.toHaveBeenCalled();
  });

  it('fails with the transfer code when the copy fails on both attempts', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValue({ ok: false, error: { code: 'runtime.workspace_transfer_failed', message: 'stream reset' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: false,
      error: { stage: 'transfer', promoted: false, message: 'stream reset', code: UPDATE_TRANSFER_FAILED_CODE },
    });
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(2);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });

  it('does not retry when the workspace is too large, and surfaces the runtime code', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValueOnce({
      ok: false,
      error: { code: RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE, message: 'workspace exceeds 2 GiB' },
    } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: false,
      error: { stage: 'transfer', promoted: false, message: 'workspace exceeds 2 GiB', code: RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE },
    });
    expect(runtime.transferWorkspace).toHaveBeenCalledTimes(1);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });

  it('discards the candidate and leaves the source running when promotion is stale', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    repository.promoteStandbySession.mockResolvedValueOnce({ ok: false, reason: 'stale_from_session' } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote', promoted: false, message: 'stale_from_session' } });
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });

  it('reports promoted true without discarding when promotion throws but the candidate is already live', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    repository.promoteStandbySession.mockRejectedValueOnce(new Error('connection reset after commit'));
    repository.getSession.mockResolvedValueOnce({ status: 'running' } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: false,
      error: { stage: 'promote', promoted: true, message: 'connection reset after commit', candidateSessionId: CANDIDATE_SESSION, sourceStillRunning: true },
    });
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
  });

  it('returns promote_unknown without discarding when the candidate status cannot be read', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    repository.promoteStandbySession.mockRejectedValueOnce(new Error('connection reset after commit'));
    repository.getSession.mockRejectedValue(new Error('db unreachable'));

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote_unknown', promoted: true, message: 'db unreachable' } });
    expect(repository.getSession).toHaveBeenCalledTimes(3);
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
  });

  it('aborts and discards the candidate when promotion throws and the candidate is still standby', async () => {
    const { deps, runtime } = makeDeps(log);
    (deps.repository.promoteStandbySession as any).mockRejectedValueOnce(new Error('deadlock detected'));

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote', promoted: false, message: 'deadlock detected' } });
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(runtime.retire).not.toHaveBeenCalled();
  });

  it('uses the ref returned by rename for the row (Nomad keeps the candidate name)', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.rename.mockResolvedValueOnce({ ok: true as const, data: CANDIDATE_REF });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANDIDATE_REF, imageRef: IMAGE_REF, imageDigest: DIGEST, sourceRetired: true, sourceStillRunning: false },
    });
    expect(runtime.rename).toHaveBeenCalledTimes(1);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANDIDATE_REF });
  });

  it('promotes a Nomad tag-pinned candidate by its image ref when the runtime reports no digest', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.startCandidate.mockResolvedValueOnce({
      ok: true as const,
      data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageRef: IMAGE_REF, imageDigest: null, runtimeRef: CANDIDATE_REF },
    });
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result).toMatchObject({ ok: true, data: { imageRef: IMAGE_REF, imageDigest: null } });
    expect(repository.promoteStandbySession).toHaveBeenCalledWith(
      expect.objectContaining({ imageRef: IMAGE_REF, imageDigest: null }),
    );
  });

  it('promotes a Nomad digest-pinned candidate with both the ref and the digest', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    const digestRef = `ghcr.io/poshjosh/herobids-agent@${DIGEST}`;
    runtime.startCandidate.mockResolvedValueOnce({
      ok: true as const,
      data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageRef: digestRef, imageDigest: DIGEST, runtimeRef: CANDIDATE_REF },
    });
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result.ok).toBe(true);
    expect(repository.promoteStandbySession).toHaveBeenCalledWith(
      expect.objectContaining({ imageRef: digestRef, imageDigest: DIGEST }),
    );
  });

  it('aborts before promotion when the candidate reports neither an image ref nor a digest', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.startCandidate.mockResolvedValueOnce({
      ok: true as const,
      data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), runtimeRef: CANDIDATE_REF },
    });
    const result = await handoverAgentRuntime(deps, INPUT);
    expect(result).toMatchObject({ ok: false, error: { stage: 'promote', promoted: false, message: 'candidate has no image identity' } });
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
  });

  it('retries a rename that fails once and writes the returned ref after it succeeds', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.rename.mockResolvedValueOnce({ ok: false, error: { code: 'runtime.rename_failed', message: 'daemon busy' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual(SUCCESS);
    expect(runtime.rename).toHaveBeenCalledTimes(2);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
  });

  it('reports a rename that keeps failing with promoted true', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.rename.mockResolvedValue({ ok: false, error: { code: 'runtime.rename_failed', message: 'daemon down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'rename', promoted: true, message: 'daemon down', candidateSessionId: CANDIDATE_SESSION, sourceStillRunning: false } });
    expect(runtime.rename).toHaveBeenCalledTimes(3);
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
    expect(repository.updateSession).not.toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
  });

  it('records a retire failure after promotion and stops the source', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.retire.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANDIDATE_REF, imageRef: IMAGE_REF, imageDigest: DIGEST, sourceRetired: false, sourceStillRunning: false },
    });
    expect(runtime.retire).toHaveBeenCalledTimes(3);
    expect(runtime.stop).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.rename).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
  });

  it('reports sourceStillRunning when the stop retries also fail after a retire failure', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.retire.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);
    runtime.stop.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(runtime.stop).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: true, data: { sourceRetired: false, sourceStillRunning: true } });
  });

  it('retire times out after promotion: not retried, no fallback stop, sourceStillRunning true, result ok', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.retire.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_timeout', message: 'did not exit' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANDIDATE_REF, imageRef: IMAGE_REF, imageDigest: DIGEST, sourceRetired: false, sourceStillRunning: true },
    });
    expect(runtime.retire).toHaveBeenCalledTimes(1);
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.rename).not.toHaveBeenCalled();
  });

  it('rolls the container back to the staged name when the row update keeps failing after the rename', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    repository.updateSession.mockImplementation(async (_id: string, update: { runtimeRef?: string }) => {
      if (update.runtimeRef === CANONICAL) throw new Error('row write failed');
    });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'rename', promoted: true, message: 'row write failed', candidateSessionId: CANDIDATE_SESSION, sourceStillRunning: false } });
    expect(runtime.rename).toHaveBeenNthCalledWith(1, CANDIDATE_REF, CANONICAL);
    expect(runtime.rename).toHaveBeenLastCalledWith(CANONICAL, CANDIDATE_REF);
    expect(repository.updateSession).toHaveBeenCalledTimes(3);
  });
});
