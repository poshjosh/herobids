import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { sql, eq, and } from 'drizzle-orm';
import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { z } from 'zod';
import {
  createDatabase,
  users,
  sessions,
  agents,
  agentRuntimeSessions,
  agentUpdates,
  agentConnections,
  connections,
  generateAgentApiKey,
  agentAuditEvents,
  ConversationRepository,
  conversationMessages,
  conversationParticipants,
  conversations,
  grantConnection,
} from '@herobids/db';
import type { AuthConfig, PlansConfig } from '@herobids/domain';
import { AgentCreationConfigSchema, ConversationService } from '@herobids/domain';
import {
  ExternalBackendClient,
  type ExternalBackendClientResult,
  type InvokeToolInput,
} from '@herobids/domain/external-backend';
import { authPlugin, createSessionToken } from '../plugins/auth.js';
import { agentRoutes } from './agents.js';
import { beginTeardown, endTeardown } from '../services/agent-lifecycle-service.js';
import type { TradingProfileReconciliationSaga } from '../agents/trading-profile-reconciliation-saga.js';

// Runs test code just before a Delete claims its agents. Lets a test put an update into the window that the
// update gate used to leave open. Passes straight through when unset.
const claimHook = vi.hoisted(() => ({ beforeClaim: undefined as (() => Promise<unknown>) | undefined }));
vi.mock('../services/agent-lifecycle-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agent-lifecycle-service.js')>();
  return {
    ...actual,
    beginTeardown: async (...args: Parameters<typeof actual.beginTeardown>) => {
      await claimHook.beforeClaim?.();
      return actual.beginTeardown(...args);
    },
  };
});

