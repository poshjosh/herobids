import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq, and, inArray } from 'drizzle-orm';
import Fastify from 'fastify';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  agents,
  agentConnections,
  agentRuntimeSessions,
  agentSkills,
  agentUpdates,
  bots,
  chatAddresses,
  decisions,
  skillEntitlements,
  skillRevisions,
  skills,
  connections,
  users,
  venueAccounts,
} from '@herobids/db';
import type { PlansConfig } from '@herobids/domain';
import { RUNTIME_POLICY_CEILINGS } from '@herobids/domain';
import type { ExternalBackendClient, ExternalBackendClientResult } from '@herobids/domain/external-backend';
import type { LlmCatalogDeps } from '../llm-model-catalog.js';
import type { Redis } from 'ioredis';

vi.mock('../agents/trading-profile-reconciliation-adapter.js', () => ({
  loadActiveTradingProfileConnections: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/agent-blueprint-sync-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agent-blueprint-sync-service.js')>();
  return {
    ...actual,
    hasUnappliedAgentChanges: vi.fn(actual.hasUnappliedAgentChanges),
    ensurePublishedBlueprintForAgent: vi.fn(actual.ensurePublishedBlueprintForAgent),
  };
});

import {
  loadActiveTradingProfileConnections,
} from '../agents/trading-profile-reconciliation-adapter.js';
import { ensurePublishedBlueprintForAgent, hasUnappliedAgentChanges } from '../services/agent-blueprint-sync-service.js';
import {
  planTradingProfileReconciliation,
  type TradingProfileConnection,
  type TypedTradingProfile,
} from '../agents/trading-profile-reconciliation.js';
import type { TradingProfilePlannerInput, TradingProfileReconciliationSaga } from '../agents/trading-profile-reconciliation-saga.js';
import { registerBackendRefFamilies } from './agent-config-helpers.js';
import { compareImageDigests, isUpdateAvailable } from './agents.js';
import { shutdownAgent, resumeAgent, validateAgentUpdatePin, markTeardownFailed, endTeardown } from '../services/agent-lifecycle-service.js';
import { ok, err } from '@herobids/domain';
import { seedTestPresetCatalog } from '../__tests__/helpers/preset-catalog.js';

// Pass-through by default: the real shutdown runs. Delete tests override it to control the outcome.
vi.mock('../services/agent-lifecycle-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agent-lifecycle-service.js')>();
  return {
    ...actual,
    shutdownAgent: vi.fn(actual.shutdownAgent),
    resumeAgent: vi.fn(actual.resumeAgent),
    markTeardownFailed: vi.fn(actual.markTeardownFailed),
    endTeardown: vi.fn(actual.endTeardown),
  };
});

// Strategy preset YAML files are resolved relative to HEROBIDS_CONFIG_DIR or cwd.
// In test, cwd is the package dir (apps/api), so we must point to the repo root.
const __dirname = dirname(fileURLToPath(import.meta.url));
process.env['HEROBIDS_CONFIG_DIR'] = resolve(__dirname, '../../../..');

// Phase 4 (D21): trading capability resolves from external skills.sh refs via the
// config-registered backend-ref family map. Register the trading refs so
// hasSkillCapabilityFamily(skillIds, 'trading') recognises them (mirrors API startup).
beforeEach(() => {
  registerBackendRefFamilies([{
    refs: [
      'traderton/skills/crypto-trading',
      'traderton/skills/crypto-bot-management',
      'traderton/skills/crypto-risk-monitoring',
    ],
    family: 'trading',
  }]);
  // The preset catalog is boundary-seeded in production (D2-a); seed it directly
  // so the synchronous getPreset/listPresets call sites resolve in tests.
  seedTestPresetCatalog();
});

const mockLlmCatalogDeps: LlmCatalogDeps = {
  db: {} as never,
  providersYaml: {
    providers: {
      openai: {
        catalogMode: 'static',
        models: {
          'gpt-4o': { inputUsdPerM: 2.5, outputUsdPerM: 10 },
          'gpt-4o-mini': { inputUsdPerM: 0.15, outputUsdPerM: 0.6 },
        },
      },
      anthropic: {
        catalogMode: 'static',
        models: {
          'claude-haiku-3-5': { inputUsdPerM: 0.8, outputUsdPerM: 4 },
          'claude-sonnet-4-5': { inputUsdPerM: 3, outputUsdPerM: 15 },
        },
      },
    },
  },
  context: {
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: undefined,
    catalogTimeoutMs: 3000,
    catalogCacheTtlMs: 86_400_000,
  },
};

const TEST_USER_ID = 'user-1';

afterEach(() => {
  vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([]);
});

function decorateWithAuth(app: ReturnType<typeof Fastify>, userId = TEST_USER_ID) {
  app.decorateRequest('userId', '');
  app.decorateRequest('userPlanId', '');
  app.addHook('onRequest', async (request) => {
    request.userId = userId;
    request.userPlanId = 'free';
  });
}

/**
 * Evaluates the eq / inArray / and conditions built by drizzle against an in-memory row.
 * Only used when buildDb is called with honourWhere, so tests that need a real filter
 * (ownership, status) fail if the route drops it.
 * Depends on drizzle internals (queryChunks, encoder, columnType, the ' = ' / ' in ' text chunks).
 * The sanity test below fails loudly if a drizzle upgrade changes that shape.
 */
function rowMatchesCondition(
  node: unknown,
  row: Record<string, unknown>,
  table: Record<string, unknown>,
): boolean {
  if (!node || typeof node !== 'object' || !Array.isArray((node as { queryChunks?: unknown }).queryChunks)) {
    return true;
  }
  const chunks = (node as { queryChunks: unknown[] }).queryChunks;
  const operator = chunks
    .filter((c): c is { value: string[] } => !!c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value))
    .map((c) => c.value.join(''))
    .find((t) => t === ' = ' || t === ' in ');
  const column = chunks.find((c) => c && typeof c === 'object' && 'columnType' in c);
  const key = column ? Object.keys(table).find((k) => table[k] === column) : undefined;
  const unwrap = (v: unknown): unknown => (v && typeof v === 'object' && 'encoder' in v ? (v as { value: unknown }).value : v);

  if (operator !== undefined && key !== undefined) {
    if (operator === ' = ') {
      const param = chunks.find((c) => c && typeof c === 'object' && 'encoder' in c);
      return row[key] === unwrap(param);
    }
    const list = chunks.find((c) => Array.isArray(c)) as unknown[];
    return list.map(unwrap).includes(row[key]);
  }
  // Any other group is a conjunction of its nested conditions (drizzle's and() wraps them in parentheses).
  return chunks
    .filter((c) => c && typeof c === 'object' && Array.isArray((c as { queryChunks?: unknown }).queryChunks))
    .every((c) => rowMatchesCondition(c, row, table));
}

/** What the database fills in for an agent_updates row the test does not set. */
const UPDATE_ROW_DEFAULTS = {
  failureReason: null,
  meta: null,
  createdAt: new Date('2026-12-03T10:00:00.000Z'),
  updatedAt: new Date('2026-12-03T10:00:30.000Z'),
  completedAt: null,
};

function buildDb(options: {
  /** Evaluate eq/inArray/and conditions in where() so the test fails if the route drops a filter. */
  honourWhere?: boolean;
  agentRows?: Array<Record<string, unknown>>;
  commitAgentRows?: Array<Record<string, unknown>>;
  activeLinkRows?: Array<Record<string, unknown>>;
  txAgentRows?: Array<Record<string, unknown>>;
  skillRows?: Array<Record<string, unknown>>;
  skillEntitlementRows?: Array<Record<string, unknown>>;
  skillRevisionRows?: Array<Record<string, unknown>>;
  agentSkillRows?: Array<Record<string, unknown>>;
  botRows?: Array<Record<string, unknown>>;
  sessionRows?: Array<Record<string, unknown>>;
  agentUpdateRows?: Array<Record<string, unknown>>;
  /** Whether a cancel write matches a pre-promotion row (the SQL state gate is not run by this fake). */
  cancelAccepted?: boolean;
  connectionRows?: Array<Record<string, unknown>>;
  agentConnectionRows?: Array<Record<string, unknown>>;
  /** @deprecated Use agentConnectionRows. Legacy alias kept for test compatibility. */
  capabilityGrantRows?: Array<Record<string, unknown>>;
  venueAccountRows?: Array<Record<string, unknown>>;
  userRows?: Array<Record<string, unknown>>;
  /** Rows returned for chat_addresses reads (`agentId`, `provider`, `address`, `status`). */
  chatAddressRows?: Array<Record<string, unknown>>;
} = {}) {
  const insertedValues: Array<Record<string, unknown>> = [];
  const updateSets: Array<Record<string, unknown>> = [];
  /** Tracks { table, values } for each db.update() call */
  const updateTableCalls: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const deletedTargets: unknown[] = [];

  const builtinSkillRows: Array<Record<string, unknown>> = [
    {
      id: 'email',
      authorId: null,
      publicationStatus: 'published',
      priceCents: 0,
      currentRevisionId: 'rev-email',
    },
    {
      id: 'traderton/skills/crypto-trading',
      authorId: null,
      publicationStatus: 'published',
      priceCents: 0,
      currentRevisionId: 'rev-crypto-trading',
    },
    {
      id: 'traderton/skills/crypto-bot-management',
      authorId: null,
      publicationStatus: 'published',
      priceCents: 0,
      currentRevisionId: 'rev-crypto-bot-management',
    },
  ];

  const agentRows = options.agentRows ?? [];
  const postMutationAgentRows = options.activeLinkRows ?? agentRows;
  const commitAgentRows = options.commitAgentRows ?? (agentRows.length === 0 ? postMutationAgentRows : agentRows);
  const decisionRows = options.txAgentRows ?? [];
  const skillRows = options.skillRows ?? builtinSkillRows;
  const skillEntitlementRows = options.skillEntitlementRows ?? [];
  const skillRevisionRows = options.skillRevisionRows ?? skillRows.map((row, index) => ({
    skillId: row['id'],
    revisionId: row['currentRevisionId'] ?? `rev-${String(row['id'])}`,
    version: typeof row['version'] === 'number' ? row['version'] : index + 1,
  }));
  const agentSkillRows = options.agentSkillRows ?? (
    Array.isArray(agentRows[0]?.['skillIds'])
      ? (agentRows[0]!['skillIds'] as unknown[]).map((skillId, orderIndex) => ({ skillId, orderIndex }))
      : []
  );
  const botRows = options.botRows ?? options.activeLinkRows ?? [];
  const sessionRows = options.sessionRows ?? [];
  const agentUpdateRows = options.agentUpdateRows ?? [];
  const connectionRows = options.connectionRows ?? [];
  const agentConnectionRows = options.agentConnectionRows ?? options.capabilityGrantRows ?? [];
  const venueAccountRows = options.venueAccountRows ?? [];
  const userRows = options.userRows ?? [];
  const chatAddressRows = options.chatAddressRows ?? [];

  let agentsSelectCount = 0;

  const rowsForTable = (table: unknown): Array<Record<string, unknown>> => {
    if (table === agents) {
      agentsSelectCount += 1;
      if (agentsSelectCount === 1) return agentRows;
      if (agentsSelectCount === 2) return commitAgentRows;
      return postMutationAgentRows;
    }
    if (table === bots) {
      return botRows;
    }
    if (table === decisions) {
      return decisionRows;
    }
    if (table === skills) {
      return skillRows;
    }
    if (table === skillEntitlements) {
      return skillEntitlementRows;
    }
    if (table === skillRevisions) {
      return skillRevisionRows;
    }
    if (table === agentSkills) {
      return agentSkillRows;
    }
    if (table === agentRuntimeSessions) {
      return sessionRows;
    }
    if (table === agentUpdates) {
      return agentUpdateRows;
    }
    if (table === connections) {
      return connectionRows;
    }
    if (table === agentConnections) {
      return agentConnectionRows;
    }
    if (table === venueAccounts) {
      return venueAccountRows;
    }
    if (table === users) {
      return userRows;
    }
    if (table === chatAddresses) {
      return chatAddressRows;
    }
    return [];
  };

  const makeSelectChain = (table: unknown, rows: Array<Record<string, unknown>>) => {
    const chain: Record<string, unknown> = {};
    let condition: unknown;
    const visibleRows = () => (
      options.honourWhere && condition !== undefined && table && typeof table === 'object'
        ? rows.filter((row) => rowMatchesCondition(condition, row, table as Record<string, unknown>))
        : rows
    );
    chain.where = vi.fn().mockImplementation((cond: unknown) => {
      condition = cond;
      return chain;
    });
    chain.orderBy = vi.fn().mockReturnValue(chain);
    chain.innerJoin = vi.fn().mockReturnValue(chain);
    chain.groupBy = vi.fn().mockReturnValue(chain);
    chain.having = vi.fn().mockReturnValue(chain);
    chain.limit = vi.fn().mockImplementation(() => Promise.resolve(visibleRows()));
    // Row-lock clause on the agent select (SELECT ... FOR UPDATE); the fake has no lock to take.
    chain.for = vi.fn().mockReturnValue(chain);
    (chain as { then: unknown }).then = (
      resolve: (v: unknown) => unknown,
      reject?: (v: unknown) => unknown,
    ) => Promise.resolve(visibleRows()).then(resolve, reject);
    return chain;
  };

  const db: any = {
    select: vi.fn().mockImplementation((fields?: Record<string, unknown>) => ({
      from: vi.fn().mockImplementation((table: unknown) => makeSelectChain(
        table,
        // The telegram ownership lookup selects only userId. The fake answers "no other owner"; listing reads keep the seeded rows.
        table === chatAddresses && fields && 'userId' in fields ? [] : rowsForTable(table),
      )),
    })),
    update: vi.fn().mockImplementation((table: unknown) => ({
      set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
        updateSets.push(values);
        updateTableCalls.push({ table, values });
        return {
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue(
              values['teardownStartedAt'] instanceof Date
                || values['status'] === 'starting' || values['state'] !== undefined
                || (values['meta'] !== undefined && options.cancelAccepted)
                ? [{ id: 'agent-1' }]
                : [],
            ),
          }),
        };
      }),
    })),
    insert: vi.fn().mockImplementation((table: unknown) => ({
      values: vi.fn().mockImplementation((values: Record<string, unknown>) => {
        insertedValues.push(values);
        return {
          onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue(table === agentUpdates ? [{ ...UPDATE_ROW_DEFAULTS, ...values }] : []),
          }),
        };
      }),
    })),
    transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => callback(db)),
    // Advisory lock taken at the start of every creation transaction (lockUserAgentCreation).
    execute: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockImplementation((target: unknown) => {
      deletedTargets.push(target);
      return {
        where: vi.fn().mockResolvedValue(undefined),
      };
    }),
  };

  return { db, insertedValues, updateSets, updateTableCalls, deletedTargets };
}

type StagedProfileMutation = {
  ownerId: string;
  actorId: string;
  localMutationId: string;
  preparePlannerInput: () => Promise<TradingProfilePlannerInput> | TradingProfilePlannerInput;
  commitLocal: (tx: any, markLocalCommitted: () => Promise<void>) => Promise<unknown>;
  assertBeforeApply?: () => Promise<void>;
};

function makeStagedProfileSaga(
  db: { transaction: (callback: (tx: any) => Promise<unknown>) => Promise<unknown> },
  options: {
    writeRemote?: (input: TradingProfilePlannerInput) => Promise<void> | void;
    compensate?: (input: TradingProfilePlannerInput, error: unknown) => Promise<void> | void;
    remoteProfiles?: ReadonlyMap<string, TypedTradingProfile>;
  } = {},
) {
  const inputs: StagedProfileMutation[] = [];
  const plannerInputs: TradingProfilePlannerInput[] = [];
  const readCurrentProfiles = vi.fn(async (
    _ownerId: string,
    actorId: string,
    profileConnections: TradingProfileConnection[],
  ): Promise<Map<string, TypedTradingProfile>> => {
    if (options.remoteProfiles) return new Map(options.remoteProfiles);

    return new Map(profileConnections.flatMap((connection) => (
      connection.venueAccountId === null
        ? []
        : [[connection.venueAccountId, {
          actorId,
          venueAccountId: connection.venueAccountId,
          capital: '1000',
          riskPosture: null,
          executionDefaults: { mode: 'paper' },
          scanMode: null,
          creatorStrategy: null,
        } satisfies TypedTradingProfile] as const]
    )));
  });
  const executeStaged = vi.fn(async (input: StagedProfileMutation) => {
    inputs.push(input);
    const plannerInput = await input.preparePlannerInput();
    plannerInputs.push(plannerInput);
    const plan = planTradingProfileReconciliation(plannerInput);
    if (plan.upserts.length > 0 || plan.clears.length > 0) {
      // Same order as the real saga: the guard runs before the Traderton write.
      await input.assertBeforeApply?.();
      await options.writeRemote?.(plannerInput);
    }
    try {
      return await db.transaction(async (tx) => input.commitLocal(tx, async () => undefined));
    } catch (error) {
      await options.compensate?.(plannerInput, error);
      throw error;
    }
  });
  return {
    saga: { executeStaged, readCurrentProfiles } as unknown as TradingProfileReconciliationSaga,
    executeStaged,
    readCurrentProfiles,
    inputs,
    plannerInputs,
  };
}

vi.mock('./agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agents.js')>();
  return {
    ...actual,
    agentRoutes: async (...args: Parameters<typeof actual.agentRoutes>) => {
      const stagedSaga = args[9] ?? makeStagedProfileSaga(args[1]).saga;
      // A worker that confirms every runtime removal, unless a test supplies its own Redis or timeout.
      const redis = args[5] ?? makeRemovalRedis('removed').redis;
      return actual.agentRoutes(
        args[0],
        args[1],
        args[2],
        args[3],
        args[4],
        redis,
        args[6],
        args[7],
        args[8],
        stagedSaga,
        args[10],
        args[11],
        args[12],
        args[13],
        args[14] ?? 5_000,
      );
    },
  };
});

/**
 * A Traderton read/write boundary stub for the re-pointed agent endpoints
 * (outcomes/decisions/decision-failures) + the agent-delete bot cascade. Each
 * tool answers from the supplied payloads; unknown tools succeed with an empty
 * payload. Mirrors dashboard.test.ts `makeReadClient`.
 */
function makeTradertonStub(payloads: {
  agentPositions?: unknown[];
  decisions?: unknown[];
  failures?: unknown[];
  ownerBots?: unknown[];
} = {}): { client: ExternalBackendClient; invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn().mockImplementation((input: { toolName: string }) => {
    let result: ExternalBackendClientResult;
    switch (input.toolName) {
      case 'get_agent_positions':
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: { positions: payloads.agentPositions ?? [] } };
        break;
      case 'get_agent_decisions':
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: { decisions: payloads.decisions ?? [] } };
        break;
      case 'get_agent_decision_failures':
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: { failures: payloads.failures ?? [] } };
        break;
      case 'list_owner_bots':
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: { bots: payloads.ownerBots ?? [] } };
        break;
      case 'stop_bot':
      case 'delete_bot':
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: {} };
        break;
      default:
        result = { kind: 'success', requestId: 'r', correlationId: 'c', payload: {} };
    }
    return Promise.resolve(result);
  });
  return { client: { invoke } as unknown as ExternalBackendClient, invoke };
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
          agents: {
            canViewOwnPrompts: true,
          },
          limits: {
            maxAgents: 5,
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

describe('agent routes C1 staged profile reconciliation', () => {
  it('invokes the staged saga when creating an agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'agent', prompt: 'test', modelPolicy: null, toolPolicy: null, skillIds: [] }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'POST', url: '/agents', payload: { name: 'agent', prompt: 'test' } });

    expect(response.statusCode).toBe(201);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    expect(stagedSaga.inputs[0]).toEqual(expect.objectContaining({ ownerId: TEST_USER_ID, actorId: expect.any(String) }));
  });

  it('skips the staged saga when patching a non-trading field, and still writes the agent row', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed-agent' } });

    expect(response.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'renamed-agent' }));
  });

  it('invokes the staged saga when patching a trading input', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { capital: '750.00' } });

    expect(response.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    expect(stagedSaga.inputs[0]).toEqual(expect.objectContaining({ ownerId: TEST_USER_ID, actorId: 'agent-1' }));
  });

  it('invokes the staged saga when deleting an agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(response.statusCode).toBe(204);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    expect(stagedSaga.inputs[0]).toEqual(expect.objectContaining({ ownerId: TEST_USER_ID, actorId: 'agent-1' }));
  });

  it('compensates when the create local mutation fails', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'agent', prompt: 'test', modelPolicy: null, toolPolicy: null, skillIds: [] }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });
    db.insert.mockImplementation(() => { throw new Error('local insert failed'); });
    const compensate = vi.fn();
    const stagedSaga = makeStagedProfileSaga(db, { compensate });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'POST', url: '/agents', payload: { name: 'agent', prompt: 'test' } });

    expect(response.statusCode).toBe(500);
    expect(compensate).toHaveBeenCalledTimes(1);
    expect(compensate.mock.calls[0]![1]).toEqual(expect.objectContaining({ message: 'local insert failed' }));
  });

  it('runs the remote profile writer before the local transaction starts', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'agent', prompt: 'test', modelPolicy: null, toolPolicy: null, skillIds: [] }],
      connectionRows: [{ id: 'connection-1', userId: TEST_USER_ID, status: 'active', resolvedVenueAccountId: 'venue-1' }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });
    const remoteWrite = vi.fn();
    const stagedSaga = makeStagedProfileSaga(db, { writeRemote: remoteWrite });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'POST', url: '/agents', payload: { name: 'agent', prompt: 'test', connectionIds: ['connection-1'] } });

    expect(response.statusCode).toBe(201);
    expect(remoteWrite).toHaveBeenCalledTimes(1);
    expect(remoteWrite.mock.invocationCallOrder[0]).toBeLessThan(db.transaction.mock.invocationCallOrder[0]!);
  });

  it('synthesizes a null profile on first grant when no remote profile template exists', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'connection-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      connectionRows: [
        { id: 'connection-1', userId: TEST_USER_ID, status: 'active', resolvedVenueAccountId: 'venue-1' },
        { id: 'connection-2', userId: TEST_USER_ID, status: 'active', resolvedVenueAccountId: 'venue-2' },
      ],
    });
    const stagedSaga = makeStagedProfileSaga(db, { remoteProfiles: new Map() });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { connectionIds: ['connection-1', 'connection-2'] } });

    expect(response.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).toHaveBeenCalledOnce();
  });
});

