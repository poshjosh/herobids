import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'react-intl';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { Agent, AgentStartupProgressPhase, AgentStartupProgressReason, AgentUpdateRecord, AgentUpdateStatus, CapabilityReadiness, Skill } from '../../lib/api-client.js';

// The detail page pulls in a session, an event stream, and heavy child panels.
// Mock the boundaries so the test can focus on the generic capabilities list.
vi.mock('../../lib/api-client.js', () => ({
  ApiError: class ApiError extends Error {},
  agents: {
    get: vi.fn(),
    capabilityReadiness: vi.fn(),
    activityFeed: vi.fn(),
    prompt: vi.fn(),
    messages: vi.fn(),
    artifacts: vi.fn(),
    sessions: vi.fn(),
    getArtifactDownloadUrl: vi.fn(() => ''),
    // The inline capability-setup block seeds its selection from these.
    tradingConnections: vi.fn(),
    getConnections: vi.fn(),
    update: vi.fn(),
  },
  skills: {
    list: vi.fn(),
  },
  // AgentConnectionField (the inline connection picker) reads these.
  capabilities: {
    tradingConnections: vi.fn(),
  },
  connections: {
    list: vi.fn(),
  },
  providerCatalog: {
    get: vi.fn(),
  },
}));

vi.mock('../../app/providers/SessionProvider.js', () => ({
  useSession: () => ({
    user: { isAdmin: false, planEntitlements: { agents: { canViewOwnPrompts: true }, limits: { childAgentLimitCeiling: 0 } } },
    loading: false,
    authenticated: true,
    login: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('../../lib/useEventStream.js', () => ({
  useEventStream: () => undefined,
}));

vi.mock('./AgentEvaluations.js', () => ({
  AgentEvaluations: () => <div>evaluations</div>,
}));

vi.mock('./AgentActivityTimeline.js', () => ({
  AgentActivityTimeline: () => <div>timeline</div>,
}));

import { AgentDetails } from './AgentDetailPage.js';

function makeAgent(skillIds: string[]): Agent {
  return {
    id: 'agent-1',
    userId: 'user-1',
    name: 'Test agent',
    prompt: 'Do the thing.',
    skillIds,
    focusSkillId: null,
    focusSource: null,
    status: 'stopped',
    pauseState: null,
    toolPolicy: null,
    modelPolicy: null,
    provider: null,
    lightModel: null,
    heavyModel: null,
    costPreset: null,
    dailySpendBudgetUsd: null,
    dailyLlmTokenBudget: null,
    risk: null,
    strategy: null,
    executionDefaults: null,
    chatAddresses: [],
    executionMode: null,
    dailyLossLimit: null,
    maxDrawdownPct: null,
    maxBots: null,
    maxSlippageBps: null,
    maxOpenPositions: null,
    maxPositionSizePct: null,
    stopLossPct: null,
    stopLossCooldownMs: null,
    tickIntervalMs: null,
    capital: null,
    style: null,
    runtimePolicyOverrides: null,
    resolvedRuntimePolicy: null,
    openPositionEscalationToJudgePolicy: null,
    technical: null,
    strategyPreset: null,
    strategyPresetName: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  } as Agent;
}

function makeSkill(id: string, families: string[]): Skill {
  return {
    id,
    slug: id,
    authorId: null,
    skillClass: 'capability',
    sourceKind: 'system',
    publicationStatus: 'published',
    hasStagedRevision: false,
    priceCents: 0,
    likeCount: 0,
    forkCount: 0,
    popularityScore: 0,
    trendingScore: 0,
    isLikedByViewer: false,
    isSelectable: true,
    selectabilityReason: '',
    isBackendApproved: false,
    currentRevisionId: null,
    currentRevisionVersion: null,
    name: id,
    description: '',
    instructions: '',
    promptHint: null,
    promptTemplate: null,
    requiredTools: [],
    contextRequirements: [],
    requiredGuardrails: [],
    capabilityFamilies: families,
    suggestedTickIntervalMs: null,
    tags: [],
    dependsOn: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
}

function makeReadiness(family: string): CapabilityReadiness {
  return {
    family,
    state: 'ready',
    connectionReadiness: 'ready',
    agentEligibility: 'eligible',
    effectiveReady: true,
    connectionId: 'conn-1',
    reasons: [],
  };
}

const ALL_SKILLS: Skill[] = [
  makeSkill('traderton/skills/crypto-trading', ['trading']),
  makeSkill('email', ['email']),
  makeSkill('web-access', []),
];

function renderDetail(opts: {
  agentSkillIds: string[];
  readinessFamilies: string[];
  agent?: Agent;
  sessions?: unknown[];
  updateStatus?: AgentUpdateStatus;
}): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  queryClient.setQueryData(['agents', 'agent-1'], opts.agent ?? makeAgent(opts.agentSkillIds));
  queryClient.setQueryData(['skills'], { skills: ALL_SKILLS });
  queryClient.setQueryData(['agents', 'agent-1', 'capability-readiness'], {
    agentId: 'agent-1',
    capabilities: opts.readinessFamilies.map(makeReadiness),
  });
  // Non-capability panels — seed empties so their queries resolve from cache.
  queryClient.setQueryData(['agents', 'agent-1', 'activity-feed'], { entries: [], hasMore: false });
  queryClient.setQueryData(['agents', 'agent-1', 'prompt'], null);
  queryClient.setQueryData(['agents', 'agent-1', 'messages'], []);
  queryClient.setQueryData(['agents', 'agent-1', 'artifacts'], []);
  queryClient.setQueryData(['agents', 'agent-1', 'sessions'], opts.sessions ?? []);
  if (opts.updateStatus) queryClient.setQueryData(['agents', 'agent-1', 'update-status'], opts.updateStatus);
  // Inline capability-setup block + AgentConnectionField queries. Seeding them
  // lets the connection picker render its options from cache during the sync
  // static render (an unseeded query would render the "loading" branch, and its
  // queryFn is never invoked by renderToStaticMarkup).
  queryClient.setQueryData(['agents', 'agent-1', 'capabilities', 'trading', 'connections'], {
    agentId: 'agent-1',
    family: 'trading',
    connections: [],
  });
  queryClient.setQueryData(['agents', 'agent-1', 'connections'], { agentId: 'agent-1', connections: [] });
  queryClient.setQueryData(['capabilities', 'trading', 'connections'], { family: 'trading', connections: [] });
  // Provider catalog is intentionally left unseeded so the picker uses the
  // hardcoded VENUE_TYPE_MAP fallback (hyperliquid → trading optgroup).
  queryClient.setQueryData(['connections'], {
    connections: [
      {
        id: 'conn-trading-1',
        userId: 'user-1',
        credentialId: null,
        provider: 'hyperliquid',
        label: 'My Hyperliquid',
        status: 'active',
        meta: null,
        profile: null,
        resolvedVenueAccountId: 'va-1',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        assignedAgentCount: 0,
        referencingBotCount: 0,
        venueAccountRef: '0xabc',
      },
      {
        id: 'conn-gmail-1',
        userId: 'user-1',
        credentialId: null,
        provider: 'gmail',
        label: 'My Gmail',
        status: 'active',
        meta: null,
        profile: null,
        resolvedVenueAccountId: null,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        assignedAgentCount: 0,
        referencingBotCount: 0,
        venueAccountRef: null,
      },
    ],
  });

  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <MemoryRouter initialEntries={['/agents/agent-1']}>
          <Routes>
            <Route path="/agents/:id" element={<AgentDetails agentId="agent-1" />} />
          </Routes>
        </MemoryRouter>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

/**
 * Each rendered family card carries an `aria-label` of the form
 * "{capability} capability readiness". Extract the family labels in render order.
 */
function renderedFamilyLabels(html: string): string[] {
  const families: string[] = [];
  const re = /aria-label="([^"]+?) capability readiness"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    families.push(match[1]!.trim());
  }
  return families;
}

describe('AgentDetails section', () => {
  it('renders under the chat without its own page header or Back to chat button', () => {
    const html = renderDetail({ agentSkillIds: [], readinessFamilies: [] });

    expect(html).not.toContain('class="page-header-action"');
    expect(html).not.toContain('Back to chat');
  });
});

describe('AgentDetailPage lifecycle buttons', () => {
  it('explains the cost effect of Pause and Stop in their tooltips', () => {
    const html = renderDetail({ agentSkillIds: [], readinessFamilies: [], agent: { ...makeAgent([]), status: 'active' } });

    expect(html).toContain(`title="${messages['agents.detail.pauseTooltip']}"`);
    expect(html).toContain(`title="${messages['agents.detail.stopTooltip']}"`);
  });
});

describe('AgentDetailPage startup progress', () => {
  function startingAgent(startupProgress: { phase: AgentStartupProgressPhase; deadline: string; reason: AgentStartupProgressReason } | null): Agent {
    return {
      ...makeAgent([]),
      status: 'starting',
      activeSession: {
        id: 'session-1',
        status: 'starting',
        lastHeartbeatAt: '2026-10-30T10:00:00.000Z',
        startedAt: '2026-10-30T10:00:00.000Z',
        startupProgress,
      },
    };
  }

  it('shows the Waiting for capacity label and keeps Stop visible while starting', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: startingAgent({ phase: 'waiting_for_capacity', deadline: '2026-10-30T10:10:00.000Z', reason: 'queue_deadline' }),
    });

    expect(html).toContain(messages['agents.detail.startupProgress']);
    expect(html).toContain(messages['agents.detail.startupProgress.waiting_for_capacity']);
    expect(html).not.toContain(messages['agents.detail.startupProgress.booting']);
    expect(html).toContain(`>${messages['agents.detail.stop']}</button>`);
  });

  it('shows the Booting label when the session is placed', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: startingAgent({ phase: 'booting', deadline: '2026-10-30T10:02:00.000Z', reason: 'boot_deadline' }),
    });

    expect(html).toContain(messages['agents.detail.startupProgress.booting']);
    expect(html).not.toContain(messages['agents.detail.startupProgress.waiting_for_capacity']);
    expect(html).toContain(`>${messages['agents.detail.stop']}</button>`);
  });

  it('omits the startup label when no startup progress is present', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: startingAgent(null),
    });

    expect(html).not.toContain(messages['agents.detail.startupProgress.waiting_for_capacity']);
    expect(html).not.toContain(messages['agents.detail.startupProgress.booting']);
    expect(html).toContain(`>${messages['agents.detail.stop']}</button>`);
  });
});

