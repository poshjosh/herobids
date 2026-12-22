import { config } from './config.js';
import { getToken, clearToken } from './session.js';
import type {
  ProviderCatalogResponse,
  EvaluationRunRecord,
  EvaluationArtifactRef,
  EvaluationScope,
} from '@herobids/domain';

/** A per-preset data-only assessment entry (flags + scorecard, no LLM narrative). */
export interface PlatformAssessmentPresetEntry {
  presetKey: string;
  name: string;
  signalBias: string;
  behaviorVersion: string;
  scorecard: {
    presetKey: string;
    presetBehaviorVersion: string;
    candidatesDiscovered: number;
    candidatesScored: number;
    signalsGenerated: number;
    topConfidence: number | null;
    scanHealth: string;
    evaluationScope: string;
  };
  flags: {
    creatorAllowed: boolean;
    evidenceFresh: boolean;
    regimeMatch: boolean;
    signalsVsCurrent: number | null;
  };
}

/** A per-symbol assessment result (data-only, free). */
export interface PlatformAssessmentReviewResult {
  success: boolean;
  symbol: string;
  canonicalIdentity?: {
    instrumentKind: string;
    venueFamily: string;
    styleTier: string;
    symbol?: string;
    network?: string;
    address?: string;
  };
  evidence?: Record<string, unknown>;
  currentStrategy?: {
    presetKey: string | null;
    styleTier: string;
    behaviorVersion: string;
  } | null;
  presets?: PlatformAssessmentPresetEntry[];
  artifactId?: string;
  assessedAt?: string;
  expiresAt?: string;
  freshnessNote?: string;
  nextEligibleAt?: string;
  error?: string;
  errorCode?: string;
}

/** POST trigger response: the assessment results + a request id. */
export interface PlatformAssessmentReviewTrigger {
  requestId: string;
  results: PlatformAssessmentReviewResult[];
}

/** A strategy-change audit row (the agent's decision + reason). */
export interface PlatformAssessmentStrategyChange {
  id: string;
  ownerId: string;
  actorId: string;
  fromStrategy: Record<string, unknown> | null;
  toStrategy: Record<string, unknown>;
  artifactId: string;
  reason: string;
  state: string;
  createdAt: string;
  appliedAt: string | null;
}

/** GET results response: the agent's strategy-change history. */
export interface PlatformAssessmentReviewResults {
  changes: PlatformAssessmentStrategyChange[];
}

/** A single structured validation issue, mirroring the API's Zod issue shape. */
export interface ApiErrorDetail {
  path: Array<string | number>;
  message: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly params?: Record<string, unknown>,
    public readonly details?: ApiErrorDetail[],
    public readonly correlationId?: string,
    public readonly warning?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return requestAgainstBase<T>(config.apiBaseUrl, path, init);
}

async function requestAgainstBase<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(init?.body !== undefined && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  } catch (error) {
    // fetch rejects with a TypeError on network failure; aborts stay as-is.
    if (error instanceof TypeError) {
      throw new ApiError(0, 'network_unavailable', 'Network unavailable');
    }
    throw error;
  }

  if (res.status === 401) {
    // Don't force-redirect on auth endpoints — let the caller handle the error
    const isAuthEndpoint = path.startsWith('/auth/login') || path.startsWith('/auth/register') || path.startsWith('/auth/exchange') || path.startsWith('/auth/send-login-link');
    if (!isAuthEndpoint) {
      clearToken();
      // Soft redirect to login — avoid hard reload when the router handles this
      window.location.href = '/login';
      throw new ApiError(401, 'unauthorized', 'Session expired');
    }
    // For auth endpoints, fall through to the generic error handler below
  }

  if (!res.ok) {
    let code = 'api_error';
    let message = `HTTP ${res.status}`;
    let params: Record<string, unknown> | undefined;
    let details: ApiErrorDetail[] | undefined;
    let correlationId: string | undefined;
    let warning: string | undefined;
    try {
      const body = await res.json() as {
        error?: string;
        message?: string;
        params?: Record<string, unknown>;
        details?: Array<{ path?: Array<string | number>; message?: string }>;
        correlationId?: string;
        warning?: string;
      };
      code = body.error ?? code;
      params = body.params;
      correlationId = body.correlationId;
      warning = body.warning;
      if (Array.isArray(body.details) && body.details.length > 0) {
        // API validation errors return structured issues — preserve path so the
        // localizer can surface `field: message`.
        details = body.details
          .filter((d): d is { path?: Array<string | number>; message: string } =>
            typeof d.message === 'string' && d.message.length > 0)
          .map((d) => ({ path: Array.isArray(d.path) ? d.path : [], message: d.message }));
        if (details.length === 0) details = undefined;
      }
      if (body.message) {
        message = body.message;
      } else if (details && details.length > 0) {
        // Fallback flat message for display paths that don't inspect details.
        message = details.map((d) => d.message).join('; ');
      } else if (body.error) {
        // Plain error-only responses (e.g. 'not_found', 'already_running', 'Invalid or expired exchange code')
        message = body.error;
      }
    } catch {
      // non-JSON error response
    }
    throw new ApiError(res.status, code, message, params, details, correlationId, warning);
  }

  // 204 No Content
  if (res.status === 204) {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return qs ? `?${qs}` : '';
}

export interface UserNotificationPreferences {
  sendMessage?: {
    email?: {
      enabled: boolean;
      source: 'explicit_update';
      enabledAt?: string;
    };
  };
  notifications?: {
    emailFallback?: { enabled: boolean };
    push?: { enabled: boolean; decidedAt: string };
  };
}

export type ChatProvider = 'telegram' | 'whatsapp' | 'sms';

/** One entry of a `chatAddresses` response. */
export interface ChatAddressEntry {
  provider: ChatProvider;
  address: string;
  scope: 'user' | 'agent';
  status: string;
}

/** One entry of a `chatAddresses` request body. A null address clears that provider's address. */
export interface ChatAddressInput {
  provider: ChatProvider;
  address: string | null;
}

/** Response of POST /auth/me/telegram/link. The url opens the bot with a single-use start payload. */
export interface TelegramLinkResponse {
  url: string;
  expiresAt: string;
}

export interface MeResponse {
  id: string;
  username: string;
  displayName: string;
  email: string;
  avatarUrl: string | null;
  planId: string;
  isAdmin: boolean;
  planEntitlements: PlanEntitlements | null;
  preferredLocale: string | null;
  /** The user's own chat addresses (scope 'user'). */
  chatAddresses: ChatAddressEntry[];
  notificationPreferences: UserNotificationPreferences | null;
  /** Effective email fallback choice: the stored value, or the operator default when none is stored. */
  emailFallbackEnabled?: boolean;
  /** Owner stop switch: when true every agent-to-agent send is refused. */
  peerMessagingPaused: boolean;
  createdAt: string;
}

export interface PlanSkillsEntitlements {
  canCreatePrivateSkills: boolean;
  canViewMarketplaceSkills: boolean;
  canPublishToMarketplace: boolean;
  autoPublishNonDraftSkills: boolean;
  canPriceSkills: boolean;
  canLikeMarketplaceSkills: boolean;
}

export interface PlanAgentsEntitlements {
  canViewOwnPrompts: boolean;
}

export interface PlanLimitsEntitlements {
  maxAgents: number;
  maxBots: number;
  maxConnections: number;
  maxCredentials: number;
  maxBindings: number;
  maxVenueAccounts: number;
  maxConcurrentBacktests: number;
  liveEnabled: boolean;
  /** Resolved plan ceiling for an agent's childAgentLimit (0 = agents cannot create children). */
  childAgentLimitCeiling?: number;
}

export interface PlanBlueprintsEntitlements {
  canViewMarketplaceBlueprints: boolean;
  canLikeMarketplaceBlueprints: boolean;
}

export interface PlanEntitlements {
  skills: PlanSkillsEntitlements;
  agents: PlanAgentsEntitlements;
  blueprints: PlanBlueprintsEntitlements;
  limits: PlanLimitsEntitlements;
}