/**
 * Redis stub for the delete confirmation. `answer.value` is what the worker has written under each answer key (null = not
 * yet). `store` holds keys set explicitly, for example an answer an earlier attempt left behind.
 */
function makeRemovalRedis(initialAnswer: string | null = null) {
  const answer: { value: string | null } = { value: initialAnswer };
  const store = new Map<string, string>();
  const mget = vi.fn(async (...keys: string[]) => keys.map((key) => store.get(key) ?? answer.value));
  const publish = vi.fn(async () => 1);
  return { redis: { mget, publish } as unknown as Redis, answer, store, mget, publish };
}

describe('agent delete shuts a running agent down before the purge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shuts a running agent down before any platform row is purged', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockImplementationOnce(async () => {
      // The real shutdown flips the row to stopped. The purge re-reads it, so the fake must too.
      agentRow.status = 'stopped';
      return ok({ status: 'stopped' });
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    expect(shutdownAgent).toHaveBeenCalledWith(db, 'agent-1', TEST_USER_ID, client, undefined);
    expect(deletedTargets).toContain(agents);
    expect(db.delete.mock.invocationCallOrder[0]!).toBeGreaterThan(vi.mocked(shutdownAgent).mock.invocationCallOrder[0]!);
  });

  it('does not purge a row until the worker confirms the runtime is removed', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockImplementationOnce(async () => {
      agentRow.status = 'stopped';
      return ok({ status: 'stopped' });
    });
    const removal = makeRemovalRedis();
    // The first read finds nothing; the worker writes its answer before the second read.
    removal.mget.mockImplementationOnce(async () => {
      removal.answer.value = 'removed';
      return [null];
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, removal.redis, undefined, client, undefined, stagedSaga.saga, undefined, undefined, undefined, undefined, 5_000);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    expect(removal.publish).toHaveBeenCalledTimes(1);
    const [channel, payload] = removal.publish.mock.calls[0] as unknown as [string, string];
    expect(channel).toBe('agent:cleanup:agent-1');
    expect(JSON.parse(payload)).toEqual({ agentId: 'agent-1', requestId: expect.any(String) });
    expect(deletedTargets).toContain(agents);
    expect(db.delete.mock.invocationCallOrder[0]!).toBeGreaterThan(removal.mget.mock.invocationCallOrder[1]!);
  });

  it('returns 503 and keeps every row when the worker does not confirm removal in time', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets, updateSets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockImplementationOnce(async () => {
      agentRow.status = 'stopped';
      return ok({ status: 'stopped', wasRunning: true });
    });
    const removal = makeRemovalRedis();
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, removal.redis, undefined, client, undefined, stagedSaga.saga, undefined, undefined, undefined, undefined, 50);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: 'agent.delete.runtime_not_removed',
      shutdown: ['agent-1'],
      failed: [],
      unconfirmed: ['agent-1'],
      warning: 'agent.delete.not_finished_warning',
    });
    expect(deletedTargets).toEqual([]);
    // The claim is set for the attempt. The 503 keeps it as failed instead of releasing it, so Start and Edit stay refused until a retry.
    expect(updateSets).toContainEqual({ teardownStartedAt: expect.any(Date), teardownFailedAt: null });
    expect(updateSets).toContainEqual({ teardownFailedAt: expect.any(Date) });
    expect(updateSets).not.toContainEqual({ teardownStartedAt: null });
    // Reconciliation runs before Shutdown, so it has run. No row was purged.
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
  });

  it('lets a retry after the timeout re-signal the worker, wait, and then delete the rows', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockImplementationOnce(async () => {
      agentRow.status = 'stopped';
      return ok({ status: 'stopped', wasRunning: true });
    });
    const removal = makeRemovalRedis();
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, removal.redis, undefined, client, undefined, stagedSaga.saga, undefined, undefined, undefined, undefined, 50);

    const first = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });
    expect(first.statusCode).toBe(503);
    expect(deletedTargets).toEqual([]);

    removal.answer.value = 'removed';
    const retry = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(retry.statusCode).toBe(204);
    expect(removal.publish).toHaveBeenCalledTimes(2);
    const requestIds = removal.publish.mock.calls.map(([, payload]) => JSON.parse(payload as string).requestId);
    expect(new Set(requestIds).size).toBe(2);
    // The retry calls Shutdown again for the stopped agent, which changes nothing.
    expect(shutdownAgent).toHaveBeenCalledTimes(2);
    expect(await vi.mocked(shutdownAgent).mock.results[1]!.value).toEqual(ok({ status: 'stopped', wasRunning: false }));
    expect(deletedTargets).toContain(agents);
  });

  it('leaves a running agent running when bot teardown refuses', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const app = Fastify();
    decorateWithAuth(app);
    // No trading boundary client: bot teardown refuses before anything is shut down.
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(shutdownAgent).not.toHaveBeenCalled();
    expect(agentRow.status).toBe('running');
    expect(deletedTargets).toEqual([]);
  });

  it('refuses before any shutdown when trading profiles cannot be reconciled', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    stagedSaga.executeStaged.mockRejectedValueOnce(new Error('trading service unavailable'));
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(shutdownAgent).not.toHaveBeenCalled();
    expect(agentRow.status).toBe('running');
    expect(deletedTargets).toEqual([]);
  });

  it('refuses before any shutdown when a trading connection changed after it was read', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    type ProfileConnections = Awaited<ReturnType<typeof loadActiveTradingProfileConnections>>;
    vi.mocked(loadActiveTradingProfileConnections)
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ connectionId: 'connection-added' }] as unknown as ProfileConnections);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'agent.delete.revalidation_failed', step: 'revalidate_connections' });
    expect(shutdownAgent).not.toHaveBeenCalled();
    expect(agentRow.status).toBe('running');
    expect(deletedTargets).toEqual([]);
  });

  it('refuses with 503 and changes nothing when Redis is absent, since the removal cannot be confirmed', async () => {
    // The real route. The test wrapper above would otherwise supply a Redis that confirms every removal.
    const { agentRoutes } = await vi.importActual<typeof import('./agents.js')>('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client, invoke } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga, undefined, undefined, undefined, undefined, 5_000);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'agent.delete.runtime_not_removed', shutdown: [], unconfirmed: ['agent-1'] });
    expect(invoke).not.toHaveBeenCalled();
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(shutdownAgent).not.toHaveBeenCalled();
    expect(agentRow.status).toBe('running');
    expect(deletedTargets).toEqual([]);
  });

  it('ignores a runtime answer that was not written for this request', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null };
    const { db, deletedTargets } = buildDb({ agentRows: [agentRow] });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockImplementationOnce(async () => {
      agentRow.status = 'stopped';
      return ok({ status: 'stopped' });
    });
    const removal = makeRemovalRedis();
    // An unkeyed answer, as an earlier attempt or an older worker might leave it, must not confirm this request.
    removal.store.set('agent:runtime-removal:agent-1', 'removed');
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, removal.redis, undefined, client, undefined, stagedSaga.saga, undefined, undefined, undefined, undefined, 50);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'agent.delete.runtime_not_removed', unconfirmed: ['agent-1'] });
    expect(deletedTargets).toEqual([]);
  });

  it.each([
    ['agent.update_in_progress', 409, err({ code: 'agent.update_in_progress', message: 'busy', updateId: 'update-1' })],
    ['agent.not_found', 404, err({ code: 'agent.not_found', message: 'Agent not found' })],
    ['agent.internal_error', 500, err({ code: 'agent.internal_error', message: 'boom' })],
  ])('keeps every platform row and marks the claim failed when shutdown fails with %s', async (code, status, failure) => {
    const { agentRoutes } = await import('./agents.js');
    const { db, deletedTargets, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockResolvedValueOnce(failure as Awaited<ReturnType<typeof shutdownAgent>>);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ error: code, shutdown: [], warning: 'agent.delete.not_finished_warning' });
    expect(deletedTargets).toEqual([]);
    // Reconciliation has already cleared the agent's Traderton profile, so every refusal from here keeps the claim failed.
    expect(updateSets).toContainEqual({ teardownFailedAt: expect.any(Date) });
    expect(updateSets).not.toContainEqual({ teardownStartedAt: null });
    // Reconciliation runs before Shutdown, so it has run. No row was purged.
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
  });

  it('keeps the 5xx warning and logs the error when the failed mark cannot be written, after one retry', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockResolvedValueOnce(err({ code: 'agent.internal_error', message: 'boom' }) as Awaited<ReturnType<typeof shutdownAgent>>);
    vi.mocked(markTeardownFailed)
      .mockRejectedValueOnce(new Error('write failed'))
      .mockRejectedValueOnce(new Error('write failed again'));
    const logged: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => { logged.push(JSON.parse(line)); } } } });
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'agent.internal_error', warning: 'agent.delete.not_finished_warning' });
    expect(markTeardownFailed).toHaveBeenCalledTimes(2);
    expect(logged).toContainEqual(expect.objectContaining({
      level: 50,
      msg: 'agent delete: could not mark the teardown failed; the claim may expire',
      agentIds: ['agent-1'],
    }));
    expect(deletedTargets).toEqual([]);
  });

  it('retries a failed mark once and keeps the warning when the retry succeeds', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'running', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(shutdownAgent).mockResolvedValueOnce(err({ code: 'agent.internal_error', message: 'boom' }) as Awaited<ReturnType<typeof shutdownAgent>>);
    vi.mocked(markTeardownFailed).mockRejectedValueOnce(new Error('write failed'));
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ warning: 'agent.delete.not_finished_warning' });
    expect(markTeardownFailed).toHaveBeenCalledTimes(2);
  });

  it('still returns the success response and logs the error when releasing the claim fails', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    vi.mocked(endTeardown).mockRejectedValueOnce(new Error('write failed'));
    const logged: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => { logged.push(JSON.parse(line)); } } } });
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    expect(deletedTargets).toContain(agents);
    expect(logged).toContainEqual(expect.objectContaining({ level: 50, msg: 'agent delete: could not release the teardown claim' }));
  });

  it('calls shutdown for an agent already stopped, which changes nothing and is not listed as shut down', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    expect(shutdownAgent).toHaveBeenCalledTimes(1);
    expect(await vi.mocked(shutdownAgent).mock.results[0]!.value).toEqual(ok({ status: 'stopped', wasRunning: false }));
  });
});

describe('agent route plan enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 403 when agent limit is reached', async () => {
    const { agentRoutes } = await import('./agents.js');
    const plans = makePlansConfig();
    plans.plans['free']!.entitlements.limits.maxAgents = 1;
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'existing-agent-1' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, plans);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'blocked agent',
        prompt: 'test',
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('plan.limit_exceeded');
    expect(insertedValues).toHaveLength(0);
  });

  it('rejects reserved Telegram broadcast names on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'all',
        prompt: 'test',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string; details: Array<{ message: string }> }>().error).toBe('validation_error');
    expect(res.json<{ details: Array<{ message: string }> }>().details[0]?.message).toBe('Agent name is reserved for Telegram broadcast targeting');
  });

  it('blocks assigning free marketplace skills when marketplace access is disabled', async () => {
    const { agentRoutes } = await import('./agents.js');
    const plans = makePlansConfig();
    plans.plans['free']!.entitlements.skills.canViewMarketplaceSkills = false;
    const { db, insertedValues } = buildDb({
      agentRows: [],
      skillRows: [{
        id: 'market-skill-1',
        authorId: 'other-user',
        publicationStatus: 'published',
        priceCents: 0,
      }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, plans);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'agent',
        prompt: 'test',
        skillIds: ['market-skill-1'],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(res.json().message).toContain('not selectable');
    expect(insertedValues).toHaveLength(0);
  });

  it('blocks updating an agent with marketplace skills when marketplace access is disabled', async () => {
    const { agentRoutes } = await import('./agents.js');
    const plans = makePlansConfig();
    plans.plans['free']!.entitlements.skills.canViewMarketplaceSkills = false;

    const selectResponses: Array<Array<Record<string, unknown>>> = [
      [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        toolPolicy: null,
        modelPolicy: null,
        executionMode: null,
      }],
      [],
      [{
        id: 'market-skill-1',
        authorId: 'other-user',
        publicationStatus: 'published',
        priceCents: 0,
      }],
      [],
    ];

    const makeSelectChain = () => {
      const chain: Record<string, unknown> = {};
      chain.where = vi.fn().mockReturnValue(chain);
      chain.orderBy = vi.fn().mockReturnValue(chain);
      chain.limit = vi.fn().mockImplementation(() => Promise.resolve(selectResponses.shift() ?? []));
      (chain as { then: unknown }).then = (
        resolve: (v: unknown) => unknown,
        reject?: (v: unknown) => unknown,
      ) => Promise.resolve(selectResponses.shift() ?? []).then(resolve, reject);
      return chain;
    };

    const updateSet = vi.fn();
    const db: any = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockImplementation(() => makeSelectChain()),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
          updateSet(values);
          return { where: vi.fn().mockResolvedValue(undefined) };
        }),
      }),
      insert: vi.fn(),
      transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<unknown>) => callback(db)),
      delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    };

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, plans);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['market-skill-1'] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(updateSet).not.toHaveBeenCalled();
  });
});