describe('AgentDetailPage startup failure reason', () => {
  const STOPPED_AGENT: Agent = { ...makeAgent([]), status: 'stopped', activeSession: null };

  function stoppedRun(reason: string | null) {
    return {
      id: 'session-0',
      startedAt: '2026-10-30T10:00:00.000Z',
      status: 'stopped',
      stoppedAt: '2026-10-30T10:05:00.000Z',
      startupFailureReason: reason,
    };
  }

  it.each([
    ['start_timeout', 'agents.detail.startupFailure.start_timeout'],
    ['queue_deadline', 'agents.detail.startupFailure.queue_deadline'],
    ['boot_deadline', 'agents.detail.startupFailure.boot_deadline'],
    ['observation_failure', 'agents.detail.startupFailure.observation_failure'],
  ] as const)('renders the localized message for the %s reason and not the raw token', (reason, messageId) => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: STOPPED_AGENT,
      sessions: [stoppedRun(reason)],
    });

    expect(html).toContain(messages['agents.detail.startupFailure']);
    expect(html).toContain(messages[messageId]);
    expect(html).not.toContain(reason);
  });

  it('renders no failure label when the last run did not fail during startup', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: STOPPED_AGENT,
      sessions: [stoppedRun(null)],
    });

    expect(html).not.toContain(messages['agents.detail.startupFailure']);
  });

  it('shows the reason of the most recent run only', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: STOPPED_AGENT,
      sessions: [stoppedRun('queue_deadline'), stoppedRun(null)],
    });

    expect(html).not.toContain(messages['agents.detail.startupFailure.queue_deadline']);
  });

  it('does not show a stale failure while a new run is active', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: {
        ...makeAgent([]),
        status: 'starting',
        activeSession: { id: 'session-2', status: 'starting', lastHeartbeatAt: '2026-10-30T10:06:00.000Z', startedAt: '2026-10-30T10:06:00.000Z', startupProgress: null },
      },
      sessions: [stoppedRun('boot_deadline')],
    });

    expect(html).not.toContain(messages['agents.detail.startupFailure']);
  });
});

