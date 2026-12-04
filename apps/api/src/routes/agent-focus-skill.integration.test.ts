/**
 * The creator's choice of focus skill (plan 003, ADR 020 §2) through the real POST and PATCH /agents routes and a real
 * Postgres: what is stored, what is refused, what a full-replace PATCH keeps, and what GET reports.
 *
 * Runs in a scratch database it creates and drops, and only against a local Postgres (DATABASE_URL on localhost).
 * Skipped otherwise.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { closeDatabase, createDatabase, type Database } from '@herobids/db';
import type { AuthConfig, PlansConfig } from '@herobids/domain';
import { AgentCreationConfigSchema, SKILL_REF_MAX_LENGTH } from '@herobids/domain';
import { ExternalBackendClient, type ExternalBackendClientResult, type InvokeToolInput } from '@herobids/domain/external-backend';
import {
  createScratchDatabase,
  localDatabaseUrl,
  type ScratchDatabase,
} from '../../../../packages/db/src/test-helpers/scratch-database.js';
import { authPlugin, createSessionToken } from '../plugins/auth.js';
import { syncSystemSkills } from '../sync-system-skills.js';
import { agentRoutes } from './agents.js';

const BASE_URL = localDatabaseUrl();
const TEST_JWT_SECRET = 'test-secret-for-integration-tests-32ch!!';

function makeAuthConfig(): AuthConfig {
  return {
    publicBaseUrl: 'http://localhost:3000',
    frontendOrigin: 'http://localhost:5173',
    jwtSecret: TEST_JWT_SECRET,
    jwtTtlSecs: 3600,
    exchangeCodeTtlSecs: 60,
    googleClientId: 'test-client-id',
    googleClientSecret: 'test-client-secret',
    secureCookie: false,
    loginLinkTtlSecs: 600,
    loginLinkResendCooldownSecs: 60,
    loginLinkMaxSendsPerWindow: 5,
    loginLinkWindowSecs: 3600,
    loginLinkMaxSendsPerIpWindow: 10,
  };
}

function makePlansConfig(): PlansConfig {
  const skills = {
    canCreatePrivateSkills: false,
    canViewMarketplaceSkills: true,
    canPublishToMarketplace: true,
    autoPublishNonDraftSkills: true,
    canPriceSkills: false,
    canLikeMarketplaceSkills: true,
  };
  return {
    defaultPlanId: 'basic',
    plans: {
      basic: {
        entitlements: {
          skills,
          agents: { canViewOwnPrompts: true },
          limits: {
            maxAgents: 10,
            childAgentLimitCeiling: 0,
            maxBots: 5,
            maxConnections: 5,
            maxCredentials: 5,
            maxBindings: 5,
            maxVenueAccounts: 5,
            maxConcurrentBacktests: 3,
            liveEnabled: false,
          },
        },
        usage: {},
      },
    },
  };
}

/** The bot call a PATCH makes for an agent with no connections. Anything else fails. */
class QuietBoundary extends ExternalBackendClient {
  constructor() {
    super({
      baseUrl: 'http://127.0.0.1:9',
      consumerId: 'test-consumer',
      keyId: 'test-key',
      hmacSecret: 'test-hmac-secret',
      requestTimeoutMs: 1000,
    });
  }

  override async invoke(input: InvokeToolInput): Promise<ExternalBackendClientResult> {
    const requestId = crypto.randomUUID();
    if (input.toolName === 'list_owner_bots') {
      return { kind: 'success', requestId, correlationId: requestId, payload: { bots: [] } };
    }
    return { kind: 'transport_error', requestId, retryable: true, message: `unexpected tool ${input.toolName}` };
  }
}

async function buildApp(db: Database): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await authPlugin(app, { config: makeAuthConfig(), db });
  await agentRoutes(
    app,
    db,
    makePlansConfig(),
    undefined,
    undefined,
    undefined,
    { provider: 'openai' },
    new QuietBoundary(),
    undefined,
    undefined,
    undefined,
    AgentCreationConfigSchema.parse({}),
  );
  await app.ready();
  return app;
}

interface AgentView {
  id: string;
  skillIds: string[];
  focusSkillId: string | null;
  focusSource: 'creator' | 'agent' | 'default' | null;
}