describe('agent routes lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns agent-native decisions even when the agent has no bots', async () => {
    const { agentRoutes } = await import('./agents.js');
    // `get_agent_decisions` folds the agent's own bots + derives `status` over
    // the boundary; the route maps each row to its projected shape.
    const boundaryDecision = {
      id: 'dec-1',
      venueAccountId: null,
      instrumentId: 'BTC',
      intent: 'go_long',
      targetSize: '1',
      limitPrice: null,
      contextHash: null,
      actorType: 'agent',
      actorId: 'agent-1',
      metadata: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'executed',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'active', userId: TEST_USER_ID }],
      activeLinkRows: [],
    });
    const { client } = makeTradertonStub({ decisions: [boundaryDecision] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/decisions?limit=10' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([boundaryDecision]);
  });

  it('serializes boundary-provided ISO-string createdAt faithfully (post-migration parity)', async () => {
    const { agentRoutes } = await import('./agents.js');
    // Over the boundary `createdAt` arrives as an ISO STRING (not a Drizzle Date).
    // The route maps rows verbatim, so the string must pass through byte-identical
    // through JSON serialization — no Date coercion, no corruption, no drop.
    const createdAt = '2026-03-14T09:26:53.589Z';
    const boundaryRow = {
      id: 'dec-iso-1',
      venueAccountId: 'va-1',
      instrumentId: 'ETH',
      intent: 'go_short',
      targetSize: '2.5',
      limitPrice: '3100.75',
      contextHash: 'ctx-abc',
      actorType: 'agent',
      actorId: 'agent-1',
      metadata: { note: 'parity' },
      createdAt,
      status: 'pending',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'active', userId: TEST_USER_ID }],
      activeLinkRows: [],
    });
    const { client } = makeTradertonStub({ decisions: [boundaryRow] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/decisions?limit=10' });

    expect(res.statusCode).toBe(200);
    const body = res.json() as Array<Record<string, unknown>>;
    expect(body).toHaveLength(1);
    const [row] = body;
    // createdAt is carried through as the exact ISO string (no Date round-trip drift).
    expect(row!['createdAt']).toBe(createdAt);
    expect(typeof row!['createdAt']).toBe('string');
    // Every mapped field carries through faithfully in the projected shape.
    expect(row).toEqual({
      id: 'dec-iso-1',
      venueAccountId: 'va-1',
      instrumentId: 'ETH',
      intent: 'go_short',
      targetSize: '2.5',
      limitPrice: '3100.75',
      contextHash: 'ctx-abc',
      actorType: 'agent',
      actorId: 'agent-1',
      metadata: { note: 'parity' },
      createdAt,
      status: 'pending',
    });
    // The raw response payload re-parses cleanly (no serialization corruption).
    expect(JSON.parse(res.payload)).toEqual(body);
  });

  it('preserves nullable decision fields as null over the boundary', async () => {
    const { agentRoutes } = await import('./agents.js');
    // The route coalesces each optional field with `?? null`; a boundary row that
    // omits them must serialize the mapped nulls (not undefined / dropped keys).
    const createdAt = '2026-03-14T10:00:00.000Z';
    const sparseRow = { id: 'dec-sparse', createdAt };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'active', userId: TEST_USER_ID }],
      activeLinkRows: [],
    });
    const { client } = makeTradertonStub({ decisions: [sparseRow] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/decisions?limit=10' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{
      id: 'dec-sparse',
      venueAccountId: null,
      instrumentId: null,
      intent: null,
      targetSize: null,
      limitPrice: null,
      contextHash: null,
      actorType: null,
      actorId: null,
      metadata: null,
      createdAt,
      status: null,
    }]);
  });

  it('returns starting and persists a starting session when /start is called', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
      txAgentRows: [{ id: 'agent-1' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual(expect.objectContaining({ status: 'starting', sessionId: expect.any(String) }));
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'starting', pauseState: null }));
    expect(insertedValues).toContainEqual(expect.objectContaining({ agentId: 'agent-1', status: 'starting' }));
  });

  it('rejects a second /start when the agent is already starting', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'starting', userId: TEST_USER_ID }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('not_stopped');
  });

  it('refuses /start with 409 while a Shutdown or Delete holds the agent, and starts nothing', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, teardownStartedAt: new Date(), modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
      txAgentRows: [{ id: 'agent-1' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('agent.teardown_in_progress');
    expect(updateSets).not.toContainEqual(expect.objectContaining({ status: 'starting' }));
  });

  it('returns 404 when the user does not own the agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app, 'other-user');
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('rejects start when agent is running (not stopped)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'running', userId: TEST_USER_ID }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('not_stopped');
  });

  it('deletes child rows in correct order: agent is the last table deleted', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { agents } = await import('@herobids/db');
    const { db, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // agents must be the final delete (cascades handle dependency tables)
    const agentIndex = deletedTargets.indexOf(agents);
    expect(agentIndex).toBeGreaterThan(-1);
    expect(deletedTargets[deletedTargets.length - 1]).toBe(agents);
  });

  it('reconciles a deleted agent from its active binding to no binding with a restorable inverse', async () => {
    vi.clearAllMocks();
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'connection-1', venueAccountId: 'venue-1', active: true, ready: true, grantedAt: new Date('2026-01-01'), assignmentId: 'grant-1' },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, capital: null, risk: null, executionDefaults: null }],
    });
    const { client } = makeTradertonStub();
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client, undefined, stagedSaga.saga);

    const response = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(response.statusCode).toBe(204);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    const plan = planTradingProfileReconciliation(stagedSaga.plannerInputs[0]!);
    expect(plan.selectedBinding).toEqual({
      previous: { connectionId: 'connection-1', venueAccountId: 'venue-1' },
      next: null,
    });
    expect(plan.inverseActions).toEqual([
      { kind: 'select_binding', binding: { connectionId: 'connection-1', venueAccountId: 'venue-1' } },
      expect.objectContaining({ kind: 'upsert', snapshot: expect.objectContaining({ venueAccountId: 'venue-1' }) }),
    ]);
  });

  it('nulls billing_usage_events FK columns before deleting the agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { billingUsageEvents } = await import('@herobids/db');
    const { db, updateTableCalls } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    const billingUpdate = updateTableCalls.find((c) => c.table === billingUsageEvents);
    expect(billingUpdate).toBeDefined();
    expect(billingUpdate!.values).toEqual({ sessionId: null, agentId: null });
  });

  it('resolves orphaned connections via agent_connections join before deleting the agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const orphanedBinding = {
      id: 'binding-1',
      resolvedVenueAccountId: 'va-1', provider: 'hyperliquid', label: 'Test', status: 'active',
    };
    const { db, updateTableCalls } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [orphanedBinding],
      capabilityGrantRows: [{ id: 'grant-1', agentId: 'agent-1', connectionId: 'binding-1' }],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // Venue-account/credential teardown is boundary-owned now — the cascade must
    // NOT touch venue_accounts locally.
    const vaUpdate = updateTableCalls.find((c) => c.table === venueAccounts);
    expect(vaUpdate).toBeUndefined();
    // Verify connections was marked revoked (platform table — stays local).
    const connectionUpdate = updateTableCalls.find((c) => c.table === connections);
    expect(connectionUpdate).toBeDefined();
    expect(connectionUpdate!.values).toEqual({ status: 'revoked' });
  });

  it('skips binding cleanup when agent has no capability grants (no orphaned bindings)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateTableCalls, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [],
      capabilityGrantRows: [],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // No venue account or connection updates should have occurred
    const vaUpdates = updateTableCalls.filter((c) => c.table === venueAccounts);
    expect(vaUpdates).toHaveLength(0);
    const connectionUpdates = updateTableCalls.filter((c) => c.table === connections);
    expect(connectionUpdates).toHaveLength(0);
    // Bots are boundary-owned now — the cascade does NOT delete the local bots table.
    expect(deletedTargets).not.toContain(bots);
  });

  it('preserves binding when another agent still has a grant on the same binding', async () => {
    const { agentRoutes } = await import('./agents.js');
    const sharedBinding = {
      id: 'binding-shared',
      resolvedVenueAccountId: 'va-shared', provider: 'hyperliquid', label: 'Shared', status: 'active',
    };
    const { db, updateTableCalls } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [sharedBinding],
      capabilityGrantRows: [
        { id: 'grant-1', agentId: 'agent-1', connectionId: 'binding-shared' },
        { id: 'grant-2', agentId: 'agent-2', connectionId: 'binding-shared' },
      ],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // Binding is shared with another agent (2 grants in capabilityGrantRows),
    // so it must NOT be revoked. Venue accounts are never touched locally.
    const connectionUpdates = updateTableCalls.filter((c) => c.table === connections);
    expect(connectionUpdates).toHaveLength(0);
    const vaUpdates = updateTableCalls.filter((c) => c.table === venueAccounts);
    expect(vaUpdates).toHaveLength(0);
  });

  it('deletes only the agent-owned bots over the boundary, not user-created or system bots', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });
    // list_owner_bots returns all of the owner's bots (agent-native + others);
    // the cascade filters in-app to creatorType==='agent' && creatorId===agent.
    const { client, invoke } = makeTradertonStub({
      ownerBots: [
        { id: 'bot-agent', status: 'stopped', creatorType: 'agent', creatorId: 'agent-1' },
        { id: 'bot-user', status: 'stopped', creatorType: 'user', creatorId: TEST_USER_ID },
        { id: 'bot-system', status: 'stopped', creatorType: 'system', creatorId: null },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // Only the agent-owned bot is deleted over the boundary; the stopped bot is
    // deleted directly (no stop_bot needed).
    const deleteCalls = invoke.mock.calls.filter((c) => c[0].toolName === 'delete_bot');
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0][0].payload).toEqual({ botId: 'bot-agent' });
    // No stop_bot — the agent-owned bot is already stopped.
    const stopCalls = invoke.mock.calls.filter((c) => c[0].toolName === 'stop_bot');
    expect(stopCalls).toHaveLength(0);
  });

  it('stops a running agent-owned bot before deleting it', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });
    const { client, invoke } = makeTradertonStub({
      ownerBots: [
        { id: 'bot-running', status: 'running', creatorType: 'agent', creatorId: 'agent-1' },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    const calls = invoke.mock.calls.map((c) => c[0].toolName);
    // stop_bot must precede delete_bot for a running bot.
    expect(calls.indexOf('stop_bot')).toBeGreaterThan(-1);
    expect(calls.indexOf('delete_bot')).toBeGreaterThan(calls.indexOf('stop_bot'));
  });

  it('fails closed with 503 when the trading boundary is unavailable during delete', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    // No boundary client → cannot prove the agent's bots are gone → fail closed.
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(503);
    // The agent must NOT be deleted while its bots may still exist.
    expect(deletedTargets).not.toContain(agents);
  });

  it('handles orphaned venue account with null resolvedVenueAccountId gracefully', async () => {
    const { agentRoutes } = await import('./agents.js');
    const bindingNullVa = {
      id: 'binding-null-va',
      resolvedVenueAccountId: null, provider: 'hyperliquid', label: 'Null VA', status: 'active',
    };
    const { db, updateTableCalls } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [bindingNullVa],
      capabilityGrantRows: [
        { id: 'grant-1', agentId: 'agent-1', connectionId: 'binding-null-va' },
      ],
    });
    const { client } = makeTradertonStub();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);
    // Venue accounts are never touched locally (boundary-owned).
    const vaUpdates = updateTableCalls.filter((c) => c.table === venueAccounts);
    expect(vaUpdates).toHaveLength(0);
    // But binding should still be revoked
    const connectionUpdate = updateTableCalls.find((c) => c.table === connections);
    expect(connectionUpdate).toBeDefined();
    expect(connectionUpdate!.values).toEqual({ status: 'revoked' });
  });

  it('full cleanup chain: agent with trading capability → delete → credentialId nulled and binding revoked', async () => {
    // End-to-end simulation of plan test item 2:
    // Agent has a connection via capability_grant → delete agent →
    // credentialId is nulled (unblocking credential deletion) and binding is revoked.
    const { agentRoutes } = await import('./agents.js');
    const { db, updateTableCalls, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [
        { id: 'binding-1', resolvedVenueAccountId: 'va-1', provider: 'hyperliquid', label: 'Test', status: 'active' },
      ],
      capabilityGrantRows: [
        { id: 'grant-1', agentId: 'agent-1', connectionId: 'binding-1' },
      ],
    });
    const { client, invoke } = makeTradertonStub({
      ownerBots: [{ id: 'bot-agent', status: 'stopped', creatorType: 'agent', creatorId: 'agent-1' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, client);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(204);

    // Step 0: the agent-owned bot torn down over the boundary
    const deleteBotCalls = invoke.mock.calls.filter((c) => c[0].toolName === 'delete_bot');
    expect(deleteBotCalls).toHaveLength(1);

    // Venue-account/credential teardown is boundary-owned — no local venue_accounts write.
    const vaUpdate = updateTableCalls.find((c) => c.table === venueAccounts);
    expect(vaUpdate).toBeUndefined();

    // Connection revoked (platform table — stays local)
    const connectionUpdate = updateTableCalls.find((c) => c.table === connections);
    expect(connectionUpdate).toBeDefined();
    expect(connectionUpdate!.values).toEqual({ status: 'revoked' });

    // Agent deleted last
    expect(deletedTargets).toContain(agents);
  });

  it('two agents sharing one connection: deleting first agent preserves the shared binding', async () => {
    // Plan test item 3: Two agents both have grants on the same binding.
    // When agent-1 is deleted, the binding must stay active because agent-2
    // still has a grant on it. The count query returns 2 → not orphaned.
    const { agentRoutes } = await import('./agents.js');
    const sharedBinding = {
      id: 'binding-shared',
      resolvedVenueAccountId: 'va-shared', provider: 'hyperliquid', label: 'Shared', status: 'active',
    };
    const { db: db1, updateTableCalls: calls1 } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [sharedBinding],
      capabilityGrantRows: [
        { id: 'grant-1', agentId: 'agent-1', connectionId: 'binding-shared' },
        { id: 'grant-2', agentId: 'agent-2', connectionId: 'binding-shared' },
      ],
    });
    const { client: client1 } = makeTradertonStub();

    const app1 = Fastify();
    decorateWithAuth(app1);
    await agentRoutes(app1, db1, undefined, undefined, undefined, undefined, undefined, client1);

    const res1 = await app1.inject({ method: 'DELETE', url: '/agents/agent-1' });
    expect(res1.statusCode).toBe(204);

    // Binding must NOT be revoked — agent-2 still uses it.
    const bindingUpdates1 = calls1.filter((c) => c.table === connections);
    expect(bindingUpdates1).toHaveLength(0);
    // Venue accounts are never touched locally (boundary-owned).
    const vaUpdates1 = calls1.filter((c) => c.table === venueAccounts);
    expect(vaUpdates1).toHaveLength(0);
  });

  it('two agents sharing one connection: deleting last agent revokes the shared binding', async () => {
    // Plan test item 4: Agent-2 is the last agent using this binding.
    // The count query returns 1 → binding is orphaned and must be revoked.
    const { agentRoutes } = await import('./agents.js');
    const sharedBinding = {
      id: 'binding-shared',
      resolvedVenueAccountId: 'va-shared', provider: 'hyperliquid', label: 'Shared', status: 'active',
    };
    const { db: db2, updateTableCalls: calls2 } = buildDb({
      agentRows: [{ id: 'agent-2', status: 'stopped', userId: TEST_USER_ID }],
      connectionRows: [sharedBinding],
      capabilityGrantRows: [
        { id: 'grant-2', agentId: 'agent-2', connectionId: 'binding-shared' },
      ],
    });
    const { client: client2 } = makeTradertonStub();

    const app2 = Fastify();
    decorateWithAuth(app2);
    await agentRoutes(app2, db2, undefined, undefined, undefined, undefined, undefined, client2);

    const res2 = await app2.inject({ method: 'DELETE', url: '/agents/agent-2' });
    expect(res2.statusCode).toBe(204);

    // Binding is the sole remaining grant → must be revoked.
    const bindingUpdate2 = calls2.find((c) => c.table === connections);
    expect(bindingUpdate2).toBeDefined();
    expect(bindingUpdate2!.values).toEqual({ status: 'revoked' });

    // Venue accounts are never touched locally (boundary-owned).
    const vaUpdate2 = calls2.find((c) => c.table === venueAccounts);
    expect(vaUpdate2).toBeUndefined();
  });
});

