import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { sql, eq, and } from 'drizzle-orm';
import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import {
  createDatabase,
  users,
  sessions,
  agents,
  agentRuntimeSessions,
  agentSkills,
  agentConnections,
  agentAuditEvents,
  connections,
  skills,
  skillRevisions,
  generateAgentApiKey,
  TradingProfileReconciliationOutboxRepository,
  TradingProfileReconciliationSaga,
} from '@herobids/db';
import type { AuthConfig, PlansConfig } from '@herobids/domain';
import { AgentCreationConfigSchema, CHILD_AGENT_MANAGEMENT_SKILL_ID, NON_TRADING_DEFAULT_TICK_INTERVAL_MS } from '@herobids/domain';
import type { ExternalBackendClientResult } from '@herobids/domain/external-backend';
import { authPlugin, createSessionToken } from '../plugins/auth.js';
import { agentRoutes } from './agents.js';
import { registerBackendRefFamilies } from './agent-config-helpers.js';
import { startAgent } from '../services/agent-lifecycle-service.js';

// The start is spied on with its real implementation, so a test can assert whether a create started a child.
vi.mock('../services/agent-lifecycle-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agent-lifecycle-service.js')>();
  return { ...actual, startAgent: vi.fn(actual.startAgent) };
});

const SKIP = !process.env['DATABASE_URL'];

const TEST_JWT_SECRET = 'test-secret-for-integration-tests-32ch!!';
const DEFAULT_RATE_PER_MINUTE = 100;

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