describe('AgentDetailPage capabilities list', () => {
  it('renders a single Trading card for a trading-only agent', () => {
    const html = renderDetail({ agentSkillIds: ['traderton/skills/crypto-trading'], readinessFamilies: ['trading'] });
    const labels = renderedFamilyLabels(html);
    expect(labels).toEqual(['Trading']);
    expect(html).not.toContain(messages['agents.summary.noCapabilitySetup']);
  });

  it('renders both Trading and Email cards for a trading+email agent', () => {
    const html = renderDetail({
      agentSkillIds: ['traderton/skills/crypto-trading', 'email'],
      readinessFamilies: ['email', 'trading'],
    });
    const labels = renderedFamilyLabels(html);
    // resolveCapabilityFamilies sorts families alphabetically → email before trading.
    expect(labels).toEqual(['Email', 'Trading']);
  });

  it('renders only the Email card for an email-only agent (no "no capabilities")', () => {
    const html = renderDetail({ agentSkillIds: ['email'], readinessFamilies: ['email'] });
    const labels = renderedFamilyLabels(html);
    expect(labels).toEqual(['Email']);
    expect(html).not.toContain(messages['agents.detail.capabilities.emptyTitle']);
  });

  it('shows the empty state only when the agent has zero capability families', () => {
    const html = renderDetail({ agentSkillIds: ['web-access'], readinessFamilies: [] });
    const labels = renderedFamilyLabels(html);
    expect(labels).toEqual([]);
    expect(html).toContain(messages['agents.detail.capabilities.emptyTitle']);
  });

  it('replaces the old "No capability setup required" dead-end with the new empty title and explainer', () => {
    const html = renderDetail({ agentSkillIds: ['web-access'], readinessFamilies: [] });
    expect(html).toContain(messages['agents.detail.capabilities.emptyTitle']);
    expect(html).toContain(messages['agents.detail.capabilities.emptyBody']);
    expect(html).not.toContain('No capability setup required');
  });

  it('renders the inline Add-skills and Connections setup controls in the empty state', () => {
    const html = renderDetail({ agentSkillIds: ['web-access'], readinessFamilies: [] });
    expect(html).toContain(messages['agents.detail.capabilities.addSkills']);
    expect(html).toContain(messages['agents.create.connections']);
    expect(html).not.toContain('>Connections<');
  });

  it('renders the inline Add-skills and Connections setup controls alongside existing capability cards', () => {
    const html = renderDetail({ agentSkillIds: ['traderton/skills/crypto-trading'], readinessFamilies: ['trading'] });
    expect(renderedFamilyLabels(html)).toEqual(['Trading']);
    expect(html).toContain(messages['agents.detail.capabilities.addSkills']);
    expect(html).toContain(messages['agents.create.connections']);
  });

  it('offers assignable connections from the account picker in the inline setup block', () => {
    const html = renderDetail({ agentSkillIds: ['web-access'], readinessFamilies: [] });
    // The merged picker lists both a trading connection and a non-trading one.
    expect(html).toContain('My Hyperliquid (hyperliquid)');
    expect(html).toContain('My Gmail (gmail)');
    // Trading / other optgroups come from the shared connection picker.
    expect(html).toContain(messages['agents.create.connections.trading']);
    expect(html).toContain(messages['agents.create.connections.other']);
  });
});