describe('agent routes config update (PATCH /agents/:id)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['active'],
    ['starting'],
    ['unhealthy'],
  ])('rejects PATCH with 409 when agent status is %s', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status, userId: TEST_USER_ID, skillIds: [] }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { name: 'new name' },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('agent_not_editable');
  });

  it('refuses PATCH with 409 agent.update_in_progress while an update is active, and writes nothing', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentUpdateRows: [{ ...UPDATE_ROW_DEFAULTS, id: 'update-1', agentId: 'agent-1', state: 'requested' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'new name' } });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_in_progress', params: { updateId: 'update-1' } });
    expect(updateSets).not.toContainEqual(expect.objectContaining({ name: 'new name' }));
  });

  it('accepts PATCH when no update is active', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], name: 'new name', prompt: 'p' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'new name' } });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'new name' }));
  });

  it('skips the profile saga for a tick-interval-only PATCH on a stopped agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { tickIntervalMs: 60_000 } });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ tickIntervalMs: 60_000 }));
  });

  it('accepts a prompt-only PATCH on a paused agent without calling the saga', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'paused', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [{ id: 'agent-1', status: 'paused', userId: TEST_USER_ID, skillIds: [], name: 'agent', prompt: 'new' }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { prompt: 'new' } });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ prompt: 'new' }));
  });

  it('refuses a capital PATCH on a paused agent with 409 agent.trading_edit_while_paused and writes nothing', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'paused', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { capital: '750.00' } });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: 'agent.trading_edit_while_paused',
      message: 'Trading settings can be changed after the agent is stopped.',
    });
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(updateSets).toHaveLength(0);
  });

  it('refuses a trading edit when the agent is paused between the pre-check and the pre-write guard, before the Traderton write', async () => {
    const { agentRoutes } = await import('./agents.js');
    // A bound venue, so the capital edit plans a real profile write that the guard must stop.
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'connection-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    // The pre-check reads a stopped agent. The guard's locked read (second agents select) sees a Resume-then-pause race as paused.
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      commitAgentRows: [{ id: 'agent-1', status: 'paused', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const writeRemote = vi.fn();
    const stagedSaga = makeStagedProfileSaga(db, { writeRemote });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { capital: '750.00' } });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.trading_edit_while_paused' });
    expect(writeRemote).not.toHaveBeenCalled();
    expect(updateSets).not.toContainEqual(expect.objectContaining({ capital: expect.anything() }));
  });

  it('invokes the profile saga when a skillIds PATCH removes the trading family', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { skillIds: [] } });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
  });

  it('invokes the profile saga when a skillIds PATCH adds the trading family', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'], executionDefaults: { mode: 'paper' } },
    });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
  });

  it('does not read the Traderton profile on a non-trading PATCH, so a failing trading read cannot block it', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], name: 'renamed', prompt: 'p' }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    stagedSaga.readCurrentProfiles.mockRejectedValue(new Error('Traderton unavailable'));
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.readCurrentProfiles).not.toHaveBeenCalled();
    expect(stagedSaga.executeStaged).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'renamed' }));
  });

  it('checks a non-trading PATCH capital limit against the local snapshot, not the remote profile', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, unifiedConfig: { risk: { dailyMaxLossPct: 2 } } }],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    // The local snapshot has a daily loss limit but no capital, so the save is refused even though the remote profile is never read.
    expect(res.statusCode).toBe(400);
    expect(res.json().details).toEqual([expect.objectContaining({ path: ['dailyMaxLossPct'] })]);
    expect(stagedSaga.readCurrentProfiles).not.toHaveBeenCalled();
  });

  it('ignores a remote capital shortfall on a non-trading PATCH when the local snapshot passes', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'connection-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, unifiedConfig: { capital: '2500', risk: { dailyMaxLossPct: 2 } } }],
      activeLinkRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], name: 'renamed', prompt: 'p' }],
    });
    const stagedSaga = makeStagedProfileSaga(db, {
      remoteProfiles: new Map([['venue-1', {
        actorId: 'agent-1', venueAccountId: 'venue-1', capital: null, riskPosture: { dailyMaxLossPct: 2 },
        executionDefaults: { mode: 'paper' }, scanMode: null, creatorStrategy: null,
      }]]),
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    expect(res.statusCode).toBe(200);
    expect(stagedSaga.readCurrentProfiles).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'renamed' }));
  });

  it('does not refuse a non-trading PATCH on a bound agent whose stored snapshot has a daily loss limit but no capital', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'connection-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, unifiedConfig: { risk: { dailyMaxLossPct: 2 } } }],
      activeLinkRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], name: 'renamed', prompt: 'p' }],
    });
    const stagedSaga = makeStagedProfileSaga(db, {
      remoteProfiles: new Map([['venue-1', {
        actorId: 'agent-1', venueAccountId: 'venue-1', capital: '2500', riskPosture: { dailyMaxLossPct: 2 },
        executionDefaults: { mode: 'paper' }, scanMode: null, creatorStrategy: null,
      }]]),
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    // The stored snapshot is stale for a bound agent, so its missing capital must not refuse a save that cannot change capital or risk.
    expect(res.statusCode).toBe(200);
    expect(stagedSaga.readCurrentProfiles).not.toHaveBeenCalled();
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'renamed' }));
  });

  it('rejects reserved Telegram broadcast names on update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', name: 'Old Name', prompt: 'test' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { name: '*' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string; details: Array<{ message: string }> }>().error).toBe('validation_error');
    expect(res.json<{ details: Array<{ message: string }> }>().details[0]?.message).toBe('Agent name is reserved for Telegram broadcast targeting');
  });

  it.each([
    ['stopped'],
    ['crashed'],
    ['paused'],
  ])('allows PATCH and persists changes when agent status is %s', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = { id: 'agent-1', userId: TEST_USER_ID, status, skillIds: [], name: 'new name', prompt: 'p' };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status, userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { name: 'new name' },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ name: 'new name' }));
  });

  it('returns 404 when the agent does not exist or belongs to another user', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({ agentRows: [] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { name: 'new name' },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('allows non-admin users to create agents with shadow execution mode', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: ['traderton/skills/crypto-trading'],
      modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' },
      executionMode: 'shadow',
    };
    const { db } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
        { id: 'traderton/skills/crypto-bot-management', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-bot-management' },
      ],
      // Shadow execution requires a granted connection — see validateConnectionRequirement.
      connectionRows: [{ id: 'conn-1', userId: TEST_USER_ID, status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'shadow agent',
        prompt: 'test',
        skillIds: ['traderton/skills/crypto-trading'],
        executionDefaults: { mode: 'shadow' },
        connectionIds: ['conn-1'],
      },
    });

    // Non-admin users must be able to create agents with shadow execution mode.
    // The removed admin-only guard would have returned 403.
    expect(res.statusCode).not.toBe(403);
    expect(res.statusCode).toBe(201);
  });

  it('rejects creating an agent with shadow or live execution mode and no granted connection', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: ['traderton/skills/crypto-trading'], modelPolicy: null, executionDefaults: { mode: 'shadow' } }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'shadow agent',
        prompt: 'test',
        skillIds: ['traderton/skills/crypto-trading'],
        executionDefaults: { mode: 'shadow' },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['connectionIds'] })],
    });
  });

  it('allows non-admin users to update agents to shadow execution mode', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionMode: 'paper' }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionMode: 'shadow' }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
      // Shadow execution requires a granted connection — see validateConnectionRequirement.
      agentConnectionRows: [{ id: 'grant-1', agentId: 'agent-1', connectionId: 'conn-1', status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        name: 'shadow agent updated',
        prompt: 'test updated',
        executionMode: 'shadow',
      },
    });

    expect(res.statusCode).toBe(200);
  });

  it('rejects updating an agent to shadow execution mode with no granted connection', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionDefaults: { mode: 'paper' } }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        name: 'shadow agent updated',
        prompt: 'test updated',
        executionDefaults: { mode: 'shadow' },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['connectionIds'] })],
    });
  });

  it('allows explicitly clearing connectionIds from a paper-mode agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionMode: 'paper' }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionMode: 'paper' }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
      agentConnectionRows: [{ id: 'grant-1', agentId: 'agent-1', connectionId: 'conn-1', status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        connectionIds: [],
      },
    });

    expect(res.statusCode).toBe(200);
  });

  it('resolves test mode to shadow on PATCH when the agent has active connections', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionDefaults: { mode: 'paper' } }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionDefaults: { mode: 'shadow' } }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
      agentConnectionRows: [{ id: 'grant-1', agentId: 'agent-1', connectionId: 'conn-1', status: 'active' }],
    });
    const stagedSaga = makeStagedProfileSaga(db);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        executionDefaults: { mode: 'shadow' },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets.some((update) => 'executionDefaults' in update)).toBe(false);
    expect(stagedSaga.plannerInputs[0]!.proposed.profiles.get('venue-1')?.executionDefaults).toEqual({ mode: 'shadow' });
  });

  it('PATCH switching hybrid to intelligence sends explicit null scanMode', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const hybridUnifiedConfig = {
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
      technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, style: 'balanced', unifiedConfig: hybridUnifiedConfig }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
      agentConnectionRows: [{ id: 'grant-1', agentId: 'agent-1', connectionId: 'conn-1', status: 'active' }],
    });
    // The stored (prior) profile is scanner_gated; after the switch the proposed
    // profile must carry an explicit null scanMode so traderton clears the scan.
    const stagedSaga = makeStagedProfileSaga(db, {
      remoteProfiles: new Map([['venue-1', {
        actorId: 'agent-1', venueAccountId: 'venue-1', capital: '1000', riskPosture: null,
        executionDefaults: { mode: 'paper' }, scanMode: 'scanner_gated',
        creatorStrategy: { customTechnical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } } } as unknown as TypedTradingProfile['creatorStrategy'],
      }]]),
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { capabilityMode: 'intelligence' },
    });

    expect(res.statusCode).toBe(200);
    const proposed = stagedSaga.plannerInputs[0]!.proposed.profiles.get('venue-1')!;
    expect(proposed.scanMode).toBeNull();
    expect(proposed.creatorStrategy).toBeNull();
  });

  it('resolves test mode to paper on PATCH when the agent has no connections', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([]);
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionDefaults: { mode: 'paper' } }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionDefaults: { mode: 'paper' } }],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
    });
    const stagedSaga = makeStagedProfileSaga(db);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        executionDefaults: { mode: 'paper' },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets.some((update) => 'executionDefaults' in update)).toBe(false);
    expect(stagedSaga.readCurrentProfiles).toHaveBeenCalledWith(TEST_USER_ID, 'agent-1', []);
    expect(planTradingProfileReconciliation(stagedSaga.plannerInputs[0]!)).toMatchObject({ upserts: [], clears: [] });
  });

  it('returns the selected trading profile capital on GET so the edit form is prefilled', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null };
    const { db } = buildDb({ agentRows: [agentRow], activeLinkRows: [agentRow] });
    const stagedSaga = makeStagedProfileSaga(db, {
      remoteProfiles: new Map([['venue-1', {
        actorId: 'agent-1', venueAccountId: 'venue-1', capital: '3000', riskPosture: null,
        executionDefaults: { mode: 'paper' }, scanMode: null, creatorStrategy: null,
      } satisfies TypedTradingProfile]]),
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tradingProfileAvailable: true, capital: '3000', executionDefaults: { mode: 'paper' } });
  });

  describe('GET /agents/:id trading profile overlay', () => {
    async function getAgent(options: {
      unifiedConfig?: unknown;
      connections: Array<Record<string, unknown>>;
      saga?: ReturnType<typeof makeStagedProfileSaga>;
      readError?: Error;
    }) {
      vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue(options.connections as never);
      const { agentRoutes } = await import('./agents.js');
      const agentRow = { id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, unifiedConfig: options.unifiedConfig ?? null };
      const { db } = buildDb({ agentRows: [agentRow], activeLinkRows: [agentRow] });
      const stagedSaga = options.saga ?? makeStagedProfileSaga(db);
      if (options.readError) stagedSaga.readCurrentProfiles.mockRejectedValue(options.readError);
      const app = Fastify();
      decorateWithAuth(app);
      await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);
      const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });
      return { res, stagedSaga };
    }

    const boundConnections = [
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ];

    it('reads only the selected binding from the boundary', async () => {
      const { res, stagedSaga } = await getAgent({
        connections: [
          { connectionId: 'conn-0', venueAccountId: 'venue-0', active: true, ready: true, isDefault: false },
          { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
        ],
      });

      expect(res.statusCode).toBe(200);
      const requested = stagedSaga.readCurrentProfiles.mock.calls[0]![2];
      expect(requested).toHaveLength(1);
      expect(requested[0]).toMatchObject({ connectionId: requested[0]!.connectionId });
      expect(new Set(requested.map((connection) => connection.venueAccountId)).size).toBe(1);
    });

    it('returns the unifiedConfig snapshot for an unbound agent without calling the boundary', async () => {
      const { res, stagedSaga } = await getAgent({
        connections: [],
        unifiedConfig: { capital: '2500', execution: { mode: 'paper' } },
      });

      expect(res.json()).toMatchObject({ tradingProfileAvailable: true, capital: '2500', executionDefaults: { mode: 'paper' } });
      expect(stagedSaga.readCurrentProfiles).not.toHaveBeenCalled();
    });

    it('ignores a non-string snapshot capital and a non-object snapshot execution', async () => {
      const { res } = await getAgent({
        connections: [],
        unifiedConfig: { capital: 2500, execution: 'paper' },
      });

      expect(res.json()).toMatchObject({ tradingProfileAvailable: true, capital: null, executionDefaults: null });
    });

    it('returns no capital for an unbound agent with no snapshot', async () => {
      const { res } = await getAgent({ connections: [] });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tradingProfileAvailable: true, capital: null });
    });

    it('reports the profile unavailable, not the stale snapshot, when the boundary read fails', async () => {
      const { res } = await getAgent({
        connections: boundConnections,
        unifiedConfig: { capital: '999', execution: { mode: 'live' } },
        readError: new Error('traderton timeout'),
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tradingProfileAvailable).toBe(false);
      expect(body.capital).toBeUndefined();
      expect(body.executionDefaults).not.toEqual({ mode: 'live' });
    });

    it('reports the profile unavailable when the selected venue is missing from the read', async () => {
      const db0 = buildDb({}).db;
      const { res } = await getAgent({
        connections: boundConnections,
        saga: makeStagedProfileSaga(db0, { remoteProfiles: new Map() }),
      });

      expect(res.json().tradingProfileAvailable).toBe(false);
    });
  });

  it('rejects explicit execution mode for non-trading agents on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'agent',
        prompt: 'p',
        skillIds: ['email'],
        executionDefaults: { mode: 'paper' },
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['executionMode'] })],
    });
  });

  it('rejects creating a trading-capable agent without executionDefaults', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'no exec defaults',
        prompt: 'trade',
        skillIds: ['traderton/skills/crypto-trading'],
      },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: Array<{ message: string }> }>();
    expect(body.error).toBe('validation_error');
    expect(body.details[0]?.message).toContain('executionDefaults is required for trading-capable agents');
  });

  it('does not explicitly set executionMode when trading skills are removed on PATCH', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: ['email'], modelPolicy: null, executionMode: null,
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null, modelPolicy: null, executionMode: 'paper' }],
      activeLinkRows: [updatedAgent],
      agentSkillRows: [{ skillId: 'email', orderIndex: 0 }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['email'] },
    });

    expect(res.statusCode).toBe(200);
    // executionMode is NOT NULL in the schema — when no valid value exists
    // (skills removed, no execution mode provided), the field is left unchanged
    // rather than set to null (which would violate the DB constraint).
    const hasExecutionMode = updateSets.some((set: Record<string, unknown>) => 'executionMode' in set);
    expect(hasExecutionMode).toBe(false);
  });

  it('moves a name-only agent to the trading tick when a trading skill is added', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null,
        executionMode: 'paper', style: 'balanced', tickIntervalMs: 86_400_000, runtimePolicyOverrides: null,
      }],
      activeLinkRows: [{
        id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null,
        modelPolicy: null, unifiedConfig: null, executionMode: 'paper', style: 'balanced', tickIntervalMs: 1_800_000,
        runtimePolicyOverrides: { maxHoldDurationMs: 5_400_000 },
      }],
      agentSkillRows: [],
    });

    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'] },
    });

    expect(res.statusCode).toBe(200);
    const update = updateSets.find((set: Record<string, unknown>) => 'tickIntervalMs' in set);
    // balanced trading tick is 30 min (1_800_000 ms); its 3× max-hold is 90 min.
    expect(update).toMatchObject({ tickIntervalMs: 1_800_000, runtimePolicyOverrides: { maxHoldDurationMs: 5_400_000 } });
  });

  it('keeps a stored max hold that still covers the derived trading tick', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null,
        executionMode: 'paper', style: 'balanced', tickIntervalMs: 86_400_000, runtimePolicyOverrides: { maxHoldDurationMs: 7_200_000 },
      }],
      activeLinkRows: [{
        id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: ['traderton/skills/crypto-trading'], toolPolicy: null,
        modelPolicy: null, unifiedConfig: null, executionMode: 'paper', style: 'balanced', tickIntervalMs: 1_800_000,
        runtimePolicyOverrides: { maxHoldDurationMs: 7_200_000 },
      }],
      agentSkillRows: [],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'] },
    });

    expect(res.statusCode).toBe(200);
    const update = updateSets.find((set: Record<string, unknown>) => 'tickIntervalMs' in set);
    // balanced trading tick is 30 min (1_800_000 ms); the stored 7_200_000 max hold still covers it.
    expect(update).toMatchObject({ tickIntervalMs: 1_800_000 });
    expect(update).not.toHaveProperty('runtimePolicyOverrides');
  });

  it('rejects an explicit 24 hour tick that the trading max hold cannot cover', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{
        id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null,
        executionMode: 'paper', style: 'balanced', tickIntervalMs: 86_400_000, runtimePolicyOverrides: null,
      }],
      activeLinkRows: [],
      agentSkillRows: [],
    });

    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'], tickIntervalMs: 86_400_000 },
    });

    expect(JSON.stringify(res.json())).toContain('maxHoldDurationMs (5400000ms) must be >= tickIntervalMs (86400000ms). Set maxHoldDurationMs to at least the tick interval, or reduce tickIntervalMs.');
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for an invalid payload', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [] }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      // name must be min(1) — empty string should fail validation
      payload: { name: '' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('persists provider, lightModel, and heavyModel fields on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' },
    };
    const { db, insertedValues } = buildDb({ agentRows: [createdAgent] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'new agent',
        prompt: 'trade carefully',
        provider: 'openai',
        lightModel: 'gpt-4o-mini',
        heavyModel: 'gpt-4o',
      },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues).toContainEqual(expect.objectContaining({
      modelPolicy: expect.objectContaining({ provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' }),
    }));
    expect(res.json()).toMatchObject({ provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' });
  });

  it('rejects create when model fields are provided without a provider', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'new agent',
        prompt: 'trade carefully',
        lightModel: 'gpt-4o-mini',
        heavyModel: 'gpt-4o',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['provider'] })],
    });
  });

  it('rejects create when the provider and models do not belong together', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, mockLlmCatalogDeps);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'new agent',
        prompt: 'trade carefully',
        provider: 'openai',
        lightModel: 'claude-haiku-3-5',
        heavyModel: 'gpt-4o',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('rejects create with 400 when no model policy is set and user has no AI settings configured', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [],
      // No userRows — user has no saved AI model settings
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'new agent',
        prompt: 'trade carefully',
        // No provider / lightModel / heavyModel
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({
        path: ['provider'],
        message: 'Provider is required — set it here or configure your AI settings in Settings',
      })],
    });
  });

  it('accepts create when the user has valid AI settings and no explicit model policy is set', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'new agent',
        prompt: 'trade carefully',
        // No explicit provider — user AI settings will satisfy the check
      },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues).toContainEqual(expect.objectContaining({ name: 'new agent' }));
  });

  it('allows PATCH and persists the new model fields when agent status is stopped', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'new name',
      prompt: 'p',
      modelPolicy: { provider: 'anthropic', lightModel: 'claude-haiku-3-5', heavyModel: 'claude-sonnet-4-5' },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        name: 'new name',
        provider: 'anthropic',
        lightModel: 'claude-haiku-3-5',
        heavyModel: 'claude-sonnet-4-5',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({
      modelPolicy: expect.objectContaining({ provider: 'anthropic', lightModel: 'claude-haiku-3-5', heavyModel: 'claude-sonnet-4-5' }),
    }));
    expect(res.json()).toMatchObject({ provider: 'anthropic', lightModel: 'claude-haiku-3-5', heavyModel: 'claude-sonnet-4-5' });
  });

  it('clears explicit model overrides when nullable fields are sent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' },
      }],
      activeLinkRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        provider: null,
        lightModel: null,
        heavyModel: null,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ modelPolicy: null }));
    expect(res.json()).toMatchObject({ provider: null, lightModel: null, heavyModel: null });
  });

  it('persists only the canonical model fields on update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        provider: 'openai',
        lightModel: 'gpt-4o-mini',
        heavyModel: 'gpt-4o',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({
      modelPolicy: expect.objectContaining({
        provider: 'openai',
        lightModel: 'gpt-4o-mini',
        heavyModel: 'gpt-4o',
      }),
    }));
    expect((updateSets[0] as { modelPolicy?: Record<string, unknown> }).modelPolicy).not.toHaveProperty('scoutModel');
  });

  it('rejects patch when model fields are provided without a provider', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        lightModel: 'gpt-4o-mini',
        heavyModel: 'gpt-4o',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['provider'] })],
    });
  });
});

// ---------------------------------------------------------------------------
// Style-based strategy preset writes (create + update)
// ---------------------------------------------------------------------------
describe('agent routes strategy preset resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves a strategyPreset on create and persists translated config into unifiedConfig', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'preset agent',
        prompt: 'trade momentum',
        style: 'careful',
        strategyPreset: 'momentum',
      },
    });

    expect(res.statusCode).toBe(201);
    const insertedAgent = insertedValues.find((v) => v['name'] === 'preset agent');
    expect(insertedAgent).toBeDefined();
    const unifiedConfig = insertedAgent!['unifiedConfig'] as Record<string, unknown>;
    expect(unifiedConfig).toBeDefined();
    expect(unifiedConfig['technical']).toBeDefined();
    expect(unifiedConfig['metadata']).toMatchObject({
      strategyPreset: 'momentum',
      strategyPresetStyle: 'economy', // careful → economy tier
      strategyPresetSource: 'agent-style',
    });
  });

  it('populates technical.filters from connection provider when creating a hybrid agent with strategyPreset', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      connectionRows: [
        { id: 'conn-1', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid' },
      ],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'hybrid-filter-agent',
        prompt: 'trade momentum',
        style: 'balanced',
        skillIds: ['traderton/skills/crypto-trading'],
        strategyPreset: 'momentum',
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
        connectionIds: ['conn-1'],
      },
    });

    expect(res.statusCode).toBe(201);
    const insertedAgent = insertedValues.find((v) => v['name'] === 'hybrid-filter-agent');
    expect(insertedAgent).toBeDefined();
    const unifiedConfig = insertedAgent!['unifiedConfig'] as Record<string, unknown>;
    const technical = unifiedConfig['technical'] as Record<string, unknown>;
    expect(technical).toBeDefined();
    expect(technical['filters']).toEqual({
      venue: 'hyperliquid',
      venueType: 'orderbook',
      quoteAssetSymbol: 'USDC',
    });
  });

  // Regression (bug 2026-09-04/004): connection enrichment on create must MERGE,
  // not replace — client-supplied filter fields (symbols, minVolume24hUsd) must
  // survive while venue/venueType come from the connection.
  it('merges connection venue/venueType into explicit filters on create without dropping symbols', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      connectionRows: [
        { id: 'conn-1', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid' },
      ],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'merge-filter-agent',
        prompt: 'trade momentum',
        style: 'balanced',
        skillIds: ['traderton/skills/crypto-trading'],
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
        connectionIds: ['conn-1'],
        technical: {
          // Schema requires venue/venueType. Client supplies them here, but the
          // connection is authoritative and overrides them below.
          filters: { venue: 'jupiter', venueType: 'swap', symbols: ['BTC', 'ETH'], minVolume24hUsd: 1_000_000 },
          regime: { benchmarkSymbol: 'BTC' },
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const insertedAgent = insertedValues.find((v) => v['name'] === 'merge-filter-agent');
    expect(insertedAgent).toBeDefined();
    const unifiedConfig = insertedAgent!['unifiedConfig'] as Record<string, unknown>;
    const technical = unifiedConfig['technical'] as Record<string, unknown>;
    const filters = technical['filters'] as Record<string, unknown>;
    // Connection is authoritative for venue/venueType.
    expect(filters['venue']).toBe('hyperliquid');
    expect(filters['venueType']).toBe('orderbook');
    // Client-owned fields survive the merge (the regression this locks in).
    expect(filters['symbols']).toEqual(['BTC', 'ETH']);
    expect(filters['minVolume24hUsd']).toBe(1_000_000);
  });

  it('does NOT populate technical.filters when creating agent without connections', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      connectionRows: [],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'no-conn-agent',
        prompt: 'trade momentum',
        style: 'balanced',
        skillIds: ['traderton/skills/crypto-trading'],
        strategyPreset: 'momentum',
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
      },
    });

    expect(res.statusCode).toBe(201);
    const insertedAgent = insertedValues.find((v) => v['name'] === 'no-conn-agent');
    expect(insertedAgent).toBeDefined();
    const unifiedConfig = insertedAgent!['unifiedConfig'] as Record<string, unknown>;
    const technical = unifiedConfig['technical'] as Record<string, unknown>;
    expect(technical).toBeDefined();
    // Filters should NOT be populated when no connections are provided
    // (the worker's Fix 2 guard handles this gracefully)
    expect(technical['filters']).toBeUndefined();
  });

  it('lets an explicit stopLossPct override the preset default on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'preset override',
        prompt: 'trade momentum',
        style: 'balanced',
        strategyPreset: 'momentum',
        risk: { stopLossPct: 7 },
      },
    });

    expect(res.statusCode).toBe(201);
    const insertedAgent = insertedValues.find((v) => v['name'] === 'preset override');
    expect(insertedAgent).not.toHaveProperty('risk');
  });

  it('clears preset-managed config (metadata + execution) on PATCH strategyPreset: null while keeping technical', async () => {
    const { agentRoutes } = await import('./agents.js');
    const existingUnifiedConfig = {
      technical: { signalBias: 'trend-following' },
      execution: { positionSizeMode: 'percent_equity', fixedPositionSize: '2' },
      metadata: { strategyPreset: 'momentum', strategyPresetStyle: 'standard', strategyPresetSource: 'agent-style' },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: null, unifiedConfig: existingUnifiedConfig, style: 'balanced' }],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], modelPolicy: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { strategyPreset: null },
    });

    expect(res.statusCode).toBe(200);
    const configUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(configUpdate).toBeDefined();
    const patched = configUpdate!['unifiedConfig'] as Record<string, unknown> | null;
    // technical is preserved; preset-managed metadata + execution are removed
    expect(patched).toMatchObject({ technical: { signalBias: 'trend-following' } });
    expect(patched).not.toHaveProperty('metadata');
    expect(patched).not.toHaveProperty('execution');
  });

  it('PATCH with strategyPreset and connectionIds populates technical.filters from connection provider', async () => {
    const { agentRoutes } = await import('./agents.js');
    const existingUnifiedConfig = {
      technical: { signalBias: 'trend-following', indicators: {}, candles: { interval: '15m', limit: 48 } },
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
        unifiedConfig: existingUnifiedConfig,
        style: 'balanced',
      }],
      activeLinkRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
      }],
      connectionRows: [
        { id: 'conn-hl', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid', resolvedVenueAccountId: null, venueAccountId: null },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        strategyPreset: 'momentum',
        connectionIds: ['conn-hl'],
      },
    });

    expect(res.statusCode).toBe(200);
    const configUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(configUpdate).toBeDefined();
    const patched = configUpdate!['unifiedConfig'] as Record<string, unknown> | null;
    expect(patched).toBeDefined();
    const technical = patched!['technical'] as Record<string, unknown>;
    expect(technical).toBeDefined();
    expect(technical['filters']).toEqual({
      venue: 'hyperliquid',
      venueType: 'orderbook',
      quoteAssetSymbol: 'USDC',
    });
  });

  it('PATCH populates technical.filters from existing connections when connectionIds are omitted', async () => {
    const { agentRoutes } = await import('./agents.js');
    const existingUnifiedConfig = {
      technical: { signalBias: 'trend-following', indicators: {}, candles: { interval: '15m', limit: 48 } },
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
      // filters intentionally absent — the bug this test guards against
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
        unifiedConfig: existingUnifiedConfig,
        style: 'balanced',
      }],
      activeLinkRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
      }],
      connectionRows: [
        { id: 'conn-existing', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid' },
      ],
      agentConnectionRows: [
        { agentId: 'agent-1', connectionId: 'conn-existing', status: 'active' },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      // connectionIds deliberately omitted — should use existing connections
      payload: {
        strategyPreset: 'momentum',
      },
    });

    expect(res.statusCode).toBe(200);
    const configUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(configUpdate).toBeDefined();
    const patched = configUpdate!['unifiedConfig'] as Record<string, unknown> | null;
    expect(patched).toBeDefined();
    const technical = patched!['technical'] as Record<string, unknown>;
    expect(technical).toBeDefined();
    expect(technical['filters']).toEqual({
      venue: 'hyperliquid',
      venueType: 'orderbook',
      quoteAssetSymbol: 'USDC',
    });
  });

  it('PATCH preserves preset technical when client sends technical:null (frontend default)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const existingUnifiedConfig = {
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
        unifiedConfig: existingUnifiedConfig,
        style: 'balanced',
      }],
      activeLinkRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
      }],
      connectionRows: [
        { id: 'conn-hl', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid' },
      ],
      agentConnectionRows: [
        { agentId: 'agent-1', connectionId: 'conn-hl', status: 'active' },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      // Reproduces the bug: frontend sends technical:null (no manual config)
      // alongside strategyPreset. The preset's technical must NOT be deleted.
      payload: {
        strategyPreset: 'momentum',
        technical: null,
      },
    });

    expect(res.statusCode).toBe(200);
    const configUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(configUpdate).toBeDefined();
    const patched = configUpdate!['unifiedConfig'] as Record<string, unknown> | null;
    expect(patched).toBeDefined();
    const technical = patched!['technical'] as Record<string, unknown>;
    expect(technical).toBeDefined();
    // The preset's technical was preserved (not deleted by the null)
    expect(technical['indicators']).toBeDefined();
    expect(technical['candles']).toBeDefined();
    expect(technical['signalBias']).toBe('trend-following');
    // Filters populated from existing connection
    expect(technical['filters']).toEqual({
      venue: 'hyperliquid',
      venueType: 'orderbook',
      quoteAssetSymbol: 'USDC',
    });
  });

  // Regression (bug 2026-09-04/004): connection enrichment on PATCH must MERGE,
  // not replace — an explicit technical.filters carrying symbols must survive
  // while venue/venueType come from the existing connection.
  it('merges connection venue/venueType into explicit filters on PATCH without dropping symbols', async () => {
    const { agentRoutes } = await import('./agents.js');
    const existingUnifiedConfig = {
      capabilityMode: 'hybrid',
      hybridMode: 'scanner_gated',
      technical: {
        filters: { venue: 'hyperliquid', venueType: 'orderbook' },
        regime: { benchmarkSymbol: 'BTC' },
        indicators: {},
        candles: { interval: '15m', limit: 100 },
        signalBias: 'trend-following',
        scanIntervalMs: 30000,
        scanBatchSize: 5,
        autonomousExit: false,
      },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
        unifiedConfig: existingUnifiedConfig,
        style: 'balanced',
      }],
      activeLinkRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        modelPolicy: null,
      }],
      connectionRows: [
        { id: 'conn-hl', userId: TEST_USER_ID, status: 'active', provider: 'hyperliquid' },
      ],
      agentConnectionRows: [
        { agentId: 'agent-1', connectionId: 'conn-hl', status: 'active' },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        technical: {
          // Schema requires venue/venueType. Client supplies them here, but the
          // existing connection is authoritative and overrides them below.
          filters: { venue: 'jupiter', venueType: 'swap', symbols: ['BTC', 'ETH'], minVolume24hUsd: 1_000_000 },
          regime: { benchmarkSymbol: 'BTC' },
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const configUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(configUpdate).toBeDefined();
    const patched = configUpdate!['unifiedConfig'] as Record<string, unknown>;
    const technical = patched['technical'] as Record<string, unknown>;
    const filters = technical['filters'] as Record<string, unknown>;
    // Connection is authoritative for venue/venueType.
    expect(filters['venue']).toBe('hyperliquid');
    expect(filters['venueType']).toBe('orderbook');
    // Client-owned fields survive the merge (the regression this locks in).
    expect(filters['symbols']).toEqual(['BTC', 'ETH']);
    expect(filters['minVolume24hUsd']).toBe(1_000_000);
  });

  it('exposes strategyPreset from unifiedConfig.metadata on GET', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{
        id: 'agent-1',
        userId: TEST_USER_ID,
        status: 'stopped',
        skillIds: [],
        unifiedConfig: {
          technical: { signalBias: 'trend-following' },
          metadata: { strategyPreset: 'swing', strategyPresetStyle: 'standard', strategyPresetSource: 'agent-style' },
        },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ strategyPreset: 'swing' });
  });

  it('rejects an unsupported strategyPreset value on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'bad preset',
        prompt: 'trade',
        strategyPreset: 'dca', // not a valid agent preset
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });
});