function makePlansConfig(maxAgents: number, canViewMarketplaceSkills = true): PlansConfig {
  return {
    defaultPlanId: 'free',
    plans: {
      free: {
        entitlements: {
          skills: {
            canCreatePrivateSkills: false,
            canViewMarketplaceSkills,
            canPublishToMarketplace: true,
            autoPublishNonDraftSkills: true,
            canPriceSkills: false,
            canLikeMarketplaceSkills: true,
          },
          agents: { canViewOwnPrompts: true },
          limits: {
            maxAgents,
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

type Db = ReturnType<typeof createDatabase>;

interface BuildOptions {
  maxAgents?: number;
  canViewMarketplaceSkills?: boolean;
  rateLimitPerMinute?: number;
  maxAgentDepth?: number;
  redis?: Redis;
  profileReconciliationSaga?: TradingProfileReconciliationSaga;
}

/** A fresh app per test, so the creation config and the limiter client can differ per case. */
async function buildApp(db: Db, options: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await authPlugin(app, { config: makeAuthConfig(), db });
  const agentCreation = AgentCreationConfigSchema.parse({
    agentCreateRatePerMinute: options.rateLimitPerMinute ?? DEFAULT_RATE_PER_MINUTE,
    maxAgentDepth: options.maxAgentDepth ?? 6,
  });
  await agentRoutes(
    app,
    db,
    makePlansConfig(options.maxAgents ?? 10, options.canViewMarketplaceSkills ?? true),
    undefined,
    undefined,
    options.redis,
    { provider: 'openai' },
    undefined,
    undefined,
    options.profileReconciliationSaga,
    undefined,
    agentCreation,
  );
  await app.ready();
  return app;
}

async function seedUser(db: Db, options: { isAdmin?: boolean } = {}): Promise<string> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const userId = `owner-${suffix}`;
  const now = new Date();
  await db.insert(users).values({
    id: userId,
    username: `owner_${suffix}`,
    displayName: 'Owner',
    email: `${userId}@child-create.test.local`,
    planId: 'free',
    isAdmin: options.isAdmin ?? false,
    createdAt: now,
    updatedAt: now,
  });
  return userId;
}

interface SeededAgent {
  agentId: string;
  rawKey: string;
}

async function seedAgent(
  db: Db,
  userId: string,
  options: {
    depth?: number;
    childAgentLimit?: number;
    permissionLevel?: 'restricted' | 'standard' | 'full';
    grantAnySkillToChildren?: boolean;
    grantAnyConnectionToChildren?: boolean;
  } = {},
): Promise<SeededAgent> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const agentId = `agent-${suffix}`;
  const runtimeSessionId = `runtime-${suffix}`;
  const { rawKey, keyHash } = generateAgentApiKey();
  const now = new Date();
  await db.insert(agents).values({
    id: agentId,
    userId,
    name: `Agent ${suffix}`,
    prompt: 'Do work.',
    skillIds: [],
    status: 'active',
    depth: options.depth ?? 0,
    childAgentLimit: options.childAgentLimit ?? 0,
    permissionLevel: options.permissionLevel ?? 'standard',
    grantAnySkillToChildren: options.grantAnySkillToChildren ?? false,
    grantAnyConnectionToChildren: options.grantAnyConnectionToChildren ?? false,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(agentRuntimeSessions).values({
    id: runtimeSessionId,
    agentId,
    status: 'running',
    apiKeyHash: keyHash,
    startedAt: now,
  });
  return { agentId, rawKey };
}

interface SeededSkill {
  skillId: string;
  revisionId: string;
}

/** A system-owned published skill, selectable by any user. */
/** A published, free skill authored by someone else: selectable only through the plan's marketplace entitlement. */
async function seedMarketplaceSkill(db: Db): Promise<SeededSkill> {
  const skill = await seedSystemSkill(db);
  const authorId = await seedUser(db);
  await db.update(skills).set({ authorId }).where(eq(skills.id, skill.skillId));
  return skill;
}

async function seedSystemSkill(db: Db, fixedSkillId?: string): Promise<SeededSkill> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const skillId = fixedSkillId ?? `skill-${suffix}`;
  const revisionId = `rev-${suffix}`;
  const now = new Date();
  await db.insert(skills).values({
    id: skillId,
    authorId: null,
    slug: `system/child-create-${suffix}`,
    name: `Skill ${suffix}`,
    description: 'Test skill.',
    instructions: 'Do the thing.',
    publicationStatus: 'published',
    publishedAt: now,
    currentRevisionId: revisionId,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(skillRevisions).values({
    id: revisionId,
    skillId,
    version: 1,
    name: `Skill ${suffix}`,
    description: 'Test skill.',
    instructions: 'Do the thing.',
    publishedAt: now,
  });
  return { skillId, revisionId };
}

async function seedConnection(db: Db, userId: string, options: { venueAccountId?: string } = {}): Promise<string> {
  const connectionId = `conn-${crypto.randomUUID().slice(0, 8)}`;
  await db.insert(connections).values({
    id: connectionId,
    userId,
    provider: 'telegram',
    label: 'Test connection',
    status: 'active',
    resolvedVenueAccountId: options.venueAccountId ?? null,
  });
  return connectionId;
}

async function grantSkillToAgent(db: Db, agentId: string, skill: SeededSkill): Promise<void> {
  await db.insert(agentSkills).values({ agentId, skillId: skill.skillId, skillRevisionId: skill.revisionId });
}

async function assignConnectionToAgent(db: Db, agentId: string, connectionId: string, userId: string): Promise<void> {
  const now = new Date();
  await db.insert(agentConnections).values({
    id: crypto.randomUUID(),
    agentId,
    connectionId,
    status: 'active',
    grantedBy: userId,
    grantedAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

async function userToken(db: Db, userId: string): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.insert(sessions).values({
    id: sessionId,
    userId,
    expiresAt: new Date(Date.now() + 86_400_000),
    createdAt: new Date(),
  });
  return createSessionToken(makeAuthConfig(), userId, sessionId);
}

function postAsAgent(app: FastifyInstance, rawKey: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/agents',
    headers: { Authorization: `Bearer ${rawKey}` },
    payload,
  });
}

async function agentsOwnedBy(db: Db, userId: string) {
  return db.select().from(agents).where(eq(agents.userId, userId));
}

async function childrenOf(db: Db, parentId: string) {
  return db.select().from(agents).where(eq(agents.parentAgentId, parentId));
}

describe.skipIf(SKIP)('agent-created child agents (integration)', () => {
  let db: Db;
  let redis: Redis;
  const apps: FastifyInstance[] = [];

  async function appWith(options: BuildOptions): Promise<FastifyInstance> {
    const app = await buildApp(db, { redis, ...options });
    apps.push(app);
    return app;
  }

  beforeAll(() => {
    db = createDatabase(process.env['DATABASE_URL']!);
    // Real Redis: the token bucket is a Lua script, so the rate tests exercise it directly.
    redis = new Redis();
  });

  afterAll(() => {
    redis.disconnect();
  });

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE agent_runtime_sessions, agents, sessions, users CASCADE`);
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  describe('creation outcome', () => {
    it('a child created by an agent key has the parent as creator, depth plus one, zero allowance and stopped status', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { depth: 1, childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child).toMatchObject({
        userId,
        creatorType: 'agent',
        creatorId: parent.agentId,
        parentAgentId: parent.agentId,
        depth: 2,
        childAgentLimit: 0,
        status: 'stopped',
      });
    });

    it('a child created by an agent key with no tick interval stores null and reports the effective tick and its source', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { depth: 1, childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child?.tickIntervalMs).toBeNull();
      expect(res.json()).toMatchObject({
        tickIntervalMs: null,
        effectiveTickIntervalMs: NON_TRADING_DEFAULT_TICK_INTERVAL_MS,
        tickIntervalSource: 'non_trading_default',
      });
    });

    it('a user creation records the user as creator and no parent', async () => {
      const userId = await seedUser(db);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Mine', prompt: 'Help.' },
      });

      expect(res.statusCode).toBe(201);
      const [created] = await agentsOwnedBy(db, userId);
      expect(created).toMatchObject({ creatorType: 'user', creatorId: userId, parentAgentId: null, depth: 0 });
    });

    it('an agent caller sending creatorType, creatorId, parentAgentId or depth gets 400 and no child is created', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { depth: 1, childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Forged',
        prompt: 'Help.',
        creatorType: 'user',
        creatorId: 'someone-else',
        parentAgentId: 'some-other-agent',
        depth: 0,
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; params: { fields: string[] } }>()).toMatchObject({
        error: 'agent.create.field_not_allowed',
        params: { fields: ['creatorType', 'creatorId', 'parentAgentId', 'depth'] },
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent caller sending toolPolicy or chatAddresses gets 400 with agent.create.field_not_allowed', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Child',
        prompt: 'Help.',
        toolPolicy: { allow: ['*'] },
        chatAddresses: [{ provider: 'telegram', address: '12345' }],
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; params: { fields: string[] } }>()).toMatchObject({
        error: 'agent.create.field_not_allowed',
        params: { fields: ['toolPolicy', 'chatAddresses'] },
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent caller sending a field outside the allowlist is refused, not stripped', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', capital: '5000', bogusField: true });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; params: { fields: string[] } }>()).toMatchObject({
        error: 'agent.create.field_not_allowed',
        params: { fields: ['capital', 'bogusField'] },
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent caller sending permissionLevel gets 400 with agent.create.field_not_allowed', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, permissionLevel: 'standard' });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', permissionLevel: 'full' });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; params: { fields: string[] } }>()).toMatchObject({
        error: 'agent.create.field_not_allowed',
        params: { fields: ['permissionLevel'] },
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent caller using only name, prompt, skillIds and connectionIds creates the child with server defaults', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, permissionLevel: 'standard' });
      await grantSkillToAgent(db, parent.agentId, held);
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Child',
        prompt: 'Help.',
        skillIds: [held.skillId],
        connectionIds: [connectionId],
      });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child).toMatchObject({ name: 'Child', prompt: 'Help.', permissionLevel: 'standard' });
    });
  });

  describe('allowance and depth', () => {
    it('an agent with a zero allowance cannot create a child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 0 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string; rule: string }>()).toMatchObject({ error: 'agent.create.allowance_exhausted', rule: 'allowance' });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent with an allowance of one creates one child and refuses the second', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const first = await postAsAgent(app, parent.rawKey, { name: 'First', prompt: 'Help.' });
      const second = await postAsAgent(app, parent.rawKey, { name: 'Second', prompt: 'Help.' });

      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(403);
      expect(second.json<{ error: string }>().error).toBe('agent.create.allowance_exhausted');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(1);
    });

    it('an agent at maxAgentDepth cannot create a child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { depth: 2, childAgentLimit: 1 });
      const app = await appWith({ maxAgentDepth: 2 });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string; rule: string }>()).toMatchObject({ error: 'agent.create.depth_exceeded', rule: 'depth' });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });
  });

  describe('plan total', () => {
    it('a child is refused when the user total would exceed maxAgents, children included', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await appWith({ maxAgents: 2 });

      const first = await postAsAgent(app, parent.rawKey, { name: 'First', prompt: 'Help.' });
      const second = await postAsAgent(app, parent.rawKey, { name: 'Second', prompt: 'Help.' });

      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(403);
      expect(second.json<{ error: string; rule: string }>()).toMatchObject({
        error: 'agent.create.plan_limit_exceeded',
        rule: 'plan_total',
      });
      expect(await agentsOwnedBy(db, userId)).toHaveLength(2);
    });

    it('a user creation is refused at maxAgents with the existing plan error shape', async () => {
      const userId = await seedUser(db);
      await seedAgent(db, userId);
      const token = await userToken(db, userId);
      const app = await appWith({ maxAgents: 1 });

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Over', prompt: 'Help.' },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json<Record<string, unknown>>()).not.toHaveProperty('rule');
      expect(res.json<{ error: string }>().error).toBe('plan.limit_exceeded');
    });

    it('parallel creations at the allowance boundary create no more than the allowance', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 2 });
      const app = await appWith({ maxAgents: 20 });

      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, index) => postAsAgent(app, parent.rawKey, { name: `Race ${index}`, prompt: 'Help.' })),
      );

      expect(responses.filter((res) => res.statusCode === 201)).toHaveLength(2);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(2);
    });

    it('parallel creations under two parents of one user cannot exceed maxAgents', async () => {
      const userId = await seedUser(db);
      const parentA = await seedAgent(db, userId, { childAgentLimit: 5 });
      const parentB = await seedAgent(db, userId, { childAgentLimit: 5 });
      // Two agents already exist; the plan allows three in total.
      const app = await appWith({ maxAgents: 3 });

      const responses = await Promise.all([
        postAsAgent(app, parentA.rawKey, { name: 'A1', prompt: 'Help.' }),
        postAsAgent(app, parentA.rawKey, { name: 'A2', prompt: 'Help.' }),
        postAsAgent(app, parentB.rawKey, { name: 'B1', prompt: 'Help.' }),
        postAsAgent(app, parentB.rawKey, { name: 'B2', prompt: 'Help.' }),
      ]);

      expect(responses.filter((res) => res.statusCode === 201)).toHaveLength(1);
      expect(await agentsOwnedBy(db, userId)).toHaveLength(3);
    });
  });

  describe('rate limit and limiter availability', () => {
    it('each attempt takes a token, including an attempt the allowance then refuses', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 0 });
      const app = await appWith({ rateLimitPerMinute: 2 });

      const statuses = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await postAsAgent(app, parent.rawKey, { name: `Try ${attempt}`, prompt: 'Help.' });
        statuses.push(res.statusCode);
      }

      // Capacity 2: the first two attempts reach the allowance check; the third finds the bucket empty.
      expect(statuses).toEqual([403, 403, 429]);
      expect(await agentsOwnedBy(db, userId)).toHaveLength(1);
    });

    it('an agent key is refused with 503 when no rate limiter is configured (fails closed)', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await buildApp(db, { maxAgentDepth: 6 });
      apps.push(app);

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(503);
      expect(res.json<{ error: string; rule: string }>()).toMatchObject({
        error: 'agent.create.limiter_unavailable',
        rule: 'limiter',
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an agent key is refused with 503 when the limiter cannot be reached (fails closed)', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const unreachable = new Redis({ port: 1, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0 });
      // Expected: the port is closed. The command rejection is what the route must handle.
      unreachable.on('error', () => undefined);
      try {
        const app = await appWith({ redis: unreachable });

        const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

        expect(res.statusCode).toBe(503);
        expect(res.json<{ error: string }>().error).toBe('agent.create.limiter_unavailable');
        expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
      } finally {
        unreachable.disconnect();
      }
    });
  });

  describe('admin owner', () => {
    it('an admin owner is not held to maxAgents for a child', async () => {
      const userId = await seedUser(db, { isAdmin: true });
      const parent = await seedAgent(db, userId, { childAgentLimit: 2 });
      const app = await appWith({ maxAgents: 1 });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      expect(await agentsOwnedBy(db, userId)).toHaveLength(2);
    });

    it('an admin owner is still held to the depth limit for a child', async () => {
      const userId = await seedUser(db, { isAdmin: true });
      const parent = await seedAgent(db, userId, { depth: 1, childAgentLimit: 2 });
      const app = await appWith({ maxAgents: 1, maxAgentDepth: 1 });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.depth_exceeded');
    });

    it('an admin owner child gets the admin skill policy, so a marketplace skill the plan withholds is granted', async () => {
      const userId = await seedUser(db, { isAdmin: true });
      const skill = await seedMarketplaceSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, skill);
      const app = await appWith({ canViewMarketplaceSkills: false });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [skill.skillId] });

      expect(res.statusCode).toBe(201);
    });

    it('a non-admin owner child gets the plan skill policy, so the same marketplace skill is refused', async () => {
      const userId = await seedUser(db);
      const skill = await seedMarketplaceSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, skill);
      const app = await appWith({ canViewMarketplaceSkills: false });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [skill.skillId] });

      expect(res.statusCode).toBe(400);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });
  });

  describe('grants', () => {
    it('a skill the parent does not hold is refused', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const notHeld = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, held);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [notHeld.skillId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string; rule: string }>()).toMatchObject({ error: 'agent.create.grant_not_held', rule: 'grant' });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('a skill the parent holds is granted to the child', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, held);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [held.skillId] });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      const childSkills = await db.select().from(agentSkills).where(eq(agentSkills.agentId, child!.id));
      expect(childSkills.map((row) => row.skillId)).toEqual([held.skillId]);
    });

    it('an agent key may name a focus among the granted skills; it is stored as the creator\'s choice', async () => {
      const userId = await seedUser(db);
      const first = await seedSystemSkill(db);
      const second = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, first);
      await grantSkillToAgent(db, parent.agentId, second);
      const app = await appWith({});
      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Child',
        prompt: 'Help.',
        skillIds: [first.skillId, second.skillId],
        focusSkillId: second.skillId,
      });
      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      const focusRows = await db.select().from(agentSkills).where(and(eq(agentSkills.agentId, child!.id), sql`${agentSkills.focusSource} IS NOT NULL`));
      expect(focusRows.map((row) => [row.skillId, row.focusSource])).toEqual([[second.skillId, 'creator']]);
    });
    it('a focus outside the granted skills is refused with 400 and no child is created', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const other = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, held);
      await grantSkillToAgent(db, parent.agentId, other);
      const app = await appWith({});
      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [held.skillId], focusSkillId: other.skillId });
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain('focusSkillId');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });
    it('a harness skill as the focus is refused with 400 and no child is created', async () => {
      const userId = await seedUser(db);
      const capability = await seedSystemSkill(db);
      const harness = await seedSystemSkill(db, 'long-running-task');
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, capability);
      await grantSkillToAgent(db, parent.agentId, harness);
      const app = await appWith({});
      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Child',
        prompt: 'Help.',
        skillIds: [capability.skillId, harness.skillId],
        focusSkillId: harness.skillId,
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toMatch(/harness/i);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });
    it('a connection the parent is not assigned is refused', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.grant_not_held');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('a connection the parent holds is granted to the child', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      const childConnections = await db
        .select()
        .from(agentConnections)
        .where(and(eq(agentConnections.agentId, child!.id), eq(agentConnections.status, 'active')));
      expect(childConnections.map((row) => row.connectionId)).toEqual([connectionId]);
    });

    it('an omitted permissionLevel under a restricted parent creates a restricted child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, permissionLevel: 'restricted' });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child?.permissionLevel).toBe('restricted');
    });

    it('an omitted permissionLevel under a full parent creates a standard child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, permissionLevel: 'full' });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child?.permissionLevel).toBe('standard');
    });
  });

  describe('grant settings', () => {
    async function childCreatedDetail(userId: string) {
      const events = await db.select().from(agentAuditEvents).where(and(eq(agentAuditEvents.userId, userId), eq(agentAuditEvents.action, 'agent.child_created')));
      expect(events).toHaveLength(1);
      return events[0]!.detail;
    }

    it('new agents read both settings as false', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId);

      const [row] = await db.select().from(agents).where(eq(agents.id, parent.agentId));

      expect(row).toMatchObject({ grantAnySkillToChildren: false, grantAnyConnectionToChildren: false });
    });

    it('with the skill setting on, a skill the parent does not hold is granted and listed in grantedNotHeld', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const notHeld = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true });
      await grantSkillToAgent(db, parent.agentId, held);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [held.skillId, notHeld.skillId] });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      const childSkills = await db.select().from(agentSkills).where(eq(agentSkills.agentId, child!.id));
      expect(childSkills.map((row) => row.skillId).sort()).toEqual([held.skillId, notHeld.skillId].sort());
      expect(await childCreatedDetail(userId)).toMatchObject({ grantedNotHeld: { skills: [notHeld.skillId], connections: [] } });
    });

    it('with only the skill setting on, a connection the parent does not hold is still refused', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.grant_not_held');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('with the connection setting on, an active owner connection the parent does not hold is granted and listed', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      const childConnections = await db.select().from(agentConnections).where(eq(agentConnections.agentId, child!.id));
      expect(childConnections.map((row) => row.connectionId)).toEqual([connectionId]);
      expect(await childCreatedDetail(userId)).toMatchObject({ grantedNotHeld: { skills: [], connections: [connectionId] } });
    });

    it('with only the connection setting on, a skill the parent does not hold is still refused', async () => {
      const userId = await seedUser(db);
      const notHeld = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [notHeld.skillId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.grant_not_held');
    });

    it('with the skill setting on, a skill the owner cannot select is still refused and no child is written', async () => {
      const userId = await seedUser(db);
      const skill = await seedMarketplaceSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true });
      const app = await appWith({ canViewMarketplaceSkills: false });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [skill.skillId] });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).not.toBe('agent.create.grant_not_held');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it.each([['skill setting', { grantAnySkillToChildren: true }], ['both settings', { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true }]])(
      'the user-only children skill is still refused with the %s on',
      async (_label, settings) => {
        const userId = await seedUser(db);
        const parent = await seedAgent(db, userId, { childAgentLimit: 1, ...settings });
        await seedSystemSkill(db, CHILD_AGENT_MANAGEMENT_SKILL_ID);
        const app = await appWith({});

        const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [CHILD_AGENT_MANAGEMENT_SKILL_ID] });

        expect(res.statusCode).toBe(403);
        expect(res.json<{ error: string }>().error).toBe('agent.create.grant_user_only');
        expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
      },
    );

    it('a connection owned by another user is refused with both settings on', async () => {
      const userId = await seedUser(db);
      const otherUserId = await seedUser(db);
      const connectionId = await seedConnection(db, otherUserId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>()).toMatchObject({
        error: 'validation_error',
        details: [{ path: ['connectionIds'], message: `Connection ${connectionId} does not belong to you` }],
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('an inactive connection is refused with both settings on', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId);
      await db.update(connections).set({ status: 'revoked' }).where(eq(connections.id, connectionId));
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>()).toMatchObject({
        error: 'validation_error',
        details: [{ path: ['connectionIds'], message: `Connection ${connectionId} is not active (status: revoked)` }],
      });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    // An agent key cannot send permissionLevel at all, so the cap is unreachable by an explicit request;
    // the policy-level cap is covered in agent-create-policy.test.ts.
    it('an agent key cannot request a permission level with both settings on', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, permissionLevel: 'standard', grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', permissionLevel: 'full' });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'agent.create.field_not_allowed', params: { fields: ['permissionLevel'] } });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('a child created with both settings on has both settings false', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1, grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.' });

      expect(res.statusCode).toBe(201);
      const [child] = await childrenOf(db, parent.agentId);
      expect(child).toMatchObject({ grantAnySkillToChildren: false, grantAnyConnectionToChildren: false });
    });

    it('grantedNotHeld is empty when the parent holds everything, with the settings on or off', async () => {
      const userId = await seedUser(db);
      const held = await seedSystemSkill(db);
      const connectionId = await seedConnection(db, userId);
      const parent = await seedAgent(db, userId, { childAgentLimit: 2, grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      await grantSkillToAgent(db, parent.agentId, held);
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', skillIds: [held.skillId], connectionIds: [connectionId] });

      expect(res.statusCode).toBe(201);
      expect(await childCreatedDetail(userId)).toMatchObject({ grantedNotHeld: { skills: [], connections: [] } });
    });
  });

  describe('grant scope route and reads', () => {
    function putScope(app: FastifyInstance, agentId: string, auth: string, payload: Record<string, unknown>) {
      return app.inject({
        method: 'PUT',
        url: `/agents/${agentId}/child-grant-scope`,
        headers: { Authorization: `Bearer ${auth}` },
        payload,
      });
    }

    async function scopeEvents(userId: string) {
      return db.select().from(agentAuditEvents).where(and(eq(agentAuditEvents.userId, userId), eq(agentAuditEvents.action, 'agent.child_grant_scope_set')));
    }

    async function storedFlags(agentId: string) {
      const [row] = await db.select({
        skill: agents.grantAnySkillToChildren,
        connection: agents.grantAnyConnectionToChildren,
      }).from(agents).where(eq(agents.id, agentId));
      return row;
    }

    it('an owner sets both settings, gets them back and one audit row carries both values', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await putScope(app, agent.agentId, token, { grantAnySkillToChildren: true, grantAnyConnectionToChildren: false });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ grantAnySkillToChildren: true, grantAnyConnectionToChildren: false });
      expect(await storedFlags(agent.agentId)).toEqual({ skill: true, connection: false });
      const events = await scopeEvents(userId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actorType: 'user',
        actorId: userId,
        targetId: agent.agentId,
        detail: { grantAnySkillToChildren: true, grantAnyConnectionToChildren: false },
      });
    });

    it('each change writes its own audit row', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId);
      const token = await userToken(db, userId);
      const app = await appWith({});

      await putScope(app, agent.agentId, token, { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      await putScope(app, agent.agentId, token, { grantAnySkillToChildren: false, grantAnyConnectionToChildren: true });

      const events = await scopeEvents(userId);
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.detail)).toEqual(expect.arrayContaining([
        { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true },
        { grantAnySkillToChildren: false, grantAnyConnectionToChildren: true },
      ]));
    });

    it('an agent key gets 403 and nothing changes', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId);
      const app = await appWith({});

      const res = await putScope(app, agent.agentId, agent.rawKey, { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });

      expect(res.statusCode).toBe(403);
      expect(await storedFlags(agent.agentId)).toEqual({ skill: false, connection: false });
      expect(await scopeEvents(userId)).toHaveLength(0);
    });

    it("another user's agent gets 404, is unchanged and writes no audit row", async () => {
      const ownerId = await seedUser(db);
      const otherId = await seedUser(db);
      const agent = await seedAgent(db, ownerId);
      const otherToken = await userToken(db, otherId);
      const app = await appWith({});

      const res = await putScope(app, agent.agentId, otherToken, { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });

      expect(res.statusCode).toBe(404);
      expect(await storedFlags(agent.agentId)).toEqual({ skill: false, connection: false });
      expect(await scopeEvents(ownerId)).toHaveLength(0);
      expect(await scopeEvents(otherId)).toHaveLength(0);
    });

    it.each([
      ['a missing field', { grantAnySkillToChildren: true }],
      ['a non-boolean value', { grantAnySkillToChildren: 'yes', grantAnyConnectionToChildren: true }],
      ['an unknown field', { grantAnySkillToChildren: true, grantAnyConnectionToChildren: true, childAgentLimit: 5 }],
    ])('rejects %s with 400 and changes nothing', async (_label, body) => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await putScope(app, agent.agentId, token, body);

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toBe('validation_error');
      expect(await storedFlags(agent.agentId)).toEqual({ skill: false, connection: false });
      expect(await scopeEvents(userId)).toHaveLength(0);
    });

    it('POST /agents from a user sets both settings on the new agent', async () => {
      const userId = await seedUser(db);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Coordinator', prompt: 'Coordinate.', grantAnySkillToChildren: true, grantAnyConnectionToChildren: true },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
      const [created] = await agentsOwnedBy(db, userId);
      expect(created).toMatchObject({ grantAnySkillToChildren: true, grantAnyConnectionToChildren: true });
    });

    async function createdEventDetails(userId: string) {
      const events = await db.select().from(agentAuditEvents).where(and(eq(agentAuditEvents.userId, userId), eq(agentAuditEvents.action, 'agent.created')));
      return events.map((event) => event.detail);
    }

    it('records a grant setting turned on at creation in the agent.created audit detail', async () => {
      const userId = await seedUser(db);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Coordinator', prompt: 'Coordinate.', grantAnyConnectionToChildren: true },
      });

      expect(res.statusCode).toBe(201);
      expect(await createdEventDetails(userId)).toEqual([
        expect.objectContaining({ grantAnySkillToChildren: false, grantAnyConnectionToChildren: true }),
      ]);
    });

    it('leaves the grant settings out of the agent.created audit detail when both are off', async () => {
      const userId = await seedUser(db);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Plain', prompt: 'Do things.' },
      });

      expect(res.statusCode).toBe(201);
      const [detail] = await createdEventDetails(userId);
      expect(detail).not.toHaveProperty('grantAnySkillToChildren');
      expect(detail).not.toHaveProperty('grantAnyConnectionToChildren');
    });

    it('POST /agents from a user leaves both settings false when omitted', async () => {
      const userId = await seedUser(db);
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Plain', prompt: 'Work.' },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ grantAnySkillToChildren: false, grantAnyConnectionToChildren: false });
    });

    it.each(['grantAnySkillToChildren', 'grantAnyConnectionToChildren'])('an agent key sending %s is refused with agent.create.field_not_allowed', async (field) => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', [field]: true });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'agent.create.field_not_allowed', params: { fields: [field] } });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('the child-allowance read returns both settings to the owner and to the agent itself', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId, { childAgentLimit: 2, grantAnySkillToChildren: true });
      const token = await userToken(db, userId);
      const app = await appWith({});

      for (const auth of [token, agent.rawKey]) {
        const res = await app.inject({ method: 'GET', url: `/agents/${agent.agentId}/child-allowance`, headers: { Authorization: `Bearer ${auth}` } });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ childAgentLimit: 2, grantAnySkillToChildren: true, grantAnyConnectionToChildren: false });
      }
    });

    it('the agent read includes both settings', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId, { grantAnyConnectionToChildren: true });
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({ method: 'GET', url: `/agents/${agent.agentId}`, headers: { Authorization: `Bearer ${token}` } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ grantAnySkillToChildren: false, grantAnyConnectionToChildren: true });
    });

    it('PATCH /agents/:id ignores both settings and writes no scope audit row', async () => {
      const userId = await seedUser(db);
      const agent = await seedAgent(db, userId);
      await db.update(agents).set({ status: 'stopped' }).where(eq(agents.id, agent.agentId));
      const token = await userToken(db, userId);
      const app = await appWith({});

      const res = await app.inject({
        method: 'PATCH',
        url: `/agents/${agent.agentId}`,
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Renamed', grantAnySkillToChildren: true, grantAnyConnectionToChildren: true },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ name: 'Renamed', grantAnySkillToChildren: false, grantAnyConnectionToChildren: false });
      expect(await storedFlags(agent.agentId)).toEqual({ skill: false, connection: false });
      expect(await scopeEvents(userId)).toHaveLength(0);
    });
  });

  describe('profile boundary', () => {
    /** A boundary spy that fails any write it receives. A refused child must never reach it. */
    function boundarySpy() {
      const invoke = vi.fn(async (input: { requestId: string }): Promise<ExternalBackendClientResult> => ({
        kind: 'transport_error',
        requestId: input.requestId,
        retryable: true,
        message: 'boundary write attempted',
      }));
      const saga = new TradingProfileReconciliationSaga(new TradingProfileReconciliationOutboxRepository(db), { invoke });
      return { invoke, saga };
    }

    it('a child refused by allowance with connectionIds makes no boundary write', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId, { venueAccountId: `venue-${crypto.randomUUID().slice(0, 8)}` });
      const parent = await seedAgent(db, userId, { childAgentLimit: 0 });
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const { invoke, saga } = boundarySpy();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.allowance_exhausted');
      expect(invoke).not.toHaveBeenCalled();
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('a child refused by an ungranted connection makes no boundary write', async () => {
      const userId = await seedUser(db);
      const connectionId = await seedConnection(db, userId, { venueAccountId: `venue-${crypto.randomUUID().slice(0, 8)}` });
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const { invoke, saga } = boundarySpy();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await postAsAgent(app, parent.rawKey, { name: 'Child', prompt: 'Help.', connectionIds: [connectionId] });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.grant_not_held');
      expect(invoke).not.toHaveBeenCalled();
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });
  });

  describe('execution mode', () => {
    /** Registers a seeded skill as trading-family, as API startup does for the configured backend refs. */
    async function seedTradingSkill(): Promise<SeededSkill> {
      const skill = await seedSystemSkill(db);
      registerBackendRefFamilies([{ refs: [skill.skillId], family: 'trading' }]);
      return skill;
    }

    function boundarySpy() {
      const invoke = vi.fn(async (input: { requestId: string }): Promise<ExternalBackendClientResult> => ({
        kind: 'transport_error',
        requestId: input.requestId,
        retryable: true,
        message: 'boundary write attempted',
      }));
      return { invoke, saga: new TradingProfileReconciliationSaga(new TradingProfileReconciliationOutboxRepository(db), { invoke }) };
    }

    /** The mode stamped on the child's unified config; undefined for a non-trading child. */
    async function childMode(parentId: string): Promise<unknown> {
      const [child] = await childrenOf(db, parentId);
      const config = child?.unifiedConfig as { execution?: { mode?: string } } | null | undefined;
      return config?.execution;
    }

    /** A saga standing in for the boundary: it plans the profile, records what would be written, and commits locally. */
    function recordingSaga() {
      const written: Array<{ mode?: string | undefined; slippageBps?: number | null | undefined }> = [];
      const executeStaged = vi.fn(async (input: {
        preparePlannerInput: () => Promise<{ proposed: { profiles: ReadonlyMap<string, { executionDefaults: { mode?: string; slippageBps?: number | null } | null }> } }>;
        commitLocal: (tx: unknown, afterCommit: () => Promise<void>) => Promise<unknown>;
      }) => {
        const planner = await input.preparePlannerInput();
        for (const profile of planner.proposed.profiles.values()) {
          if (profile.executionDefaults) written.push(profile.executionDefaults);
        }
        return db.transaction(async (tx) => input.commitLocal(tx, async () => undefined));
      });
      const saga = { executeStaged, readCurrentProfiles: vi.fn(async () => new Map()) } as unknown as TradingProfileReconciliationSaga;
      return { saga, written };
    }

    afterEach(() => {
      registerBackendRefFamilies([]);
    });

    it('a parent holding a trading skill creates a trading child with no executionDefaults and the child gets paper', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Trader', prompt: 'Trade.', skillIds: [trading.skillId], start: false });

      expect(res.statusCode).toBe(201);
      expect(await childMode(parent.agentId)).toMatchObject({ mode: 'paper' });
    });

    it('a trading parent creates a non-trading child', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const plain = await seedSystemSkill(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      await grantSkillToAgent(db, parent.agentId, plain);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Helper', prompt: 'Help.', skillIds: [plain.skillId], start: false });

      expect(res.statusCode).toBe(201);
      expect(await childMode(parent.agentId)).toBeUndefined();
    });

    it('executionDefaults shadow with a granted connection creates a shadow child, a paper parent notwithstanding', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const connectionId = await seedConnection(db, userId, { venueAccountId: `venue-${crypto.randomUUID().slice(0, 8)}` });
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const { saga, written } = recordingSaga();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Shadow',
        prompt: 'Trade.',
        skillIds: [trading.skillId],
        connectionIds: [connectionId],
        executionDefaults: { mode: 'shadow' },
        start: false,
      });

      expect(res.statusCode).toBe(201);
      expect(await childMode(parent.agentId)).toMatchObject({ mode: 'shadow' });
      expect(written).toEqual([expect.objectContaining({ mode: 'shadow' })]);
    });

    it('executionDefaults shadow without a connection is refused with 400 and no child', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Shadow',
        prompt: 'Trade.',
        skillIds: [trading.skillId],
        executionDefaults: { mode: 'shadow' },
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toMatch(/connection/i);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('slippageBps set by the parent is written to the child profile', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const connectionId = await seedConnection(db, userId, { venueAccountId: `venue-${crypto.randomUUID().slice(0, 8)}` });
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      await assignConnectionToAgent(db, parent.agentId, connectionId, userId);
      const { saga, written } = recordingSaga();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Slip',
        prompt: 'Trade.',
        skillIds: [trading.skillId],
        connectionIds: [connectionId],
        executionDefaults: { mode: 'paper', slippageBps: 25 },
        start: false,
      });

      expect(res.statusCode).toBe(201);
      expect(written).toEqual([expect.objectContaining({ mode: 'paper', slippageBps: 25 })]);
    });

    it('executionDefaults live is refused with 403 agent.create.live_not_supported, no child row and no boundary write', async () => {
      const userId = await seedUser(db);
      const trading = await seedTradingSkill();
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      await grantSkillToAgent(db, parent.agentId, trading);
      const { invoke, saga } = boundarySpy();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Live',
        prompt: 'Trade.',
        skillIds: [trading.skillId],
        executionDefaults: { mode: 'live' },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.live_not_supported');
      expect(invoke).not.toHaveBeenCalled();
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('executionDefaults live is refused for a non-trading child too, before any other check', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Live', prompt: 'Help.', executionDefaults: { mode: 'live' } });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('agent.create.live_not_supported');
    });

    it('executionDefaults on a non-trading child keeps the existing 400', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, { name: 'Plain', prompt: 'Help.', executionDefaults: { mode: 'paper' } });

      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain('Execution mode is only valid for agents with trading skills');
      expect(await childrenOf(db, parent.agentId)).toHaveLength(0);
    });

    it('capital, risk and authorizationMode are still refused with field_not_allowed alongside executionDefaults', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 1 });
      const app = await appWith({});

      const res = await postAsAgent(app, parent.rawKey, {
        name: 'Child',
        prompt: 'Help.',
        executionDefaults: { mode: 'paper' },
        capital: '1000',
        risk: { stopLossPct: 5 },
        authorizationMode: 'direct',
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string; params: { fields: string[] } }>()).toMatchObject({
        error: 'agent.create.field_not_allowed',
        params: { fields: ['capital', 'risk', 'authorizationMode'] },
      });
    });

    it('a user creation can still create a live agent', async () => {
      const userId = await seedUser(db, { isAdmin: true });
      const trading = await seedTradingSkill();
      const connectionId = await seedConnection(db, userId, { venueAccountId: `venue-${crypto.randomUUID().slice(0, 8)}` });
      const token = await userToken(db, userId);
      const { saga, written } = recordingSaga();
      const app = await appWith({ profileReconciliationSaga: saga });

      const res = await app.inject({
        method: 'POST',
        url: '/agents',
        headers: { Authorization: `Bearer ${token}` },
        payload: { name: 'Mine', prompt: 'Trade.', skillIds: [trading.skillId], connectionIds: [connectionId], executionDefaults: { mode: 'live' } },
      });

      expect(res.statusCode).toBe(201);
      expect(written).toEqual([expect.objectContaining({ mode: 'live' })]);
    });
  });

  describe('duplicate protection', () => {
    const TEN_MINUTES_MS = 600_000;

    it('a same-name retry under the same parent returns the existing child with duplicate true and starts nothing', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await appWith({});
      const first = await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look.', start: false });
      expect(first.statusCode).toBe(201);
      const childId = first.json<{ id: string }>().id;
      vi.mocked(startAgent).mockClear();

      const retry = await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look again.' });

      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toMatchObject({ id: childId, duplicate: true, started: false, startError: null, status: 'stopped' });
      expect(startAgent).not.toHaveBeenCalled();
      expect(await childrenOf(db, parent.agentId)).toHaveLength(1);
    });

    it('a same-name create after the window creates a new child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await appWith({});
      const first = await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look.', start: false });
      const firstId = first.json<{ id: string }>().id;
      await db.update(agents).set({ createdAt: new Date(Date.now() - TEN_MINUTES_MS) }).where(eq(agents.id, firstId));

      const second = await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look.', start: false });

      expect(second.statusCode).toBe(201);
      expect(second.json()).toMatchObject({ duplicate: false, started: false });
      expect(second.json<{ id: string }>().id).not.toBe(firstId);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(2);
    });

    it('a different name inside the window creates a new child', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await appWith({});
      await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look.', start: false });

      const other = await postAsAgent(app, parent.rawKey, { name: 'Trader', prompt: 'Trade.', start: false });

      expect(other.statusCode).toBe(201);
      expect(other.json()).toMatchObject({ duplicate: false });
      expect(await childrenOf(db, parent.agentId)).toHaveLength(2);
    });

    it('identical concurrent creates produce exactly one child, and every reply names it', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 5 });
      const app = await appWith({});

      const replies = await Promise.all(Array.from({ length: 5 }, () =>
        postAsAgent(app, parent.rawKey, { name: 'Race', prompt: 'Go.', start: false }),
      ));

      expect(replies.map((reply) => reply.statusCode).sort()).toEqual([200, 200, 200, 200, 201]);
      const bodies = replies.map((reply) => reply.json<{ id: string; duplicate: boolean }>());
      expect(new Set(bodies.map((body) => body.id)).size).toBe(1);
      expect(bodies.filter((body) => !body.duplicate)).toHaveLength(1);
      expect(await childrenOf(db, parent.agentId)).toHaveLength(1);
    });
  });

  describe('start refusal visibility', () => {
    const REFUSAL = {
      code: 'billing.insufficient_funds',
      message: 'Insufficient billing credit — agent session start blocked',
      at: '2026-10-26T10:00:00.000Z',
    };

    it('the parent reads a null lastStartRefusal, then the recorded refusal, on its child status and child list', async () => {
      const userId = await seedUser(db);
      const parent = await seedAgent(db, userId, { childAgentLimit: 2 });
      const app = await appWith({});
      const created = await postAsAgent(app, parent.rawKey, { name: 'Scout', prompt: 'Look.', start: false });
      const childId = created.json<{ id: string }>().id;

      const statusBefore = await app.inject({ method: 'GET', url: `/agents/${childId}/status`, headers: { Authorization: `Bearer ${parent.rawKey}` } });
      const listBefore = await app.inject({ method: 'GET', url: `/agents/${parent.agentId}/children`, headers: { Authorization: `Bearer ${parent.rawKey}` } });
      expect(statusBefore.json()).toMatchObject({ id: childId, lastStartRefusal: null });
      expect(listBefore.json<{ children: Array<{ lastStartRefusal: unknown }> }>().children[0]?.lastStartRefusal).toBeNull();

      await db.update(agents).set({ lastStartRefusal: REFUSAL }).where(eq(agents.id, childId));

      const statusAfter = await app.inject({ method: 'GET', url: `/agents/${childId}/status`, headers: { Authorization: `Bearer ${parent.rawKey}` } });
      const listAfter = await app.inject({ method: 'GET', url: `/agents/${parent.agentId}/children`, headers: { Authorization: `Bearer ${parent.rawKey}` } });
      expect(statusAfter.json()).toMatchObject({ lastStartRefusal: REFUSAL });
      expect(listAfter.json<{ children: Array<{ lastStartRefusal: unknown }> }>().children[0]?.lastStartRefusal).toEqual(REFUSAL);
    });

    it('another agent cannot read the refusal on a child it does not own', async () => {
      const userId = await seedUser(db);
      const owner = await seedAgent(db, userId, { childAgentLimit: 2 });
      const stranger = await seedAgent(db, userId, { childAgentLimit: 2 });
      const app = await appWith({});
      const created = await postAsAgent(app, owner.rawKey, { name: 'Scout', prompt: 'Look.', start: false });
      const childId = created.json<{ id: string }>().id;
      await db.update(agents).set({ lastStartRefusal: REFUSAL }).where(eq(agents.id, childId));

      const status = await app.inject({ method: 'GET', url: `/agents/${childId}/status`, headers: { Authorization: `Bearer ${stranger.rawKey}` } });
      const list = await app.inject({ method: 'GET', url: `/agents/${owner.agentId}/children`, headers: { Authorization: `Bearer ${stranger.rawKey}` } });

      expect(status.statusCode).not.toBe(200);
      expect(status.body).not.toContain('Insufficient billing credit');
      expect(list.statusCode).not.toBe(200);
      expect(list.body).not.toContain('Insufficient billing credit');
    });
  });
});