const SKIP = !process.env['DATABASE_URL'];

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
  return {
    defaultPlanId: 'free',
    plans: {
      free: {
        entitlements: {
          skills: {
            canCreatePrivateSkills: false,
            canViewMarketplaceSkills: true,
            canPublishToMarketplace: true,
            autoPublishNonDraftSkills: true,
            canPriceSkills: false,
            canLikeMarketplaceSkills: true,
          },
          agents: { canViewOwnPrompts: true },
          limits: {
            maxAgents: 10,
            childAgentLimitCeiling: 3,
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

const BotIdPayloadSchema = z.object({ botId: z.string() });

interface FakeBot {
  id: string;
  status: string;
  creatorType: string;
  creatorId: string | null;
}

/**
 * The real ExternalBackendClient with `invoke` replaced by an in-memory Traderton. It serves
 * the three bot tools the delete cascade uses and records each `delete_bot` in call order.
 */
class FakeTradertonBoundary extends ExternalBackendClient {
  bots: FakeBot[] = [];
  /** creatorId of each bot in the order its delete_bot call succeeded. */
  readonly deletedBotOwners: string[] = [];
  /** Bot ids whose next delete_bot fails with a transport error (then succeeds on retry). */
  readonly failNextDeleteFor = new Set<string>();
  /** Runs after a successful delete_bot, to change the subtree between the teardown and the platform delete. */
  afterDelete: ((botId: string) => Promise<void>) | undefined = undefined;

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
    switch (input.toolName) {
      case 'list_owner_bots':
        return { kind: 'success', requestId, correlationId: requestId, payload: { bots: this.bots } };
      case 'stop_bot': {
        const { botId } = BotIdPayloadSchema.parse(input.payload);
        this.bots = this.bots.map((bot) => (bot.id === botId ? { ...bot, status: 'stopped' } : bot));
        return { kind: 'success', requestId, correlationId: requestId, payload: {} };
      }
      case 'delete_bot': {
        const { botId } = BotIdPayloadSchema.parse(input.payload);
        if (this.failNextDeleteFor.delete(botId)) {
          return { kind: 'transport_error', requestId, retryable: true, message: 'boundary dropped the connection' };
        }
        const bot = this.bots.find((candidate) => candidate.id === botId);
        if (bot?.creatorId) this.deletedBotOwners.push(bot.creatorId);
        this.bots = this.bots.filter((candidate) => candidate.id !== botId);
        await this.afterDelete?.(botId);
        return { kind: 'success', requestId, correlationId: requestId, payload: {} };
      }
      default:
        return { kind: 'transport_error', requestId, retryable: true, message: `unexpected tool ${input.toolName}` };
    }
  }
}

function buildBoundary(): FakeTradertonBoundary {
  return new FakeTradertonBoundary();
}

async function buildApp(
  db: Db,
  redis: Redis,
  boundary: ExternalBackendClient | undefined,
  runtimeRemovalTimeoutMs = 5_000,
  profileReconciliationSaga?: TradingProfileReconciliationSaga,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await authPlugin(app, { config: makeAuthConfig(), db });
  const agentCreation = AgentCreationConfigSchema.parse({});
  await agentRoutes(
    app,
    db,
    makePlansConfig(),
    undefined,
    undefined,
    redis,
    { provider: 'openai' },
    boundary,
    undefined,
    profileReconciliationSaga,
    undefined,
    agentCreation,
    undefined,
    undefined,
    runtimeRemovalTimeoutMs,
  );
  await app.ready();
  return app;
}

async function seedUser(db: Db): Promise<string> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const userId = `owner-${suffix}`;
  const now = new Date();
  await db.insert(users).values({
    id: userId,
    username: `owner_${suffix}`,
    displayName: 'Owner',
    email: `${userId}@delete-subtree.test.local`,
    planId: 'free',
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
  options: { parentAgentId?: string; depth?: number; status?: string; withKey?: boolean } = {},
): Promise<SeededAgent> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const agentId = `agent-${suffix}`;
  const now = new Date();
  await db.insert(agents).values({
    id: agentId,
    userId,
    name: `Agent ${suffix}`,
    prompt: `delete subtree ${suffix}`,
    skillIds: [],
    status: options.status ?? 'stopped',
    creatorType: options.parentAgentId ? 'agent' : 'user',
    creatorId: options.parentAgentId ?? userId,
    parentAgentId: options.parentAgentId ?? null,
    depth: options.depth ?? 0,
    childAgentLimit: 2,
    permissionLevel: 'standard',
    createdAt: now,
    updatedAt: now,
  });
  let rawKey = '';
  if (options.withKey !== false) {
    const generated = generateAgentApiKey();
    rawKey = generated.rawKey;
    await db.insert(agentRuntimeSessions).values({
      id: `runtime-${suffix}`,
      agentId,
      status: 'running',
      apiKeyHash: generated.keyHash,
      startedAt: now,
    });
  }
  return { agentId, rawKey };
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

async function deleteFailedEventsFor(db: Db, userId: string) {
  return db.select().from(agentAuditEvents).where(and(
    eq(agentAuditEvents.userId, userId),
    eq(agentAuditEvents.action, 'agent.delete_failed'),
  ));
}

async function readAgent(db: Db, agentId: string) {
  const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
  return row;
}

async function agentExists(db: Db, agentId: string): Promise<boolean> {
  return (await readAgent(db, agentId)) !== undefined;
}

/** root → child → grandchild → great-grandchild, plus a second child of root with one grandchild. */
interface Tree {
  userId: string;
  root: SeededAgent;
  childA: SeededAgent;
  grandA: SeededAgent;
  greatA: SeededAgent;
  childB: SeededAgent;
  grandB: SeededAgent;
}

async function seedTree(db: Db): Promise<Tree> {
  const userId = await seedUser(db);
  const root = await seedAgent(db, userId);
  const childA = await seedAgent(db, userId, { parentAgentId: root.agentId, depth: 1, withKey: false });
  const grandA = await seedAgent(db, userId, { parentAgentId: childA.agentId, depth: 2, withKey: false });
  const greatA = await seedAgent(db, userId, { parentAgentId: grandA.agentId, depth: 3, withKey: false });
  const childB = await seedAgent(db, userId, { parentAgentId: root.agentId, depth: 1, withKey: false });
  const grandB = await seedAgent(db, userId, { parentAgentId: childB.agentId, depth: 2, withKey: false });
  return { userId, root, childA, grandA, greatA, childB, grandB };
}

function seedBotsForTree(boundary: FakeTradertonBoundary, tree: Tree, extraUnrelatedBot = true): void {
  const agentBot = (botId: string, creatorId: string, status = 'stopped'): FakeBot => ({
    id: botId,
    status,
    creatorType: 'agent',
    creatorId,
  });
  boundary.bots = [
    agentBot(`bot-root-${tree.root.agentId}`, tree.root.agentId, 'running'),
    agentBot(`bot-childA-${tree.childA.agentId}`, tree.childA.agentId),
    agentBot(`bot-grandA-${tree.grandA.agentId}`, tree.grandA.agentId),
    agentBot(`bot-greatA-${tree.greatA.agentId}`, tree.greatA.agentId),
    agentBot(`bot-childB-${tree.childB.agentId}`, tree.childB.agentId),
    agentBot(`bot-grandB-${tree.grandB.agentId}`, tree.grandB.agentId),
    ...(extraUnrelatedBot ? [{ id: `bot-user-${tree.userId}`, status: 'stopped', creatorType: 'user', creatorId: tree.userId }] : []),
  ];
}

async function seedConnection(db: Db, userId: string): Promise<string> {
  const id = `conn-${crypto.randomUUID().slice(0, 8)}`;
  await db.insert(connections).values({
    id,
    userId,
    provider: 'hyperliquid',
    label: `Label ${id}`,
    status: 'active',
    credentialId: 'cred-secret-ref',
    providerRef: '0xprovider-secret-ref',
    resolvedVenueAccountId: `venue-${id}`,
    meta: {},
  });
  return id;
}

async function seedGrant(db: Db, agentId: string, connectionId: string, userId: string): Promise<void> {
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

describe.skipIf(SKIP)('agent delete with subtree scope (integration)', () => {
  let db: Db;
  let redis: Redis;
  const apps: FastifyInstance[] = [];
  // When false, the stand-in worker ignores cleanup signals, so a Delete waits out its removal deadline.
  let answerRemovals = true;

  async function appWith(boundary: ExternalBackendClient | undefined, runtimeRemovalTimeoutMs?: number): Promise<FastifyInstance> {
    const app = await buildApp(db, redis, boundary, runtimeRemovalTimeoutMs);
    apps.push(app);
    return app;
  }

  let worker: Redis;

  beforeAll(async () => {
    db = createDatabase(process.env['DATABASE_URL']!);
    redis = new Redis();
    // Stands in for the worker: each agent:cleanup signal is answered with a removed runtime, under the request's key.
    worker = new Redis();
    worker.on('pmessage', (_pattern: string, _channel: string, message: string) => {
      if (!answerRemovals) return;
      const { agentId, requestId } = JSON.parse(message) as { agentId: string; requestId: string };
      void redis.set(`agent:runtime-removal:${requestId}:${agentId}`, 'removed', 'EX', 60);
    });
    await worker.psubscribe('agent:cleanup:*');
  });

  afterAll(() => {
    redis.disconnect();
    worker.disconnect();
  });

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE conversations, agent_runtime_sessions, agents, sessions, users CASCADE`);
  });

  afterEach(async () => {
    claimHook.beforeClaim = undefined;
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('subtree delete shuts a running descendant down and removes the whole subtree', async () => {
    const tree = await seedTree(db);
    await db.update(agents).set({ status: 'running' }).where(eq(agents.id, tree.grandA.agentId));
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=subtree`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ scope: 'subtree', agentCount: 6, botCount: 6 });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(false);
    }
  });

  it('agent-only delete refuses while a child it keeps is running, and removes nothing', async () => {
    const tree = await seedTree(db);
    await db.update(agents).set({ status: 'running' }).where(eq(agents.id, tree.childA.agentId));
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=agent`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: 'agent_subtree_not_stopped',
      nonStoppedAgents: [{ id: tree.childA.agentId, status: 'running' }],
    });
    expect(boundary.deletedBotOwners).toEqual([]);
    expect(await agentExists(db, tree.root.agentId)).toBe(true);
    expect(await agentExists(db, tree.childA.agentId)).toBe(true);
  });

  it('subtree delete removes every descendant and tears down bots deepest first', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ scope: 'subtree', agentCount: 6, botCount: 6 });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(false);
    }
    // Deepest first: the great-grandchild's bot before the grandchildren, then the children, then the root.
    const order = boundary.deletedBotOwners;
    expect(order.indexOf(tree.greatA.agentId)).toBeLessThan(order.indexOf(tree.grandA.agentId));
    expect(order.indexOf(tree.grandA.agentId)).toBeLessThan(order.indexOf(tree.childA.agentId));
    expect(order.indexOf(tree.childA.agentId)).toBeLessThan(order.indexOf(tree.root.agentId));
    expect(order.indexOf(tree.grandB.agentId)).toBeLessThan(order.indexOf(tree.childB.agentId));
    expect(order.indexOf(tree.childB.agentId)).toBeLessThan(order.indexOf(tree.root.agentId));
    // The user-created bot is not an agent-owned bot, so it is left alone.
    expect(boundary.bots.map((bot) => bot.id)).toEqual([`bot-user-${tree.userId}`]);
  });

  it('a boundary failure partway returns 503 with the step, keeps the agents, and a retry completes', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    boundary.failNextDeleteFor.add(`bot-childA-${tree.childA.agentId}`);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const failed = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toMatchObject({ step: 'delete_bot', agentId: tree.childA.agentId });
    // The 503 keeps the claim as failed, so the retry below takes it over.
    expect((await readAgent(db, tree.root.agentId))?.teardownFailedAt).toBeInstanceOf(Date);
    const failedEvents = await deleteFailedEventsFor(db, tree.userId);
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      actorType: 'user',
      actorId: tree.userId,
      targetId: tree.root.agentId,
      detail: { scope: 'subtree', step: 'delete_bot', botCount: boundary.deletedBotOwners.length },
    });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(true);
    }
    // Bots of the agents processed before the failure are gone; the failing agent's and the root's are untouched.
    expect(boundary.bots.some((bot) => bot.id === `bot-greatA-${tree.greatA.agentId}`)).toBe(false);
    expect(boundary.bots.some((bot) => bot.id === `bot-childA-${tree.childA.agentId}`)).toBe(true);
    expect(boundary.bots.some((bot) => bot.id === `bot-root-${tree.root.agentId}`)).toBe(true);

    const deletedBeforeRetry = boundary.deletedBotOwners.length;
    const retry = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ scope: 'subtree', agentCount: 6, botCount: 6 - deletedBeforeRetry });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(false);
    }
  });

  it('refuses Start, Edit, Update and a second Delete with 409 while a Delete runs, and keeps Start and Edit refused after it returns 503', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId);
    const headers = { Authorization: `Bearer ${await userToken(db, userId)}` };
    const app = await appWith(buildBoundary(), 1_500);

    // The worker stays silent, so the Delete waits out its removal deadline and returns 503.
    answerRemovals = false;
    try {
      const deleting = app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      await vi.waitFor(async () => expect((await readAgent(db, agentId))?.teardownStartedAt).toBeInstanceOf(Date));

      const start = await app.inject({ method: 'POST', url: `/agents/${agentId}/start`, headers });
      const edit = await app.inject({ method: 'PATCH', url: `/agents/${agentId}`, headers, payload: { name: 'Renamed during delete' } });
      const update = await app.inject({ method: 'POST', url: `/agents/${agentId}/update`, headers });
      const secondDelete = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      for (const res of [start, edit, update, secondDelete]) {
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toBe('agent.teardown_in_progress');
      }
      // The refused second Delete leaves the first Delete's flag in place.
      expect((await readAgent(db, agentId))?.teardownStartedAt).toBeInstanceOf(Date);

      const first = await deleting;
      expect(first.statusCode).toBe(503);
      expect(first.json()).toMatchObject({ error: 'agent.delete.runtime_not_removed', warning: 'agent.delete.not_finished_warning' });
    } finally {
      answerRemovals = true;
    }

    // The 503 leaves the claim as failed, so Start and Edit stay refused until a Delete retry succeeds.
    expect((await readAgent(db, agentId))?.teardownFailedAt).toBeInstanceOf(Date);
    const editAfterFailure = await app.inject({ method: 'PATCH', url: `/agents/${agentId}`, headers, payload: { name: 'Renamed after failed delete' } });
    const startAfterFailure = await app.inject({ method: 'POST', url: `/agents/${agentId}/start`, headers });
    for (const res of [editAfterFailure, startAfterFailure]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('agent.teardown_in_progress');
    }

    // The retry takes the failed claim over and removes the agent.
    const retry = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
    expect(retry.statusCode).toBe(204);
    expect(await agentExists(db, agentId)).toBe(false);
  });

  it('keeps a failed Delete claim past the stale window, so Start and Edit stay refused', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId);
    const headers = { Authorization: `Bearer ${await userToken(db, userId)}` };
    const app = await appWith(buildBoundary(), 1_500);

    answerRemovals = false;
    try {
      const failed = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      expect(failed.statusCode).toBe(503);
    } finally {
      answerRemovals = true;
    }

    // Eleven minutes pass: every flag timestamp the real failure left is moved back. A fresh claim would expire by now, but a failed one must not.
    await db.update(agents).set({
      teardownStartedAt: sql`${agents.teardownStartedAt} - interval '11 minutes'`,
      teardownFailedAt: sql`${agents.teardownFailedAt} - interval '11 minutes'`,
    }).where(eq(agents.id, agentId));

    const edit = await app.inject({ method: 'PATCH', url: `/agents/${agentId}`, headers, payload: { name: 'Renamed after the stale window' } });
    expect(edit.statusCode).toBe(409);
    expect(edit.json().error).toBe('agent.teardown_in_progress');
    const start = await app.inject({ method: 'POST', url: `/agents/${agentId}/start`, headers });
    expect(start.statusCode).toBe(409);
    expect(start.json().error).toBe('agent.teardown_in_progress');
  });

  it('refuses a second Delete with 409 while a retry that took over a failed claim is running', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId);
    const headers = { Authorization: `Bearer ${await userToken(db, userId)}` };
    const app = await appWith(buildBoundary(), 1_500);

    answerRemovals = false;
    try {
      const failed = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      expect(failed.statusCode).toBe(503);

      const retrying = app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      // The retry clears the failed marker when it takes the claim over.
      await vi.waitFor(async () => expect((await readAgent(db, agentId))?.teardownFailedAt).toBeNull());
      const second = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toBe('agent.teardown_in_progress');

      expect((await retrying).statusCode).toBe(503);
    } finally {
      answerRemovals = true;
    }
  });

  it('treats a teardown flag older than 10 minutes as stale: Edit and Start proceed', async () => {
    const userId = await seedUser(db);
    // A Delete that died before clearing its flag. Long enough ago to be stale.
    const { agentId } = await seedAgent(db, userId, { withKey: false });
    await db.update(agents).set({ teardownStartedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agents.id, agentId));
    const headers = { Authorization: `Bearer ${await userToken(db, userId)}` };
    const app = await appWith(buildBoundary());

    const edit = await app.inject({ method: 'PATCH', url: `/agents/${agentId}`, headers, payload: { name: 'Renamed after a dead delete' } });
    expect(edit.statusCode).toBe(200);
    const start = await app.inject({ method: 'POST', url: `/agents/${agentId}/start`, headers });
    expect(start.json().error).not.toBe('agent.teardown_in_progress');
  });

  it('a new Delete claims a teardown flag older than 10 minutes and removes the agent', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId, { withKey: false });
    await db.update(agents).set({ teardownStartedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agents.id, agentId));
    const token = await userToken(db, userId);
    const app = await appWith(buildBoundary());

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(204);
    expect(await agentExists(db, agentId)).toBe(false);
  });

  it('an older teardown release does not clear a newer claim that took over its stale flag', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId, { withKey: false });
    const olderClaim = await beginTeardown(db, [agentId], userId);
    if (olderClaim.kind !== 'claimed') throw new Error('older claim not taken');

    // The older claim outlives the stale window, so a newer teardown takes it over.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      const newerClaim = await beginTeardown(db, [agentId], userId);
      if (newerClaim.kind !== 'claimed') throw new Error('newer claim not taken');

      await endTeardown(db, [agentId], olderClaim.claimedAt);
      expect((await readAgent(db, agentId))?.teardownStartedAt).toEqual(newerClaim.claimedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the claim failed when Shutdown refuses after reconciliation cleared the profile, and returns the warning', async () => {
    const userId = await seedUser(db);
    const { agentId } = await seedAgent(db, userId, { withKey: false });
    const headers = { Authorization: `Bearer ${await userToken(db, userId)}` };
    // The profile clear commits, then an update starts before Shutdown. Shutdown refuses it with 409.
    const saga = {
      readCurrentProfiles: vi.fn(async () => new Map()),
      executeStaged: vi.fn(async (input: {
        preparePlannerInput: () => unknown;
        commitLocal: (tx: never, markCommitted: () => Promise<void>) => Promise<unknown>;
      }) => {
        await input.preparePlannerInput();
        const result = await db.transaction((tx) => input.commitLocal(tx as never, async () => undefined));
        await db.insert(agentUpdates).values({ id: 'update-after-clear', agentId, state: 'transferring' });
        return result;
      }),
    } as unknown as TradingProfileReconciliationSaga;
    const app = await buildApp(db, redis, buildBoundary(), 5_000, saga);
    apps.push(app);

    const res = await app.inject({ method: 'DELETE', url: `/agents/${agentId}`, headers });

    expect(res.statusCode).toBe(409);
    expect(await agentExists(db, agentId)).toBe(true);
    // The profile is already cleared, so the claim stays failed and Start stays refused until a Delete retry.
    expect((await readAgent(db, agentId))?.teardownFailedAt).toBeInstanceOf(Date);
    const start = await app.inject({ method: 'POST', url: `/agents/${agentId}/start`, headers });
    expect(start.json().error).toBe('agent.teardown_in_progress');
  });

  it('a subtree delete with the boundary absent fails closed with 503 and changes nothing', async () => {
    const tree = await seedTree(db);
    const token = await userToken(db, tree.userId);
    const app = await appWith(undefined);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ step: 'boundary_unconfigured' });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(true);
    }
    // Nothing was torn down, so there is no failed delete to audit.
    expect(await deleteFailedEventsFor(db, tree.userId)).toHaveLength(0);
  });

  it('a subtree whose member changes after the teardown returns a typed 503 with the step and agent, removes nothing, and audits the failure', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    // The root is torn down last. A new member under a grandchild, landed after the last teardown, changes the subtree
    // before the root's reconciliation commits, so the re-check refuses. A deleted member that only changes status is
    // shut down instead, since Shutdown reads the fresh state.
    boundary.afterDelete = async (botId) => {
      if (botId === `bot-root-${tree.root.agentId}`) {
        await seedAgent(db, tree.userId, { parentAgentId: tree.grandB.agentId, depth: 3, withKey: false });
      }
    };
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: 'agent.delete.revalidation_failed',
      step: 'revalidate_subtree',
      agentId: tree.root.agentId,
    });
    for (const agent of [tree.root, tree.childA, tree.grandA, tree.greatA, tree.childB, tree.grandB]) {
      expect(await agentExists(db, agent.agentId)).toBe(true);
    }
    const events = await deleteFailedEventsFor(db, tree.userId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      targetId: tree.root.agentId,
      detail: { scope: 'subtree', step: 'revalidate_subtree', botCount: 6 },
    });
  });

  it('an agent-only delete whose subtree changes after the teardown returns a typed 503 and audits the failure', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    // The deleted agent's own bot is torn down first, so the change lands before the platform delete re-checks.
    boundary.afterDelete = async (botId) => {
      if (botId === `bot-root-${tree.root.agentId}`) {
        await db.update(agents).set({ status: 'active' }).where(eq(agents.id, tree.childA.agentId));
      }
    };
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=agent`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: 'agent.delete.revalidation_failed',
      step: 'revalidate_subtree',
      agentId: tree.root.agentId,
    });
    expect(await agentExists(db, tree.root.agentId)).toBe(true);
    const events = await deleteFailedEventsFor(db, tree.userId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ detail: { scope: 'agent', step: 'revalidate_subtree', botCount: 1 } });
  });

  it('agent-only delete across three levels lifts children to top level and reduces descendant depths', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=agent`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ scope: 'agent', agentCount: 1, botCount: 1 });
    expect(await agentExists(db, tree.root.agentId)).toBe(false);

    const childA = await readAgent(db, tree.childA.agentId);
    const grandA = await readAgent(db, tree.grandA.agentId);
    const greatA = await readAgent(db, tree.greatA.agentId);
    const childB = await readAgent(db, tree.childB.agentId);
    const grandB = await readAgent(db, tree.grandB.agentId);
    expect(childA).toMatchObject({ parentAgentId: null, depth: 0 });
    expect(grandA).toMatchObject({ parentAgentId: tree.childA.agentId, depth: 1 });
    expect(greatA).toMatchObject({ parentAgentId: tree.grandA.agentId, depth: 2 });
    expect(childB).toMatchObject({ parentAgentId: null, depth: 0 });
    expect(grandB).toMatchObject({ parentAgentId: tree.childB.agentId, depth: 1 });
  });

  it('agent-only delete keeps the children creator fields and their bots untouched', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const before = await readAgent(db, tree.childA.agentId);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=agent`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const after = await readAgent(db, tree.childA.agentId);
    expect(after).toMatchObject({ creatorType: before?.creatorType, creatorId: before?.creatorId });
    expect(after?.creatorId).toBe(tree.root.agentId);
    // Only the root's own bot is torn down.
    expect(boundary.deletedBotOwners).toEqual([tree.root.agentId]);
    expect(boundary.bots.some((bot) => bot.creatorId === tree.childA.agentId)).toBe(true);
    expect(boundary.bots.some((bot) => bot.creatorId === tree.grandB.agentId)).toBe(true);
  });

  it('an agent key gets 403 on delete and on the delete preview', async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const keyHolder = await seedAgent(db, tree.userId, { status: 'active' });
    const app = await appWith(boundary);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${keyHolder.rawKey}` },
    });
    const previewRes = await app.inject({
      method: 'GET',
      url: `/agents/${tree.root.agentId}/delete-preview`,
      headers: { Authorization: `Bearer ${keyHolder.rawKey}` },
    });

    expect(deleteRes.statusCode).toBe(403);
    expect(previewRes.statusCode).toBe(403);
    expect(await agentExists(db, tree.root.agentId)).toBe(true);
  });

  it("another user's agent gets 404 on delete and on the delete preview", async () => {
    const tree = await seedTree(db);
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const intruderId = await seedUser(db);
    const intruderToken = await userToken(db, intruderId);
    const app = await appWith(boundary);

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}`,
      headers: { Authorization: `Bearer ${intruderToken}` },
    });
    const previewRes = await app.inject({
      method: 'GET',
      url: `/agents/${tree.root.agentId}/delete-preview`,
      headers: { Authorization: `Bearer ${intruderToken}` },
    });

    expect(deleteRes.statusCode).toBe(404);
    expect(previewRes.statusCode).toBe(404);
    expect(await agentExists(db, tree.root.agentId)).toBe(true);
  });

  it('delete-preview returns the agent and bot counts for each scope and lists the running agents each scope shuts down or blocks', async () => {
    const tree = await seedTree(db);
    await db.update(agents).set({ status: 'running' }).where(eq(agents.id, tree.greatA.agentId));
    const boundary = buildBoundary();
    seedBotsForTree(boundary, tree);
    const token = await userToken(db, tree.userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'GET',
      url: `/agents/${tree.root.agentId}/delete-preview`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      availableScopes: ['subtree', 'agent'],
      defaultScope: 'subtree',
      agentCount: 6,
      botCount: 6,
      scopes: {
        subtree: {
          agentCount: 6,
          botCount: 6,
          shutdownAgents: [{ id: tree.greatA.agentId, status: 'running' }],
          blockingAgents: [],
        },
        agent: {
          agentCount: 1,
          botCount: 1,
          shutdownAgents: [],
          blockingAgents: [{ id: tree.greatA.agentId, status: 'running' }],
        },
      },
    });
  });

  it('a lone agent with no children deletes exactly as before, with an empty 204', async () => {
    const userId = await seedUser(db);
    const lone = await seedAgent(db, userId, { withKey: false });
    const boundary = buildBoundary();
    boundary.bots = [{ id: `bot-lone-${lone.agentId}`, status: 'stopped', creatorType: 'agent', creatorId: lone.agentId }];
    const token = await userToken(db, userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${lone.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await agentExists(db, lone.agentId)).toBe(false);
    expect(boundary.deletedBotOwners).toEqual([lone.agentId]);
  });

  it('refuses a Delete before any bot teardown or Shutdown when an update lands in the window before the claim', async () => {
    const userId = await seedUser(db);
    const root = await seedAgent(db, userId, { status: 'active' });
    const boundary = buildBoundary();
    boundary.bots = [{ id: 'bot-root', status: 'running', creatorType: 'agent', creatorId: root.agentId }];
    // Created after an update gate that ran before the claim would have looked. The gate after the claim must find it.
    claimHook.beforeClaim = () => db.insert(agentUpdates).values({ id: 'update-gap', agentId: root.agentId, state: 'transferring' });
    const token = await userToken(db, userId);
    const app = await appWith(boundary);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${root.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_in_progress', params: { updateId: 'update-gap' } });
    expect(boundary.deletedBotOwners).toEqual([]);
    expect(boundary.bots.map((bot) => bot.id)).toEqual(['bot-root']);
    expect((await readAgent(db, root.agentId))?.status).toBe('active');
  });

  it('refuses a connection change found before finalisation: the reconciliation is not finalised and the grant stays active', async () => {
    const userId = await seedUser(db);
    const agent = await seedAgent(db, userId);
    const granted = await seedConnection(db, userId);
    await seedGrant(db, agent.agentId, granted, userId);
    const added = await seedConnection(db, userId);
    const token = await userToken(db, userId);
    const markLocalCommitted = vi.fn();
    const saga = {
      readCurrentProfiles: vi.fn(async () => new Map()),
      // Prepares, then a grant lands before the commit runs. The commit must refuse it.
      executeStaged: vi.fn(async (input: {
        preparePlannerInput: () => unknown;
        commitLocal: (tx: never, markCommitted: () => Promise<void>) => Promise<unknown>;
      }) => {
        await input.preparePlannerInput();
        await seedGrant(db, agent.agentId, added, userId);
        return db.transaction((tx) => input.commitLocal(tx as never, async () => { markLocalCommitted(); }));
      }),
    } as unknown as TradingProfileReconciliationSaga;
    const app = await buildApp(db, redis, buildBoundary(), 5_000, saga);
    apps.push(app);

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${agent.agentId}`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'agent.delete.revalidation_failed', step: 'revalidate_connections' });
    expect(markLocalCommitted).not.toHaveBeenCalled();
    expect(await agentExists(db, agent.agentId)).toBe(true);
    const [grant] = await db.select({ status: agentConnections.status }).from(agentConnections)
      .where(and(eq(agentConnections.agentId, agent.agentId), eq(agentConnections.connectionId, granted)));
    expect(grant?.status).toBe('active');
  });

  it('refuses a grant whose commit runs after a Delete claims the agent, and writes no grant', async () => {
    const userId = await seedUser(db);
    const agent = await seedAgent(db, userId, { withKey: false });
    const connectionId = await seedConnection(db, userId);
    const saga = {
      readCurrentProfiles: vi.fn(async () => new Map()),
      executeStaged: vi.fn(async (input: {
        preparePlannerInput: () => unknown;
        commitLocal: (tx: never, markCommitted: () => Promise<void>) => Promise<unknown>;
      }) => {
        await input.preparePlannerInput();
        // A Delete claims the agent while this grant's staged profile write is in flight.
        const claim = await beginTeardown(db, [agent.agentId], userId);
        if (claim.kind !== 'claimed') throw new Error(`teardown claim not taken: ${claim.kind}`);
        try {
          return await db.transaction((tx) => input.commitLocal(tx as never, async () => undefined));
        } finally {
          await endTeardown(db, [agent.agentId], claim.claimedAt);
        }
      }),
    } as unknown as Parameters<typeof grantConnection>[4];

    const result = await grantConnection(db, agent.agentId, connectionId, userId, saga);

    expect(result).toMatchObject({ ok: false, error: { code: 'agent.teardown_in_progress' } });
    const grants = await db.select({ id: agentConnections.id }).from(agentConnections)
      .where(eq(agentConnections.agentId, agent.agentId));
    expect(grants).toEqual([]);
  });

  it('reports a missing agent from beginTeardown as not_found rather than as a teardown in progress', async () => {
    const userId = await seedUser(db);

    expect(await beginTeardown(db, [`missing-${crypto.randomUUID().slice(0, 8)}`], userId)).toEqual({ kind: 'not_found' });
  });

  it('rejects an unknown scope with 400', async () => {
    const tree = await seedTree(db);
    const token = await userToken(db, tree.userId);
    const app = await appWith(buildBoundary());

    const res = await app.inject({
      method: 'DELETE',
      url: `/agents/${tree.root.agentId}?scope=everything`,
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'validation_error' });
    expect(await agentExists(db, tree.root.agentId)).toBe(true);
  });
});