// ---------------------------------------------------------------------------
// POST /agents/:id/start — model selection validation
// ---------------------------------------------------------------------------
describe('POST /agents/:id/start — model selection validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects start with 422 when neither agent model policy nor user AI settings are configured', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      // No modelPolicy, no userRows → effective selection is incomplete
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('config.model_selection_incomplete');
  });

  it('accepts start when user AI settings supply the missing model selection', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(202);
    expect(insertedValues).toContainEqual(expect.objectContaining({ agentId: 'agent-1', status: 'starting' }));
  });

  it('accepts start when only the operator modelDefaults supply the model selection', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
      // No modelPolicy and no user AI settings: the same case create accepts via operator defaults.
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, {
      provider: 'ollama',
      lightModel: 'qwen3:8b',
      heavyModel: 'qwen3.6:35b-a3b-q4_K_M',
    });

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(202);
    expect(insertedValues).toContainEqual(expect.objectContaining({ agentId: 'agent-1', status: 'starting' }));
  });
});

describe('POST /agents/:id/start — started config snapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const stoppedAgent = {
    id: 'agent-1',
    status: 'stopped',
    userId: TEST_USER_ID,
    notificationPolicy: null,
    permissionLevel: 'standard',
  };
  const userRows = [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }];

  it('writes the sorted active connection ids into the start claim', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateTableCalls } = buildDb({
      agentRows: [stoppedAgent],
      agentConnectionRows: [{ connectionId: 'conn-b' }, { connectionId: 'conn-a' }],
      userRows,
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);
    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).toBe(202);
    const claim = updateTableCalls.find((c) => c.table === agents && c.values['status'] === 'starting');
    expect(claim?.values['startedConfigSnapshot']).toEqual({
      connectionIds: ['conn-a', 'conn-b'],
      notificationPolicy: null,
      permissionLevel: 'standard',
    });
  });

  it('clears the snapshot when a failed blueprint sync reverts the claim', async () => {
    const { agentRoutes } = await import('./agents.js');
    vi.mocked(ensurePublishedBlueprintForAgent).mockResolvedValueOnce(
      err({ code: 'blueprint.internal_error', message: 'sync failed' }),
    );
    const { db, updateTableCalls } = buildDb({
      agentRows: [stoppedAgent],
      agentConnectionRows: [{ connectionId: 'conn-a' }],
      userRows,
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);
    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/start' });

    expect(res.statusCode).not.toBe(202);
    const claim = updateTableCalls.find((c) => c.table === agents && c.values['status'] === 'starting');
    const revert = updateTableCalls.find((c) => c.table === agents && c.values['status'] === 'stopped');
    expect(claim?.values['startedConfigSnapshot']).not.toBeNull();
    expect(revert?.values).toHaveProperty('startedConfigSnapshot', null);
  });

  it('omits startedConfigSnapshot from GET /agents/:id and GET /agents', async () => {
    const { agentRoutes } = await import('./agents.js');
    const row = {
      ...stoppedAgent,
      prompt: 'p',
      name: 'one',
      skillIds: [],
      modelPolicy: null,
      pauseState: null,
      startedConfigSnapshot: { connectionIds: ['conn-a'], notificationPolicy: null, permissionLevel: 'standard' },
    };
    const { db } = buildDb({ agentRows: [row] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const single = await app.inject({ method: 'GET', url: '/agents/agent-1' });
    const list = await app.inject({ method: 'GET', url: '/agents' });

    expect(single.statusCode).toBe(200);
    expect(single.json()).not.toHaveProperty('startedConfigSnapshot');
    expect(list.statusCode).toBe(200);
    expect(list.json<Array<Record<string, unknown>>>()[0]).not.toHaveProperty('startedConfigSnapshot');
  });
});

// ---------------------------------------------------------------------------
// Bug 005 — GET /agents/:id must not return a stale activeSession for stopped
// or crashed agents, even when a lingering unhealthy runtime session exists.
// ---------------------------------------------------------------------------
describe('GET /agents/:id — activeSession suppression for terminal-state agents (bug 005)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Build a db mock suitable for GET /agents/:id.
   * The GET handler issues at most two SELECT queries:
   *   1. agents.where(...)                         — always
   *   2. agentRuntimeSessions.where(...).orderBy() — only for non-terminal agents
   *
   * To support the optional .orderBy() chain on the second query, the object
   * returned by .where() is made thenable (so `await query` works) AND carries
   * an .orderBy() method that returns the same resolved data.
   */
  function buildGetAgentDb(
    agentRow: Record<string, unknown> | null,
    sessionRow: Record<string, unknown> | null = null,
  ) {
    const agentRows = agentRow ? [agentRow] : [];
    const sessionRows = sessionRow ? [sessionRow] : [];
    const skillRows = Array.isArray(agentRow?.['skillIds'])
      ? (agentRow['skillIds'] as unknown[]).map((skillId, orderIndex) => ({ skillId, orderIndex }))
      : [];

    function makeQueryable(rows: Record<string, unknown>[]) {
      const resolved = Promise.resolve(rows);
      // A thenable that also exposes .orderBy() so drizzle-style chains work.
      return {
        then: (
          resolve: (v: Record<string, unknown>[]) => unknown,
          reject?: (e: unknown) => unknown,
        ) => resolved.then(resolve, reject ?? undefined),
        orderBy: vi.fn().mockReturnValue(resolved),
        for: vi.fn().mockReturnValue(resolved),
      };
    }

    const db: any = {
      select: vi.fn().mockImplementation(() => {
        return {
          from: vi.fn().mockImplementation((table: unknown) => {
            if (table === agents) {
              return { where: vi.fn().mockReturnValue(makeQueryable(agentRows)) };
            }
            if (table === agentRuntimeSessions) {
              return { where: vi.fn().mockReturnValue(makeQueryable(sessionRows)) };
            }
            if (table === agentSkills) {
              return { where: vi.fn().mockReturnValue(makeQueryable(skillRows)) };
            }
            return { where: vi.fn().mockReturnValue(makeQueryable([])) };
          }),
        };
      }),
    };

    return { db };
  }

  it.each([
    ['stopped'],
    ['crashed'],
  ])('returns activeSession: null for a %s agent even when a lingering unhealthy session exists', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const agent = { id: 'agent-1', status, userId: TEST_USER_ID, modelPolicy: null, skillIds: [] };
    const staleSession = { id: 'session-99', status: 'unhealthy', agentId: 'agent-1', startedAt: new Date().toISOString() };
    const { db } = buildGetAgentDb(agent, staleSession);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    // The stale session must not leak into the response — regression for bug 005.
    expect(res.json().activeSession).toBeNull();
    // Four SELECTs: agent lookup + skill assignment lookup + focus lookup + chat addresses lookup.
    expect(db.select).toHaveBeenCalledTimes(4);
  });

  it('returns the activeSession for an active agent that has an unhealthy session', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agent = {
      id: 'agent-1',
      status: 'active',
      userId: TEST_USER_ID,
      modelPolicy: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' },
      skillIds: [],
    };
    const session = { id: 'session-42', status: 'unhealthy', agentId: 'agent-1', startedAt: new Date().toISOString() };
    const { db } = buildGetAgentDb(agent, session);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json().activeSession).toMatchObject({ id: 'session-42', status: 'unhealthy' });
    expect(res.json()).toMatchObject({ provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' });
    // Five SELECTs: agent lookup + session lookup + skill assignment lookup + focus lookup + chat addresses lookup.
    expect(db.select).toHaveBeenCalledTimes(5);
  });

  it('exposes startupProgress for a starting session and never the placement or key fields', async () => {
    const { agentRoutes } = await import('./agents.js');
    const startedAt = new Date('2026-10-30T10:00:00.000Z');
    const agent = { id: 'agent-1', status: 'starting', userId: TEST_USER_ID, modelPolicy: null, skillIds: [] };
    const session = {
      id: 'session-7',
      status: 'starting',
      agentId: 'agent-1',
      startedAt,
      lastHeartbeatAt: null,
      stoppedAt: null,
      runtimeRegisteredAt: new Date(startedAt.getTime() + 1_000),
      firstPlacedAt: null,
      placementAllocationId: 'alloc-secret-123',
      apiKeyHash: 'hash-secret-456',
    };
    const { db } = buildGetAgentDb(agent, session);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      enabled: true,
      capacityWaitTimeoutMs: 600_000,
      placedStartTimeoutMs: 120_000,
    });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json().activeSession.startupProgress).toEqual({
      phase: 'waiting_for_capacity',
      deadline: new Date(startedAt.getTime() + 600_000).toISOString(),
      reason: 'queue_deadline',
    });
    for (const key of ['placementAllocationId', 'placement_allocation_id', 'firstPlacedAt', 'first_placed_at', 'runtimeRegisteredAt', 'runtime_registered_at', 'apiKeyHash', 'api_key_hash']) {
      expect(res.body).not.toContain(`"${key}"`);
    }
    expect(res.body).not.toContain('alloc-secret-123');
    expect(res.body).not.toContain('hash-secret-456');
  });

  it('GET /agents/:id/sessions exposes startupProgress and no placement or key fields', async () => {
    const { agentRoutes } = await import('./agents.js');
    const startedAt = new Date('2026-10-30T10:00:00.000Z');
    const queue: unknown[][] = [
      [{ id: 'agent-1', userId: TEST_USER_ID }],
      [{
        id: 'session-7',
        status: 'starting',
        agentId: 'agent-1',
        startedAt,
        lastHeartbeatAt: null,
        stoppedAt: null,
        runtimeRegisteredAt: new Date(startedAt.getTime() + 1_000),
        firstPlacedAt: null,
        placementAllocationId: 'alloc-secret-123',
        apiKeyHash: 'hash-secret-456',
      }],
    ];
    const db: any = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockImplementation(() => {
            const rows = queue.shift() ?? [];
            return Object.assign(Promise.resolve(rows), { orderBy: vi.fn().mockReturnValue(Promise.resolve(rows)) });
          }),
        })),
      })),
    };

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      enabled: true,
      capacityWaitTimeoutMs: 600_000,
      placedStartTimeoutMs: 120_000,
    });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/sessions' });

    expect(res.statusCode).toBe(200);
    expect(res.json()[0].startupProgress.phase).toBe('waiting_for_capacity');
    for (const key of ['placementAllocationId', 'placement_allocation_id', 'firstPlacedAt', 'first_placed_at', 'runtimeRegisteredAt', 'runtime_registered_at', 'apiKeyHash', 'api_key_hash']) {
      expect(res.body).not.toContain(`"${key}"`);
    }
    expect(res.body).not.toContain('alloc-secret-123');
    expect(res.body).not.toContain('hash-secret-456');
  });

  it('GET /agents/:id/sessions exposes startupFailureReason only as a bounded enum per run', async () => {
    const { agentRoutes } = await import('./agents.js');
    const startedAt = new Date('2026-10-30T10:00:00.000Z');
    const stoppedRun = (id: string, reason: unknown) => ({
      id,
      status: 'stopped',
      agentId: 'agent-1',
      startedAt,
      lastHeartbeatAt: null,
      stoppedAt: new Date(startedAt.getTime() + 60_000),
      runtimeRegisteredAt: null,
      firstPlacedAt: null,
      placementAllocationId: 'alloc-secret-123',
      apiKeyHash: 'hash-secret-456',
      startupFailureReason: reason,
    });
    const queue: unknown[][] = [
      [{ id: 'agent-1', userId: TEST_USER_ID }],
      [
        stoppedRun('run-1', 'start_timeout'),
        stoppedRun('run-2', 'queue_deadline'),
        stoppedRun('run-3', 'boot_deadline'),
        stoppedRun('run-4', 'observation_failure'),
        stoppedRun('run-5', 'raw-internal-token-xyz'),
        stoppedRun('run-6', null),
      ],
    ];
    const db: any = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockImplementation(() => {
            const rows = queue.shift() ?? [];
            return Object.assign(Promise.resolve(rows), { orderBy: vi.fn().mockReturnValue(Promise.resolve(rows)) });
          }),
        })),
      })),
    };

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      enabled: true,
      capacityWaitTimeoutMs: 600_000,
      placedStartTimeoutMs: 120_000,
    });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/sessions' });

    expect(res.statusCode).toBe(200);
    const reasons = res.json().map((run: { startupFailureReason: unknown }) => run.startupFailureReason);
    expect(reasons).toEqual(['start_timeout', 'queue_deadline', 'boot_deadline', 'observation_failure', null, null]);
    expect(res.body).not.toContain('raw-internal-token-xyz');
    expect(res.body).not.toContain('startup_failure_reason');
    expect(res.body).not.toContain('alloc-secret-123');
    expect(res.body).not.toContain('hash-secret-456');
  });

  it('returns 404 when the agent is not found', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildGetAgentDb(null);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------
// tickIntervalMs and capital round-trip tests (feature 003)
// ---------------------------------------------------------------------------
describe('agent routes — tickIntervalMs and capital fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists tickIntervalMs and capital on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      tickIntervalMs: 600_000,
      capital: '5000',
      risk: { maxOpenPositions: 4, maxPositionSizePct: 40, stopLossPct: 2.5, stopLossCooldownMs: 120000 },
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'agent with controls',
        prompt: 'trade carefully',
        tickIntervalMs: 600_000,
        capital: '5000.00',
        risk: { maxOpenPositions: 4, maxPositionSizePct: 40, stopLossPct: 2.5, stopLossCooldownMs: 120000 },
      },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues).toContainEqual(expect.objectContaining({ tickIntervalMs: 600_000 }));
    expect(insertedValues[0]).not.toHaveProperty('capital');
    expect(insertedValues[0]).not.toHaveProperty('risk');
    expect(res.json()).toEqual(expect.objectContaining({
      dailyLlmTokenBudget: null,
      capital: '5000',
      risk: expect.objectContaining({
        maxOpenPositions: 4,
        maxPositionSizePct: 40,
        stopLossPct: 2.5,
        stopLossCooldownMs: 120000,
      }),
    }));
  });

  it('returns the effective platform risk defaults', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/risk-defaults' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      costPerTickEstimates: { minimal: 0.12, standard: 0.21, premium: 0.31 },
      dailyLossLimitDefaultRatio: 0.05,
      maxOpenPositions: 10,
      maxPositionSizePct: 100,
      stopLossPct: 10,
      stopLossCooldownMs: 300000,
      dailyMaxLossPct: 20,
      maxDrawdownPct: 20,
      runtimePolicyCeilings: RUNTIME_POLICY_CEILINGS,
    });
  });

  it('rejects tickIntervalMs below 1000ms on create', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'agent',
        prompt: 'p',
        tickIntervalMs: 500,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('no longer rejects risk limits above operator defaults locally (boundary enforces)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      risk: { maxOpenPositions: 999 },
    };
    const { db } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'agent',
        prompt: 'p',
        risk: { maxOpenPositions: 999 },
      },
    });

    // Local ceiling enforcement is dropped (C2.1): traderton's
    // set_agent_trading_profile is the sole authority. With no trading
    // connections the profile plan is empty, so creation proceeds (the
    // over-ceiling risk value is no longer rejected locally).
    expect(res.statusCode).toBe(201);
  });

  it('persists tickIntervalMs on PATCH', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped',
      skillIds: [], modelPolicy: null, tickIntervalMs: 1_200_000, capital: null,
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: null, risk: null, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { tickIntervalMs: 1_200_000 },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ tickIntervalMs: 1_200_000 }));
  });

  it('normalizes capital on PATCH', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
      tickIntervalMs: null, capital: '750',
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: null, risk: null, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
    });
    const stagedSaga = makeStagedProfileSaga(db);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { capital: '750.00' },
    });

    expect(res.statusCode).toBe(200);
  expect(updateSets.some((update) => 'capital' in update)).toBe(false);
  expect(stagedSaga.plannerInputs[0]!.proposed.profiles.get('venue-1')?.capital).toBe('750');
    expect(res.json()).toEqual(expect.objectContaining({ capital: '750', dailyLlmTokenBudget: null }));
  });

  it('writes a WhatsApp chatAddresses entry to the agent scope on PATCH, trimmed, and removes telegramChatId from the row update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
    };
    const { db, updateSets, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: '750', risk: null, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
      chatAddressRows: [{ agentId: 'agent-1', provider: 'whatsapp', address: '+15550001', status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { chatAddresses: [{ provider: 'whatsapp', address: ' +15550001 ' }] },
    });

    expect(res.statusCode).toBe(200);
    expect(insertedValues).toContainEqual(expect.objectContaining({
      userId: TEST_USER_ID, agentId: 'agent-1', provider: 'whatsapp', address: '+15550001', status: 'active',
    }));
    expect(updateSets.every((update) => !('telegramChatId' in update) && !('chatAddresses' in update))).toBe(true);
    expect(res.json()).toEqual(expect.objectContaining({
      chatAddresses: [{ provider: 'whatsapp', address: '+15550001', scope: 'agent', status: 'active' }],
    }));
    expect(res.json()).not.toHaveProperty('telegramChatId');
  });

  it('ignores a Telegram entry on PATCH and returns no agent-scoped Telegram row', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: '750', risk: null, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
      chatAddressRows: [{ agentId: 'agent-1', provider: 'telegram', address: '123456', status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { chatAddresses: [{ provider: 'telegram', address: ' 654321 ' }] },
    });

    expect(res.statusCode).toBe(200);
    expect(insertedValues.filter((row) => row['provider'] === 'telegram')).toEqual([]);
    expect(res.json()).toEqual(expect.objectContaining({ chatAddresses: [] }));
  });

  it('clears the agent override by deleting its active row when the PATCH address is blank', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: '750', risk: { maxOpenPositions: 3, maxPositionSizePct: 55, stopLossPct: 4, stopLossCooldownMs: 180000 }, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { chatAddresses: [{ provider: 'whatsapp', address: '   ' }] },
    });

    expect(res.statusCode).toBe(200);
    expect(db.delete).toHaveBeenCalledWith(chatAddresses);
    expect(insertedValues.filter((row) => row['provider'] === 'whatsapp')).toEqual([]);
    expect(res.json()).toEqual(expect.objectContaining({ chatAddresses: [] }));
  });

  it('leaves the agent address alone on PATCH when chatAddresses is absent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: '750', risk: null, executionDefaults: null }],
      activeLinkRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    expect(res.statusCode).toBe(200);
    expect(db.delete).not.toHaveBeenCalledWith(chatAddresses);
  });

  it('rejects the removed telegramChatId field name and unknown providers on PATCH', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, capital: '750', risk: null, executionDefaults: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { chatAddresses: [{ provider: 'pigeon', address: '1' }] },
    });

    expect(res.statusCode).toBe(400);
  });

  it('writes a WhatsApp chatAddresses entry to the new agent scope on POST create, trimmed', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
      chatAddressRows: [{ agentId: 'agent-1', provider: 'whatsapp', address: '+15550001', status: 'active' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        chatAddresses: [{ provider: 'whatsapp', address: ' +15550001 ' }],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues).toContainEqual(expect.objectContaining({
      userId: TEST_USER_ID, provider: 'whatsapp', address: '+15550001', status: 'active',
    }));
    expect(insertedValues.every((row) => !('telegramChatId' in row))).toBe(true);
    expect(res.json()).toEqual(expect.objectContaining({
      chatAddresses: [{ provider: 'whatsapp', address: '+15550001', scope: 'agent', status: 'active' }],
    }));
  });

  it('ignores a Telegram entry on POST create and writes no agent-scoped Telegram row', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        chatAddresses: [{ provider: 'telegram', address: ' 123456 ' }],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues.filter((row) => row['provider'] === 'telegram')).toEqual([]);
    expect(res.json()).toEqual(expect.objectContaining({ chatAddresses: [] }));
  });

  it('writes no chat address row on POST create when chatAddresses is absent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents', payload: { name: 'test-agent', prompt: 'test' } });

    expect(res.statusCode).toBe(201);
    expect(insertedValues.filter((row) => row['provider'] === 'telegram')).toEqual([]);
    expect(res.json()).toEqual(expect.objectContaining({ chatAddresses: [] }));
  });

  it('lists chatAddresses for two agents from one chat_addresses query', async () => {
    const { agentRoutes } = await import('./agents.js');
    const base = { userId: TEST_USER_ID, status: 'stopped', prompt: 'p', modelPolicy: null, pauseState: null };
    const { db } = buildDb({
      agentRows: [
        { ...base, id: 'agent-1', name: 'one' },
        { ...base, id: 'agent-2', name: 'two' },
      ],
      chatAddressRows: [
        { agentId: null, provider: 'telegram', address: '5550001', status: 'active' },
        { agentId: 'agent-1', provider: 'whatsapp', address: '+15550002', status: 'active' },
        { agentId: 'agent-1', provider: 'telegram', address: '6600002', status: 'active' },
      ],
    });
    const chatSelects = vi.fn();
    const baseFrom = db.select().from as (table: unknown) => unknown;
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockImplementation((table: unknown) => {
        if (table === chatAddresses) chatSelects();
        return baseFrom(table);
      }),
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({ method: 'GET', url: '/agents' });

    expect(res.statusCode).toBe(200);
    const list = res.json<Array<{ id: string; chatAddresses: unknown[] }>>();
    expect(list.map((agent) => agent.chatAddresses)).toEqual([
      [{ provider: 'whatsapp', address: '+15550002', scope: 'agent', status: 'active' }],
      [],
    ]);
    expect(chatSelects).toHaveBeenCalledTimes(1);
  });

  it('persists explicit risk limit overrides on PATCH', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-1', venueAccountId: 'venue-1', active: true, ready: true, isDefault: true },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null,
      tickIntervalMs: null, capital: '750', dailyTokenBudget: 12_000,
      risk: { maxOpenPositions: 3, maxPositionSizePct: 55, stopLossPct: 4, stopLossCooldownMs: 180000 },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null }],
      activeLinkRows: [updatedAgent],
    });
    const stagedSaga = makeStagedProfileSaga(db);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { risk: { maxOpenPositions: 3, maxPositionSizePct: 55, stopLossPct: 4, stopLossCooldownMs: 180000 } },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets.some((update) => 'risk' in update)).toBe(false);
    expect(stagedSaga.plannerInputs[0]!.proposed.profiles.get('venue-1')?.riskPosture).toEqual(expect.objectContaining({
      maxOpenPositions: 3,
      maxPositionSizePct: 55,
      stopLossPct: 4,
      stopLossCooldownMs: 180000,
    }));
    expect(res.json()).toEqual(expect.objectContaining({
      risk: expect.objectContaining({
        maxOpenPositions: 3,
        maxPositionSizePct: 55,
        stopLossPct: 4,
        stopLossCooldownMs: 180000,
      }),
    }));
  });

  it('clears tickIntervalMs when null is sent on PATCH', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1', userId: TEST_USER_ID, status: 'stopped',
      skillIds: [], modelPolicy: null, tickIntervalMs: null, capital: null,
    };
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, tickIntervalMs: 900_000, capital: null, risk: null, executionDefaults: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { tickIntervalMs: null },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ tickIntervalMs: null }));
    // Cleared non-trading agent resolves back to the operator default.
    expect(res.json()).toMatchObject({ effectiveTickIntervalMs: 86_400_000, tickIntervalSource: 'non_trading_default' });
  });

  it('leaves the stored tickIntervalMs untouched when PATCH omits it', async () => {
    const { agentRoutes } = await import('./agents.js');
    const row = { id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, tickIntervalMs: 900_000, capital: null, risk: null, executionDefaults: null };
    const { db, updateSets } = buildDb({ agentRows: [row], activeLinkRows: [row] });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { name: 'renamed' } });

    expect(res.statusCode).toBe(200);
    expect(updateSets.some((set: Record<string, unknown>) => 'tickIntervalMs' in set)).toBe(false);
    expect(res.json()).toMatchObject({ effectiveTickIntervalMs: 900_000, tickIntervalSource: 'user' });
  });

  it('rejects adding a trading skill when a stored max hold override is below the style trading tick of an unset tick', async () => {
    const { agentRoutes } = await import('./agents.js');
    const row = {
      id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null,
      executionMode: 'paper', style: 'careful', tickIntervalMs: null,
      runtimePolicyOverrides: { skipUnchangedTicks: true, maxHoldDurationMs: 600_000 },
    };
    const { db, updateSets } = buildDb({
      agentRows: [row],
      activeLinkRows: [{ ...row, skillIds: ['traderton/skills/crypto-trading'] }],
      agentSkillRows: [],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'] },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('maxHoldDurationMs (600000ms) must be >= tickIntervalMs (5400000ms)');
    expect(updateSets.some((set: Record<string, unknown>) => 'tickIntervalMs' in set)).toBe(false);
  });

  it.each([0, -1000, 500])('rejects tickIntervalMs %i on PATCH', async (tickIntervalMs) => {
    const { agentRoutes } = await import('./agents.js');
    const row = { id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, tickIntervalMs: 900_000, capital: null, risk: null, executionDefaults: null };
    const { db } = buildDb({ agentRows: [row], activeLinkRows: [row] });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'PATCH', url: '/agents/agent-1', payload: { tickIntervalMs } });

    expect(res.statusCode).toBe(400);
  });

  it('validates a non-trading PATCH against the effective 24 h tick when none is stored', async () => {
    const { agentRoutes } = await import('./agents.js');
    const row = { id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null, tickIntervalMs: null, style: 'balanced', runtimePolicyOverrides: null, capital: null, risk: null, executionDefaults: null };
    const { db } = buildDb({ agentRows: [row], activeLinkRows: [row] });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { runtimePolicyOverrides: { skipUnchangedTicks: true, maxHoldDurationMs: 600_000 } },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('maxHoldDurationMs (600000ms) must be >= tickIntervalMs (86400000ms)');
  });

  it('keeps an unset tick unset when a trading skill is added', async () => {
    const { agentRoutes } = await import('./agents.js');
    const row = {
      id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null,
      executionMode: 'paper', style: 'balanced', tickIntervalMs: null, runtimePolicyOverrides: null,
    };
    const { db, updateSets } = buildDb({
      agentRows: [row],
      activeLinkRows: [{ ...row, skillIds: ['traderton/skills/crypto-trading'] }],
      agentSkillRows: [],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { skillIds: ['traderton/skills/crypto-trading'] },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets.some((set: Record<string, unknown>) => 'tickIntervalMs' in set)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Technical config persistence (Phase 1 / Phase 9)
// ---------------------------------------------------------------------------
describe('agent routes — technical config persistence', () => {
  const TECHNICAL_STUB = {
    filters: { venue: 'hyperliquid', venueType: 'orderbook' as const, quoteAssetSymbol: 'USDC' },
    indicators: {
      rsi: { enabled: true, period: 14, healthyMin: 40, healthyMax: 70, overbought: 80, weakBelow: 30 },
      macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
      volume: { enabled: true, strongRatio: 1.5, weakRatio: 0.5, recentBars: 4, avgBars: 20 },
      choch: { enabled: false, swingLookback: 5, minSwingPct: 0.01, confirmBars: 2, rejectOnBearish: false },
      supportResistance: { enabled: false, lookback: 50, breakoutThreshold: 0.005 },
      confidence: {
        rsiWeight: 0.15, macdCrossoverWeight: 0.2, macdIncreasingWeight: 0.1,
        volumeWeight: 0.15, breakoutWeight: 0.15, chochBullishWeight: 0.15,
        chochBearishPenalty: 0.1, priceActionWeight: 0.1,
        minConfidence: 0.45, minReasons: 2,
      },
    },
    candles: { interval: '15m' as const, limit: 100 },
    signalBias: 'trend-following' as const,
    scanIntervalMs: 60_000,
    scanBatchSize: 5,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('POST /agents with technical config stores it in unifiedConfig', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: { technical: TECHNICAL_STUB },
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'technical agent', technical: TECHNICAL_STUB },
    });

    expect(res.statusCode).toBe(201);
    expect(insertedValues).toContainEqual(
      expect.objectContaining({
        unifiedConfig: expect.objectContaining({
          technical: expect.objectContaining({
            filters: TECHNICAL_STUB.filters,
            signalBias: TECHNICAL_STUB.signalBias,
            scanIntervalMs: TECHNICAL_STUB.scanIntervalMs,
          }),
        }),
      }),
    );
    expect(res.json().technical).toEqual(TECHNICAL_STUB);
  });

  it('PATCH /agents/:id with technical: null removes technical from unifiedConfig', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      name: 'technical agent',
      prompt: '',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        toolPolicy: null,
        modelPolicy: null,
        unifiedConfig: { technical: TECHNICAL_STUB },
      }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { technical: null },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(expect.objectContaining({ unifiedConfig: null }));
    expect(res.json().technical).toBeNull();
  });

  it('GET /agents/:id includes technical from unifiedConfig in the response', async () => {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = {
      id: 'agent-1',
      status: 'stopped',
      userId: TEST_USER_ID,
      modelPolicy: null,
      skillIds: [],
      unifiedConfig: { technical: TECHNICAL_STUB },
    };
    const { db } = buildDb({ agentRows: [agentRow] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json().technical).toEqual(TECHNICAL_STUB);
  });

  it('PATCH /agents/:id with technical config merges it into unifiedConfig', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: { someOtherKey: 'value', technical: TECHNICAL_STUB },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        toolPolicy: null,
        modelPolicy: null,
        unifiedConfig: { someOtherKey: 'value' },
      }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { technical: TECHNICAL_STUB },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(
      expect.objectContaining({
        unifiedConfig: expect.objectContaining({
          someOtherKey: 'value',
          technical: expect.objectContaining({
            filters: TECHNICAL_STUB.filters,
            signalBias: TECHNICAL_STUB.signalBias,
            scanIntervalMs: TECHNICAL_STUB.scanIntervalMs,
          }),
        }),
      }),
    );
    expect(res.json().technical).toEqual(TECHNICAL_STUB);
  });

  it('PATCH /agents/:id preserves existing technical fields for a partial update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: { technical: { ...TECHNICAL_STUB, signalBias: 'mean-reverting' } },
    };
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        toolPolicy: null,
        modelPolicy: null,
        unifiedConfig: { technical: TECHNICAL_STUB },
      }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { technical: { signalBias: 'mean-reverting' } },
    });

    expect(res.statusCode).toBe(200);
    expect(updateSets).toContainEqual(
      expect.objectContaining({
        unifiedConfig: expect.objectContaining({
          technical: expect.objectContaining({
            filters: TECHNICAL_STUB.filters,
            signalBias: 'mean-reverting',
            scanIntervalMs: TECHNICAL_STUB.scanIntervalMs,
            scanBatchSize: TECHNICAL_STUB.scanBatchSize,
          }),
        }),
      }),
    );
  });

  it('PATCH /agents/:id rejects invalid fields in a partial technical update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        skillIds: [],
        toolPolicy: null,
        modelPolicy: null,
        unifiedConfig: { technical: TECHNICAL_STUB },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { technical: { signalBias: 'invalid' } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'validation_error',
      details: [expect.objectContaining({ path: ['technical', 'signalBias'] })],
    });
    expect(updateSets).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Prompt optionality — a blank prompt is allowed (employee prompt model:
// a no-job agent stays on duty and responds to user messages).
// ---------------------------------------------------------------------------
describe('agent routes — prompt optionality', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates an agent with an empty prompt and no technical config', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'no-job agent', prompt: '' },
    });

    expect(res.statusCode).toBe(201);
    const insert = insertedValues.find((v: Record<string, unknown>) => v.name === 'no-job agent');
    expect(insert?.prompt).toBe('');
  });

  it('rejects a create request that omits the name', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { prompt: 'unnamed agent' },
    });

    expect(res.statusCode).toBe(400);
    expect(insertedValues).toHaveLength(0);
  });

  it('creates an agent when neither prompt nor technical config is provided', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db } = buildDb({
      agentRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'bare agent' },
    });

    expect(res.statusCode).toBe(201);
  });

  it('still rejects capabilityMode=hybrid without technical config (unrelated invariant retained)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'hybrid-no-tech', capabilityMode: 'hybrid' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>();
    expect(body.error).toBe('validation_error');
    expect(body.details.some((d) => d.path.includes('capabilityMode'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// POST /agents/:id/stop
// ---------------------------------------------------------------------------
describe('POST /agents/:id/stop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['active'],
    ['starting'],
    ['paused'],
    ['unhealthy'],
    ['crashed'],
  ])('stops a %s agent and returns { status: "stopped" }', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status, userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running' }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/stop' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'stopped' });
    expect(updateSets).toContainEqual(expect.objectContaining({ status: 'stopped', pauseState: null }));
  });

  it('returns { status: "stopped" } when agent is already stopped (idempotent)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/stop' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'stopped' });
    // No update should be issued for an already-stopped agent
    expect(updateSets.filter((s) => s['status'] === 'stopped')).toHaveLength(0);
  });

  it('returns 404 when the agent is not found', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({ agentRows: [] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/stop' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('returns 404 when the user does not own the agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app, 'other-user');
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/stop' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('retires active runtime sessions when stopping', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'active', userId: TEST_USER_ID }],
      sessionRows: [
        { id: 'session-1', agentId: 'agent-1', status: 'running' },
        { id: 'session-2', agentId: 'agent-1', status: 'starting' },
        { id: 'session-3', agentId: 'agent-1', status: 'unhealthy' },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/stop' });

    expect(res.statusCode).toBe(200);
    // Agent status update and session retirements should be in updateSets
    const sessionUpdates = updateSets.filter((s) => s['status'] === 'stopped' && s['stoppedAt'] !== undefined);
    expect(sessionUpdates.length).toBeGreaterThanOrEqual(1);
  });
});