function makeUpdateStatus(overrides: Partial<AgentUpdateStatus> = {}): AgentUpdateStatus {
  return {
    currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-1a2b3c4',
    currentImageDigest: null,
    latestImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-9f8e7d6',
    latestImageDigest: null,
    updateAvailable: true,
    updateAllowed: true,
    updateBlockedReason: null,
    ...overrides,
  };
}

function renderRunning(updateStatus?: AgentUpdateStatus): string {
  return renderDetail({ agentSkillIds: [], readinessFamilies: [], agent: { ...makeAgent([]), status: 'active' }, ...(updateStatus ? { updateStatus } : {}) });
}

describe('AgentDetailPage software update', () => {
  it.each(['stopped', 'crashed'])('shows no update action or version for a %s agent', (status) => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: { ...makeAgent([]), status },
      updateStatus: makeUpdateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }),
    });

    expect(html).not.toContain('Check for updates');
    expect(html).not.toContain('>Update</button>');
    expect(html).not.toContain(messages['agents.update.version']!);
    expect(html).not.toContain(messages['agents.update.notRunning']!);
  });

  it('offers Check for updates before the update status is known', () => {
    const html = renderRunning();

    expect(html).toContain('>Check for updates</button>');
  });

  it('turns the action into Update, and shows the short version, when a newer version exists', () => {
    const html = renderRunning(makeUpdateStatus());

    expect(html).toContain('>Update</button>');
    expect(html).not.toContain('Check for updates');
    expect(html).toContain('sha-1a2b3c4');
    expect(html).toContain(messages['agents.update.available']!);
  });

  it('keeps Check for updates and shows no update notice when the agent is up to date', () => {
    const html = renderRunning(makeUpdateStatus({ currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-9f8e7d6', updateAvailable: false }));

    expect(html).toContain('>Check for updates</button>');
    expect(html).toContain('sha-9f8e7d6');
    expect(html).not.toContain(messages['agents.update.available']!);
  });

  it('shows version unknown and offers the update when no image is recorded', () => {
    const html = renderRunning(makeUpdateStatus({ currentImageRef: null, updateAvailable: null }));

    expect(html).toContain(messages['agents.update.versionUnknown']!);
    expect(html).toContain('>Update</button>');
  });

  it('disables the action and says why when the agent is not running', () => {
    const html = renderRunning(makeUpdateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }));

    expect(html).toMatch(/<button[^>]*aria-describedby="agent-update-blocked"[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-describedby="agent-update-blocked"/);
    expect(html).toContain(`id="agent-update-blocked"`);
    expect(html).toContain(messages['agents.update.notRunning']!);
  });

  it('does not claim a stop keeps the workspace', () => {
    const html = renderRunning();

    expect(html).toContain(`title="${messages['agents.detail.stopTooltip']}"`);
    expect(messages['agents.detail.stopTooltip']).toContain('clears its workspace files');
    expect(messages['agents.detail.stopTooltip']).not.toMatch(/instead/i);
  });

  it('tells a starting agent to wait rather than to start it', () => {
    const html = renderDetail({
      agentSkillIds: [],
      readinessFamilies: [],
      agent: { ...makeAgent([]), status: 'starting' },
      updateStatus: makeUpdateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }),
    });

    expect(html).toContain(messages['agents.update.notReadyYet']!);
    expect(html).not.toContain(messages['agents.update.notRunning']!);
  });
});