export const auth = {
  exchange: (code: string) =>
    request<{ token: string }>('/auth/exchange', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  register: (email: string, password: string) =>
    request<{ token: string }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    request<{ token: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  sendLoginLink: (email: string, username?: string, next?: string) =>
    request<{ ok: boolean }>('/auth/send-login-link', {
      method: 'POST',
      body: JSON.stringify({ email, ...(username ? { username } : {}), ...(next ? { next } : {}) }),
    }),
  me: (signal?: AbortSignal) => request<MeResponse>('/auth/me', signal ? { signal } : undefined),
  linkTelegram: (body: { returnTo?: string } = {}) => request<TelegramLinkResponse>('/auth/me/telegram/link', { method: 'POST', body: JSON.stringify(body) }),
  updateMe: (data: { preferredLocale?: string | null; peerMessagingPaused?: boolean; chatAddresses?: ChatAddressInput[]; notificationPreferences?: { sendMessage?: { email?: { enabled: boolean } }; notifications?: { emailFallback?: { enabled: boolean }; push?: { enabled: boolean } } } | null }) =>
    request<MeResponse>('/auth/me', { method: 'PATCH', body: JSON.stringify(data) }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
};

// ---------------------------------------------------------------------------
// AI model settings
// ---------------------------------------------------------------------------

export interface AiAvailableModelProvider {
  provider: string;
  models: AiAvailableModelEntry[];
  isMultiProvider?: boolean;
}

export interface AiAvailableModelEntry {
  id: string;
  pricing?: {
    label: string;
    source: 'openrouter' | 'local';
    inputUsdPer1M?: string;
    outputUsdPer1M?: string;
    requestUsd?: string;
  };
}

export interface AiAvailableModelsResponse {
  providers: AiAvailableModelProvider[];
  /** Operator-configured UI defaults for model selection forms. Null when no operator default is set. */
  defaults: {
    provider: string;
    lightModel: string | null;
    heavyModel: string | null;
  } | null;
}

export interface AiModelSettings {
  provider: string | null;
  lightModel: string | null;
  heavyModel: string | null;
  scoutReasoning: string | null;
  judgeReasoning: string | null;
  adaptScoutReasoning: boolean | null;
  adaptJudgeReasoning: boolean | null;
}

export type AiModelSettingsUpdate =
  | { provider: string; lightModel: string; heavyModel: string; scoutReasoning?: string | null; judgeReasoning?: string | null; adaptScoutReasoning?: boolean | null; adaptJudgeReasoning?: boolean | null }
  | { provider: null; lightModel: null; heavyModel: null; scoutReasoning?: null; judgeReasoning?: null; adaptScoutReasoning?: null; adaptJudgeReasoning?: null };

export interface AiModelSettingsResponse {
  aiModelConfig: AiModelSettings | null;
}

export const ai = {
  availableModels: () => request<AiAvailableModelsResponse>('/ai/available-models'),
  settings: () => request<AiModelSettingsResponse>('/settings/ai-model'),
  updateSettings: (data: AiModelSettingsUpdate) => request<AiModelSettingsResponse>('/settings/ai-model', {
    method: 'PATCH',
    body: JSON.stringify(data),
  }),
};

export interface PushConfigResponse {
  enabled: boolean;
  vapidPublicKey: string | null;
}

export interface PushSubscriptionBody {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSubscriptionCreated {
  subscription: { id: string; createdAt: string };
}

/** Web Push opt-in (081 W6). The server never returns the endpoint or its keys. */
export const push = {
  config: () => request<PushConfigResponse>('/push/config'),
  subscribe: (data: PushSubscriptionBody) => request<PushSubscriptionCreated>('/push/subscriptions', {
    method: 'POST',
    body: JSON.stringify(data),
  }),
  revoke: (id: string) => request<void>(`/push/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------
// Agent Activity (canonical observability contract)
// ---------------------------------------------------------------------------

export type AgentActivityCategory =
  | 'runtime'
  | 'decision'
  | 'tool'
  | 'tick'
  | 'message'
  | 'artifact'
  | 'risk'
  | 'system';

export type AgentActivitySeverity = 'info' | 'warn' | 'critical';

export type AgentActivityEventType =
  | 'runtime.started'
  | 'runtime.unhealthy'
  | 'runtime.recovered'
  | 'runtime.failed'
  | 'decision.accepted'
  | 'decision.rejected'
  | 'message.authored'
  | 'system.alert'
  | 'artifact.published';

export interface AgentActivityEntry {
  id: string;
  agentId: string;
  timestamp: string;
  category: AgentActivityCategory;
  severity: AgentActivitySeverity;
  eventType: AgentActivityEventType;
  title: string;
  summary: string;
  detail: Record<string, unknown>;
  sessionId: string | null;
  direction: string | null;
  processingStatus: string | null;
  correlationId: string | null;
  traceId: string | null;
  /** Present only in dashboard agent-activity responses */
  agentName?: string | null;
}

export interface AgentActivityFeedResponse {
  entries: AgentActivityEntry[];
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export type SkillClass = 'harness' | 'capability';

/** Who chose the agent's effective focus skill; `default` = nobody, the platform picked the first capability skill. */
export type FocusSource = 'creator' | 'agent' | 'default';

export interface Skill {
  id: string;
  slug: string;
  authorId: string | null;
  sourceKind: 'system' | 'user' | 'external';
  /** `harness` skills are always in the agent's prompt and cannot be its focus skill. */
  skillClass: SkillClass;
  publicationStatus: 'draft' | 'private' | 'published' | 'delisted' | 'archived';
  hasStagedRevision: boolean;
  priceCents: number;
  likeCount: number;
  forkCount: number;
  popularityScore: number;
  trendingScore: number;
  isLikedByViewer: boolean;
  isSelectable: boolean;
  selectabilityReason: string;
  /** Phase 4: the skill's ref is in a registered backend's approvedSourceSkillRefs. */
  isBackendApproved: boolean;
  currentRevisionId: string | null;
  currentRevisionVersion: number | null;
  name: string;
  description: string;
  instructions: string;
  promptHint: string | null;
  promptTemplate: string | null;
  requiredTools: string[];
  contextRequirements: string[];
  requiredGuardrails: string[];
  capabilityFamilies: string[];
  suggestedTickIntervalMs: number | null;
  tags: string[];
  dependsOn: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SkillMetrics {
  skillId: string;
  usage90d: number;
  likes90d: number;
  forks90d: number;
  usage30d: number;
  likes30d: number;
  forks30d: number;
  likeCount: number;
  forkCount: number;
  popularityScore: number;
  trendingScore: number;
  updatedAt: string;
}

export interface CreateSkillRequest {
  name: string;
  description: string;
  instructions: string;
  promptHint?: string;
  promptTemplate?: string;
  requiredTools?: string[];
  contextRequirements?: string[];
  requiredGuardrails?: string[];
  capabilityFamilies?: string[];
  suggestedTickIntervalMs?: number;
  tags?: string[];
  priceCents?: number;
  publicationStatus?: 'draft' | 'private' | 'published';
  changeSummary?: string;
}

export interface UpdateSkillRequest {
  name?: string;
  description?: string;
  instructions?: string;
  promptHint?: string | null;
  promptTemplate?: string | null;
  requiredTools?: string[];
  contextRequirements?: string[];
  requiredGuardrails?: string[];
  capabilityFamilies?: string[];
  suggestedTickIntervalMs?: number | null;
  tags?: string[];
  priceCents?: number;
  changeSummary?: string;
}

export interface UpdateSkillResponse extends Skill {
  stagedRevisionId?: string | null;
}

export const skills = {
  create: (payload: CreateSkillRequest) =>
    request<Skill>('/skills', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  list: (params?: {
    scope?: 'mine' | 'marketplace' | 'selectable' | 'admin';
    sourceKind?: 'system' | 'user' | 'external';
    publicationStatus?: 'draft' | 'private' | 'published' | 'delisted' | 'archived';
    sort?: 'popular' | 'trending' | 'newest' | 'price_asc' | 'price_desc';
    priceMin?: number;
    priceMax?: number;
    likedByMe?: boolean;
    tag?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.scope) qs.set('scope', params.scope);
    if (params?.sourceKind) qs.set('sourceKind', params.sourceKind);
    if (params?.publicationStatus) qs.set('publicationStatus', params.publicationStatus);
    if (params?.sort) qs.set('sort', params.sort);
    if (params?.priceMin !== undefined) qs.set('priceMin', String(params.priceMin));
    if (params?.priceMax !== undefined) qs.set('priceMax', String(params.priceMax));
    if (params?.likedByMe !== undefined) qs.set('likedByMe', String(params.likedByMe));
    if (params?.tag) qs.set('tag', params.tag);
    if (params?.q) qs.set('q', params.q);
    if (params?.page !== undefined) qs.set('page', String(params.page));
    if (params?.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ skills: Skill[]; totalCount: number; page: number; pageSize: number; degradation?: { external: string; reason: string } }>(`/skills${query}`);
  },
  listAdminIfAllowed: async () => {
    try {
      return await request<{ skills: Skill[]; totalCount: number; page: number; pageSize: number }>('/skills?scope=admin');
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        return null;
      }
      throw error;
    }
  },
  publish: (id: string, payload?: { revisionId?: string }) =>
    request<Skill>(`/skills/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  update: (id: string, payload: UpdateSkillRequest) =>
    request<UpdateSkillResponse>(`/skills/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  fork: (id: string) =>
    request<Skill>(`/skills/${id}/fork`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  delist: (id: string) =>
    request<Skill>(`/skills/${id}/delist`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  like: (id: string) =>
    request<{ liked: boolean; likeCount: number }>(`/skills/${id}/like`, { method: 'POST', body: JSON.stringify({}) }),
  unlike: (id: string) =>
    request<{ liked: boolean; likeCount: number }>(`/skills/${id}/like`, { method: 'DELETE' }),
  metrics: (id: string) => request<SkillMetrics>(`/skills/${id}/metrics`),
};

// ---------------------------------------------------------------------------
// Agent Tools (discovery endpoint for skill editor)
// ---------------------------------------------------------------------------

export interface AgentToolInfo {
  name: string;
  category: string;
  description: string;
}

export interface AgentToolCategory {
  name: string;
  label: string;
  count: number;
}

export const agentTools = {
  list: (params?: { category?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.category) searchParams.set('category', params.category);
    const query = searchParams.toString();
    return request<{ ok: true; tools: AgentToolInfo[]; categories: AgentToolCategory[] }>(
      `/api/v1/agent-tools${query ? `?${query}` : ''}`,
    );
  },
};

// ---------------------------------------------------------------------------
// Bots (formerly Trading Instances)
// ---------------------------------------------------------------------------

export interface Bot {
  id: string;
  status: 'stopped' | 'running' | 'starting' | 'crashed';
  venueAccountId: string;
  creatorType: string;
  creatorId: string;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
}

export interface BotJournalEvent {
  id: string;
  actorId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface BotJournalSummary {
  botId: string;
  tradeCount: number;
  feesByCurrency: Record<string, string>;
}

// Session item fields are not part of a documented contract yet, so they stay
// untyped and the page reads them defensively.
export type BotSession = Record<string, unknown>;

export interface BotSummary {
  id: string;
  status: 'stopped' | 'running' | 'crashed';
  venue: string;
  venueLabel: string;
  symbol: string;
  openPositionsCount: number;
  lastActivityAt: string | null;
  startedAt: string | null;
  createdAt: string;
}

export interface PresetFromApi {
  key: string;
  name: string;
  description: string;
  strategy: { type: string; decisionMode: 'mechanical' | 'llm' | 'hybrid'; params: Record<string, unknown> };
  risk?: { maxPositionSizePct?: number; stopLossPct?: number };
  execution?: { mode: 'paper' | 'shadow' | 'live' };
}

export const bots = {
  list: () => request<{ bots: Bot[] }>('/bots'),
  get: (id: string) => request<Bot>(`/bots/${id}`),
  create: (data: {
    connectionId: string;
    venue: string;
    symbol: string;
    config: Record<string, unknown>;
  }) => request<Bot>('/bots', { method: 'POST', body: JSON.stringify(data) }),
  updateConfig: (id: string, config: Record<string, unknown>) =>
    request<{ status: string; botId: string }>(`/bots/${id}/config`, { method: 'PATCH', body: JSON.stringify({ config }) }),
  positions: (id: string) => request<{ botId: string; positions: Position[] }>(`/bots/${id}/positions`),
  openPositions: (id: string) => request<{ botId: string; positions: Position[] }>(`/bots/${id}/positions/open`),
  stop: (id: string) =>
    request<{ status: string; botId: string }>(`/bots/${id}/stop`, { method: 'POST' }),
  start: (id: string) =>
    request<{ status: string; botId: string }>(`/bots/${id}/start`, { method: 'POST' }),
  delete: (id: string) =>
    request<void>(`/bots/${id}`, { method: 'DELETE' }),
  journal: (id: string, params: { type?: string; limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.type) qs.set('type', params.type);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ botId: string; events: BotJournalEvent[]; limit: number; offset: number }>(`/bots/${id}/journal${suffix}`);
  },
  journalSummary: (id: string) =>
    request<BotJournalSummary>(`/bots/${id}/journal/summary`),
  sessions: (id: string, params: { limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ botId: string; sessions: BotSession[]; limit: number; offset: number }>(`/bots/${id}/sessions${suffix}`);
  },
  /** Fetch strategy presets for a given style tier */
  getPresets: (style?: string) =>
    request<{ presets: PresetFromApi[] }>(
      `/blueprints/presets${style ? `?style=${encodeURIComponent(style)}` : ''}`,
    ),
};

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

export interface Position {
  id: string;
  botId: string | null;
  actorType: string | null;
  actorId: string | null;
  venueAccountId: string;
  venue: string;
  symbol: string;
  side: 'long' | 'short' | 'flat';
  size: string;
  entryPrice: string;
  realizedPnl: string;
  markSource: string | null;
  openedAt: string;
  closedAt: string | null;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------

export interface JournalEvent {
  id: string;
  actorId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export const journal = {
  query: (params: { actorId?: string; type?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params.actorId) qs.set('actorId', params.actorId);
    if (params.type) qs.set('type', params.type);
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    return request<{ events: JournalEvent[] }>(`/journal?${qs.toString()}`);
  },
};

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

export interface BillingPlanPrice {
  id: string;
  interval: 'month' | 'year';
  displayLabel: string;
  amountCents: number | null;
}

export interface AvailablePlan {
  planId: string;
  prices: BillingPlanPrice[];
}

export interface BillingSubscriptionSummary {
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  trialEnd: string | null;
}

export interface BillingSummary {
  planId: string;
  planLabel: string;
  billingInterval: string | null;
  planLimits: Record<string, unknown> | null;
  hasPaymentCustomer: boolean;
  provider: 'creem' | 'stripe' | 'mock';
  subscription: BillingSubscriptionSummary | null;
  availablePlans: AvailablePlan[];
}

export const billing = {
  summary: () => request<BillingSummary>('/billing/summary'),
  createCheckoutSession: (planId: string, priceId?: string) =>
    request<{ url: string; provider: string }>('/billing/checkout-session', {
      method: 'POST',
      body: JSON.stringify({ planId, priceId }),
    }),
  createPortalSession: () =>
    request<{ url: string }>('/billing/customer-portal', { method: 'POST' }),
  cancelSubscription: () =>
    request<{ success: boolean; cancelAtPeriodEnd: boolean }>('/billing/cancel-subscription', { method: 'POST' }),
  upgradeSubscription: (planId: string, priceId?: string) =>
    request<{ success: boolean; newPlanId: string; provider: string }>('/billing/upgrade-subscription', {
      method: 'POST',
      body: JSON.stringify({ planId, priceId }),
    }),
  usageSummary: () => request<UsageSummaryResponse>('/billing/usage-summary'),
  usageEvents: (filters: UsageEventFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.limit != null) params.set('limit', String(filters.limit));
    if (filters.offset != null) params.set('offset', String(filters.offset));
    if (filters.meterKey) params.set('meterKey', filters.meterKey);
    if (filters.agentId) params.set('agentId', filters.agentId);
    if (filters.sessionId) params.set('sessionId', filters.sessionId);
    if (filters.periodId) params.set('periodId', filters.periodId);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    const qs = params.toString();
    return request<UsageEventsResponse>(`/billing/usage-events${qs ? `?${qs}` : ''}`);
  },
  usageBreakdown: (filters: UsageBreakdownFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.periodId) params.set('periodId', filters.periodId);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    const qs = params.toString();
    return request<UsageBreakdownResponse>(`/billing/usage-breakdown${qs ? `?${qs}` : ''}`);
  },
  ledgerEntries: (filters: LedgerEntriesFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.limit != null) params.set('limit', String(filters.limit));
    if (filters.offset != null) params.set('offset', String(filters.offset));
    if (filters.entryType) params.set('entryType', filters.entryType);
    if (filters.direction) params.set('direction', filters.direction);
    if (filters.periodId) params.set('periodId', filters.periodId);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    const qs = params.toString();
    return request<LedgerEntriesResponse>(`/billing/ledger-entries${qs ? `?${qs}` : ''}`);
  },
  periods: () => request<UsagePeriodsResponse>('/billing/periods'),
  updateSpendCaps: (caps: { softCapCents?: number | null; hardCapCents?: number | null }) =>
    request<{ success: boolean; status: UsageBillingAccount['status'] }>('/billing/spend-caps', {
      method: 'POST',
      body: JSON.stringify(caps),
    }),
  createTopUpCheckoutSession: (packId: string) =>
    request<{ url: string }>('/billing/top-up-checkout-session', {
      method: 'POST',
      body: JSON.stringify({ packId }),
    }),
};

export interface UsageBillingAccount {
  id: string;
  status: 'active' | 'soft_limited' | 'hard_limited' | 'suspended';
  currency: string;
  activePlanId: string;
}

export interface UsagePeriodSummary {
  id: string;
  periodStart: string;
  periodEnd: string;
  includedCreditMicrousd: number;
  usageChargeMicrousd: number;
  creditAppliedMicrousd: number;
  balanceMicrousd: number;
  softCapMicrousd: number | null;
  hardCapMicrousd: number | null;
}

export interface UsageWarning {
  thresholdPct: number;
  reached: boolean;
}

export interface UsageSummaryResponse {
  account: UsageBillingAccount | null;
  currentPeriod: UsagePeriodSummary | null;
  warnings: UsageWarning[];
  topUpPacks?: Array<{ packId: string; cents: number }>;
  byMeter: Record<string, { quantity: number; chargeMicrousd: number }>;
}

export interface UsageEventRecord {
  id: string;
  occurredAt: string;
  meterKey: string;
  quantity: number;
  unit: string;
  chargeMicrousd: number;
  currency: string;
  provider: string | null;
  model: string | null;
  metadata: Record<string, unknown>;
  agent: { id: string; name: string } | null;
  session: { id: string; status: string | null } | null;
}

export interface UsageEventFilters {
  limit?: number;
  offset?: number;
  meterKey?: string;
  agentId?: string;
  sessionId?: string;
  periodId?: string;
  from?: string;
  to?: string;
}

export interface UsageEventsResponse {
  records: UsageEventRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface UsageBreakdownFilters {
  periodId?: string;
  from?: string;
  to?: string;
}

export interface UsageBreakdownResponse {
  byAgent: Array<{ agentId: string; agentName: string; quantity: number; chargeMicrousd: number }>;
  byMeter: Array<{ meterKey: string; quantity: number; chargeMicrousd: number }>;
  bySkill: Array<{ skillId: string; quantity: number }>;
}

export interface BillingLedgerEntry {
  id: string;
  entryType: string;
  direction: 'credit' | 'debit';
  amountMicrousd: number;
  currency: string;
  sourceType: string;
  sourceId: string | null;
  description: string | null;
  createdAt: string;
}

export interface LedgerEntriesFilters {
  limit?: number;
  offset?: number;
  entryType?: string;
  direction?: 'credit' | 'debit';
  periodId?: string;
  from?: string;
  to?: string;
}

export interface LedgerEntriesResponse {
  records: BillingLedgerEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface UsagePeriod {
  id: string;
  status: string;
  periodStart: string;
  periodEnd: string;
  usageChargeMicrousd: number;
  includedCreditMicrousd: number;
  balanceMicrousd: number;
}

export interface UsagePeriodsResponse {
  periods: UsagePeriod[];
}

// --- Agents ---

export interface DecisionApproval {
  id: string;
  shortCode: string;
  userId: string;
  agentId: string;
  actorType: string;
  actorId: string;
  venueAccountId: string;
  authorizationModeSnapshot: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  executionStatus: 'accepted' | 'rejected' | 'error' | null;
  instrumentId: string;
  intent: string;
  targetSize: string;
  limitPrice: string | null;
  stopLoss: string | null;
  takeProfit: string | null;
  confidence: string | null;
  rationaleSummary: string;
  contextHash: string | null;
  proposedPayload: Record<string, unknown>;
  decisionId: string | null;
  planId: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  resolutionSource: 'web' | 'telegram_yes' | 'telegram_no' | 'api' | null;
  lastResolutionAttemptAt: string | null;
  lastResolutionErrorCode: string | null;
  lastResolutionErrorMessage: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalListResponse {
  approvals: DecisionApproval[];
}

export interface ApprovalActionResponse {
  status: string;
  approvalId: string;
  executionStatus: 'accepted' | 'rejected' | 'error' | null;
  message: string;
}

export interface Agent {
  id: string;
  userId: string;
  name: string;
  prompt: string;
  skillIds: string[];
  /** Effective focus skill (the one whose full instructions are in the prompt); null when no capability skill. */
  focusSkillId: string | null;
  focusSource: FocusSource | null;
  status: string;
  pauseState: Record<string, unknown> | null;
  toolPolicy: Record<string, unknown> | null;
  modelPolicy: Record<string, unknown> | null;
  provider: string | null;
  lightModel: string | null;
  heavyModel: string | null;
  costPreset: string | null;
  dailySpendBudgetUsd: number | null;
  dailyLlmTokenBudget: number | null;
  /** WP4 canonical: shared RiskPosture JSONB (nullable fields = operator default). */
  risk?: Record<string, unknown> | null;
  /** WP4 canonical: shared StrategyIdentity JSONB. null/absent for non-trading agents. */
  strategy?: Record<string, unknown> | null;
  /** WP4 canonical: shared ExecutionDefaults JSONB. */
  executionDefaults?: Record<string, unknown> | null;
  /** The agent's own chat address overrides (scope 'agent'), for non-Telegram providers. Telegram is user-level only. */
  chatAddresses: ChatAddressEntry[];
  /** Derived from executionDefaults.mode in API response. Prefer reading executionDefaults directly. */
  executionMode: string | null;
  /** @deprecated Use risk JSONB (risk.dailyMaxLossPct) instead. */
  dailyLossLimit: string | null;
  /** @deprecated Use risk JSONB (risk.maxDrawdownPct) instead. */
  maxDrawdownPct: number | null;
  maxBots: number | null;
  /** @deprecated Use executionDefaults JSONB (executionDefaults.slippageBps) instead. */
  maxSlippageBps: number | null;
  maxOpenPositions: number | null;
  maxPositionSizePct: string | null;
  stopLossPct: string | null;
  stopLossCooldownMs: number | null;
  tickIntervalMs: number | null;
  /** Server-resolved tick (explicit value, or the non-trading default). Null when source is 'unset'. Display only; never write back into the form. */
  effectiveTickIntervalMs?: number | null;
  tickIntervalSource?: 'user' | 'non_trading_default' | 'unset';
  capital: string | null;
  /** false when the Traderton trading profile could not be read: capital/risk/executionDefaults are then absent and must not be written back. Absent = available. */
  tradingProfileAvailable?: boolean;
  style: string | null;
  runtimePolicyOverrides: Record<string, unknown> | null;
  resolvedRuntimePolicy: Record<string, unknown> | null;
  openPositionEscalationToJudgePolicy: string | null;
  technical: Record<string, unknown> | null;
  /** Style-based strategy preset key persisted in unifiedConfig.metadata, or null for custom/none. */
  strategyPreset: string | null;
  /** Human-readable preset name (e.g. "Momentum — Day"), stored alongside the key in metadata. */
  strategyPresetName: string | null;
  /** Per-agent wake source subscriptions. null/absent = all sources are delivered. */
  wakePreferences?: { subscribedSources?: string[] } | null;
  /** Per-agent email delivery override. null = inherit user default. */
  notificationPolicy?: {
    sendMessage?: {
      email?: {
        enabled: boolean;
        source: 'explicit_prompt' | 'explicit_update';
      };
    };
  } | null;
  /** Capability mode: 'intelligence' | 'hybrid'. Derived from unified config. */
  capabilityMode?: string | null;
  /** Hybrid sub-mode: 'mixed' | 'scanner_gated'. Only meaningful when capabilityMode='hybrid'. */
  hybridMode?: string | null;
  /** Platform preset assessment config from unifiedConfig. */
  platformAssessment?: { enabled?: boolean; reviewIntervalMs?: number } | null;
  /** Authorization mode: 'direct' | 'approval_required'. Derived from unified config. */
  authorizationMode?: string | null;
  /** Skill preset identifier persisted in unifiedConfig.metadata. */
  skillPresetId?: string | null;
  /** Permission level: 'restricted' | 'standard' | 'full'. Controls agent container capabilities. */
  permissionLevel?: string | null;
  /** Lineage (001-agent-creating-agents): parent is set for child agents; null for top-level. */
  parentAgentId?: string | null;
  depth?: number;
  creatorType?: 'user' | 'agent' | 'system';
  creatorId?: string | null;
  /** Maximum direct child agents this agent may create; set by the user only. */
  childAgentLimit?: number;
  /** User-set: this agent may give children skills it does not hold. */
  grantAnySkillToChildren?: boolean;
  /** User-set: this agent may give children any of the owner's active connections. */
  grantAnyConnectionToChildren?: boolean;
  createdAt: string;
  updatedAt: string;
  activeSession?: { id: string; status: string; lastHeartbeatAt: string; startedAt: string; startupProgress?: AgentStartupProgress | null } | null;
  /** Paused agents only: stored config differs from what the last start applied. */
  hasPendingConfigChanges?: boolean;
}

/** Phase of a starting session the user can see. Mirrors `StartupProgress['phase']` in @herobids/domain. */
export type AgentStartupProgressPhase = 'waiting_for_capacity' | 'booting';

/** Deadline a starting session is measured against. Mirrors `StartupProgress['reason']` in @herobids/domain. */
export type AgentStartupProgressReason = 'queue_deadline' | 'boot_deadline';

export interface AgentStartupProgress {
  phase: AgentStartupProgressPhase;
  deadline: string;
  reason: AgentStartupProgressReason;
}

/**
 * Why the worker stopped a starting session. Mirrors `StartupDeadlineReason` in @herobids/domain.
 * Null when the session was not stopped during startup.
 */
export type AgentStartupFailureReason = 'start_timeout' | 'queue_deadline' | 'boot_deadline' | 'observation_failure';

/** One run of an agent (GET /agents/:id/sessions), oldest first. */
export interface AgentRuntimeSession {
  id: string;
  startedAt: string;
  status?: string;
  stoppedAt?: string | null;
  startupFailureReason?: AgentStartupFailureReason | null;
}

/** GET /agents/:id/update. `updateAvailable` is null when either side's version is unknown. */
export interface AgentUpdateStatus {
  currentImageRef: string | null;
  currentImageDigest: string | null;
  latestImageRef: string | null;
  latestImageDigest: string | null;
  updateAvailable: boolean | null;
  /** False unless the agent has a running session. */
  updateAllowed: boolean;
  updateBlockedReason: string | null;
  /** The update in flight, else the latest one, or null when the agent was never updated. Absent from an older API. */
  update?: AgentUpdateRecord | null;
}

/** Mirrors AGENT_UPDATE_STATES in @herobids/db. */
export type AgentUpdateState =
  | 'requested' | 'starting_candidate' | 'transferring' | 'verifying' | 'promoting'
  | 'retiring' | 'done' | 'failed' | 'cancelled' | 'update_failed';

/** One update attempt (POST and GET /agents/:id/update[/:updateId], and `update` of the status). Mirrors the API's AgentUpdateDto. */
export interface AgentUpdateRecord {
  id: string;
  agentId: string;
  state: AgentUpdateState;
  /** A bounded code, never runtime error text. For a pre-promotion failure it is an `agent.update_*` code. */
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** Only for `agent.update_workspace_too_large`, and only when the worker recorded them. */
  workspaceBytes?: number;
  workspaceLimitBytes?: number;
}

export interface AgentArtifact {
  id: string;
  agentId: string;
  sessionId: string;
  artifactType: string;
  contentType: string;
  summary: string;
  location?: { bucket?: string; key?: string; url?: string; body?: string } | null;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
}

/** Where a user message or connection request stands in the agent's runtime. */
export type ConversationTurnState = 'queued' | 'working' | 'replied' | 'no_reply' | 'skipped' | 'failed' | 'stale';

export interface AgentConversationTurn {
  message: ConversationTurnState | null;
  connection: ConversationTurnState | null;
}

export type ConversationDeliveryStatus = 'queued' | 'sent' | 'failed' | 'not_applicable' | 'refused';

/** One row of the user-agent thread (GET /agents/:id/conversation). */
export interface AgentConversationMessage {
  id: string;
  senderType: 'user' | 'agent' | 'platform';
  /** The user or agent id; null for platform messages. */
  senderId: string | null;
  channel: 'web' | 'telegram' | 'internal';
  subject: string | null;
  body: string;
  messageClass: string | null;
  deliveryStatus: ConversationDeliveryStatus;
  createdAt: string;
  /** A `queued` row old enough that its publish is presumed lost; sending the same id again re-publishes it. */
  stuck?: boolean;
  /** For a sent user message: whether the agent's runtime has read it yet. Null when unknown or not applicable. */
  receivedByAgent?: boolean | null;
}

export interface AgentConversationPage {
  /** Oldest first. */
  messages: AgentConversationMessage[];
  /** Pass as `before` for the next older page; null at the start of the thread. */
  nextCursor: string | null;
  /** Longest message the server accepts, from operator config. */
  maxMessageChars: number;
}

/** One agent-to-agent thread of an agent (GET /agents/:id/peer-threads), newest first. */
export interface PeerThreadSummary {
  kind: 'agent_agent';
  peerAgentId: string;
  /** Null when the peer agent no longer exists. */
  peerAgentName: string | null;
  lastMessageAt: string | null;
}

export interface PeerThreadsResponse {
  threads: PeerThreadSummary[];
}

/** One agent-to-agent message; `senderId` is the sending agent (the viewed agent or its peer). */
export interface PeerMessage {
  id: string;
  senderType: 'agent';
  senderId: string | null;
  channel: 'internal';
  subject: string | null;
  body: string;
  messageClass: string | null;
  deliveryStatus: ConversationDeliveryStatus;
  createdAt: string;
  stuck: boolean;
  /** Dot-string code (for example `peer.paused`) when `deliveryStatus` is `refused`. */
  refusalReason: string | null;
}

export interface PeerThreadPage {
  kind: 'agent_agent';
  peerAgentId: string;
  peerAgentName: string;
  /** Oldest first. */
  messages: PeerMessage[];
  /** Pass as `before` for the next older page; null at the start of the thread. */
  nextCursor: string | null;
}

export interface AgentSendMessageResult {
  delivered: boolean;
  message: AgentConversationMessage;
}

export interface AgentCompiledPrompt {
  agentId: string;
  judgeSystem: string | null;
  scoutSystem: string | null;
  userContext: string | null;
  judgeUserContext: string | null;
  hybridSystem: string | null;
}

export interface AgentPosition {
  id: string;
  symbol: string;
  venue: string;
  side: string;
  size: string;
  entryPrice: string;
  exitPrice: string | null;
  realizedPnl: string;
  status: 'open' | 'closed';
  openedAt: string;
  closedAt: string | null;
  holdMs: number | null;
}

export interface TradingOutcome {
  totalRealizedPnl: string;
  openPositionCount: number;
  closedPositionCount: number;
  winningClosedCount: number;
}

export interface AgentOutcomes {
  agentId: string;
  outcomes: {
    trading?: TradingOutcome;
  };
}

export interface AgentDocument {
  id: string;
  agentId: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  extractionStatus: 'not_needed' | 'ready' | 'failed';
  lifecycleState: 'staged' | 'materialized' | 'deleted' | 'failed';
  source: 'control_plane' | 'telegram';
  captionOrPrompt: string | null;
  createdAt: string;
}

// Overloaded so callers get a precise return type: the no-family call resolves
// the full per-family list, while a family-scoped call resolves a single
// readiness record. A single arrow with a ternary would collapse both into a
// union and force every caller to narrow (or cast) — the overloads remove that.
function agentCapabilityReadiness(id: string): Promise<{ agentId: string; capabilities: CapabilityReadiness[] }>;
function agentCapabilityReadiness(id: string, family: string): Promise<CapabilityReadiness>;
function agentCapabilityReadiness(
  id: string,
  family?: string,
): Promise<CapabilityReadiness | { agentId: string; capabilities: CapabilityReadiness[] }> {
  return family
    ? request<CapabilityReadiness>(`/agents/${id}/capabilities/${family}/readiness`)
    : request<{ agentId: string; capabilities: CapabilityReadiness[] }>(`/agents/${id}/capabilities/readiness`);
}

export type AgentDeleteScope = 'subtree' | 'agent';

export interface AgentDeleteResult {
  scope: AgentDeleteScope;
  agentCount: number;
  botCount: number;
}

export interface AgentDeleteAgentRef {
  id: string;
  status: string;
}

export interface AgentDeleteScopeCounts {
  agentCount: number;
  botCount: number;
  /** Deleted agents that are not stopped. Delete shuts them down first. */
  shutdownAgents: AgentDeleteAgentRef[];
  /** Agents kept by this scope that are not stopped. Delete is refused until this is empty. */
  blockingAgents: AgentDeleteAgentRef[];
}

export interface AgentDeletePreview {
  availableScopes: AgentDeleteScope[];
  defaultScope: AgentDeleteScope;
  agentCount: number;
  botCount: number;
  scopes: Partial<Record<AgentDeleteScope, AgentDeleteScopeCounts>>;
}

export interface AgentChildAllowance {
  id: string;
  childAgentLimit: number;
  grantAnySkillToChildren: boolean;
  grantAnyConnectionToChildren: boolean;
  childCount: number;
  remainingChildAllowance: number;
}

export const agents = {
  list: () => request<Agent[]>('/agents'),
  get: (id: string) => request<Agent>(`/agents/${id}`),
  riskDefaults: () => request<{ dailyLossLimitDefaultRatio: number; maxOpenPositions: number; maxPositionSizePct: number; stopLossPct: number; stopLossCooldownMs: number; dailyMaxLossPct: number; maxDrawdownPct: number }>('/agents/risk-defaults'),
  create: (data: {
    name?: string;
    prompt?: string;
    skillIds?: string[];
    /** Must be one of `skillIds` and not a harness skill. */
    focusSkillId?: string;
    connectionIds?: string[];
    toolPolicy?: Record<string, unknown>;
    modelPolicy?: Record<string, unknown>;
    provider?: string | null;
    lightModel?: string | null;
    heavyModel?: string | null;
    costPreset?: 'minimal' | 'standard' | 'premium' | 'custom' | null;
    dailySpendBudgetUsd?: number | null;
    executionMode?: string | null;
    risk?: Record<string, unknown> | null;
    executionDefaults?: Record<string, unknown> | null;
    tickIntervalMs?: number | null;
    capital?: string | null;
    style?: string | null;
    runtimePolicyOverrides?: Record<string, unknown> | null;
    openPositionEscalationToJudgePolicy?: 'never' | 'uncovered_or_triggered' | 'always' | null;
    wakePreferences?: { subscribedSources?: string[] } | null;
    notificationPolicy?: { sendMessage: { email: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update' } } } | null;
    capabilityMode?: string | null;
    hybridMode?: string | null;
    platformAssessment?: { enabled?: boolean; reviewIntervalMs?: number } | null;
    technical?: Record<string, unknown> | null;
    strategyPreset?: string | null;
    skillPresetId?: string | null;
    authorizationMode?: 'direct' | 'approval_required' | null;
    /** Sent only when the children skill is selected. */
    grantAnySkillToChildren?: boolean;
    grantAnyConnectionToChildren?: boolean;
  }) =>
    request<Agent>('/agents', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: string, data: {
    name?: string;
    prompt?: string;
    skillIds?: string[];
    /** Omitted = keep the stored focus; null = clear it (platform default applies); a string = the creator's choice. */
    focusSkillId?: string | null;
    connectionIds?: string[];
    toolPolicy?: Record<string, unknown>;
    modelPolicy?: Record<string, unknown>;
    provider?: string | null;
    lightModel?: string | null;
    heavyModel?: string | null;
    costPreset?: 'minimal' | 'standard' | 'premium' | 'custom' | null;
    dailySpendBudgetUsd?: number | null;
    executionMode?: string | null;
    risk?: Record<string, unknown> | null;
    executionDefaults?: Record<string, unknown> | null;
    tickIntervalMs?: number | null;
    capital?: string | null;
    style?: string | null;
    runtimePolicyOverrides?: Record<string, unknown> | null;
    openPositionEscalationToJudgePolicy?: 'never' | 'uncovered_or_triggered' | 'always' | null;
    wakePreferences?: { subscribedSources?: string[] } | null;
    notificationPolicy?: { sendMessage: { email: { enabled: boolean; source: 'explicit_prompt' | 'explicit_update' } } } | null;
    capabilityMode?: string | null;
    hybridMode?: string | null;
    platformAssessment?: { enabled?: boolean; reviewIntervalMs?: number } | null;
    technical?: Record<string, unknown> | null;
    strategyPreset?: string | null;
    skillPresetId?: string | null;
    authorizationMode?: 'direct' | 'approval_required' | null;
  }) =>
    request<Agent>(`/agents/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  delete: (id: string, scope?: AgentDeleteScope) =>
    request<AgentDeleteResult>(`/agents/${id}${buildQuery({ scope })}`, { method: 'DELETE' }),
  deletePreview: (id: string) => request<AgentDeletePreview>(`/agents/${id}/delete-preview`),
  childAllowance: (id: string) => request<AgentChildAllowance>(`/agents/${id}/child-allowance`),
  setChildLimit: (id: string, childAgentLimit: number) =>
    request<{ childAgentLimit: number }>(`/agents/${id}/child-limit`, {
      method: 'PUT',
      body: JSON.stringify({ childAgentLimit }),
    }),
  setChildGrantScope: (id: string, scope: { grantAnySkillToChildren: boolean; grantAnyConnectionToChildren: boolean }) =>
    request<{ grantAnySkillToChildren: boolean; grantAnyConnectionToChildren: boolean }>(`/agents/${id}/child-grant-scope`, {
      method: 'PUT',
      body: JSON.stringify(scope),
    }),
  listDocuments: (agentId: string) =>
    request<AgentDocument[]>(`/agents/${agentId}/documents`),
  uploadDocument: (agentId: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return request<AgentDocument>(
      `/agents/${agentId}/documents`,
      { method: 'POST', body: formData },
    );
  },
  deleteDocument: (agentId: string, documentId: string) =>
    request<void>(`/agents/${agentId}/documents/${documentId}`, { method: 'DELETE' }),
  start: (id: string) =>
    request<{ status: string; sessionId: string }>(`/agents/${id}/start`, { method: 'POST' }),
  pause: (id: string, reason: string) =>
    request<{ status: string }>(`/agents/${id}/pause`, { method: 'POST', body: JSON.stringify({ reason }) }),
  /**
   * 200 `{ status }` for a normal resume. 202 `{ status: 'applying_edits', updateId }` when pending edits are applied
   * through an update. `skipPendingEdits` resumes the old container and keeps the edits pending.
   */
  resume: (id: string, options: { skipPendingEdits?: boolean } = {}) =>
    request<{ status: string; updateId?: string }>(`/agents/${id}/resume`, {
      method: 'POST',
      ...(options.skipPendingEdits ? { body: JSON.stringify({ skipPendingEdits: true }) } : {}),
    }),
  /** Which image the agent runs, which image is latest, and whether an update may start now. */
  updateStatus: (id: string) =>
    request<AgentUpdateStatus>(`/agents/${id}/update`),
  /** Idempotent: while an update is in flight the same update comes back. */
  startUpdate: (id: string) =>
    request<{ update: AgentUpdateRecord }>(`/agents/${id}/update`, { method: 'POST' }),
  getUpdate: (id: string, updateId: string) =>
    request<{ update: AgentUpdateRecord }>(`/agents/${id}/update/${encodeURIComponent(updateId)}`),
  activity: (id: string, limit?: number) =>
    request<unknown[]>(`/agents/${id}/activity${limit ? `?limit=${limit}` : ''}`),
  activityFeed: (id: string, params?: { limit?: number; before?: string }) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.before) qs.set('before', params.before);
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<AgentActivityFeedResponse>(`/agents/${id}/activity-feed${query}`);
  },
  artifacts: (id: string, limit?: number) =>
    request<AgentArtifact[]>(`/agents/${id}/artifacts${limit ? `?limit=${limit}` : ''}`),
  getArtifactDetail: (agentId: string, artifactId: string) =>
    request<AgentArtifact>(`/agents/${agentId}/artifacts/${artifactId}`),
  getArtifactDownloadUrl: (agentId: string, artifactId: string) =>
    `${config.apiBaseUrl}/agents/${agentId}/artifacts/${artifactId}/download`,
  prompt: (id: string) => request<AgentCompiledPrompt>(`/agents/${id}/prompt`),
  sessions: (id: string) => request<AgentRuntimeSession[]>(`/agents/${id}/sessions`),
  decisions: (id: string, limit?: number) =>
    request<unknown[]>(`/agents/${id}/decisions${limit ? `?limit=${limit}` : ''}`),
  conversation: (id: string, options: { limit?: number; before?: string } = {}) =>
    request<AgentConversationPage>(`/agents/${id}/conversation${buildQuery({ limit: options.limit, before: options.before })}`),
  peerThreads: (id: string, limit?: number) =>
    request<PeerThreadsResponse>(`/agents/${id}/peer-threads${buildQuery({ limit })}`),
  peerThread: (id: string, peerAgentId: string, options: { limit?: number; before?: string } = {}) =>
    request<PeerThreadPage>(`/agents/${id}/peer-threads/${encodeURIComponent(peerAgentId)}${buildQuery({ limit: options.limit, before: options.before })}`),
  conversationTurn: (id: string, connectionRequestId?: string) =>
    request<AgentConversationTurn>(`/agents/${id}/conversation-turn${buildQuery({ connectionRequestId })}`),
  /** `clientMessageId` makes a retry of the same message idempotent on the server. `file` is stored as a document. */
  sendMessage: (id: string, message: string, clientMessageId?: string, file?: File) => {
    if (file) {
      const formData = new FormData();
      formData.append('message', message);
      if (clientMessageId) formData.append('clientMessageId', clientMessageId);
      formData.append('file', file);
      return request<AgentSendMessageResult>(`/agents/${id}/message`, { method: 'POST', body: formData });
    }
    return request<AgentSendMessageResult>(`/agents/${id}/message`, {
      method: 'POST',
      body: JSON.stringify(clientMessageId ? { message, clientMessageId } : { message }),
    });
  },
  capabilityReadiness: agentCapabilityReadiness,
  tradingConnections: (id: string) =>
    request<{ agentId: string; family: 'trading'; connections: ConnectionSummary[] }>(`/agents/${id}/capabilities/trading/connections`),
  getConnections: (id: string) =>
    request<{ agentId: string; connections: AgentConnectionEntry[] }>(`/agents/${id}/connections`),
  tradingPositions: (id: string, params?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ agentId: string; family: 'trading'; items: AgentPosition[]; limit: number; offset: number }>(`/agents/${id}/capabilities/trading/positions${query}`);
  },
  presentation: (id: string, family: string, params?: { connectionId?: string; cursor?: string; limit?: number }) => {
    const query = buildQuery({ connectionId: params?.connectionId, cursor: params?.cursor, limit: params?.limit });
    return request<CapabilityPresentation>(`/agents/${id}/capabilities/${family}/presentation${query}`);
  },
  evaluations: {
    eligibility: (agentId: string) =>
      request<{ canEvaluate: boolean; reason?: string }>(`/agents/${agentId}/evaluations/eligibility`),
    list: (agentId: string, opts?: { limit?: number; offset?: number }) =>
      request<EvaluationRunRecord[]>(`/agents/${agentId}/evaluations?limit=${opts?.limit ?? 50}&offset=${opts?.offset ?? 0}`),
    get: (agentId: string, runId: string) =>
      request<EvaluationRunRecord>(`/agents/${agentId}/evaluations/${runId}`),
    trigger: (agentId: string, opts?: { scope?: EvaluationScope; includeNarrative?: boolean; narrativeLlm?: { provider?: string; model: string } }) =>
      request<{ runId: string }>(`/agents/${agentId}/evaluations`, {
        method: 'POST',
        body: JSON.stringify({
          scope: opts?.scope ?? { type: 'latestSession' },
          includeNarrative: opts?.includeNarrative ?? false,
          ...(opts?.narrativeLlm ? { narrativeLlm: opts.narrativeLlm } : {}),
        }),
      }),
    listArtifacts: (agentId: string, runId: string) =>
      request<EvaluationArtifactRef[]>(`/agents/${agentId}/evaluations/${runId}/artifacts`),
    getArtifactUrl: (agentId: string, runId: string, artifactName: string) =>
      `${config.apiBaseUrl}/agents/${agentId}/evaluations/${runId}/artifacts/${artifactName}`,
    getBundleUrl: (agentId: string, runId: string) =>
      `${config.apiBaseUrl}/agents/${agentId}/evaluations/${runId}/artifacts/bundle`,
  },
  platformAssessmentReviews: {
    eligibility: (agentId: string) =>
      request<{ canTrigger: boolean; reason: string | null }>(`/agents/${agentId}/platform-assessment/reviews/eligibility`),
    trigger: (agentId: string, body: { symbols: string[]; venueFamily: string }) =>
      request<PlatformAssessmentReviewTrigger>(`/agents/${agentId}/platform-assessment/reviews`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    getResults: (agentId: string) =>
      request<PlatformAssessmentReviewResults>(`/agents/${agentId}/platform-assessment/reviews/results`),
  },
  approvals: {
    list: (agentId: string, status?: string) => {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      return request<ApprovalListResponse>(`/agents/${agentId}/approvals${qs}`);
    },
    approve: (agentId: string, approvalId: string) =>
      request<ApprovalActionResponse>(`/agents/${agentId}/approvals/${approvalId}/approve`, { method: 'POST' }),
    reject: (agentId: string, approvalId: string) =>
      request<ApprovalActionResponse>(`/agents/${agentId}/approvals/${approvalId}/reject`, { method: 'POST' }),
  },
  outcomes: () => request<{ outcomes: AgentOutcomes[] }>('/agents/outcomes'),
};

// ---------------------------------------------------------------------------
// Platform: Connections
// ---------------------------------------------------------------------------

export interface Connection {
  id: string;
  userId: string;
  credentialId: string | null;
  provider: string;
  label: string;
  status: 'active' | 'revoked';
  meta: Record<string, unknown> | null;
  profile?: Record<string, unknown> | null;
  resolvedVenueAccountId: string | null;
  createdAt: string;
  updatedAt: string;
  assignedAgentCount: number;
  referencingBotCount: number;
  /** Public venue account reference (wallet address, subaccount ID, etc.) */
  venueAccountRef: string | null;
}

export interface AgentConnectionEntry {
  connectionId: string;
  provider: string;
  label: string;
  status: string;
  grantStatus: string;
  profile: Record<string, unknown> | null;
}

export const connections = {
  list: () => request<{ connections: Connection[] }>('/connections'),
  get: (id: string) => request<Connection>(`/connections/${id}`),
  create: (data: { provider: string; label: string; credentialId?: string }) =>
    request<Connection>('/connections', { method: 'POST', body: JSON.stringify(data) }),
  beginOAuth: (provider: string, options?: { returnTo?: string; requestId?: string }) =>
    requestAgainstBase<{ authorizeUrl: string }>(config.apiOrigin, `/connections/oauth/${provider}/authorize`, {
      method: 'POST',
      credentials: 'include',
      ...(options?.returnTo || options?.requestId ? { body: JSON.stringify({ returnTo: options.returnTo, requestId: options.requestId }) } : {}),
    }),
  revoke: (id: string) => request<void>(`/connections/${id}`, { method: 'DELETE' }),
  delete: (id: string) => request<void>(`/connections/${id}?permanent=true`, { method: 'DELETE' }),
};

export const providerCatalog = {
  get: () => request<ProviderCatalogResponse>('/providers/catalog'),
};

// ---------------------------------------------------------------------------
// Platform: Capability Grants
// ---------------------------------------------------------------------------

export interface ConnectionReadiness {
  state: 'unconfigured' | 'provisioning' | 'ready' | 'degraded' | 'revoked';
  reasons: string[];
}

export interface ConnectionSummary {
  connectionId: string;
  provider: string;
  label: string;
  providerRef: string | null;
  profile: Record<string, unknown> | null;
  connectionStatus: 'active' | 'revoked';
  status?: string;
  grantStatus?: string;
  readiness?: ConnectionReadiness;
  family: 'trading';
  createdAt?: string;
  updatedAt?: string;
  grantedAt?: string;
  revokedAt?: string | null;
}

export const capabilities = {
  tradingConnections: () => request<{ family: 'trading'; connections: ConnectionSummary[] }>('/capabilities/trading/connections'),
};

// ---------------------------------------------------------------------------
// Setup: unified provider-link flow
// ---------------------------------------------------------------------------

export interface ProviderSetupResult {
  credential: { id: string; provider: string; label: string; createdAt: string };
  connection: { id: string; provider: string; label: string; status: string; credentialId: string; resolvedVenueAccountId: string | null; createdAt: string };
  wallet?: { address: string; network: string; fundingInstructionId: string; custodyMode: 'direct' };
  /** Outcome of completing the agent connection request this link fulfilled, when one was supplied. */
  connectionRequest?: { requestId: string; status: 'completed' | 'not_completed'; errorCode?: string };
}

export interface ProviderLinkDeleteResult {
  status: 'deleted';
  connectionId: string;
  deleted: {
    connection: boolean;
    venueAccount: boolean;
    credential: boolean;
  };
}

export const setup = {
  providerLink: (data: { provider: string; label: string; credentialMode?: 'manual' | 'generated'; secrets?: Record<string, string>; capability?: 'trading'; requestId?: string }) =>
    request<ProviderSetupResult>('/setup/provider-link', { method: 'POST', body: JSON.stringify(data) }),
  useExistingConnection: (requestId: string, connectionId: string) =>
    request<{ status: string; agentId: string }>(`/setup/connection-requests/${requestId}/use-existing`, {
      method: 'POST',
      body: JSON.stringify({ connectionId }),
    }),
  declineConnectionRequest: (requestId: string) =>
    request<{ status: 'declined' }>(`/setup/connection-requests/${requestId}/decline`, { method: 'POST' }),
  deleteProviderLink: (connectionId: string) =>
    request<ProviderLinkDeleteResult>(`/setup/provider-link/${connectionId}`, { method: 'DELETE' }),
};

// ---------------------------------------------------------------------------
// Platform: Readiness
// ---------------------------------------------------------------------------

export interface CapabilityReadiness {
  family: string;
  state: 'unconfigured' | 'provisioning' | 'ready' | 'degraded' | 'revoked';
  connectionReadiness: 'unconfigured' | 'provisioning' | 'ready' | 'degraded' | 'revoked';
  agentEligibility: 'eligible' | 'ineligible';
  effectiveReady: boolean;
  connectionId?: string;
  reasons: string[];
  detail?: Record<string, unknown>;
}

export type CapabilityPresentationEmphasis = 'neutral' | 'positive' | 'negative' | 'warning';

/** Relative visual weight the web uses to lay out an attribute or feed. */
export type CapabilityProminence = 'primary' | 'secondary';

/**
 * A single display cell. `value` is the already-formatted English string the
 * web renders VERBATIM — the web never parses, re-formats, or inspects it to
 * derive meaning. `valueKey` (with optional `valueParams`) lets the web swap in
 * a localized string when the key is present in its catalog, falling back to
 * `value` otherwise. `emphasis` is the only semantic signal the web acts on,
 * mapping to a theme token (text colour only).
 */
export interface CapabilityCell {
  value: string;
  valueKey?: string;
  valueParams?: Record<string, string>;
  emphasis?: CapabilityPresentationEmphasis;
}

export interface CapabilityFeedColumn {
  key: string;
  label: string;
  labelKey?: string;
  align: 'start' | 'end';
  format: 'text' | 'timestamp';
}

export interface CapabilityAttribute {
  key: string;
  label: string;
  value: string;
  emphasis?: CapabilityPresentationEmphasis;
  labelKey?: string;
  valueKey?: string;
  valueParams?: Record<string, string>;
  prominence?: CapabilityProminence;
}

export interface CapabilityFeedItem {
  id: string;
  title: string;
  detail?: string;
  occurredAt: string;
  emphasis?: CapabilityPresentationEmphasis;
  cells?: Record<string, CapabilityCell>;
  titleKey?: string;
  badge?: CapabilityCell;
  /** App-relative path the row links to. Built by the server; the web follows it as-is. */
  href?: string;
}

export interface CapabilityFeed {
  key: string;
  label: string;
  items: CapabilityFeedItem[];
  nextCursor?: string;
  labelKey?: string;
  prominence?: CapabilityProminence;
  columns?: CapabilityFeedColumn[];
  /** Plain-language message the web shows in place of an empty table. */
  emptyMessage?: string;
  /** Catalog key for `emptyMessage`; the web localizes it and falls back to `emptyMessage`. */
  emptyMessageKey?: string;
}

export interface CapabilityConnection {
  id: string;
  label: string;
  state: 'ready' | 'unavailable';
}

export interface CapabilityPresentation {
  family: string;
  connection: CapabilityConnection | null;
  attributes: CapabilityAttribute[];
  feeds: CapabilityFeed[];
}

// ---------------------------------------------------------------------------
// Platform: WebSocket event envelope
// ---------------------------------------------------------------------------

export interface PlatformEventEnvelope {
  id: string;
  timestamp: string;
  actorType: 'user' | 'agent' | 'platform';
  actorId: string;
  capabilityFamily?: string;
  connectionId?: string;
  eventType: string;
  payload: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export interface AdminStatsResponse {
  version: string;
  postgres: 'ok' | 'timeout' | 'error';
  redis: 'ok' | 'timeout' | 'error';
  counts: {
    users: number;
    bots: number;
    agents: number;
    runningSessions: number;
    runningContainers: number | null;
    failedWebhooks: number;
    newUsersLast24h: number;
    newAgentsLast24h: number;
  };
}

export interface ServerHealthSnapshot {
  serverType: 'control-plane' | 'agent-server' | 'browser-pool' | 'trading';
  serverId: string;
  hostname: string;
  memory: { totalBytes: number; usedBytes: number; freeBytes: number };
  disk: { totalBytes: number; usedBytes: number; freeBytes: number } | null;
  cpuPct: number | null;
  loadAvg: [number, number, number];
  uptimeSeconds: number;
  version: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
}

export interface AdminServersResponse {
  servers: Record<string, ServerHealthSnapshot[]>;
}

/** Cluster agent-capacity snapshot (GET /admin/capacity). `capacity` is null when not reporting. */
export interface ClusterCapacitySnapshot {
  readyAgentNodes: number;
  maxAgentNodes: number;
  freeSlots: number;
  freeMemoryMb: number;
  totalMemoryMb: number;
  agentMemoryReservationMb: number;
  agentCpuReservationMhz: number;
  updatedAt: string;
}

export interface AdminCapacityResponse {
  capacity: ClusterCapacitySnapshot | null;
}

export interface AdminUserRow {
  id: string;
  email: string;
  displayName: string | null;
  planId: string;
  isAdmin: boolean;
  createdAt: string;
  botCount: number;
  agentCount: number;
}

export interface AdminWebhookRow {
  id: string;
  eventType: string;
  status: string;
  error: string | null;
  processedAt: string;
}

export interface AdminContainer {
  Id: string;
  Names: string[];
  Image: string;
  Status: string;
  State: string;
  Created: number;
  /** Writable layer size in bytes (only populated when Docker socket is accessible). */
  SizeRw?: number;
  /** Total container filesystem size in bytes (only populated when Docker socket is accessible). */
  SizeRootFs?: number;
}

export interface AdminSession {
  id: string;
  agentId: string;
  /** Human-readable agent name for dashboard display. */
  agentName?: string | null;
  cpuPct: number | null;
  memoryBytes: number | null;
  status: string;
}

export interface AdminMarketDataOverview {
  discovery: {
    snapshotId: string;
    leaderWorkerId: string;
    capturedAt: string;
    networks: string[];
    tokenCount: number;
    pollIntervalMs: number;
    nextPollDueAt: string;
    sourceStats: Record<string, { ok: boolean; freshness: string; tokenCount: number; networkCounts: Record<string, number> }>;
  } | null;
  regimeSnapshots: Record<string, {
    benchmarkSymbol: string;
    evaluatedAt: string;
    freshness: { state: string; ageMs: number };
    pass: boolean;
    reasons: string[];
  } | null>;
  lastError: { source: string; benchmarkSymbol?: string; occurredAt: string } | null;
}

export interface AdminProviderCounters {
  success?: number;
  failure?: number;
  lastSuccessAt?: string | null;
  freshnessModeFresh?: number;
  freshnessModeCached?: number;
  rateLimitWaitCount?: number;
  rateLimitThrottleCount?: number;
}

export interface AdminProviderRequestClass {
  requestClass: string;
  requestsPerMinute: number;
  burstCapacity: number;
  maxWaitMs: number;
  cacheTtlMs: number;
  /** Per-request-class counters keyed as "provider:requestClass" in the worker. */
  counters: AdminProviderCounters;
}

export interface AdminProviderRow {
  name: string;
  configured: boolean;
  enabled: boolean;
  unwired: boolean;
  requestClasses: AdminProviderRequestClass[];
}

export const admin = {
  stats: () => request<AdminStatsResponse>('/admin/stats'),
  servers: () => request<AdminServersResponse>('/admin/servers'),
  capacity: () => request<AdminCapacityResponse>('/admin/capacity'),
  users: (params?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ users: AdminUserRow[]; total: number; limit: number; offset: number }>(`/admin/users${query}`);
  },
  containers: () => request<{ containers: AdminContainer[] | null; sessions: AdminSession[]; error?: string }>('/admin/containers'),
  promoteUser: (id: string) => request<{ user: { id: string; email: string; isAdmin: boolean } }>(`/admin/users/${id}/promote`, { method: 'POST' }),
  revokeAdmin: (id: string) => request<{ user: { id: string; email: string; isAdmin: boolean } }>(`/admin/users/${id}/admin`, { method: 'DELETE' }),
  webhooks: (params?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    if (params?.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ webhooks: AdminWebhookRow[]; total: number; limit: number; offset: number }>(`/admin/billing/webhooks${query}`);
  },
  marketDataOverview: () => request<AdminMarketDataOverview>('/admin/market-data/overview'),
  marketDataProviders: () => request<{ providers: AdminProviderRow[] }>('/admin/market-data/providers'),
};

// ---------------------------------------------------------------------------
// Blueprints (marketplace)
// ---------------------------------------------------------------------------

import type {
  BlueprintBrowseParams,
  BlueprintBrowseResponse,
  BlueprintDetail,
  BlueprintInstantiatePreviewRequest,
  BlueprintInstantiatePreviewResponse,
  BlueprintInstantiateRequest,
  BlueprintInstantiateResponse,
  CreateBlueprintBody,
  CreateRevisionBody,
} from './blueprint-types.js';

export { type BlueprintSummary, type BlueprintDetail } from './blueprint-types.js';

export const blueprints = {
  /** Archive a blueprint (must be delisted first). */
  archive: (id: string) =>
    request<{ id: string; publicationStatus: string; archivedAt: string | null; delistedAt: string | null; updatedAt: string }>(
      `/blueprints/${id}/archive`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** Browse published blueprints with cursor pagination, filters, and sort. */
  browse: (params: BlueprintBrowseParams = {}) => {
    const qs = new URLSearchParams();
    if (params.kind) qs.set('kind', params.kind);
    if (params.strategyType) qs.set('strategyType', params.strategyType);
    if (params.style) qs.set('style', params.style);
    if (params.venueType) qs.set('venueType', params.venueType);
    if (params.tags && params.tags.length > 0) qs.set('tags', params.tags.join(','));
    if (params.sort) qs.set('sort', params.sort);
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return request<BlueprintBrowseResponse>(`/blueprints${query}`);
  },

  /** Create a new blueprint from scratch. */
  create: (body: CreateBlueprintBody) =>
    request<BlueprintDetail>('/blueprints', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Create a draft blueprint from an existing agent. */
  createFromAgent: (
    agentId: string,
    body: { name?: string; description?: string; tags?: string[] },
  ) =>
    request<BlueprintDetail>(`/agents/${agentId}/blueprints`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Create a draft blueprint from an existing bot. */
  createFromBot: (
    botId: string,
    body: { name?: string; description?: string; tags?: string[] },
  ) =>
    request<BlueprintDetail>(`/bots/${botId}/blueprints`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Create a new revision (edit) of an existing blueprint. */
  createRevision: (blueprintId: string, body: CreateRevisionBody) =>
    request<BlueprintDetail>(`/blueprints/${blueprintId}/revisions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Delete a draft blueprint. */
  delete: (id: string) =>
    request<{ ok: boolean }>(`/blueprints/${id}`, {
      method: 'DELETE',
    }),

  /** Delist a published blueprint — removes it from the marketplace. */
  delist: (id: string) =>
    request<{ id: string; publicationStatus: string; delistedAt: string | null; updatedAt: string }>(
      `/blueprints/${id}/delist`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** Return an archived or delisted blueprint back to draft. */
  draft: (id: string) =>
    request<{ id: string; publicationStatus: string; updatedAt: string }>(
      `/blueprints/${id}/draft`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** Fork a blueprint. Auto-generates an idempotency key if not provided. */
  fork: (id: string, body?: { revisionId?: string; edits?: Record<string, unknown> }, idempotencyKey?: string) => {
    const key = idempotencyKey ?? crypto.randomUUID();
    return request<BlueprintDetail>(`/blueprints/${id}/fork`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
      headers: { 'Idempotency-Key': key },
    });
  },

  /** Get a single blueprint with its full revision payload. */
  get: (id: string, revisionId?: string) => {
    const qs = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : '';
    return request<BlueprintDetail>(`/blueprints/${id}${qs}`);
  },

  /** Confirm an instantiation — creates a stopped actor with attribution. Idempotent. */
  instantiate: (
    blueprintId: string,
    body: BlueprintInstantiateRequest,
    idempotencyKey: string,
  ) =>
    request<BlueprintInstantiateResponse>(
      `/blueprints/${blueprintId}/instantiate`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Idempotency-Key': idempotencyKey },
      },
    ),

  /** Like a blueprint. Uses PUT (idempotent). */
  like: (id: string) =>
    request<{ liked: boolean; likeCount: number }>(`/blueprints/${id}/like`, {
      method: 'PUT',
      body: JSON.stringify({}),
    }),

  /** Preview what an instantiation will look like — read-only, writes nothing. */
  previewInstantiation: (blueprintId: string, body: BlueprintInstantiatePreviewRequest) =>
    request<BlueprintInstantiatePreviewResponse>(
      `/blueprints/${blueprintId}/instantiate/preview`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  /** Return a published blueprint back to private. */
  private: (id: string) =>
    request<{ id: string; publicationStatus: string; updatedAt: string }>(
      `/blueprints/${id}/private`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** Publish a draft blueprint with optimistic concurrency control. */
  publish: (id: string, body: { expectedCurrentRevisionId: string }) =>
    request<BlueprintDetail>(`/blueprints/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Unlike a blueprint. Uses DELETE. */
  unlike: (id: string) =>
    request<{ liked: boolean; likeCount: number }>(`/blueprints/${id}/like`, {
      method: 'DELETE',
    }),
};