describe('GET /agents/:id/update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the current image of the active session', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      sessionRows: [{
        id: 'session-1',
        agentId: 'agent-1',
        status: 'running',
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-abc',
        imageDigest: 'sha256:' + 'a'.repeat(64),
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-abc',
      currentImageDigest: 'sha256:' + 'a'.repeat(64),
      latestImageRef: null,
      latestImageDigest: null,
      updateAvailable: null,
      updateAllowed: true,
      updateBlockedReason: null,
      update: null,
    });
  });

  it('reports updateAllowed false for an agent with no running session', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      currentImageRef: null,
      updateAllowed: false,
      updateBlockedReason: 'agent.update_not_running',
    });
  });

  it.each(['paused', 'stopped', 'starting'])('reports updateAllowed false for a %s agent even when a session is live', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);
    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' });
  });
  it('reports an update when the operator pin carries a different digest on the same backend', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{
        id: 'session-1',
        agentId: 'agent-1',
        status: 'running',
        imageRef: 'herobids-agent:old',
        imageDigest: 'sha256:' + 'a'.repeat(64),
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      runtimeBackend: 'docker',
      latestImageRef: 'herobids-agent:new@sha256:' + 'b'.repeat(64),
    });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      latestImageRef: 'herobids-agent:new@sha256:' + 'b'.repeat(64),
      latestImageDigest: 'sha256:' + 'b'.repeat(64),
      updateAvailable: true,
    });
  });

  it('compares the pinned ref with the current ref when the pin carries no digest', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:v1', imageDigest: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { runtimeBackend: 'docker', latestImageRef: 'herobids-agent:v2' });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.json()).toMatchObject({ latestImageRef: 'herobids-agent:v2', latestImageDigest: null, updateAvailable: true });
  });

  it.each([
    ['a different tag pin', 'ghcr.io/poshjosh/herobids-agent:sha-new', true],
    ['the same tag pin', 'ghcr.io/poshjosh/herobids-agent:sha-old', false],
  ])('on Nomad reports update availability by ref for %s, with no digest recorded', async (_name, latestImageRef, expected) => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{
        id: 'session-1',
        agentId: 'agent-1',
        status: 'running',
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-old',
        imageDigest: null,
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { runtimeBackend: 'nomad', latestImageRef });

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.json()).toMatchObject({ latestImageRef, latestImageDigest: null, updateAvailable: expected });
  });

  it('refuses to start an update for a stopped agent before any side effect', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({ agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped' }] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { runtimeBackend: 'docker', latestImageRef: 'herobids-agent:v2' });

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_not_running' });
  });

  it('reports unknown current image fields as null for sessions recorded before this change', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: null, imageDigest: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ currentImageRef: null, currentImageDigest: null, updateAvailable: null });
  });

  it('returns the in-flight update as `update`, so a reload mid-update can follow its progress', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
      agentUpdateRows: [{ ...INTERNAL_UPDATE_ROW, state: 'transferring', failureReason: null, completedAt: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.json().update).toEqual({ ...PUBLIC_UPDATE_BODY, state: 'transferring', failureReason: null, finishedAt: null });
  });

  it('returns the latest finished update when none is in flight, so a failure that ended while the page was closed is still shown', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
      agentUpdateRows: [INTERNAL_UPDATE_ROW],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.json().update).toEqual(PUBLIC_UPDATE_BODY);
  });

  it('returns update null for an agent that was never updated', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.json().update).toBeNull();
  });

  it('exposes the workspace size and limit only for a workspace-too-large failure', async () => {
    const { agentRoutes } = await import('./agents.js');
    const sizes = { workspaceBytes: 150 * 1024 * 1024, workspaceLimitBytes: 100 * 1024 * 1024 };
    const get = async (row: Record<string, unknown>) => {
      const { db } = buildDb({
        agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
        agentUpdateRows: [row],
      });
      const app = Fastify();
      decorateWithAuth(app);
      await agentRoutes(app, db);
      return (await app.inject({ method: 'GET', url: '/agents/agent-1/update' })).json().update;
    };

    const tooLarge = await get({ ...INTERNAL_UPDATE_ROW, failureReason: 'agent.update_workspace_too_large', meta: { ...INTERNAL_UPDATE_ROW.meta, ...sizes } });
    const busy = await get({ ...INTERNAL_UPDATE_ROW, failureReason: 'agent.update_agent_busy', meta: { ...INTERNAL_UPDATE_ROW.meta, ...sizes } });
    const tooLargeNoNumbers = await get({ ...INTERNAL_UPDATE_ROW, failureReason: 'agent.update_workspace_too_large' });
    const tooLargeBadNumbers = await get({
      ...INTERNAL_UPDATE_ROW,
      failureReason: 'agent.update_workspace_too_large',
      meta: { workspaceBytes: '150', workspaceLimitBytes: -1 },
    });

    expect(tooLarge).toMatchObject(sizes);
    expect(busy).not.toHaveProperty('workspaceBytes');
    expect(busy).not.toHaveProperty('workspaceLimitBytes');
    expect(tooLargeNoNumbers).not.toHaveProperty('workspaceBytes');
    expect(tooLargeBadNumbers).not.toHaveProperty('workspaceBytes');
    expect(tooLargeBadNumbers).not.toHaveProperty('workspaceLimitBytes');
  });

  it('returns 404 when the agent is not found', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({ agentRows: [] });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('returns 404 when the user does not own the agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      honourWhere: true,
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
    });

    const app = Fastify();
    decorateWithAuth(app, 'other-user');
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('reports null current image when the only session is standby (not the current runtime)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      honourWhere: true,
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID }],
      sessionRows: [{
        id: 'session-standby',
        agentId: 'agent-1',
        status: 'standby',
        imageRef: 'ghcr.io/poshjosh/herobids-agent:sha-new',
        imageDigest: 'sha256:' + 'b'.repeat(64),
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ currentImageRef: null, currentImageDigest: null });
  });
});

