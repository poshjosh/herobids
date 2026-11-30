import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handoverAgentRuntime, type HandoverDeps, type HandoverInput } from './handover.js';
import { restoreGateKey } from '../redis-keys.js';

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
const MANIFEST = [{ path: 'notes/plan.md', size: 3, sha256: 'a'.repeat(64) }];

function makeDeps(log: string[]) {
  const runtime = {
    startCandidate: vi.fn(async () => {
      log.push('start');
      return { ok: true as const, data: { runtimeId: CANDIDATE_REF, agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, startedAt: new Date(), imageDigest: DIGEST, runtimeRef: CANDIDATE_REF } };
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
      return { ok: true as const, data: undefined };
    }),
    rename: vi.fn(async () => {
      log.push('rename');
      return { ok: true as const, data: undefined };
    }),
    discardCandidate: vi.fn(async () => {
      log.push('discard');
      return { ok: true as const, data: undefined };
    }),
    freeze: vi.fn(async () => {
      log.push('freeze');
      return { ok: true as const, data: undefined };
    }),
    thaw: vi.fn(async () => {
      log.push('thaw');
      return { ok: true as const, data: undefined };
    }),
    stop: vi.fn(async () => {
      log.push('stop');
      return { ok: true as const, data: undefined };
    }),
  };
  const repository = {
    createSession: vi.fn(async () => {
      log.push('create-session');
      return CANDIDATE_SESSION;
    }),
    updateSession: vi.fn(async (_id: string, update: { runtimeRef?: string }) => {
      log.push(update.runtimeRef ? 'update-runtime-ref' : 'stop-candidate-session');
    }),
    promoteStandbySession: vi.fn(async () => {
      log.push('promote');
      return { ok: true as const };
    }),
    getSession: vi.fn(async () => ({ status: 'standby' })),
    pauseAgentForUpdate: vi.fn(async () => {
      log.push('pause-source');
      return true;
    }),
    resumeAfterUpdate: vi.fn(async () => {
      log.push('resume-source');
      return true;
    }),
  };
  const redis = { set: vi.fn(async () => {
    log.push('open-gate');
    return 'OK';
  }) };
  const deps = {
    runtime,
    repository,
    redis,
    buildCandidateConfig: vi.fn(() => ({ agentId: INPUT.agentId, sessionId: CANDIDATE_SESSION, updateShortId: INPUT.updateShortId } as any)),
  };
  return { deps: deps as unknown as HandoverDeps & typeof deps, runtime, repository, redis };
}