function updateRecord(overrides: Partial<AgentUpdateRecord>): AgentUpdateRecord {
  const now = new Date().toISOString();
  return { id: 'update-1', agentId: 'agent-1', state: 'failed', failureReason: 'agent.update_agent_busy', createdAt: now, updatedAt: now, finishedAt: now, ...overrides };
}

describe('AgentDetailPage update notice', () => {
  const LIVE_REGION = /<div role="status" aria-live="polite"/;

  it('keeps an empty live region in the page before any update message, so the first one is announced', () => {
    const html = renderRunning(makeUpdateStatus());

    expect(html).toMatch(LIVE_REGION);
    expect(html).not.toContain(messages['agents.update.succeeded']!);
    expect(html).not.toContain(messages['agents.update.takingLonger']!);
  });

  it('shows a recent failed update from the status with a Dismiss button, inside the live region and with no nested alert', () => {
    const html = renderRunning(makeUpdateStatus({ update: updateRecord({}) }));

    expect(html).toContain(messages['agent.update_agent_busy']!);
    expect(html).toContain(`>${messages['common.dismiss']}</button>`);
    expect(html).toMatch(LIVE_REGION);
    expect(html).not.toContain('role="alert"');
  });

  it('names the size and the limit of a workspace refused for its size', () => {
    const html = renderRunning(makeUpdateStatus({
      update: updateRecord({ failureReason: 'agent.update_workspace_too_large', workspaceBytes: 150 * 1024 * 1024, workspaceLimitBytes: 100 * 1024 * 1024 }),
    }));

    expect(html).toContain('Your workspace is 150 MB. Updates support up to 100 MB.');
  });

  it('shows a rolled-back update from the status', () => {
    const html = renderRunning(makeUpdateStatus({ update: updateRecord({ failureReason: 'rolled_back_after_retire' }) }));

    // The catalog text has an apostrophe, which the static markup escapes, so match the part after it.
    expect(html).toContain('so your agent was returned to its previous version with its workspace.');
  });

  it('never shows a finished success from the status as a banner', () => {
    const html = renderRunning(makeUpdateStatus({ update: updateRecord({ state: 'done', failureReason: null }) }));

    expect(html).not.toContain(messages['agents.update.succeeded']!);
    expect(html).not.toContain(messages['common.dismiss']!);
  });

  it('shows no failure from before the age limit', () => {
    const longAgo = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const html = renderRunning(makeUpdateStatus({ update: updateRecord({ updatedAt: longAgo, finishedAt: longAgo }) }));

    expect(html).not.toContain(messages['agent.update_agent_busy']!);
  });
});