/** A row as stored, with every internal column filled. */
const INTERNAL_UPDATE_ROW = {
  id: 'update-1',
  agentId: 'agent-1',
  state: 'failed',
  sourceSessionId: 'sess-source',
  candidateSessionId: 'sess-candidate',
  promotedSessionId: 'sess-promoted',
  rollbackSessionId: 'sess-rollback',
  targetImageRef: 'registry.internal/herobids-agent:secret-tag',
  targetImageDigest: 'sha256:' + 'c'.repeat(64),
  failureReason: 'agent.update_agent_busy',
  transferredBytes: 123,
  promotedAt: null,
  rollbackUntil: null,
  meta: { requestedBy: 'user-1', runtimeBackend: 'nomad', claimedAt: '2026-12-03T10:00:01.000Z', sourceRetired: true },
  createdAt: new Date('2026-12-03T10:00:00.000Z'),
  updatedAt: new Date('2026-12-03T10:05:00.000Z'),
  completedAt: new Date('2026-12-03T10:05:00.000Z'),
};

/** The same row as the API returns it. */
const PUBLIC_UPDATE_BODY = {
  id: 'update-1',
  agentId: 'agent-1',
  state: 'failed',
  failureReason: 'agent.update_agent_busy',
  createdAt: '2026-12-03T10:00:00.000Z',
  updatedAt: '2026-12-03T10:05:00.000Z',
  finishedAt: '2026-12-03T10:05:00.000Z',
};

describe('agent update guards and update routes', () => {
  const activeUpdate = { ...UPDATE_ROW_DEFAULTS, id: 'update-1', agentId: 'agent-1', state: 'requested' };
  const updateTarget = { runtimeBackend: 'docker' as const, latestImageRef: 'herobids-agent:new' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['start', 'POST', '/agents/agent-1/start', { status: 'stopped' }],
    ['stop', 'POST', '/agents/agent-1/stop', { status: 'active' }],
    ['resume', 'POST', '/agents/agent-1/resume', { status: 'paused' }],
    ['pause', 'POST', '/agents/agent-1/pause', { status: 'active' }],
  ])('refuses to %s an agent while an update is active', async (_action, method, url, agent) => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, ...agent }],
      agentUpdateRows: [activeUpdate],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: method as 'POST' | 'DELETE', url });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_in_progress', params: { updateId: 'update-1' } });
    expect(updateSets).toEqual([]);
    expect(deletedTargets).toEqual([]);
  });

  it('answers 202 applying_edits with the update id when a paused agent starts its apply-edits update', async () => {
    const { agentRoutes } = await import('./agents.js');
    vi.mocked(resumeAgent).mockResolvedValueOnce({ ok: true, data: { kind: 'applying_edits', updateId: 'update-9' } });
    const { db } = buildDb({ agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'paused' }] });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/resume' });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'applying_edits', updateId: 'update-9' });
    expect(resumeAgent).toHaveBeenCalledWith(expect.anything(), 'agent-1', TEST_USER_ID, updateTarget, { skipPendingEdits: false });
  });

  it('refuses a Delete while an update is active only after claiming the teardown, and shuts nothing down', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets, deletedTargets } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped' }],
      agentUpdateRows: [activeUpdate],
    });
    const removal = makeRemovalRedis();
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, removal.redis, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 50);

    const res = await app.inject({ method: 'DELETE', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_in_progress', params: { updateId: 'update-1' } });
    // The gate runs inside the claim, so the flag is set and then released by the same attempt.
    expect(updateSets).toEqual([{ teardownStartedAt: expect.any(Date), teardownFailedAt: null }, { teardownStartedAt: null }]);
    expect(shutdownAgent).not.toHaveBeenCalled();
    expect(deletedTargets).toEqual([]);
  });

  it('allows cancelling an update before promotion', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      agentUpdateRows: [activeUpdate],
      cancelAccepted: true,
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update/update-1/cancel' });

    expect(res.statusCode).toBe(200);
    expect(res.json().update).toMatchObject({ id: 'update-1' });
  });

  it('refuses to cancel an update once it has been promoted', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      agentUpdateRows: [{ ...activeUpdate, state: 'promoting' }],
      cancelAccepted: false,
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update/update-1/cancel' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_not_cancellable' });
  });

  it('returns an update by ID for its agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      agentUpdateRows: [activeUpdate],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1/update/update-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json().update).toMatchObject({ id: 'update-1', agentId: 'agent-1', state: 'requested' });
  });

  it('creates an update with 201 when none is active', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(201);
    expect(res.json().update).toMatchObject({ agentId: 'agent-1', state: 'requested' });
    // The source session is recorded on the row, but is not part of what the API returns.
    expect(insertedValues[0]).toMatchObject({ sourceSessionId: 'session-1' });
    expect(res.json().update).not.toHaveProperty('sourceSessionId');
    expect(insertedValues).toHaveLength(1);
  });

  it('returns the active update with 200 and inserts nothing when one already exists', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
      agentUpdateRows: [activeUpdate],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json().update).toMatchObject({ id: 'update-1' });
    expect(insertedValues).toHaveLength(0);
  });

  it.each([
    ['POST start', 'POST', '/agents/agent-1/update'],
    ['GET by id', 'GET', '/agents/agent-1/update/update-1'],
    ['POST cancel', 'POST', '/agents/agent-1/update/update-1/cancel'],
  ])('%s returns the update DTO without meta, session ids or image refs', async (_name, method, url) => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'active' }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
      agentUpdateRows: [INTERNAL_UPDATE_ROW],
      cancelAccepted: true,
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);

    const res = await app.inject({ method: method as 'GET' | 'POST', url });

    expect(res.json()).toEqual({ update: PUBLIC_UPDATE_BODY });
    expect(res.body).not.toMatch(/sess-|secret|targetImage|herobids-agent|requestedBy|candidate/);
  });

  it.each(['paused', 'starting', 'crashed'])('refuses to start an update for a %s agent with agent.update_not_running and creates no update', async (status) => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status }],
      // A paused agent still has a current session, so the status alone must refuse it.
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);
    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_not_running' });
    expect(insertedValues).toHaveLength(0);
    expect(updateSets).toEqual([]);
  });
  it('returns the active update for a paused agent, because the update pauses the agent itself', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'paused' }],
      sessionRows: [{ id: 'session-1', agentId: 'agent-1', status: 'running', imageRef: 'herobids-agent:old', imageDigest: null }],
      agentUpdateRows: [{ ...activeUpdate, state: 'transferring' }],
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, updateTarget);
    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });
    expect(res.statusCode).toBe(200);
    expect(res.json().update).toMatchObject({ id: 'update-1', state: 'transferring' });
    expect(insertedValues).toHaveLength(0);
  });
  it('refuses a stopped Nomad agent with agent.update_not_running and creates no update', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', userId: TEST_USER_ID, status: 'stopped' }],
      // The real getCurrentSession query excludes stopped sessions, so a stopped agent yields no rows here.
      sessionRows: [],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      runtimeBackend: 'nomad',
      latestImageRef: 'herobids-agent:new',
    });

    const res = await app.inject({ method: 'POST', url: '/agents/agent-1/update' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent.update_not_running' });
    expect(updateSets).toHaveLength(0);
  });
});

describe('honourWhere condition evaluator', () => {
  it('matches a known row for eq and inArray, and rejects a different row', () => {
    const row = { id: 'agent-1', status: 'active' };

    expect(rowMatchesCondition(eq(agents.id, 'agent-1'), row, agents as any)).toBe(true);
    expect(rowMatchesCondition(eq(agents.id, 'agent-2'), row, agents as any)).toBe(false);
    expect(rowMatchesCondition(inArray(agents.status, ['active', 'paused']), row, agents as any)).toBe(true);
    expect(rowMatchesCondition(
      and(eq(agents.id, 'agent-1'), inArray(agents.status, ['stopped'])),
      row,
      agents as any,
    )).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// openPositionEscalationToJudgePolicy — create, update, and response tests
// ---------------------------------------------------------------------------
describe('openPositionEscalationToJudgePolicy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates agent with each allowed policy value', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-refetch', status: 'stopped', userId: TEST_USER_ID, modelPolicy: null, executionMode: null }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    // Test 'never'
    const resNever = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'test-never', prompt: 'test', openPositionEscalationToJudgePolicy: 'never' },
    });
    expect(resNever.statusCode).toBe(201);

    // Test 'uncovered_or_triggered'
    const resDefault = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'test-default', prompt: 'test', openPositionEscalationToJudgePolicy: 'uncovered_or_triggered' },
    });
    expect(resDefault.statusCode).toBe(201);

    // Test 'always'
    const resAlways = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'test-always', prompt: 'test', openPositionEscalationToJudgePolicy: 'always' },
    });
    expect(resAlways.statusCode).toBe(201);

    // Verify the values were persisted in the INSERT
    const neverInsert = insertedValues.find((v: any) => v.name === 'test-never');
    expect(neverInsert?.openPositionEscalationToJudgePolicy).toBe('never');

    const defaultInsert = insertedValues.find((v: any) => v.name === 'test-default');
    expect(defaultInsert?.openPositionEscalationToJudgePolicy).toBe('uncovered_or_triggered');

    const alwaysInsert = insertedValues.find((v: any) => v.name === 'test-always');
    expect(alwaysInsert?.openPositionEscalationToJudgePolicy).toBe('always');
  });

  it('stores null for a non-trading create without an explicit interval and reports the 24 h effective default', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-refetch', status: 'stopped', userId: TEST_USER_ID, modelPolicy: null, executionMode: null }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'non-trading-default', prompt: 'summarise my inbox' },
    });
    expect(res.statusCode).toBe(201);

    const insert = insertedValues.find((v: any) => v.name === 'non-trading-default');
    // The default is resolved at read/launch time, never written into the column.
    expect(insert?.tickIntervalMs).toBeNull();
    // 24 h = 86_400_000 ms (operator agentRuntime.nonTradingDefaults.tickIntervalMs).
    expect(res.json()).toMatchObject({ effectiveTickIntervalMs: 86_400_000, tickIntervalSource: 'non_trading_default' });
  });

  it('keeps an explicit interval on a non-trading create and reports source user', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-refetch', status: 'stopped', userId: TEST_USER_ID, modelPolicy: null, executionMode: null }],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'non-trading-explicit', prompt: 'poll a feed', tickIntervalMs: 300_000 },
    });
    expect(res.statusCode).toBe(201);

    const insert = insertedValues.find((v: any) => v.name === 'non-trading-explicit');
    expect(insert?.tickIntervalMs).toBe(300_000);
  });

  it('stores null for a trading create without an interval and reports it unset', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null, unifiedConfig: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      activeLinkRows: [createdAgent],
      agentSkillRows: [{ skillId: 'traderton/skills/crypto-trading', orderIndex: 0 }],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'trading-no-tick',
        prompt: 'trade BTC',
        technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        skillIds: ['traderton/skills/crypto-trading'],
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
      },
    });
    expect(res.statusCode).toBe(201);

    const insert = insertedValues.find((v: any) => v.name === 'trading-no-tick');
    expect(insert?.tickIntervalMs).toBeNull();
    expect(res.json()).toMatchObject({ effectiveTickIntervalMs: null, tickIntervalSource: 'unset' });
  });

  it('rejects a non-trading create whose max hold override is below the effective 24 h tick', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'non-trading-short-hold',
        prompt: 'summarise my inbox',
        runtimePolicyOverrides: { skipUnchangedTicks: true, maxHoldDurationMs: 600_000 },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('maxHoldDurationMs (600000ms) must be >= tickIntervalMs (86400000ms)');
  });

  it('does not apply the non-trading default to a trading create — keeps the explicit interval (D10)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = { id: 'agent-1', userId: TEST_USER_ID, status: 'stopped', skillIds: [], modelPolicy: null, unifiedConfig: null };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      activeLinkRows: [createdAgent],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'trading-explicit',
        prompt: 'trade BTC',
        technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        skillIds: ['traderton/skills/crypto-trading'],
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
        tickIntervalMs: 600_000,
      },
    });
    expect(res.statusCode).toBe(201);

    const insert = insertedValues.find((v: any) => v.name === 'trading-explicit');
    expect(insert?.tickIntervalMs).toBe(600_000);
  });

  it('rejects invalid policy values', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: { name: 'test-invalid-policy', prompt: 'test', openPositionEscalationToJudgePolicy: 'invalid_value' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
  });

  it('updates agent policy via PATCH', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        toolPolicy: null,
        modelPolicy: null,
        executionMode: null,
        openPositionEscalationToJudgePolicy: 'always',
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { openPositionEscalationToJudgePolicy: 'never' },
    });

    expect(res.statusCode).toBe(200);
    // Check the updated value was in the SET clause
    const agentUpdate = updateSets.find((s: any) => s.openPositionEscalationToJudgePolicy !== undefined);
    expect(agentUpdate?.openPositionEscalationToJudgePolicy).toBe('never');
  });

  it('includes the policy field in agent detail response', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        name: 'test-agent',
        prompt: 'test prompt',
        modelPolicy: null,
        executionMode: 'paper',
        pauseState: null,
        openPositionEscalationToJudgePolicy: 'always',
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({ method: 'GET', url: '/agents/agent-1' });

    expect(res.statusCode).toBe(200);
    expect(res.json().openPositionEscalationToJudgePolicy).toBe('always');
  });

  it('includes the policy field in agent list response', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        name: 'test-agent',
        prompt: 'test prompt',
        modelPolicy: null,
        executionMode: 'paper',
        pauseState: null,
        openPositionEscalationToJudgePolicy: 'never',
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({ method: 'GET', url: '/agents' });

    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toHaveLength(1);
    expect(list[0].openPositionEscalationToJudgePolicy).toBe('never');
  });
});

describe('agent connection assignment (POST /agents and PATCH /agents/:id)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([]);
  });

  // --- POST /agents ---

  it('creates agent with connections when valid connectionIds are provided', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'test-agent', prompt: 'test', modelPolicy: null, executionMode: 'paper', toolPolicy: null, skillIds: [] }],
      connectionRows: [
        { id: 'conn-a', userId: TEST_USER_ID, status: 'active' },
        { id: 'conn-b', userId: TEST_USER_ID, status: 'active' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });
    const stagedSaga = makeStagedProfileSaga(db);

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        connectionIds: ['conn-a', 'conn-b'],
      },
    });

    expect(res.statusCode).toBe(201);
    // Verify agent_connections row was inserted
    const acInserts = insertedValues.filter((v) => v['connectionId'] !== undefined);
    expect(acInserts).toHaveLength(2);
    expect(acInserts).toEqual(expect.arrayContaining([
      expect.objectContaining({ connectionId: 'conn-a', status: 'active', grantedBy: TEST_USER_ID }),
      expect.objectContaining({ connectionId: 'conn-b', status: 'active', grantedBy: TEST_USER_ID }),
    ]));
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    const input = stagedSaga.plannerInputs[0]!;
    const plan = planTradingProfileReconciliation(input);
    const expected = input.proposed.connections.find((connection) => connection.isDefault)!;
    expect(plan.selectedBinding.next).toEqual({
      connectionId: expected.connectionId,
      venueAccountId: expected.venueAccountId,
    });
    expect(acInserts.map((row) => row['connectionId']).sort()).toEqual(input.proposed.connections.map((connection) => connection.connectionId).sort());
  });

  it('returns 400 when a connectionId does not exist', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [],
      connectionRows: [],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        connectionIds: ['nonexistent'],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(res.json().details[0].message).toContain('does not exist');
  });

  it('returns 400 when a connectionId belongs to a different user', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [],
      connectionRows: [
        { id: 'foreign-conn', userId: 'other-user', status: 'active' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        connectionIds: ['foreign-conn'],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(res.json().details[0].message).toContain('does not belong to you');
  });

  it('returns 400 when a connectionId has been revoked', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [],
      connectionRows: [
        { id: 'revoked-conn', userId: TEST_USER_ID, status: 'revoked' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        connectionIds: ['revoked-conn'],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    expect(res.json().details[0].message).toContain('is not active');
  });

  it('creates agent without connections when connectionIds is omitted', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'test-agent', prompt: 'test', modelPolicy: null, executionMode: 'paper', toolPolicy: null, skillIds: [] }],
      connectionRows: [],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
      },
    });

    expect(res.statusCode).toBe(201);
    // No agent_connections rows should be inserted
    const acInserts = insertedValues.filter((v) => v['connectionId'] !== undefined);
    expect(acInserts).toHaveLength(0);
  });

  it('creates agent without connections when connectionIds is an empty array', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [],
      activeLinkRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, name: 'test-agent', prompt: 'test', modelPolicy: null, executionMode: 'paper', toolPolicy: null, skillIds: [] }],
      connectionRows: [],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'test-agent',
        prompt: 'test',
        connectionIds: [],
      },
    });

    expect(res.statusCode).toBe(201);
    const acInserts = insertedValues.filter((v) => v['connectionId'] !== undefined);
    expect(acInserts).toHaveLength(0);
  });

  // --- PATCH /agents/:id ---

  it('adds new agent_connections rows on PATCH with additional connectionIds', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentConnectionRows: [],
      connectionRows: [
        { id: 'conn-new', userId: TEST_USER_ID, status: 'active', resolvedVenueAccountId: null, venueAccountId: null },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { connectionIds: ['conn-new'] },
    });

    expect(res.statusCode).toBe(200);
    const acInsert = insertedValues.find((v) => v['connectionId'] === 'conn-new');
    expect(acInsert).toBeDefined();
    expect(acInsert!['status']).toBe('active');
  });

  it.each([
    ['missing', 'conn-missing', []],
    ['inactive', 'conn-inactive', [{ id: 'conn-inactive', userId: TEST_USER_ID, status: 'revoked' }]],
    ['unowned', 'conn-foreign', [{ id: 'conn-foreign', userId: 'other-user', status: 'active' }]],
  ])('does not invoke the remote profile writer when a requested connection is %s', async (_reason, connectionId, connectionRows) => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentConnectionRows: [],
      connectionRows,
    });
    const remoteWrite = vi.fn();
    const stagedSaga = makeStagedProfileSaga(db, { writeRemote: remoteWrite });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { connectionIds: [connectionId] },
    });

    expect(res.statusCode).toBe(400);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    expect(remoteWrite).not.toHaveBeenCalled();
  });

  it('revokes agent_connections rows on PATCH when connectionIds are removed', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentConnectionRows: [
        { id: 'ac-1', agentId: 'agent-1', connectionId: 'conn-old', status: 'active' },
      ],
      connectionRows: [],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { connectionIds: [] },
    });

    expect(res.statusCode).toBe(200);
    // Find the agentConnections update that sets status to 'revoked'
    const acUpdate = updateSets.find((s) => s['status'] === 'revoked');
    expect(acUpdate).toBeDefined();
    expect(acUpdate!['revokedAt']).toBeDefined();
  });

  it('leaves agent_connections unchanged when PATCH provides the same connectionIds', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, insertedValues, updateSets } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentConnectionRows: [
        { id: 'ac-1', agentId: 'agent-1', connectionId: 'conn-1', status: 'active' },
      ],
      connectionRows: [
        { id: 'conn-1', userId: TEST_USER_ID, status: 'active', resolvedVenueAccountId: null, venueAccountId: null },
      ],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig());

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { connectionIds: ['conn-1'] },
    });

    expect(res.statusCode).toBe(200);
    // No new agent_connections inserts for connectionIds
    const acInserts = insertedValues.filter((v) => v['connectionId'] !== undefined);
    expect(acInserts).toHaveLength(0);
    // No agent_connections revoked
    const acRevokes = updateSets.filter((s) => s['status'] === 'revoked');
    expect(acRevokes).toHaveLength(0);
  });

  it('preserves runtime grant ordering when PATCH receives the same ready connections in reverse request order', async () => {
    vi.mocked(loadActiveTradingProfileConnections).mockResolvedValue([
      { connectionId: 'conn-newest', venueAccountId: 'venue-newest', active: true, ready: true, grantedAt: new Date('2026-01-02'), assignmentId: 'grant-z' },
      { connectionId: 'conn-older', venueAccountId: 'venue-older', active: true, ready: true, grantedAt: new Date('2026-01-01'), assignmentId: 'grant-a' },
    ]);
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      agentConnectionRows: [
        { id: 'grant-z', agentId: 'agent-1', connectionId: 'conn-newest', status: 'active' },
        { id: 'grant-a', agentId: 'agent-1', connectionId: 'conn-older', status: 'active' },
      ],
      connectionRows: [
        { id: 'conn-newest', userId: TEST_USER_ID, status: 'active' },
        { id: 'conn-older', userId: TEST_USER_ID, status: 'active' },
      ],
    });
    const stagedSaga = makeStagedProfileSaga(db);
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, makePlansConfig(), undefined, undefined, undefined, undefined, undefined, undefined, stagedSaga.saga);

    const response = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { connectionIds: ['conn-older', 'conn-newest'] },
    });

    expect(response.statusCode).toBe(200);
    expect(stagedSaga.executeStaged).toHaveBeenCalledTimes(1);
    const plan = planTradingProfileReconciliation(stagedSaga.plannerInputs[0]!);
    expect(plan.selectedBinding).toEqual({
      previous: { connectionId: 'conn-newest', venueAccountId: 'venue-newest' },
      next: { connectionId: 'conn-newest', venueAccountId: 'venue-newest' },
    });
  });
});

