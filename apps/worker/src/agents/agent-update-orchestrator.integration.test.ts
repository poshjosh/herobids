/**
 * The real AgentUpdateOrchestrator with the real AgentRepository on a real Postgres, and a small in-memory
 * runtime port. The assertions are on the agents, agent_updates and agent_runtime_sessions rows: the pause the
 * update places (reason software_update, requested by system), and when it is lifted or left in place.
 *
 * Runs in a scratch database it creates and drops, and only against a local Postgres (DATABASE_URL on localhost).
 * Skipped otherwise.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRepository, closeDatabase, createDatabase, type Database } from '@herobids/db';
import {
  createScratchDatabase,
  localDatabaseUrl,
  type ScratchDatabase,
} from '../../../../packages/db/src/test-helpers/scratch-database.js';
import { AgentUpdateOrchestrator } from './agent-update-orchestrator.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const BASE_URL = localDatabaseUrl();
const USER_ID = 'user-1';
const AGENT_ID = 'agent-it-1';
const SOURCE_SESSION = 'sess-source';
const CANONICAL = `herobids-agent-${AGENT_ID}`;
const OLD_IMAGE = 'ghcr.io/poshjosh/herobids-agent:sha-old1234';
const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'b'.repeat(64)}`;
const ENTRY = { path: 'notes/plan.md', size: 10, sha256: 'c'.repeat(64) };

type Entry = typeof ENTRY;
interface AgentFacts { status: string; pause_state: { reason: string; requestedBy: string } | null }

describe.skipIf(!BASE_URL)('AgentUpdateOrchestrator on a real database (integration)', () => {
  let scratch: ScratchDatabase;
  let db: Database;
  let repository: AgentRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const url = new URL(BASE_URL!);
    url.pathname = `/${scratch.sql.options.database}`;
    db = createDatabase(url.toString(), { max: 4 });
    repository = new AgentRepository(db);
  }, 120_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
    await scratch?.drop();
  });

  beforeEach(async () => {
    await scratch.sql`TRUNCATE users CASCADE`;
    await scratch.sql`INSERT INTO users (id, username, display_name, email) VALUES (${USER_ID}, 'owner', 'Owner', 'owner@example.test')`;
    await seedAgent('active', null);
  });

  async function seedAgent(status: string, pauseState: AgentFacts['pause_state'] & { pausedAt?: string } | null): Promise<void> {
    await scratch.sql`TRUNCATE agent_updates, agent_runtime_sessions, agents CASCADE`;
    await scratch.sql`INSERT INTO agents (id, user_id, name, prompt, status, pause_state)
      VALUES (${AGENT_ID}, ${USER_ID}, 'Momo', 'p', ${status}, ${pauseState ? scratch.sql.json(pauseState) : null})`;
    await scratch.sql`INSERT INTO agent_runtime_sessions (id, agent_id, status, runtime_ref, image_ref, image_digest)
      VALUES (${SOURCE_SESSION}, ${AGENT_ID}, 'running', ${CANONICAL}, ${OLD_IMAGE}, ${OLD_DIGEST})`;
  }

  async function agentFacts(): Promise<AgentFacts> {
    const rows = await scratch.sql<AgentFacts[]>`SELECT status, pause_state FROM agents WHERE id = ${AGENT_ID}`;
    return rows[0]!;
  }

  async function updateRow(id: string) {
    const rows = await scratch.sql<{ state: string; failure_reason: string | null; meta: Record<string, unknown> | null }[]>`
      SELECT state, failure_reason, meta FROM agent_updates WHERE id = ${id}`;
    return rows[0]!;
  }

  async function sessionStatus(id: string): Promise<string> {
    const rows = await scratch.sql<{ status: string }[]>`SELECT status FROM agent_runtime_sessions WHERE id = ${id}`;
    return rows[0]!.status;
  }

  /** In-memory runtime port. `observed` records the real agent row each time the runtime is called. */
  function makeRuntime() {
    const workspaces = new Map<string, Entry[]>([[CANONICAL, [ENTRY]]]);
    const observed: Record<string, AgentFacts> = {};
    const ok = <T>(data: T) => ({ ok: true as const, data });
    const failure = (code: string) => ({ ok: false as const, error: { code, message: code } });
    const observe = async (call: string) => { observed[call] = await agentFacts(); };
    const runtime = {
      startCandidate: vi.fn(async (config: { updateShortId: string; sessionId?: string; image?: string }) => {
        await observe('startCandidate');
        const runtimeRef = `${CANONICAL}-${config.updateShortId}`;
        workspaces.set(runtimeRef, []);
        return ok({
          runtimeId: runtimeRef, agentId: AGENT_ID, sessionId: config.sessionId ?? '', startedAt: new Date(),
          imageRef: NEW_DIGEST, imageDigest: NEW_DIGEST, runtimeRef,
        });
      }),
      computeWorkspaceManifest: vi.fn(async (ref: string) => ok(workspaces.get(ref) ?? [])),
      transferWorkspace: vi.fn(async (src: string, dst: string) => {
        await observe('transferWorkspace');
        workspaces.set(dst, [...(workspaces.get(src) ?? [])]);
        return ok({ bytes: 10 });
      }),
      stop: vi.fn(async () => ok(undefined)),
      retire: vi.fn(async (ref: string) => {
        await observe('retire');
        workspaces.delete(ref);
        return ok(undefined);
      }),
      rename: vi.fn(async (ref: string, name: string) => {
        workspaces.set(name, workspaces.get(ref) ?? []);
        workspaces.delete(ref);
        return ok(name);
      }),
      discardCandidate: vi.fn(async (ref: string) => {
        workspaces.delete(ref);
        return ok(undefined);
      }),
    };
    return { runtime, workspaces, observed, failure };
  }

  function makeOrchestrator(runtime: ReturnType<typeof makeRuntime>['runtime']) {
    return new AgentUpdateOrchestrator({
      runtime: runtime as never,
      repository,
      runtimeBackend: 'docker',
      workspaceQuotaBytes: () => 1_000_000,
      buildCandidateConfig: (sessionId, shortId, image) =>
        ({ agentId: AGENT_ID, sessionId, updateShortId: shortId, image: image ?? NEW_DIGEST }) as never,
    });
  }

  async function request(orchestrator: AgentUpdateOrchestrator): Promise<string> {
    const created = await orchestrator.requestUpdate({ agentId: AGENT_ID, requestedBy: USER_ID });
    if (!created.ok) throw new Error(`request failed: ${created.error.code}`);
    return created.data.id;
  }

  const SOFTWARE_UPDATE_PAUSE = { reason: 'software_update', requestedBy: 'system' };

  it('pauses the agent for the handover and resumes it once the update is done', async () => {
    const ctx = makeRuntime();
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    for (const call of ['startCandidate', 'transferWorkspace', 'retire']) {
      expect(ctx.observed[call]?.status, call).toBe('paused');
      expect(ctx.observed[call]?.pause_state, call).toMatchObject(SOFTWARE_UPDATE_PAUSE);
    }
    expect(await agentFacts()).toEqual({ status: 'active', pause_state: null });
    expect(await updateRow(updateId)).toMatchObject({ state: 'done', failure_reason: null, meta: { sourceRetired: true } });
    expect(await sessionStatus(SOURCE_SESSION)).toBe('stopped');
    const current = await repository.getCurrentSession(AGENT_ID);
    expect(current).toMatchObject({ status: 'starting', runtimeRef: CANONICAL, imageDigest: NEW_DIGEST });
  });

  it('updates an agent launched before runtime refs were recorded, using the canonical name as the source ref', async () => {
    await scratch.sql`UPDATE agent_runtime_sessions SET runtime_ref = NULL WHERE id = ${SOURCE_SESSION}`;
    const ctx = makeRuntime();
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    expect(await updateRow(updateId)).toMatchObject({ state: 'done', failure_reason: null });
    expect(ctx.runtime.transferWorkspace).toHaveBeenCalledWith(CANONICAL, expect.any(String));
    expect(ctx.runtime.retire).toHaveBeenCalledWith(CANONICAL);
    expect(await agentFacts()).toEqual({ status: 'active', pause_state: null });
    expect(await repository.getCurrentSession(AGENT_ID)).toMatchObject({ runtimeRef: CANONICAL, imageDigest: NEW_DIGEST });
  });

  it('resumes the agent and discards the candidate when the agent was busy during the copy', async () => {
    const ctx = makeRuntime();
    ctx.runtime.transferWorkspace.mockImplementationOnce(async (src: string, dst: string) => {
      ctx.workspaces.set(dst, [...(ctx.workspaces.get(src) ?? [])]);
      // The agent writes while the workspace is copied, so M1 differs from M2.
      ctx.workspaces.set(src, [...(ctx.workspaces.get(src) ?? []), { ...ENTRY, path: 'notes/written-mid-copy.md' }]);
      return { ok: true as const, data: { bytes: 10 } };
    });
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    expect(await agentFacts()).toEqual({ status: 'active', pause_state: null });
    expect(await updateRow(updateId)).toMatchObject({ state: 'failed', failure_reason: 'agent.update_agent_busy' });
    expect(ctx.runtime.transferWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.runtime.discardCandidate).toHaveBeenCalledTimes(1);
    expect(ctx.runtime.retire).not.toHaveBeenCalled();
    expect(await sessionStatus(SOURCE_SESSION)).toBe('running');
    const candidate = await scratch.sql<{ status: string }[]>`
      SELECT status FROM agent_runtime_sessions WHERE agent_id = ${AGENT_ID} AND id <> ${SOURCE_SESSION}`;
    expect(candidate.map((row) => row.status)).toEqual(['crashed']);
  });

  it('resumes the agent when the candidate fails to start before promotion', async () => {
    const ctx = makeRuntime();
    ctx.runtime.startCandidate.mockImplementation((async () => ctx.failure('runtime.launch_failed')) as never);
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    expect(await agentFacts()).toEqual({ status: 'active', pause_state: null });
    expect(await updateRow(updateId)).toMatchObject({ state: 'failed', failure_reason: 'agent.update_handover_failed' });
    expect(await sessionStatus(SOURCE_SESSION)).toBe('running');
    expect(ctx.runtime.retire).not.toHaveBeenCalled();
  });

  it('refuses an agent paused by the user and leaves its pause untouched', async () => {
    const userPause = { reason: 'user_requested', requestedBy: USER_ID, pausedAt: '2026-12-01T10:00:00.000Z' };
    await seedAgent('paused', userPause);
    const ctx = makeRuntime();
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    expect(await agentFacts()).toEqual({ status: 'paused', pause_state: userPause });
    expect(await updateRow(updateId)).toMatchObject({ state: 'failed', failure_reason: 'agent.update_not_running' });
    expect(ctx.runtime.startCandidate).not.toHaveBeenCalled();
    expect(ctx.runtime.transferWorkspace).not.toHaveBeenCalled();
    expect(await sessionStatus(SOURCE_SESSION)).toBe('running');
  });

  it('leaves the agent paused when the old runtime did not exit in time after promotion', async () => {
    const ctx = makeRuntime();
    ctx.runtime.retire.mockImplementation((async () => ctx.failure('runtime.stop_timeout')) as never);
    const orchestrator = makeOrchestrator(ctx.runtime);
    const updateId = await request(orchestrator);

    await orchestrator.executeUpdate(updateId);

    const agent = await agentFacts();
    expect(agent.status).toBe('paused');
    expect(agent.pause_state).toMatchObject(SOFTWARE_UPDATE_PAUSE);
    expect(await updateRow(updateId)).toMatchObject({ state: 'done', meta: { sourceStillRunning: true } });
    expect(ctx.runtime.stop).not.toHaveBeenCalled();
    expect(await sessionStatus(SOURCE_SESSION)).toBe('stopped');
  });

  describe('apply-edits from a user pause', () => {
    // A user pause is written with requestedBy 'user' (agent-lifecycle-service pauseAgent); getUserPauseState only accepts that.
    const userPause = { reason: 'user_requested', requestedBy: 'user', pausedAt: '2026-12-01T10:00:00.000Z' };

    /** The row the API writes for an apply-edits request: the update starts from the user's pause, snapshotted on it. */
    async function requestApplyEdits(): Promise<string> {
      const id = randomUUID();
      await repository.createAgentUpdate({
        id,
        agentId: AGENT_ID,
        sourceSessionId: SOURCE_SESSION,
        targetImageRef: null,
        meta: {
          requestedBy: USER_ID, sourceKind: 'paused', runtimeBackend: 'docker', reason: 'apply_edits', pausedUserState: userPause,
        },
      });
      return id;
    }

    it('keeps the user pause while the update runs and ends active when it succeeds', async () => {
      await seedAgent('paused', userPause);
      const ctx = makeRuntime();
      const orchestrator = makeOrchestrator(ctx.runtime);
      const updateId = await requestApplyEdits();

      await orchestrator.executeUpdate(updateId);

      for (const call of ['startCandidate', 'transferWorkspace', 'retire']) {
        expect(ctx.observed[call]?.status, call).toBe('paused');
        expect(ctx.observed[call]?.pause_state, call).toEqual(userPause);
      }
      expect(await agentFacts()).toEqual({ status: 'active', pause_state: null });
      expect(await updateRow(updateId)).toMatchObject({ state: 'done', failure_reason: null });
    });

    it('returns to the user pause with its original record when the update fails before promotion', async () => {
      await seedAgent('paused', userPause);
      const ctx = makeRuntime();
      ctx.runtime.transferWorkspace.mockImplementation((async () => ctx.failure('docker.copy_failed')) as never);
      const orchestrator = makeOrchestrator(ctx.runtime);
      const updateId = await requestApplyEdits();

      await orchestrator.executeUpdate(updateId);

      expect(await agentFacts()).toEqual({ status: 'paused', pause_state: userPause });
      expect(await updateRow(updateId)).toMatchObject({ state: 'failed', failure_reason: 'agent.update_workspace_transfer_failed' });
      expect(await sessionStatus(SOURCE_SESSION)).toBe('running');
    });
  });
});