describe.skipIf(!BASE_URL)('focus skill through POST and PATCH /agents (integration)', () => {
  let scratch: ScratchDatabase;
  let db: Database;
  let app: FastifyInstance;
  let userId: string;
  let authHeader: { Authorization: string };

  beforeAll(async () => {
    scratch = await createScratchDatabase(BASE_URL!, '9999_all.sql');
    const scratchUrl = new URL(BASE_URL!);
    scratchUrl.pathname = `/${scratch.sql.options.database}`;
    db = createDatabase(scratchUrl.toString(), { max: 4 });
  }, 120_000);

  afterAll(async () => {
    if (db) await closeDatabase(db);
    await scratch?.drop();
  });

  beforeEach(async () => {
    await scratch.sql`TRUNCATE agent_skills, skill_usage_events, agents, sessions, users CASCADE`;
    await scratch.sql`DELETE FROM skills WHERE source_ref IS NOT NULL`;
    // The truncate above cascades into the system skills, so they are synced again for every test.
    await syncSystemSkills(db);
    userId = `owner-${crypto.randomUUID().slice(0, 8)}`;
    await scratch.sql`INSERT INTO users (id, username, display_name, email, plan_id)
      VALUES (${userId}, ${userId.replace('-', '_')}, 'Owner', ${`${userId}@focus.test.local`}, 'basic')`;
    const sessionId = crypto.randomUUID();
    await scratch.sql`INSERT INTO sessions (id, user_id, expires_at) VALUES (${sessionId}, ${userId}, ${new Date(Date.now() + 86_400_000)})`;
    authHeader = { Authorization: `Bearer ${await createSessionToken(makeAuthConfig(), userId, sessionId)}` };
    app = await buildApp(db);
  });

  afterEach(async () => {
    await app.close();
  });

  async function create(payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/agents', headers: authHeader, payload: { name: 'Focused', prompt: 'Work.', ...payload } });
  }

  async function patch(agentId: string, payload: Record<string, unknown>) {
    return app.inject({ method: 'PATCH', url: `/agents/${agentId}`, headers: authHeader, payload });
  }

  async function get(agentId: string): Promise<AgentView> {
    const res = await app.inject({ method: 'GET', url: `/agents/${agentId}`, headers: authHeader });
    expect(res.statusCode).toBe(200);
    return res.json() as AgentView;
  }

  async function stored(agentId: string) {
    const rows = await scratch.sql`SELECT skill_id, focus_source FROM agent_skills WHERE agent_id = ${agentId} AND focus_source IS NOT NULL`;
    return rows.map((row) => ({ skillId: row['skill_id'] as string, source: row['focus_source'] as string }));
  }

  it('stores the creator\'s focus and reports it', async () => {
    const res = await create({ skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' });
    expect(res.statusCode).toBe(201);
    const agent = res.json() as AgentView;
    expect(agent.focusSkillId).toBe('file-management');
    expect(agent.focusSource).toBe('creator');
    expect(await stored(agent.id)).toEqual([{ skillId: 'file-management', source: 'creator' }]);
  });

  it('accepts the focus as a slug, like the skill list', async () => {
    const res = await create({ skillIds: ['system/web-access', 'system/file-management'], focusSkillId: 'system/file-management' });
    expect(res.statusCode).toBe(201);
    expect((res.json() as AgentView).focusSkillId).toBe('file-management');
  });

  it('stores nothing without a choice and reports the default: the first skill the creator listed', async () => {
    const res = await create({ skillIds: ['web-access', 'file-management'] });
    expect(res.statusCode).toBe(201);
    const agent = res.json() as AgentView;
    expect(await stored(agent.id)).toEqual([]);
    expect(agent.focusSkillId).toBe('web-access');
    expect(agent.focusSource).toBe('default');
  });

  it('reports no focus for an agent without skills', async () => {
    const agent = (await create({ skillIds: [] })).json() as AgentView;
    expect(agent.focusSkillId).toBeNull();
    expect(agent.focusSource).toBeNull();
  });

  it('refuses a focus that is not among the skills being granted', async () => {
    const res = await create({ skillIds: ['web-access'], focusSkillId: 'file-management' });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('focusSkillId');
    expect(await scratch.sql`SELECT 1 FROM agents WHERE user_id = ${userId}`).toHaveLength(0);
  });

  it('refuses a harness skill as the focus', async () => {
    const res = await create({ skillIds: ['web-access', 'long-running-task'], focusSkillId: 'long-running-task' });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toMatch(/harness/i);
  });

  it('refuses an unknown focus skill', async () => {
    const res = await create({ skillIds: ['web-access'], focusSkillId: 'no-such-skill' });
    expect(res.statusCode).toBe(400);
  });

  it('refuses a skills.sh focus that is not granted without creating a catalog row for it', async () => {
    const res = await create({ skillIds: ['web-access'], focusSkillId: 'someone/repo/never-granted' });
    expect(res.statusCode).toBe(400);
    expect(await scratch.sql`SELECT 1 FROM skills WHERE source_ref = 'someone/repo/never-granted' OR slug = 'someone/repo/never-granted'`).toHaveLength(0);
  });
  it('refuses a focus reference longer than the skill reference bound', async () => {
    const res = await create({ skillIds: ['web-access'], focusSkillId: 'x'.repeat(SKILL_REF_MAX_LENGTH + 1) });
    expect(res.statusCode).toBe(400);
  });
  it('accepts a skills.sh focus that is granted in the same request', async () => {
    const res = await create({ skillIds: ['web-access', 'someone/repo/granted'], focusSkillId: 'someone/repo/granted' });
    expect(res.statusCode).toBe(201);
    const agent = res.json() as AgentView;
    expect(agent.focusSource).toBe('creator');
    expect(await stored(agent.id)).toHaveLength(1);
  });
  it('does not default to a harness skill listed first', async () => {
    const agent = (await create({ skillIds: ['long-running-task', 'web-access'] })).json() as AgentView;
    expect(agent.focusSkillId).toBe('web-access');
  });

  describe('PATCH', () => {
    it('keeps the stored focus through a full replace that does not mention it', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' })).json() as AgentView;
      const res = await patch(id, { skillIds: ['file-management', 'web-access'], prompt: 'Changed.' });
      expect(res.statusCode).toBe(200);
      expect(await stored(id)).toEqual([{ skillId: 'file-management', source: 'creator' }]);
      expect((await get(id)).focusSource).toBe('creator');
    });

    it('keeps an agent-set focus through a full replace', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'] })).json() as AgentView;
      await scratch.sql`UPDATE agent_skills SET focus_source = 'agent' WHERE agent_id = ${id} AND skill_id = 'file-management'`;
      await patch(id, { skillIds: ['web-access', 'file-management'] });
      expect(await stored(id)).toEqual([{ skillId: 'file-management', source: 'agent' }]);
    });

    it('replaces the focus with a new choice', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' })).json() as AgentView;
      const res = await patch(id, { focusSkillId: 'web-access' });
      expect(res.statusCode).toBe(200);
      expect(await stored(id)).toEqual([{ skillId: 'web-access', source: 'creator' }]);
      expect((res.json() as AgentView).focusSkillId).toBe('web-access');
    });

    it('clears the stored focus with null, and the default applies', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' })).json() as AgentView;
      await patch(id, { focusSkillId: null });
      expect(await stored(id)).toEqual([]);
      const agent = await get(id);
      expect(agent.focusSkillId).toBe('web-access');
      expect(agent.focusSource).toBe('default');
    });

    it('removes the focus together with the skill', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' })).json() as AgentView;
      await patch(id, { skillIds: ['web-access'] });
      expect(await stored(id)).toEqual([]);
      const agent = await get(id);
      expect(agent.skillIds).toEqual(['web-access']);
      expect(agent.focusSource).toBe('default');
    });

    it('accepts a new focus together with a new skill list', async () => {
      const { id } = (await create({ skillIds: ['web-access'] })).json() as AgentView;
      const res = await patch(id, { skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' });
      expect(res.statusCode).toBe(200);
      expect(await stored(id)).toEqual([{ skillId: 'file-management', source: 'creator' }]);
    });

    it('refuses a focus the agent will not hold after the save', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'file-management'] })).json() as AgentView;
      const res = await patch(id, { skillIds: ['web-access'], focusSkillId: 'file-management' });
      expect(res.statusCode).toBe(400);
      expect((await get(id)).skillIds).toEqual(['web-access', 'file-management']);
    });

    it('refuses a harness skill as the focus', async () => {
      const { id } = (await create({ skillIds: ['web-access', 'long-running-task'] })).json() as AgentView;
      expect((await patch(id, { focusSkillId: 'long-running-task' })).statusCode).toBe(400);
    });
  });

  it('lists the focus of every agent', async () => {
    const a = (await create({ name: 'A', skillIds: ['web-access', 'file-management'], focusSkillId: 'file-management' })).json() as AgentView;
    const b = (await create({ name: 'B', skillIds: ['web-access'] })).json() as AgentView;
    const res = await app.inject({ method: 'GET', url: '/agents', headers: authHeader });
    const list = res.json() as AgentView[];
    expect(list.find((agent) => agent.id === a.id)).toMatchObject({ focusSkillId: 'file-management', focusSource: 'creator' });
    expect(list.find((agent) => agent.id === b.id)).toMatchObject({ focusSkillId: 'web-access', focusSource: 'default' });
  });
});