// ---------------------------------------------------------------------------
describe('GET /agents/:id hasPendingConfigChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function getAgentStatus(status: string) {
    const { agentRoutes } = await import('./agents.js');
    const agentRow = { id: 'agent-1', status, userId: TEST_USER_ID, skillIds: [], toolPolicy: null, modelPolicy: null };
    const { db } = buildDb({ agentRows: [agentRow], activeLinkRows: [agentRow] });
    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, undefined, undefined, undefined, undefined, makeStagedProfileSaga(db).saga);
    return app.inject({ method: 'GET', url: '/agents/agent-1' });
  }

  it('is true for a paused agent with an unapplied edit', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValueOnce(true);
    const res = await getAgentStatus('paused');
    expect(res.statusCode).toBe(200);
    expect(res.json().hasPendingConfigChanges).toBe(true);
  });

  it('is false for a paused agent with no unapplied edit', async () => {
    vi.mocked(hasUnappliedAgentChanges).mockResolvedValueOnce(false);
    const res = await getAgentStatus('paused');
    expect(res.statusCode).toBe(200);
    expect(res.json().hasPendingConfigChanges).toBe(false);
  });

  it('is not computed for a non-paused agent', async () => {
    const res = await getAgentStatus('stopped');
    expect(res.statusCode).toBe(200);
    expect(res.json().hasPendingConfigChanges).toBe(false);
    expect(hasUnappliedAgentChanges).not.toHaveBeenCalled();
  });
});

// C3.4 — PATCH wakePreferences syncs to Redis immediately
// ---------------------------------------------------------------------------

function makeRedisMockForApi() {
  const store = new Map<string, string>();
  return {
    _store: store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { store.set(key, value); return 'OK'; }),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted++;
      }
      return deleted;
    }),
    publish: vi.fn().mockResolvedValue(0),
  } as any;
}

describe('agent routes — wakePreferences Redis sync (C3.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('PATCH with wakePreferences sets agent:wake:prefs:{id} key immediately', async () => {
    const { agentRoutes } = await import('./agents.js');
    const redis = makeRedisMockForApi();
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'test',
      prompt: 'p',
      modelPolicy: null,
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, redis);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        wakePreferences: { subscribedSources: ['watch_threshold'] },
      },
    });

    expect(res.statusCode).toBe(200);
    // Redis key set immediately
    expect(redis.set).toHaveBeenCalledWith(
      'agent:wake:prefs:agent-1',
      JSON.stringify({ subscribedSources: ['watch_threshold'] }),
    );
    // Verify store
    const stored = JSON.parse(redis._store.get('agent:wake:prefs:agent-1')!);
    expect(stored).toEqual({ subscribedSources: ['watch_threshold'] });
  });

  it('PATCH with wakePreferences on a paused agent does not write agent:wake:prefs:{id}', async () => {
    const { agentRoutes } = await import('./agents.js');
    const redis = makeRedisMockForApi();
    redis._store.set('agent:wake:prefs:agent-1', JSON.stringify({ subscribedSources: ['discovery_delta'] }));
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'paused',
      skillIds: [],
      name: 'test',
      prompt: 'p',
      modelPolicy: null,
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'paused', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, redis);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { wakePreferences: { subscribedSources: ['watch_threshold'] } },
    });

    expect(res.statusCode).toBe(200);
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect(JSON.parse(redis._store.get('agent:wake:prefs:agent-1')!)).toEqual({ subscribedSources: ['discovery_delta'] });
  });

  it('PATCH with wakePreferences:null deletes agent:wake:prefs:{id} key immediately', async () => {
    const { agentRoutes } = await import('./agents.js');
    const redis = makeRedisMockForApi();
    // Pre-populate the key so we can verify deletion
    redis._store.set('agent:wake:prefs:agent-1', JSON.stringify({ subscribedSources: ['discovery_delta'] }));

    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'test',
      prompt: 'p',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, redis);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { wakePreferences: null },
    });

    expect(res.statusCode).toBe(200);
    // Redis key deleted
    expect(redis.del).toHaveBeenCalledWith('agent:wake:prefs:agent-1');
    // Key no longer in store
    expect(redis._store.has('agent:wake:prefs:agent-1')).toBe(false);
  });

  it('PATCH without wakePreferences field leaves existing Redis key untouched', async () => {
    const { agentRoutes } = await import('./agents.js');
    const redis = makeRedisMockForApi();
    // Pre-populate the key
    redis._store.set('agent:wake:prefs:agent-1', JSON.stringify({ subscribedSources: ['watch_threshold'] }));

    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'new name',
      prompt: 'p',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, redis);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { name: 'new name' },
    });

    expect(res.statusCode).toBe(200);
    // Redis prefs key unchanged — no set/del called for prefs
    const prefsSetCalls = (redis.set as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: [string]) => c[0] === 'agent:wake:prefs:agent-1',
    );
    const prefsDelCalls = (redis.del as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: [string]) => c[0] === 'agent:wake:prefs:agent-1',
    );
    expect(prefsSetCalls).toHaveLength(0);
    expect(prefsDelCalls).toHaveLength(0);
    // Existing key still present
    expect(redis._store.get('agent:wake:prefs:agent-1')).toBe(
      JSON.stringify({ subscribedSources: ['watch_threshold'] }),
    );
  });

  it('PATCH with wakePreferences changes existing Redis key to new value', async () => {
    const { agentRoutes } = await import('./agents.js');
    const redis = makeRedisMockForApi();
    // Pre-populate with old prefs
    redis._store.set('agent:wake:prefs:agent-1', JSON.stringify({ subscribedSources: ['watch_threshold'] }));

    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'test',
      prompt: 'p',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db, undefined, undefined, undefined, redis);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        wakePreferences: { subscribedSources: ['discovery_delta', 'regime_change'] },
      },
    });

    expect(res.statusCode).toBe(200);
    // Key updated to new value
    const stored = JSON.parse(redis._store.get('agent:wake:prefs:agent-1')!);
    expect(stored).toEqual({ subscribedSources: ['discovery_delta', 'regime_change'] });
  });

  it('does not touch Redis when no redisClient is provided (graceful no-op)', async () => {
    const { agentRoutes } = await import('./agents.js');
    const updatedAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      name: 'test',
      prompt: 'p',
    };
    const { db } = buildDb({
      agentRows: [{ id: 'agent-1', status: 'stopped', userId: TEST_USER_ID, skillIds: [], toolPolicy: null }],
      activeLinkRows: [updatedAgent],
    });

    const app = Fastify();
    decorateWithAuth(app);
    // No redisClient passed — should not error
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: {
        wakePreferences: { subscribedSources: ['watch_threshold'] },
      },
    });

    // Should succeed without Redis
    expect(res.statusCode).toBe(200);
  });
});

describe('agent routes — capabilityMode and hybridMode (004)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // --- POST validation ---

  it('POST rejects capabilityMode=hybrid without technical config', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb();

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'hybrid-no-tech',
        prompt: 'test',
        capabilityMode: 'hybrid',
      },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>();
    expect(body.error).toBe('validation_error');
    const issue = body.details.find((d) => d.path.includes('capabilityMode'));
    expect(issue).toBeDefined();
    expect(issue!.message).toContain('technical');
  });

  it('POST defaults hybridMode to "mixed" for capabilityMode=hybrid without explicit hybridMode', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      activeLinkRows: [createdAgent],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'hybrid-default',
        technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        skillIds: ['traderton/skills/crypto-trading'],
        capabilityMode: 'hybrid',
        executionDefaults: { mode: 'paper' },
      },
    });

    expect(res.statusCode).toBe(201);
    const uniConfig = insertedValues[0]?.['unifiedConfig'] as Record<string, unknown> | undefined;
    expect(uniConfig).toBeDefined();
    expect(uniConfig!['capabilityMode']).toBe('hybrid');
    expect(uniConfig!['hybridMode']).toBe('mixed');
  });

  it('POST accepts capabilityMode=hybrid with technical config', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      activeLinkRows: [createdAgent],
      skillRows: [
        { id: 'traderton/skills/crypto-trading', authorId: null, publicationStatus: 'published', priceCents: 0, currentRevisionId: 'rev-crypto-trading' },
      ],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'hybrid-ok',
        technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        skillIds: ['traderton/skills/crypto-trading'],
        capabilityMode: 'hybrid',
        hybridMode: 'scanner_gated',
        executionDefaults: { mode: 'paper' },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<Record<string, unknown>>();
    expect(body['technical']).toBeDefined();
    // MEDIUM-5: verify hybridMode was persisted as 'scanner_gated'
    const uniConfig = insertedValues[0]?.['unifiedConfig'] as Record<string, unknown> | undefined;
    expect(uniConfig).toBeDefined();
    expect(uniConfig!['hybridMode']).toBe('scanner_gated');
  });

  it('POST rejects capabilityMode=intelligence with hybridMode set', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'intel-with-hybrid',
        prompt: 'test',
        capabilityMode: 'intelligence',
        hybridMode: 'mixed',
      },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>();
    expect(body.error).toBe('validation_error');
    const issue = body.details.find((d) => d.path.includes('hybridMode'));
    expect(issue).toBeDefined();
    expect(issue!.message).toContain('not "hybrid"');
  });

  // --- PATCH validation ---

  it('PATCH rejects hybridMode on an intelligence agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        unifiedConfig: { capabilityMode: 'intelligence' },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { hybridMode: 'scanner_gated' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; details: Array<{ path: string[]; message: string }> }>();
    expect(body.error).toBe('validation_error');
  });

  it('PATCH accepts hybridMode on a hybrid agent', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        unifiedConfig: {
          capabilityMode: 'hybrid',
          hybridMode: 'mixed',
          technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { hybridMode: 'scanner_gated' },
    });

    expect(res.statusCode).toBe(200);
    // Verify unifiedConfig was updated with the new hybridMode
    const unifiedUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(unifiedUpdate).toBeDefined();
    const uc = (unifiedUpdate as Record<string, unknown>)['unifiedConfig'] as Record<string, unknown>;
    expect(uc['hybridMode']).toBe('scanner_gated');
  });

  // HIGH-2: PATCH capabilityMode transitions
  it('PATCH capabilityMode=intelligence on hybrid agent clears hybridMode', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        unifiedConfig: {
          capabilityMode: 'hybrid',
          hybridMode: 'scanner_gated',
          technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { capabilityMode: 'intelligence' },
    });

    expect(res.statusCode).toBe(200);
    // Verify unifiedConfig has capabilityMode=intelligence and hybridMode cleared
    const unifiedUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(unifiedUpdate).toBeDefined();
    const uc = (unifiedUpdate as Record<string, unknown>)['unifiedConfig'] as Record<string, unknown>;
    expect(uc['capabilityMode']).toBe('intelligence');
    expect(uc['hybridMode']).toBeUndefined();
  });

  it('PATCH capabilityMode=hybrid on intelligence agent defaults hybridMode to mixed', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        unifiedConfig: { capabilityMode: 'intelligence' },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { capabilityMode: 'hybrid' },
    });

    expect(res.statusCode).toBe(200);
    // Verify unifiedConfig has capabilityMode=hybrid and hybridMode defaults to mixed
    const unifiedUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(unifiedUpdate).toBeDefined();
    const uc = (unifiedUpdate as Record<string, unknown>)['unifiedConfig'] as Record<string, unknown>;
    expect(uc['capabilityMode']).toBe('hybrid');
    expect(uc['hybridMode']).toBe('mixed');
  });

  // C-M1: POST defaults capabilityMode to 'intelligence' when omitted
  it('POST defaults capabilityMode to "intelligence" when field is omitted', async () => {
    const { agentRoutes } = await import('./agents.js');
    const createdAgent = {
      id: 'agent-1',
      userId: TEST_USER_ID,
      status: 'stopped',
      skillIds: [],
      modelPolicy: null,
      unifiedConfig: null,
    };
    const { db, insertedValues } = buildDb({
      agentRows: [createdAgent],
      activeLinkRows: [createdAgent],
      userRows: [{ aiModelConfig: { provider: 'openai', lightModel: 'gpt-4o-mini', heavyModel: 'gpt-4o' } }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'POST',
      url: '/agents',
      payload: {
        name: 'no-capability-mode',
        prompt: 'test prompt',
      },
    });

    expect(res.statusCode).toBe(201);
    const uniConfig = insertedValues[0]?.['unifiedConfig'] as Record<string, unknown> | undefined;
    expect(uniConfig).toBeDefined();
    expect(uniConfig!['capabilityMode']).toBe('intelligence');
  });

  // C-M2: PATCH clearing capabilityMode (null) also clears hybridMode
  it('PATCH capabilityMode=null on hybrid agent clears both capabilityMode and hybridMode', async () => {
    const { agentRoutes } = await import('./agents.js');
    const { db, updateSets } = buildDb({
      agentRows: [{
        id: 'agent-1',
        status: 'stopped',
        userId: TEST_USER_ID,
        unifiedConfig: {
          capabilityMode: 'hybrid',
          hybridMode: 'scanner_gated',
          technical: { filters: { venue: 'hyperliquid', venueType: 'orderbook' } },
        },
      }],
    });

    const app = Fastify();
    decorateWithAuth(app);
    await agentRoutes(app, db);

    const res = await app.inject({
      method: 'PATCH',
      url: '/agents/agent-1',
      payload: { capabilityMode: null },
    });

    expect(res.statusCode).toBe(200);
    // Verify both capabilityMode and hybridMode are cleared
    const unifiedUpdate = updateSets.find((s) => 'unifiedConfig' in s);
    expect(unifiedUpdate).toBeDefined();
    const uc = (unifiedUpdate as Record<string, unknown>)['unifiedConfig'] as Record<string, unknown>;
    expect(uc['capabilityMode']).toBeUndefined();
    expect(uc['hybridMode']).toBeUndefined();
  });
});

describe('validateAgentUpdatePin', () => {
  it('accepts a digest ref and a non-latest tag, including a registry with a port', () => {
    const digestRef = 'ghcr.io/org/agent@sha256:' + 'a'.repeat(64);
    expect(validateAgentUpdatePin(digestRef)).toBe(digestRef);
    expect(validateAgentUpdatePin('ghcr.io/org/agent:1.2.3')).toBe('ghcr.io/org/agent:1.2.3');
    expect(validateAgentUpdatePin('registry.local:5000/agent:1.2.3')).toBe('registry.local:5000/agent:1.2.3');
  });

  it('rejects an untagged ref, a latest tag, an empty tag, and an unset value', () => {
    expect(validateAgentUpdatePin('ghcr.io/org/agent')).toBeNull();
    expect(validateAgentUpdatePin('registry.local:5000/agent')).toBeNull();
    expect(validateAgentUpdatePin('ghcr.io/org/agent:latest')).toBeNull();
    expect(validateAgentUpdatePin('ghcr.io/org/agent:')).toBeNull();
    expect(validateAgentUpdatePin('')).toBeNull();
    expect(validateAgentUpdatePin(undefined)).toBeNull();
  });
});

describe('compareImageDigests', () => {
  const sameHex = 'sha256:' + 'd'.repeat(64);

  it('returns null for a Docker local image ID compared with a Nomad registry digest', () => {
    expect(compareImageDigests(
      { digest: sameHex, backend: 'docker' },
      { digest: sameHex, backend: 'nomad' },
    )).toBeNull();
  });

  it('returns null when a value is unknown or the backend is unknown', () => {
    expect(compareImageDigests({ digest: null, backend: 'docker' }, { digest: 'sha256:x', backend: 'docker' })).toBeNull();
    expect(compareImageDigests({ digest: 'sha256:x', backend: null }, { digest: 'sha256:y', backend: null })).toBeNull();
  });

  it('reports a difference only within the same backend', () => {
    expect(compareImageDigests(
      { digest: 'sha256:old', backend: 'nomad' },
      { digest: 'sha256:new', backend: 'nomad' },
    )).toBe(true);
    expect(compareImageDigests(
      { digest: sameHex, backend: 'nomad' },
      { digest: sameHex, backend: 'nomad' },
    )).toBe(false);
  });
});
describe('isUpdateAvailable', () => {
  const tagA = 'ghcr.io/poshjosh/herobids-agent:sha-aaa';
  const tagB = 'ghcr.io/poshjosh/herobids-agent:sha-bbb';
  const none = { ref: null, digest: null };

  it('on Nomad compares tag pins by ref even though neither side has a digest', () => {
    const backend = 'nomad';
    expect(isUpdateAvailable({ backend, current: { ref: tagA, digest: null }, latest: { ref: tagB, digest: null } })).toBe(true);
    expect(isUpdateAvailable({ backend, current: { ref: tagA, digest: null }, latest: { ref: tagA, digest: null } })).toBe(false);
  });

  it('on Nomad compares by ref when digests are recorded, so ref identity decides', () => {
    const backend = 'nomad';
    const digest = 'sha256:' + 'a'.repeat(64);
    const digestRef = `ghcr.io/poshjosh/herobids-agent@${digest}`;
    expect(isUpdateAvailable({ backend, current: { ref: digestRef, digest }, latest: { ref: digestRef, digest } })).toBe(false);
    expect(isUpdateAvailable({ backend, current: { ref: tagA, digest: null }, latest: { ref: digestRef, digest } })).toBe(true);
    // Same digest under a different ref string is a different pin: the operator changed the pin.
    expect(isUpdateAvailable({ backend, current: { ref: tagA, digest }, latest: { ref: digestRef, digest } })).toBe(true);
  });

  it('on Nomad is unknown when the current ref was never recorded', () => {
    expect(isUpdateAvailable({ backend: 'nomad', current: none, latest: { ref: tagB, digest: null } })).toBeNull();
  });

  it('on Docker prefers the image ID when both sides carry one, else falls back to the ref', () => {
    const idOld = 'sha256:' + 'a'.repeat(64);
    const idNew = 'sha256:' + 'b'.repeat(64);
    expect(isUpdateAvailable({ backend: 'docker', current: { ref: tagA, digest: idOld }, latest: { ref: tagA, digest: idNew } })).toBe(true);
    expect(isUpdateAvailable({ backend: 'docker', current: { ref: tagA, digest: idOld }, latest: { ref: tagB, digest: null } })).toBe(true);
    expect(isUpdateAvailable({ backend: 'docker', current: none, latest: { ref: tagB, digest: null } })).toBeNull();
  });
});