describe('handoverAgentRuntime', () => {
  let log: string[];

  beforeEach(() => {
    log = [];
  });

  it('pauses and freezes the source before creating and starting the candidate, then runs transfer, verify, promote, retire, rename and opens the gate in that order on success', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANONICAL, imageDigest: DIGEST, sourceRetired: true, sourceStillRunning: false },
    });
    expect(log).toEqual([
      'pause-source',
      'freeze',
      'create-session',
      'start',
      'manifest:source',
      'transfer',
      'manifest:candidate',
      'promote',
      'retire',
      'rename',
      'update-runtime-ref',
      'open-gate',
      'resume-source',
    ]);
    // The source stays frozen through retire and is never thawed after promotion (a stopped container needs no thaw).
    expect(runtime.thaw).not.toHaveBeenCalled();
    expect(repository.promoteStandbySession).toHaveBeenCalledWith({
      agentId: INPUT.agentId,
      fromSessionId: INPUT.sourceSessionId,
      toSessionId: CANDIDATE_SESSION,
      imageDigest: DIGEST,
      runtimeRef: CANDIDATE_REF,
    });
    expect(runtime.retire).toHaveBeenCalledWith(INPUT.sourceRuntimeRef, expect.stringMatching(new RegExp(`^${CANONICAL}-retired-[0-9a-f]{8}$`)));
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
    expect(redis.set).toHaveBeenCalledWith(restoreGateKey(CANDIDATE_SESSION), '1');
  });

  it('uses a different retired name for each attempt even when the update short id repeats', async () => {
    const first = makeDeps([]);
    const second = makeDeps([]);

    await handoverAgentRuntime(first.deps, INPUT);
    await handoverAgentRuntime(second.deps, INPUT);

    const firstName = first.runtime.retire.mock.calls[0][1];
    const secondName = second.runtime.retire.mock.calls[0][1];
    expect(firstName).not.toEqual(secondName);
  });

  it('aborts without transferring when the source is not active, and never freezes or resumes it', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    repository.pauseAgentForUpdate.mockResolvedValueOnce(false);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'pause_source', promoted: false, message: 'source agent is not active' } });
    expect(runtime.freeze).not.toHaveBeenCalled();
    expect(runtime.computeWorkspaceManifest).not.toHaveBeenCalled();
    expect(runtime.transferWorkspace).not.toHaveBeenCalled();
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(repository.resumeAfterUpdate).not.toHaveBeenCalled();
    // Pausing now happens before the candidate exists, so there is nothing to create or discard.
    expect(repository.createSession).not.toHaveBeenCalled();
    expect(runtime.startCandidate).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('freezes the source after the DB pause and before the source manifest is computed', async () => {
    const { deps, runtime, repository } = makeDeps(log);

    await handoverAgentRuntime(deps, INPUT);

    expect(repository.pauseAgentForUpdate).toHaveBeenCalledWith(INPUT.agentId);
    expect(runtime.freeze).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(log.indexOf('pause-source')).toBeLessThan(log.indexOf('freeze'));
    expect(log.indexOf('freeze')).toBeLessThan(log.indexOf('manifest:source'));
  });

  it('aborts with freeze_source and resumes the source when the freeze fails', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.freeze.mockResolvedValueOnce({ ok: false, error: { code: 'runtime.freeze_failed', message: 'pause refused' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'freeze_source', promoted: false, message: 'pause refused', code: 'runtime.freeze_failed' } });
    // A failed freeze can leave the container partly paused, so abort makes a best-effort thaw.
    expect(runtime.thaw).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.computeWorkspaceManifest).not.toHaveBeenCalled();
    expect(repository.resumeAfterUpdate).toHaveBeenCalledWith(INPUT.agentId);
  });

  it('discards the candidate and resumes the source when the transfer fails before promotion', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    runtime.transferWorkspace.mockResolvedValueOnce({ ok: false, error: { code: 'runtime.workspace_transfer_failed', message: 'stream reset' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'transfer', promoted: false, message: 'stream reset' } });
    expect(runtime.thaw).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
    expect(repository.resumeAfterUpdate).toHaveBeenCalledWith(INPUT.agentId);
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('aborts before promotion when the candidate manifest does not match the source', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.computeWorkspaceManifest.mockImplementation(async (ref: string) => ({
      ok: true as const,
      data: ref === CANDIDATE_REF ? [{ path: 'notes/plan.md', size: 3, sha256: 'b'.repeat(64) }] : MANIFEST,
    }));

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ stage: 'verify', promoted: false });
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
    expect(runtime.thaw).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.resumeAfterUpdate).toHaveBeenCalledWith(INPUT.agentId);
  });

  it('thaws and resumes the source when the workspace verify fails after the source was frozen', async () => {
    const { deps, runtime, repository } = makeDeps(log);
    runtime.computeWorkspaceManifest.mockImplementation(async (ref: string) => {
      log.push(`manifest:${ref === CANDIDATE_REF ? 'candidate' : 'source'}`);
      return { ok: true as const, data: ref === CANDIDATE_REF ? [] : MANIFEST };
    });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'verify', promoted: false, message: 'workspace manifest mismatch between source and candidate' } });
    expect(log.indexOf('freeze')).toBeLessThan(log.indexOf('manifest:source'));
    expect(log.indexOf('thaw')).toBeGreaterThan(log.indexOf('manifest:candidate'));
    expect(log.indexOf('thaw')).toBeLessThan(log.indexOf('resume-source'));
    expect(repository.promoteStandbySession).not.toHaveBeenCalled();
  });

  it('treats a stale from-session rejection as pre-promotion and leaves the source running', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    repository.promoteStandbySession.mockResolvedValueOnce({ ok: false, reason: 'stale_from_session' } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote', promoted: false, message: 'stale_from_session' } });
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(repository.resumeAfterUpdate).toHaveBeenCalledWith(INPUT.agentId);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it.each(['starting', 'running', 'crashed', 'stopped'])(
    'returns promoted true without discarding or resuming when promotion throws and the candidate is %s',
    async (status) => {
      const { deps, runtime, repository, redis } = makeDeps(log);
      repository.promoteStandbySession.mockImplementationOnce(async () => {
        log.push('promote');
        throw new Error('connection reset after commit');
      });
      repository.getSession.mockResolvedValueOnce({ status } as any);

      const result = await handoverAgentRuntime(deps, INPUT);

      expect(result).toEqual({
        ok: false,
        error: { stage: 'promote', promoted: true, message: 'connection reset after commit', candidateSessionId: CANDIDATE_SESSION },
      });
      expect(runtime.discardCandidate).not.toHaveBeenCalled();
      expect(repository.resumeAfterUpdate).not.toHaveBeenCalled();
      expect(repository.updateSession).not.toHaveBeenCalledWith(CANDIDATE_SESSION, expect.objectContaining({ status: 'crashed' }));
      expect(redis.set).not.toHaveBeenCalled();
    },
  );

  it('returns promote_unknown and does not resume when the candidate status cannot be read', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    repository.promoteStandbySession.mockImplementationOnce(async () => {
      throw new Error('connection reset after commit');
    });
    repository.getSession.mockRejectedValue(new Error('db unreachable'));

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote_unknown', promoted: true, message: 'db unreachable' } });
    expect(repository.getSession).toHaveBeenCalledTimes(3);
    expect(repository.resumeAfterUpdate).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('aborts when promotion throws and the candidate is still standby', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    repository.promoteStandbySession.mockImplementationOnce(async () => {
      throw new Error('deadlock detected');
    });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'promote', promoted: false, message: 'deadlock detected' } });
    expect(runtime.discardCandidate).toHaveBeenCalledWith(CANDIDATE_REF);
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(repository.resumeAfterUpdate).toHaveBeenCalledWith(INPUT.agentId);
  });

  it('retries a rename that fails once and writes the canonical runtimeRef after it succeeds', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    runtime.rename.mockResolvedValueOnce({ ok: false, error: { code: 'runtime.rename_failed', message: 'daemon busy' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANONICAL, imageDigest: DIGEST, sourceRetired: true, sourceStillRunning: false },
    });

    expect(runtime.rename).toHaveBeenLastCalledWith(CANDIDATE_REF, CANONICAL);
    expect(repository.updateSession).toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
    expect(redis.set).toHaveBeenCalledWith(restoreGateKey(CANDIDATE_SESSION), '1');
  });

  it('reports a rename that keeps failing after three attempts with promoted true and keeps the gate closed', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    runtime.rename.mockResolvedValue({ ok: false, error: { code: 'runtime.rename_failed', message: 'daemon down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'rename', promoted: true, message: 'daemon down', candidateSessionId: 'sess-new' } });
    expect(runtime.rename).toHaveBeenCalledTimes(3);
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
    expect(repository.updateSession).not.toHaveBeenCalledWith(CANDIDATE_SESSION, { runtimeRef: CANONICAL });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('records a retire failure after promotion, stop-retries the source, and still opens the candidate gate', async () => {
    const { deps, runtime, redis, repository } = makeDeps(log);
    runtime.retire.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({
      ok: true,
      data: { candidateSessionId: CANDIDATE_SESSION, runtimeRef: CANDIDATE_REF, imageDigest: DIGEST, sourceRetired: false, sourceStillRunning: false },
    });
    expect(runtime.retire).toHaveBeenCalledTimes(3);
    expect(runtime.stop).toHaveBeenCalledWith(INPUT.sourceRuntimeRef);
    expect(runtime.rename).not.toHaveBeenCalled();
    expect(runtime.discardCandidate).not.toHaveBeenCalled();
    expect(redis.set).toHaveBeenCalledWith(restoreGateKey(CANDIDATE_SESSION), '1');
  });

  it('reports sourceStillRunning when the stop retries also fail after a retire failure', async () => {
    const { deps, runtime } = makeDeps(log);
    runtime.retire.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);
    runtime.stop.mockResolvedValue({ ok: false, error: { code: 'runtime.stop_failed', message: 'docker down' } } as any);

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(runtime.stop).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: true, data: { sourceRetired: false, sourceStillRunning: true } });
    // The source could not be stopped, so it stays frozen for the container sweep. Thawing it here would let it write.
    expect(runtime.thaw).not.toHaveBeenCalled();
  });

  it('rolls the container back to the staged name when the row update keeps failing after the rename', async () => {
    const { deps, runtime, repository, redis } = makeDeps(log);
    repository.updateSession.mockImplementation(async (_id: string, update: { runtimeRef?: string }) => {
      if (update.runtimeRef === CANONICAL) throw new Error('row write failed');
    });

    const result = await handoverAgentRuntime(deps, INPUT);

    expect(result).toEqual({ ok: false, error: { stage: 'rename', promoted: true, message: 'row write failed', candidateSessionId: 'sess-new' } });
    expect(runtime.rename).toHaveBeenNthCalledWith(1, CANDIDATE_REF, CANONICAL);
    expect(runtime.rename).toHaveBeenLastCalledWith(CANONICAL, CANDIDATE_REF);
    expect(repository.updateSession).toHaveBeenCalledTimes(3);
    expect(redis.set).not.toHaveBeenCalled();
  });
});
