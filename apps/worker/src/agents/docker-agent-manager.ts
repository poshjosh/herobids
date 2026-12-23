import { createLogger } from '../logger.js';
import type { BrowserProfilesYaml, RuntimeDescriptor, RuntimeReconcileResult, PermissionLevel } from '@herobids/domain';
import type { AgentRepository } from '@herobids/db';
import type { PlatformAlertService } from '../alerting/platform-alert-service.js';
import { PLATFORM_ALERT_EVENTS } from '../alerting/platform-alert-service.js';
import { resolveAgentLlmTimeoutMs } from './runtime-lifecycle.js';
import { buildBrowserProfileJson } from './browser-profile-payload.js';
import { computeTarWorkspaceManifest } from './workspace-manifest.js';
import type { WorkspaceManifestEntry } from '@herobids/domain';

const WORKSPACE_PATH = '/workspace';
const WORKSPACE_TRANSFER_TIMEOUT_MS = 10 * 60_000;

/** Canonical container name of an agent's live runtime. */
export function canonicalContainerName(agentId: string): string {
  return `herobids-agent-${agentId}`;
}

/** Non-canonical container name for an in-place update candidate (plan 8.1). */
export function candidateContainerName(agentId: string, updateShortId: string): string {
  return `herobids-agent-${agentId}-${updateShortId}`;
}

/** Listener invoked when a container termination is detected. */
export type DockerTerminationListener = (
  agentId: string,
  sessionId: string | undefined,
  reason: string,
) => void;

const logger = createLogger('docker-agent-manager');

export interface DockerAgentManagerConfig {
  /** Docker API URL via docker-socket-proxy. Default: tcp://docker-proxy:2375 */
  dockerHost: string;
  /** Docker network the agent container joins. Default: herobids_default */
  dockerNetwork: string;
  /** Docker image used for agent containers. Default: herobids-agent:latest */
  agentImage: string;
  /** Redis URL injected into agent container env */
  redisUrl: string;
  /** LLM provider name injected into agent container env (e.g. 'openrouter', 'anthropic') */
  llmProvider?: string;
  /** LLM base URL injected into agent container env */
  llmBaseUrl?: string;
  /** LLM model injected into agent container env */
  llmModel?: string;
  /** Max tokens per LLM call injected into agent container env */
  llmMaxTokens?: number;
  /** LLM call timeout in ms injected into agent container env */
  llmTimeoutMs?: number;
  /** llm.timeoutMsPerOutputToken and llm.maxCallTimeoutMs: scale LLM_TIMEOUT_MS to the agent's largest output limit */
  llmTimeoutMsPerOutputToken?: number;
  llmMaxCallTimeoutMs?: number;
  /** Agent reasoning loop interval in ms injected into agent container env */
  llmTickIntervalMs?: number;
  /** Agent heartbeat cadence in ms injected into agent container env */
  llmHeartbeatIntervalMs?: number;
  /** Operator-configured server cost per hour injected into the agent container env */
  llmServerCostUsdPerHour?: number;
  /** Optional trading hours gate configuration for the agent runtime */
  llmTradingHoursJson?: string;
  /** Full operator-validated market-data config forwarded to the agent runtime */
  marketDataConfigJson?: string;
  /** Full operator agentRuntime config (policy, budgets, thresholds) forwarded to the agent runtime */
  agentRuntimeConfigJson: string;
  /** OpenRouter provider controls (JSON) forwarded to the agent runtime for privacy enforcement */
  openRouterProviderControlsJson?: string;
  /** Market data: DexScreener base URL */
  marketDataDexscreenerBaseUrl?: string;
  /** Market data: DexScreener requests per minute */
  marketDataDexscreenerRpm?: number;
  /** Market data: Binance base URL */
  marketDataBinanceBaseUrl?: string;
  /** Market data: Binance requests per minute */
  marketDataBinanceRpm?: number;
  /** Market data: request timeout ms */
  marketDataTimeoutMs?: number;
  /** Database URL forwarded to the agent container for direct DB access (list_bots, etc.). */
  databaseUrl?: string;
  /** Memory limit per agent container in MB. Default: 512 */
  memoryLimitMb?: number;
  /** CPU shares per agent container. Default: 512 */
  cpuShares?: number;
  /** Tmpfs size limit for /tmp in MB. Default: 100 */
  tempStorageMb?: number;
  /** Max number of processes (PIDs) inside the container. Default: 10 */
  maxProcesses?: number;
  /** Called after a container crash is confirmed and the DB is updated. */
  onAgentCrashed?: (agentId: string, sessionId?: string) => Promise<void>;
  /** Serialised external skills config (JSON) forwarded to agent containers. */
  externalSkillsConfigJson?: string;
  /** Serialised resolved trading backend (ResolvedExternalBackend JSON, carries the HMAC secret) forwarded to agent containers. */
  externalBackendConfigJson?: string;
  /**
   * Loaded config/browser-profiles.yaml; each agent's own profile is forwarded as BROWSER_PROFILE_JSON.
   * Optional on purpose: the manager only builds its own env on the legacy path (no `overrides.envVars`).
   * Production launches pass the env built from the required AgentEnvConfig.browserProfiles.
   */
  browserProfiles?: BrowserProfilesYaml;
  /** Browser pool URL forwarded to agent containers when browser pool is enabled. */
  browserPoolUrl?: string;
  /** Browserless API key forwarded to agent containers when browser pool is enabled. */
  browserPoolApiKey?: string;
  /**
   * Pre-resolved IP address for the browser pool hostname.
   * Docker service names cannot resolve inside the sandbox network namespace.
   */
  browserPoolResolvedHost?: string;
}

export interface DockerContainerSpec {
  agentId: string;
  sessionId: string;
  agentConfig: Record<string, unknown>;
  runtimeDescriptor?: RuntimeDescriptor;
  toolPolicy: Record<string, unknown>;
  /** Agent permission level — also present inside agentConfig, surfaced here for documentation clarity. */
  permissionLevel?: PermissionLevel;
}

/**
 * Overrides for individual launch-time values.
 * When provided, these take precedence over construction-time config.
 * Used by {@link DockerRuntimeAdapter} to pass through port-level config.
 */
export interface DockerStartOverrides {
  /** Pre-built env strings in Docker format (`KEY=VALUE`). */
  envVars?: string[];
  /** Pre-built metadata labels. */
  labels?: Record<string, string>;
  /** Resource overrides. */
  resources?: {
    memoryLimitMb?: number;
    cpuShares?: number;
    tempStorageMb?: number;
    maxProcesses?: number;
  };
  /** Container image override. */
  image?: string;
  /** Docker network override. */
  network?: string;
  /** Container name override. Defaults to the canonical `herobids-agent-{agentId}`. */
  name?: string;
}

/**
 * DockerAgentManager — launches, stops, and reconciles agent containers.
 *
 * Communicates with Docker via a socket-proxy (restricted API surface).
 * Each agent runs in an isolated container named `herobids-agent-{agentId}`.
 *
 * In production this is the `docker` runtime mode. The stub mode in
 * AgentRuntimeLauncher remains for local dev without Docker available.
 */
export class DockerAgentManager {
  private readonly dockerApiBase: string;
  private readonly network: string;
  private readonly image: string;
  private readonly redisUrl: string;
  private readonly llmProvider: string | undefined;
  private readonly llmBaseUrl: string | undefined;
  private readonly llmModel: string | undefined;
  private readonly llmMaxTokens: number | undefined;
  private readonly llmTimeoutMs: number | undefined;
  private readonly llmTimeoutMsPerOutputToken: number | undefined;
  private readonly llmMaxCallTimeoutMs: number | undefined;
  private readonly llmTickIntervalMs: number | undefined;
  private readonly llmHeartbeatIntervalMs: number | undefined;
  private readonly llmServerCostUsdPerHour: number | undefined;
  private readonly llmTradingHoursJson: string | undefined;
  private readonly marketDataConfigJson: string | undefined;
  private readonly agentRuntimeConfigJson: string;
  private readonly openRouterProviderControlsJson: string | undefined;
  private readonly marketDataDexscreenerBaseUrl: string | undefined;
  private readonly marketDataDexscreenerRpm: number | undefined;
  private readonly marketDataBinanceBaseUrl: string | undefined;
  private readonly marketDataBinanceRpm: number | undefined;
  private readonly marketDataTimeoutMs: number | undefined;
  private readonly databaseUrl: string | undefined;
  private readonly externalSkillsConfigJson: string | undefined;
  private readonly externalBackendConfigJson: string | undefined;
  private readonly browserProfiles: BrowserProfilesYaml | undefined;
  private readonly browserPoolUrl: string | undefined;
  private readonly browserPoolApiKey: string | undefined;
  private readonly browserPoolResolvedHost: string | undefined;
  private readonly memoryBytes: number;
  private readonly cpuShares: number;
  private readonly tempStorageMb: number;
  private readonly maxProcesses: number;
  private readonly onAgentCrashed?: (agentId: string, sessionId?: string) => Promise<void>;
  private readonly terminationListeners: DockerTerminationListener[] = [];

  private eventStreamAbort: AbortController | null = null;

  constructor(
    _config: DockerAgentManagerConfig,
    private readonly agentRepo: AgentRepository,
    private readonly platformAlerts?: PlatformAlertService,
  ) {
    const rawHost = _config.dockerHost;
    this.dockerApiBase = rawHost.startsWith('http')
      ? rawHost
      : rawHost.startsWith('tcp://')
        ? rawHost.replace(/^tcp:\/\//, 'http://')
        : `http://${rawHost}`;
    this.network = _config.dockerNetwork;
    this.image = _config.agentImage;
    this.redisUrl = _config.redisUrl;
    this.llmProvider = _config.llmProvider;
    this.llmBaseUrl = _config.llmBaseUrl;
    this.llmModel = _config.llmModel;
    this.llmMaxTokens = _config.llmMaxTokens;
    this.llmTimeoutMs = _config.llmTimeoutMs;
    this.llmTimeoutMsPerOutputToken = _config.llmTimeoutMsPerOutputToken;
    this.llmMaxCallTimeoutMs = _config.llmMaxCallTimeoutMs;
    this.llmTickIntervalMs = _config.llmTickIntervalMs;
    this.llmHeartbeatIntervalMs = _config.llmHeartbeatIntervalMs;
    this.llmServerCostUsdPerHour = _config.llmServerCostUsdPerHour;
    this.llmTradingHoursJson = _config.llmTradingHoursJson;
    this.marketDataConfigJson = _config.marketDataConfigJson;
    this.agentRuntimeConfigJson = _config.agentRuntimeConfigJson;
    this.openRouterProviderControlsJson = _config.openRouterProviderControlsJson;
    this.marketDataDexscreenerBaseUrl = _config.marketDataDexscreenerBaseUrl;
    this.marketDataDexscreenerRpm = _config.marketDataDexscreenerRpm;
    this.marketDataBinanceBaseUrl = _config.marketDataBinanceBaseUrl;
    this.marketDataBinanceRpm = _config.marketDataBinanceRpm;
    this.marketDataTimeoutMs = _config.marketDataTimeoutMs;
    this.databaseUrl = _config.databaseUrl;
    this.externalSkillsConfigJson = _config.externalSkillsConfigJson;
    this.externalBackendConfigJson = _config.externalBackendConfigJson;
    this.browserProfiles = _config.browserProfiles;
    this.browserPoolUrl = _config.browserPoolUrl;
    this.browserPoolApiKey = _config.browserPoolApiKey;
    this.browserPoolResolvedHost = _config.browserPoolResolvedHost;
    this.memoryBytes = (_config.memoryLimitMb ?? 512) * 1024 * 1024;
    this.cpuShares = _config.cpuShares ?? 512;
    this.tempStorageMb = _config.tempStorageMb ?? 100;
    this.maxProcesses = _config.maxProcesses ?? 10;
    this.onAgentCrashed = _config.onAgentCrashed;
  }

  /**
   * Start an agent container.
   *
   * If a container with the same name already exists (running or stopped),
   * force-remove it first so Docker name reuse cannot fail with 409.
   *
   * @param spec Agent/session identifiers and config payloads.
   * @param overrides Optional per-launch overrides. When provided, these
   *   take precedence over construction-time config for env, labels,
   *   resources, image, and network.
   */
  async start(
    spec: DockerContainerSpec,
    overrides?: DockerStartOverrides,
  ): Promise<{ containerId: string; name: string; imageRef: string; imageDigest: string | null }> {
    const name = overrides?.name ?? `herobids-agent-${spec.agentId}`;

    // Remove any existing container with the same name to allow restart
    await this.removeExistingContainer(name);

    // Resolve effective image, network, and resources — overrides win.
    const effectiveImage = overrides?.image ?? this.image;
    const effectiveNetwork = overrides?.network ?? this.network;
    const effectiveMemoryMb = overrides?.resources?.memoryLimitMb ?? (this.memoryBytes / (1024 * 1024));
    const effectiveCpuShares = overrides?.resources?.cpuShares ?? this.cpuShares;
    const effectiveTempStorageMb = overrides?.resources?.tempStorageMb ?? this.tempStorageMb;
    const effectiveMaxProcesses = overrides?.resources?.maxProcesses ?? this.maxProcesses;

    // Env: overrides take full precedence; when absent, build internally.
    const env: string[] = overrides?.envVars ?? (() => {
      const agentConfigJson = JSON.stringify({
        ...spec.agentConfig,
        ...(spec.runtimeDescriptor ? { runtimeDescriptor: spec.runtimeDescriptor } : {}),
      });
      const toolPolicyJson = JSON.stringify(spec.toolPolicy);
      const browserProfileJson = buildBrowserProfileJson(this.browserProfiles, spec.agentId);
      const llmTimeoutMs = resolveAgentLlmTimeoutMs({
        llmTimeoutMs: this.llmTimeoutMs,
        llmTimeoutMsPerOutputToken: this.llmTimeoutMsPerOutputToken,
        llmMaxCallTimeoutMs: this.llmMaxCallTimeoutMs,
      }, spec.agentConfig);

      return [
        `REDIS_URL=${this.redisUrl}`,
        `AGENT_ID=${spec.agentId}`,
        `SESSION_ID=${spec.sessionId}`,
        `AGENT_CONFIG=${agentConfigJson}`,
        `TOOL_POLICY=${toolPolicyJson}`,
        ...(this.llmProvider ? [`LLM_PROVIDER=${this.llmProvider}`] : []),
        ...(this.llmBaseUrl ? [`LLM_BASE_URL=${this.llmBaseUrl}`] : []),
        ...(this.llmModel ? [`LLM_MODEL=${this.llmModel}`] : []),
        ...(this.llmMaxTokens != null ? [`LLM_MAX_TOKENS=${this.llmMaxTokens}`] : []),
        ...(llmTimeoutMs != null ? [`LLM_TIMEOUT_MS=${llmTimeoutMs}`] : []),
        ...(this.llmTimeoutMs != null ? [`LLM_BASE_TIMEOUT_MS=${this.llmTimeoutMs}`] : []),
        ...(this.llmTickIntervalMs != null ? [`TICK_INTERVAL_MS=${this.llmTickIntervalMs}`] : []),
        ...(this.llmHeartbeatIntervalMs != null ? [`HEARTBEAT_INTERVAL_MS=${this.llmHeartbeatIntervalMs}`] : []),
        ...(this.llmServerCostUsdPerHour != null ? [`LLM_SERVER_COST_USD_PER_HOUR=${this.llmServerCostUsdPerHour}`] : []),
        ...(this.llmTradingHoursJson ? [`TRADING_HOURS_JSON=${this.llmTradingHoursJson}`] : []),
        ...(this.marketDataConfigJson ? [`MARKET_DATA_CONFIG_JSON=${this.marketDataConfigJson}`] : []),
        `AGENT_RUNTIME_CONFIG_JSON=${this.agentRuntimeConfigJson}`,
        ...(this.openRouterProviderControlsJson ? [`OPENROUTER_PROVIDER_CONTROLS=${this.openRouterProviderControlsJson}`] : []),
        'AGENT_WORKSPACE_ROOT=/workspace',
        ...(this.marketDataDexscreenerBaseUrl && this.marketDataBinanceBaseUrl ? [`MARKET_DATA_CONFIGURED=1`] : []),
        ...(this.marketDataDexscreenerBaseUrl ? [`DEXSCREENER_BASE_URL=${this.marketDataDexscreenerBaseUrl}`] : []),
        ...(this.marketDataDexscreenerRpm != null ? [`DEXSCREENER_RPM=${this.marketDataDexscreenerRpm}`] : []),
        ...(this.marketDataBinanceBaseUrl ? [`BINANCE_BASE_URL=${this.marketDataBinanceBaseUrl}`] : []),
        ...(this.marketDataBinanceRpm != null ? [`BINANCE_RPM=${this.marketDataBinanceRpm}`] : []),
        ...(this.marketDataTimeoutMs != null ? [`MARKET_DATA_TIMEOUT_MS=${this.marketDataTimeoutMs}`] : []),
        ...((() => {
          const dbUrl = this.databaseUrl ?? process.env['DATABASE_URL'];
          if (!dbUrl) {
            throw new Error(
              `DATABASE_URL not available — agent container ${spec.agentId} cannot launch. ` +
              'Direct DB access is required for list_bots, get_bot_status, and other agent tools.',
            );
          }
          return [`DATABASE_URL=${dbUrl}`];
        })()),
        ...(process.env['LLM_API_KEY'] ? [`LLM_API_KEY=${process.env['LLM_API_KEY']}`] : []),
        ...(process.env['LLM_API_KEY_DEEPSEEK'] ? [`LLM_API_KEY_DEEPSEEK=${process.env['LLM_API_KEY_DEEPSEEK']}`] : []),
        ...(process.env['LLM_API_KEY_OPENROUTER'] ? [`LLM_API_KEY_OPENROUTER=${process.env['LLM_API_KEY_OPENROUTER']}`] : []),
        ...(process.env['LLM_API_KEY_ANTHROPIC'] ? [`LLM_API_KEY_ANTHROPIC=${process.env['LLM_API_KEY_ANTHROPIC']}`] : []),
        ...(process.env['LLM_API_KEY_OPENAI'] ? [`LLM_API_KEY_OPENAI=${process.env['LLM_API_KEY_OPENAI']}`] : []),
        ...(process.env['TAVILY_API_KEY'] ? [`TAVILY_API_KEY=${process.env['TAVILY_API_KEY']}`] : []),
        ...(process.env['SCRAPFLY_API_KEY'] ? [`SCRAPFLY_API_KEY=${process.env['SCRAPFLY_API_KEY']}`] : []),
        ...(process.env['CREDENTIAL_ENCRYPTION_KEY'] ? [`CREDENTIAL_ENCRYPTION_KEY=${process.env['CREDENTIAL_ENCRYPTION_KEY']}`] : []),
        ...(process.env['GMAIL_CLIENT_ID'] ? [`GMAIL_CLIENT_ID=${process.env['GMAIL_CLIENT_ID']}`] : []),
        ...(process.env['GMAIL_CLIENT_SECRET'] ? [`GMAIL_CLIENT_SECRET=${process.env['GMAIL_CLIENT_SECRET']}`] : []),
        ...(process.env['GMAIL_REDIRECT_URI'] ? [`GMAIL_REDIRECT_URI=${process.env['GMAIL_REDIRECT_URI']}`] : []),
        ...(process.env['GMAIL_DAILY_SEND_LIMIT'] ? [`GMAIL_DAILY_SEND_LIMIT=${process.env['GMAIL_DAILY_SEND_LIMIT']}`] : []),
        ...(process.env['USAGE_BILLING_RATE_CARD'] ? [`USAGE_BILLING_RATE_CARD=${process.env['USAGE_BILLING_RATE_CARD']}`] : []),
        ...(process.env['USAGE_BILLING_RUNTIME_WINDOW_MS'] ? [`USAGE_BILLING_RUNTIME_WINDOW_MS=${process.env['USAGE_BILLING_RUNTIME_WINDOW_MS']}`] : []),
        ...(this.externalSkillsConfigJson ? [`EXTERNAL_SKILLS_CONFIG_JSON=${this.externalSkillsConfigJson}`] : []),
        ...(this.externalBackendConfigJson ? [`EXTERNAL_BACKEND_CONFIG_JSON=${this.externalBackendConfigJson}`] : []),
        ...(browserProfileJson ? [`BROWSER_PROFILE_JSON=${browserProfileJson}`] : []),
        ...(this.browserPoolUrl ? (() => {
          const browserUrl = new URL(this.browserPoolUrl);
          // Use pre-resolved IP (not Docker hostname) for the CDP URL so that
          // agent-browser works inside the sandbox network namespace, which
          // switches DNS to public nameservers that can't resolve Docker hostnames.
          const sandboxHost = this.browserPoolResolvedHost ?? browserUrl.hostname;
          const cdpUrl = `ws://${sandboxHost}:${browserUrl.port || '3000'}`;
          return [
            `BROWSER_POOL_URL=${this.browserPoolUrl}`,
            `AGENT_BROWSER_CDP_URL=${cdpUrl}`,
            `SANDBOX_ALLOWED_HOSTS=${sandboxHost}`,
          ];
        })() : []),
        ...(this.browserPoolApiKey ? [`BROWSERLESS_API_KEY=${this.browserPoolApiKey}`] : []),
      ];
    })();


    // Labels: overrides take full precedence; when absent, build default.
    const labels: Record<string, string> = overrides?.labels ?? {
      'herobids.role': 'agent',
      'herobids.agentId': spec.agentId,
      'herobids.sessionId': spec.sessionId,
    };

    const body = {
      Image: effectiveImage,
      name,
      Env: env,
      HostConfig: {
        NetworkMode: effectiveNetwork,
        Memory: effectiveMemoryMb * 1024 * 1024,
        CpuShares: effectiveCpuShares,
        Tmpfs: { '/tmp': `size=${effectiveTempStorageMb}m,noexec` },
        PidsLimit: effectiveMaxProcesses,
        // NET_ADMIN only: scripts/sandbox-egress.sh installs iptables rules at container start.
        // SYS_ADMIN was removed with the per-command network namespace it supported.
        CapAdd: ['NET_ADMIN'],
        RestartPolicy: { Name: 'no' },
      },
      Labels: labels,
    };

    const createRes = await this.dockerRequest('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    if (!createRes.ok) {
      const text = await createRes.text().catch(() => '');
      throw new Error(`Docker container create failed: ${createRes.status} ${text.slice(0, 300)}`);
    }

    const created = await createRes.json() as { Id: string };

    const startRes = await this.dockerRequest('POST', `/containers/${created.Id}/start`, {});
    if (!startRes.ok) {
      // A created but never-started container would otherwise hold the name and block the next attempt.
      await this.dockerRequest('DELETE', `/containers/${created.Id}`, undefined, '?force=true').catch((cause: unknown) => {
        logger.error({ containerId: created.Id, error: cause instanceof Error ? cause.message : String(cause) }, 'failed to remove container after start failure');
      });
      const text = await startRes.text().catch(() => '');
      throw new Error(`Docker container start failed: ${startRes.status} ${text.slice(0, 300)}`);
    }

    logger.info({ containerId: created.Id, agentId: spec.agentId, sessionId: spec.sessionId }, 'Agent container started');
    return {
      containerId: created.Id,
      name,
      imageRef: effectiveImage,
      imageDigest: await this.inspectImageId(effectiveImage),
    };
  }

  /** Resolve the local image ID (`sha256:...`). Null when the daemon cannot report it; never fails the launch. */
  private async inspectImageId(image: string): Promise<string | null> {
    try {
      const res = await this.dockerRequest('GET', `/images/${encodeURIComponent(image)}/json`);
      if (!res.ok) return null;
      const body = await res.json() as { Id?: unknown };
      return typeof body.Id === 'string' && body.Id.startsWith('sha256:') ? body.Id : null;
    } catch (err) {
      // Class only: the message and any response body can carry daemon details we do not want in logs.
      logger.warn({ image, errorClass: err instanceof Error ? err.name : typeof err }, 'Failed to inspect agent image ID — launch continues without it');
      return null;
    }
  }

  /**
   * Stop an agent container by agentId.
   *
   * We mark the agent `stopped` in the DB *before* issuing the Docker stop so
   * that the Docker die event (which can fire before the HTTP call returns)
   * is not reclassified as a crash in onContainerDie. If the Docker stop
   * itself fails unexpectedly we revert the status to `crashed` so that crash
   * detection remains active — otherwise the container could keep running while
   * the DB reports `stopped` and any subsequent die event is silently ignored.
   *
   * When the agent is already `crashed` we preserve that status — the crash was
   * already recorded and overwriting it with `stopped` would lose diagnostic state.
   *
   * There is an accepted TOCTOU risk: between the getAgent check and the
   * updateAgent write another process could mark the agent crashed, and we would
   * overwrite it with `stopped`. The window is extremely narrow (two consecutive
   * awaits) and a conditional repository update would add surface area
   * disproportionate to the risk.
   */
  async stop(agentId: string): Promise<void> {
    const name = `herobids-agent-${agentId}`;
    const currentAgent = await this.agentRepo.getAgent(agentId).catch(() => null);
    const preserveCrashed = currentAgent?.status === 'crashed';

    if (!preserveCrashed) {
      // Best-effort: the agent may have been deleted (e.g. Redis-triggered
      // cleanup after API DELETE). Proceed with Docker stop regardless.
      await this.agentRepo.updateAgent(agentId, { status: 'stopped' }).catch((err: unknown) => {
        logger.warn({ err, agentId }, 'Failed to update agent status before container stop — agent may have been deleted');
      });
    }

    try {
      // Docker stop timeout (?t=10): gives the agent runtime 10 seconds to drain
      // in-flight work and exit cleanly via SIGTERM before Docker sends SIGKILL.
      // The agent-side drain budget (SHUTDOWN_DRAIN_TIMEOUT_MS = 8 s) is set below
      // this ceiling so the process can exit on its own before the hard kill fires.
      const res = await this.dockerRequest('POST', `/containers/${name}/stop`, undefined, '?t=10');
      if (!res.ok && res.status !== 404 && res.status !== 304) {
        throw new Error(`Docker container stop failed for agent ${agentId}: HTTP ${res.status}`);
      }
      logger.info({ agentId }, 'Agent container stopped');
    } catch (error) {
      // Docker stop failed — the container may still be running. Revert status so
      // onContainerDie can fire a crash alert if the container dies on its own later.
      // We also throw so the caller (session-manager) does not proceed to mark the agent
      // stopped, which would overwrite the reverted 'crashed' status.
      logger.warn({ agentId, error }, 'Agent container stop failed — reverting status to crashed');
      await this.agentRepo.updateAgent(agentId, { status: 'crashed' }).catch((err: unknown) => {
        logger.error({ err, agentId }, 'Failed to revert agent status after stop failure');
      });
      throw error;
    }
  }

  /**
   * Stop an agent container by agentId only (no userId check).
   * Used during worker shutdown or reconciliation.
   */
  async stopById(agentId: string): Promise<void> {
    return this.stop(agentId);
  }

  /**
   * Gracefully stop a container by its raw Docker container ID.
   *
   * Unlike {@link stop}, this uses the container ID directly without the
   * `herobids-agent-{agentId}` naming convention. Used by the runtime
   * adapter when the caller has a Docker container ID from a prior launch.
   */
  async stopByContainerId(containerId: string): Promise<void> {
    const res = await this.dockerRequest('POST', `/containers/${containerId}/stop`, undefined, '?t=10');
    if (!res.ok && res.status !== 404 && res.status !== 304) {
      throw new Error(`Docker container stop failed for ${containerId}: HTTP ${res.status}`);
    }
    logger.info({ containerId }, 'Agent container stopped by container ID');
  }

  /**
   * Forcefully kill a container (SIGKILL, no grace period).
   *
   * Uses the Docker kill API (`POST /containers/{id}/kill`). This sends
   * SIGKILL immediately unlike {@link stopByContainerId} which sends
   * SIGTERM and waits for a graceful shutdown.
   */
  async killContainer(containerId: string): Promise<void> {
    const res = await this.dockerRequest('POST', `/containers/${containerId}/kill`);
    if (!res.ok && res.status !== 404) {
      throw new Error(`Docker container kill failed for ${containerId}: HTTP ${res.status}`);
    }
    logger.info({ containerId }, 'Agent container killed');
  }

  /**
   * Register a termination listener invoked on every container die detection.
   * Used by {@link DockerRuntimeAdapter} to bridge Docker events into the
   * port-level {@link RuntimePort.onTermination} contract.
   */
  addTerminationListener(fn: DockerTerminationListener): void {
    this.terminationListeners.push(fn);
  }

  /**
   * Reconcile: compare running containers against DB agents with status='active'.
   * - Containers running but agent not active → stop orphan
   * - Agents with status='active' but no container → restart
   *
   * @returns Structured reconciliation result with orphan/missing/running counts.
   */
  async reconcile(): Promise<RuntimeReconcileResult> {
    try {
      const containersRes = await this.dockerRequest('GET', '/containers/json?filters=%7B%22label%22%3A%5B%22herobids.role%3Dagent%22%5D%7D');
      if (!containersRes.ok) {
        logger.warn({ status: containersRes.status }, 'Failed to list agent containers during reconciliation');
        return { orphans: [], missing: [], runningCount: 0 };
      }

      const containers = await containersRes.json() as Array<{ Names: string[]; State: string; Labels: Record<string, string> }>;
      const runningAgentIds = new Set<string>();
      const agentIdsInUpdate = new Set((await this.agentRepo.listNonTerminalAgentUpdates()).map((u) => u.agentId));

      for (const c of containers) {
        const agentId = c.Labels['herobids.agentId'];
        if (!agentId) continue;
        // A paused container is still owned by its agent, so it is not reclaimed.
        if (c.State === 'running' || c.State === 'paused') {
          runningAgentIds.add(agentId);
        } else if (c.State === 'exited' || c.State === 'dead') {
          // Stopped container for an agent. Only the canonical name is removed. Candidates and
          // leftover replaced containers use other names and belong to the handover and the sweep. An agent with an update in
          // flight keeps its containers.
          const cname = c.Names[0]?.replace(/^\//, '');
          if (cname === `herobids-agent-${agentId}` && !agentIdsInUpdate.has(agentId)) {
            await this.dockerRequest('DELETE', `/containers/${cname}?force=true`);
          }
        }
      }

      // Find agents that should be running but have no container
      const activeAgents = await this.agentRepo.listActiveAgents();
      for (const agent of activeAgents) {
        if (!runningAgentIds.has(agent.id)) {
          logger.warn({ agentId: agent.id }, 'Reconcile: agent active in DB but no running container — marking crashed');
          await this.onContainerDie(agent.id, 'reconcile_no_container');
        }
      }

      // A running container is also legitimate while its session is still starting/
      // launching, before the first heartbeat promotes the agent row to active.
      // Paused agents keep their runtime session alive as well, so session state is
      // part of the ownership signal for the orphan-stop path.
      const liveSessions = await this.agentRepo.getSessionsByStatuses(['starting', 'launching', 'running', 'unhealthy']);

      // Find containers running with no active DB row — they are orphans.
      // This happens when the agents table is truncated while containers keep running,
      // or when a container is launched outside the normal API provisioning flow.
      const activeAgentIds = new Set(activeAgents.map((a) => a.id));
      const liveSessionAgentIds = new Set(liveSessions.map((session) => session.agentId));
      const orphans: string[] = [];
      for (const agentId of runningAgentIds) {
        if (!activeAgentIds.has(agentId) && !liveSessionAgentIds.has(agentId)) {
          orphans.push(agentId);
          logger.warn({ agentId }, 'Reconcile: container running but no active agent in DB — stopping orphan');
          await this.stop(agentId).catch((err: unknown) => {
            logger.error({ err, agentId }, 'Reconcile: failed to stop orphan container');
          });
        }
      }

      // Agents with status='active' but no running container are missing.
      const missing = activeAgents
        .filter((a) => !runningAgentIds.has(a.id))
        .map((a) => a.id);

      logger.info({ runningCount: runningAgentIds.size, orphanCount: orphans.length, missingCount: missing.length }, 'Agent container reconciliation complete');
      return { orphans, missing, runningCount: runningAgentIds.size };
    } catch (err) {
      logger.error({ err }, 'Agent container reconciliation failed');
      return { orphans: [], missing: [], runningCount: 0 };
    }
  }

  /**
   * Called when a container die/kill event is received from Docker event stream.
    * Fallback detector for terminal exits. Updates agent/session status to crashed,
    * and skips duplicate handling when a prior session-ended path already recorded it.
   *
   * Crash taxonomy:
   *   - voluntary_stop: agent was already stopped before the die event
   *   - startup_failure: session never reached 'running' or 'unhealthy' state
   *   - runtime_crash: session had reached steady state (running/unhealthy) before dying
   */
  async onContainerDie(agentId: string, reason = 'container_exit', sessionId?: string): Promise<void> {
    // If the agent was already marked stopped, the container exited after a voluntary
    // stop() call — do not reclassify as crashed or fire a spurious safety alert.
    const currentAgent = await this.agentRepo.getAgent(agentId);
    if (currentAgent?.status === 'stopped') {
      logger.info({ agentId, sessionId, reason }, 'Agent container exited after voluntary stop — skipping crash handling');
      return;
    }

    const currentSession = await this.agentRepo.getCurrentSession(agentId);
    if (currentAgent?.status === 'crashed' && !currentSession) {
      logger.info({ agentId, sessionId, reason }, 'Agent crash already recorded — skipping duplicate crash handling');
      return;
    }
    if (sessionId && currentSession?.id !== sessionId) {
      logger.info(
        { agentId, sessionId, currentSessionId: currentSession?.id, reason },
        'Ignoring stale container exit — agent is owned by a different session',
      );
      return;
    }

    // Classify the crash type based on session state
    const sessionStatus = currentSession?.status;
    const isStartupFailure = sessionStatus === 'starting' || sessionStatus === 'launching';
    const crashType = isStartupFailure ? 'startup_failure' : 'runtime_crash';
    const alertMessage = isStartupFailure
      ? 'Agent failed during startup — container exited before reaching ready state'
      : 'Agent runtime stopped unexpectedly';

    logger.warn({ agentId, sessionId, reason, crashType }, `Agent container died — ${crashType}`);

    try {
      await this.agentRepo.retireActiveSessionsWithStatus(agentId, 'crashed', new Date());

      await this.agentRepo.updateAgent(agentId, { status: 'crashed' });

      await this.platformAlerts?.fireAlert(PLATFORM_ALERT_EVENTS.RUNTIME_FAILED, {
        agentId,
        message: alertMessage,
        detail: reason,
        crashType,
      });

      try {
        await this.onAgentCrashed?.(agentId, sessionId);
      } catch (err) {
        logger.error({ err, agentId }, 'onAgentCrashed callback failed');
      }

      // Notify port-level termination listeners (e.g. DockerRuntimeAdapter).
      for (const listener of this.terminationListeners) {
        try {
          listener(agentId, sessionId, reason);
        } catch (err) {
          logger.error({ err, agentId }, 'Termination listener failed');
        }
      }
    } catch (err) {
      logger.error({ err, agentId }, 'Error handling container die event');
    }
  }

  /**
   * Subscribe to Docker event stream for container die events.
   * Calls onContainerDie for any herobids agent container that stops.
   */
  async startEventStream(): Promise<void> {
    this.eventStreamAbort = new AbortController();
    const signal = this.eventStreamAbort.signal;

    const reconnectLoop = async (): Promise<void> => {
      while (!signal.aborted) {
        try {
          await this.readEventStream(signal);
        } catch (err) {
          if (signal.aborted) break;
          const isIdleTimeout =
            err instanceof Error && /body timeout/i.test(err.message);
          (isIdleTimeout ? logger.debug : logger.error).call(
            logger,
            { err },
            `Docker event stream ${isIdleTimeout ? 'idle timeout' : 'error'} — reconnecting in 5s`,
          );
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5000);
            signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
        }
      }
    };

    void reconnectLoop();
    logger.info('Docker event stream subscription started');
  }

  private async readEventStream(signal: AbortSignal): Promise<void> {
    // Filter: type=container, event=die, label=herobids.role=agent
    const filters = encodeURIComponent(JSON.stringify({
      type: ['container'],
      event: ['die', 'kill'],
      label: ['herobids.role=agent'],
    }));

    const res = await fetch(`${this.dockerApiBase}/events?filters=${filters}`, { signal });
    if (!res.ok) {
      throw new Error(`Docker events endpoint returned ${res.status}`);
    }

    if (!res.body) throw new Error('Docker events response has no body');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const event = JSON.parse(trimmed) as {
            Actor?: { Attributes?: Record<string, string> };
          };
          const agentId = event.Actor?.Attributes?.['herobids.agentId'];
          const sessionId = event.Actor?.Attributes?.['herobids.sessionId'];
          if (agentId) {
            if (!sessionId) {
              logger.warn({ agentId }, 'Docker die event has no herobids.sessionId label');
            }
            void this.onContainerDie(agentId, 'docker_event', sessionId);
          }
        } catch {
          // Non-JSON line — ignore
        }
      }
    }
  }

  /** Stop the event stream subscription. */
  stopEventStream(): void {
    this.eventStreamAbort?.abort();
    this.eventStreamAbort = null;
  }

  /** Resolve the image ID (`sha256:...`) a created container runs. Null when the daemon cannot report it. */
  private async readContainerImageId(containerId: string): Promise<string | null> {
    try {
      const res = await this.dockerRequest('GET', `/containers/${containerId}/json`);
      if (!res.ok) {
        logger.warn({ containerId, status: res.status }, 'Update candidate container image ID unavailable');
        return null;
      }
      const body = await res.json() as { Image?: unknown };
      if (typeof body.Image === 'string' && body.Image.startsWith('sha256:')) return body.Image;
      logger.warn({ containerId }, 'Update candidate container image ID unavailable');
      return null;
    } catch (err) {
      logger.warn({ containerId, errorClass: err instanceof Error ? err.name : typeof err }, 'Update candidate container image ID unavailable');
      return null;
    }
  }

  /**
   * Inspect a single agent container by its Docker container ID.
   * Returns status information for the RuntimePort contract.
   */
  async inspectContainer(containerId: string): Promise<{
    agentId: string;
    status: 'running' | 'stopped' | 'crashed' | 'unknown';
    exitCode?: number;
    startedAt?: string;
    finishedAt?: string;
  }> {
    try {
      const res = await this.dockerRequest('GET', `/containers/${containerId}/json`);
      if (!res.ok) {
        return { agentId: containerId, status: 'unknown' };
      }
      const data = await res.json() as {
        State?: { Status?: string; ExitCode?: number; StartedAt?: string; FinishedAt?: string };
        Config?: { Labels?: Record<string, string> };
      };
      const state = data.State;
      const dockerStatus = state?.Status ?? '';
      let status: 'running' | 'stopped' | 'crashed' | 'unknown' = 'unknown';
      if (dockerStatus === 'running') status = 'running';
      else if (dockerStatus === 'exited' || dockerStatus === 'dead') {
        status = (state?.ExitCode ?? 0) !== 0 ? 'crashed' : 'stopped';
      }
      return {
        agentId: data.Config?.Labels?.['herobids.agentId'] ?? containerId,
        status,
        exitCode: state?.ExitCode,
        startedAt: state?.StartedAt,
        finishedAt: state?.FinishedAt,
      };
    } catch {
      return { agentId: containerId, status: 'unknown' };
    }
  }

  /**
   * List all agent containers managed by Docker.
   * Returns minimal status info for reconciliation.
   */
  async listAgentContainers(): Promise<Array<{
    containerId: string;
    name: string;
    agentId: string;
    sessionId: string | null;
    status: 'running' | 'stopped' | 'crashed' | 'unknown';
    exitCode?: number;
    startedAt?: string;
    finishedAt?: string;
  }>> {
    try {
      const filters = encodeURIComponent(JSON.stringify({
        label: ['herobids.role=agent'],
      }));
      const res = await this.dockerRequest('GET', `/containers/json?all=true&filters=${filters}`);
      if (!res.ok) return [];
      const containers = await res.json() as Array<{
        Id: string;
        Names?: string[];
        State: string;
        Status: string;
        Labels?: Record<string, string>;
      }>;
      return containers.map((c) => {
        const dockerState = c.State;
        let status: 'running' | 'stopped' | 'crashed' | 'unknown' = 'unknown';
        if (dockerState === 'running') status = 'running';
        else if (dockerState === 'exited' || dockerState === 'dead') {
          // Without ExitCode in the list endpoint, assume non-running = stopped
          // (crash classification is done by the event stream, not list)
          status = 'stopped';
        }
        return {
          containerId: c.Id,
          name: (c.Names?.[0] ?? '').replace(/^\//, ''),
          agentId: c.Labels?.['herobids.agentId'] ?? c.Id,
          sessionId: c.Labels?.['herobids.sessionId'] ?? null,
          status,
        };
      });
    } catch {
      return [];
    }
  }

  private async removeExistingContainer(name: string): Promise<void> {
    const res = await this.dockerRequest('GET', `/containers/${name}/json`);
    if (res.status === 404) return;
    if (!res.ok) return;

    const stopRes = await this.dockerRequest('POST', `/containers/${name}/stop`, undefined, '?t=20');
    if (stopRes.status === 404) return;
    if (!stopRes.ok && stopRes.status !== 304) {
      const text = await stopRes.text().catch(() => '');
      throw new Error(`Docker container stop failed before recreate for ${name}: ${stopRes.status} ${text.slice(0, 300)}`);
    }

    await this.dockerRequest('DELETE', `/containers/${name}`);
  }

  /**
   * Upload a tar archive to a path inside an agent container.
   *
   * Uses Docker's `PUT /containers/{name}/archive?path={containerPath}` API.
   * The body must be a raw tar archive (`application/x-tar`), not JSON.
   *
   * @param agentId - Agent identifier (container name derived from it).
   * @param containerPath - Absolute path inside the container to extract into.
   * @param tarBuffer - Raw tar archive bytes.
   */
  async putArchive(
    agentId: string,
    containerPath: string,
    tarBuffer: Buffer,
  ): Promise<void> {
    const name = `herobids-agent-${agentId}`;
    const url = new URL(`/containers/${encodeURIComponent(name)}/archive`, this.dockerApiBase);
    url.searchParams.set('path', containerPath);

    try {
      const res = await fetch(url.toString(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-tar' },
        body: new Uint8Array(tarBuffer),
        signal: AbortSignal.timeout(30_000),
      });

      if (!res.ok) {
        // The response body is not logged or thrown: it can echo workspace content or paths.
        await res.body?.cancel();
        logger.error({ containerName: name, status: res.status, bytes: tarBuffer.length }, 'putArchive failed');
        throw new Error(`Docker putArchive failed for ${name}: HTTP ${res.status}`);
      }

      // Consume the response body to release the connection back to the pool
      await res.body?.cancel();

      logger.debug({ containerName: name, status: res.status, bytes: tarBuffer.length }, 'putArchive succeeded');
    } catch (cause) {
      // Re-throw HTTP errors we already threw above
      if (cause instanceof Error && cause.message.startsWith('Docker putArchive failed')) {
        throw cause;
      }

      // AbortSignal.timeout() produces a DOMException with name 'TimeoutError';
      // also check 'AbortError' for environments where the spec differs.
      if (cause instanceof DOMException && (cause.name === 'AbortError' || cause.name === 'TimeoutError')) {
        const message = `Docker putArchive timed out for ${name} after 30s`;
        logger.error({ containerName: name, bytes: tarBuffer.length, errName: cause.name }, 'putArchive timed out');
        throw new DockerPutArchiveTimeoutError(message);
      }

      // Fetch errors can carry the request URL, which holds the path query; log only the error name.
      const errName = cause instanceof Error ? cause.name : 'unknown';
      logger.error({ containerName: name, bytes: tarBuffer.length, errName }, 'putArchive network error');
      throw new Error(`Docker putArchive network error for ${name}`);
    }
  }

  /**
   * Create and start a standby candidate container for an in-place agent update.
   *
   * The candidate uses the non-canonical name `herobids-agent-{agentId}-{updateShortId}`
   * so the live container keeps the canonical name until retirement. The agent is
   * paused while it starts, and its start-up waits for the resume. The recorded image identity is the created
   * container's own image ID. If that cannot be read, the candidate is discarded and the launch fails closed.
   */
  async startCandidate(
    spec: DockerContainerSpec,
    updateShortId: string,
    overrides?: Omit<DockerStartOverrides, 'name'>,
  ): Promise<{ containerId: string; name: string; imageRef: string; imageDigest: string }> {
    const imageRef = overrides?.image ?? this.image;
    const imageDigest = await this.inspectImageId(imageRef);

    const started = await this.start(spec, {
      ...overrides,
      name: candidateContainerName(spec.agentId, updateShortId),
      labels: {
        'herobids.role': 'agent',
        'herobids.agentId': spec.agentId,
        'herobids.sessionId': spec.sessionId,
        ...overrides?.labels,
        // Advisory only: nothing reads this label. The returned identity comes from the container below.
        ...(imageDigest ? { 'herobids.imageDigest': imageDigest } : {}),
      },
    });
    // The container's own Image is the authoritative identity; start()'s post-launch tag read can name a different image.
    const containerDigest = await this.readContainerImageId(started.containerId);
    if (!containerDigest) {
      await this.discardCandidate(started.containerId).catch((discardErr: unknown) => {
        logger.error(
          { containerId: started.containerId, status: discardErr instanceof DockerCandidateDiscardError ? discardErr.status : undefined },
          'Update candidate discard failed after identity read failed; a leftover container may remain',
        );
      });
      throw new CandidateIdentityUnknownError(`Update candidate image identity unknown; candidate discarded (${candidateContainerName(spec.agentId, updateShortId)})`);
    }
    return { ...started, imageRef, imageDigest: containerDigest };
  }

  /**
   * Stream `/workspace` from the source container into the candidate container.
   *
   * The source archive body is piped straight into the candidate's PUT body via a
   * byte-counting TransformStream, so backpressure propagates and nothing is staged
   * on disk or buffered whole. Only byte counts are returned or logged. On failure
   * the candidate is force-removed so a partial copy is not left behind.
   */
  async transferWorkspace(sourceName: string, candidateName: string): Promise<{ bytes: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WORKSPACE_TRANSFER_TIMEOUT_MS);
    try {
      const getRes = await fetch(this.archiveUrl(sourceName, WORKSPACE_PATH).toString(), {
        method: 'GET',
        signal: controller.signal,
      });
      if (!getRes.ok || !getRes.body) {
        await getRes.body?.cancel();
        throw new Error(`workspace read from source failed: HTTP ${getRes.status}`);
      }

      let bytes = 0;
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controllerOut) {
          bytes += chunk.byteLength;
          controllerOut.enqueue(chunk);
        },
      });

      const putRes = await fetch(this.archiveUrl(candidateName, '/').toString(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-tar' },
        body: getRes.body.pipeThrough(counter),
        // Required by undici when the request body is a stream.
        duplex: 'half',
        signal: controller.signal,
      } as RequestInit);
      if (!putRes.ok) {
        const text = await putRes.text().catch(() => '');
        throw new Error(`workspace write to candidate failed: HTTP ${putRes.status} ${text.slice(0, 300)}`);
      }
      await putRes.body?.cancel();

      logger.info({ sourceName, candidateName, bytes }, 'Workspace transferred to update candidate');
      return { bytes };
    } catch (cause) {
      await this.discardCandidate(candidateName).catch(() => undefined);
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.error({ sourceName, candidateName, errorClass: cause instanceof Error ? cause.name : typeof cause }, 'Workspace transfer failed');
      throw new WorkspaceTransferError(`Workspace transfer failed: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Compute the sorted regular-file manifest of `/workspace` in a container.
   *
   * The workspace is read back through the same archive API used for the copy and
   * hashed as it streams, so source and candidate use identical code. An empty
   * workspace yields an empty manifest.
   */
  async computeWorkspaceManifest(containerName: string): Promise<WorkspaceManifestEntry[]> {
    const res = await fetch(this.archiveUrl(containerName, WORKSPACE_PATH).toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(WORKSPACE_TRANSFER_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new WorkspaceManifestError(`workspace manifest read failed for ${containerName}: HTTP ${res.status}`);
    }
    try {
      return await computeTarWorkspaceManifest(res.body as unknown as AsyncIterable<Uint8Array>);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new WorkspaceManifestError(`workspace manifest failed for ${containerName}: ${message}`);
    }
  }

  /**
   * Stop a replaced container and force-remove it. Nothing is kept: removal frees the canonical
   * name so the candidate can be renamed to it. A missing container counts as already removed.
   */
  async retire(containerRef: string): Promise<void> {
    await this.stopByContainerId(containerRef);
    await this.discardCandidate(containerRef);
  }

  /**
   * Rename a container. Docker returns 409 if the target name is taken.
   * A 404 on the source name when the target already exists means an earlier attempt
   * already renamed it, so a retry succeeds.
   */
  async rename(containerRef: string, newName: string): Promise<void> {
    const res = await this.dockerRequest('POST', `/containers/${encodeURIComponent(containerRef)}/rename`, undefined, `?name=${encodeURIComponent(newName)}`);
    if (!res.ok && res.status === 404) {
      const target = await this.dockerRequest('GET', `/containers/${encodeURIComponent(newName)}/json`);
      if (target.ok) {
        logger.info({ containerRef, newName }, 'Agent container already renamed');
        return;
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Docker container rename failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    logger.info({ containerRef, newName }, 'Agent container renamed');
  }

  /** Force-remove a candidate container. A missing container is treated as already discarded. */
  async discardCandidate(containerRef: string): Promise<void> {
    const res = await this.dockerRequest('DELETE', `/containers/${encodeURIComponent(containerRef)}`, undefined, '?force=true');
    if (!res.ok && res.status !== 404) {
      throw new DockerCandidateDiscardError(res.status);
    }
    logger.info({ containerRef }, 'Update candidate discarded');
  }

  /**
   * Stop and force-remove every container labelled for a deleted agent, whatever its name: canonical,
   * update candidate, or one held by an `update_failed` row. Discovery is by label, because the agent's
   * sessions are gone. Does not touch the agent row (the agent no longer exists). One failing container
   * does not stop the others. Throws on a failed listing; otherwise returns the removed count and the
   * IDs that failed.
   */
  async removeAgentContainers(agentId: string): Promise<{ removed: number; failedContainerIds: string[] }> {
    const filters = encodeURIComponent(JSON.stringify({
      label: ['herobids.role=agent', `herobids.agentId=${agentId}`],
    }));
    const res = await this.dockerRequest('GET', `/containers/json?all=true&filters=${filters}`);
    if (!res.ok) {
      throw new Error(`Docker list containers failed for agent ${agentId}: HTTP ${res.status}`);
    }
    const containers = await res.json() as Array<{ Id: string; State?: string; Labels?: Record<string, string> }>;

    let removed = 0;
    const failedContainerIds: string[] = [];
    for (const container of containers) {
      // The label filter already scopes the list; the check below guards against a daemon that ignores it.
      if (container.Labels?.['herobids.agentId'] !== agentId) continue;
      try {
        if (container.State === 'running' || container.State === 'paused' || container.State === 'restarting') {
          // A failed stop is not fatal: the forced removal below kills the container anyway.
          await this.stopByContainerId(container.Id).catch((error: unknown) => {
            logger.warn({ agentId, containerId: container.Id, errorClass: error instanceof Error ? error.name : typeof error }, 'Graceful stop failed before removal; forcing removal');
          });
        }
        await this.discardCandidate(container.Id);
        removed += 1;
      } catch (error) {
        logger.warn({ agentId, containerId: container.Id, errorClass: error instanceof Error ? error.name : typeof error }, 'Failed to remove container of deleted agent');
        failedContainerIds.push(container.Id);
      }
    }
    return { removed, failedContainerIds };
  }

  private archiveUrl(containerName: string, containerPath: string): URL {
    const url = new URL(`/containers/${encodeURIComponent(containerName)}/archive`, this.dockerApiBase);
    url.searchParams.set('path', containerPath);
    return url;
  }

  private dockerRequest(method: string, path: string, body?: unknown, suffix = ''): Promise<Response> {
    const url = `${this.dockerApiBase}${path}${suffix}`;
    const init: RequestInit = {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    return fetch(url, init);
  }
}

/**
 * Thrown when a Docker putArchive operation times out (30s).
 * Used by callers to distinguish timeouts from other putArchive failures
 * without fragile string matching on error messages.
 */
export class DockerPutArchiveTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerPutArchiveTimeoutError';
  }
}

/** The daemon refused to remove a container. Carries the HTTP status only, never the response body. */
export class DockerCandidateDiscardError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Docker candidate discard failed: HTTP ${status}`);
    this.name = 'DockerCandidateDiscardError';
    this.status = status;
  }
}

/**
 * An update candidate was created and started, but its image identity could not be read. The adapter maps this
 * to an inspect failure, so the handover can tell it from a launch failure.
 */
export class CandidateIdentityUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateIdentityUnknownError';
  }
}

/** Workspace copy failed. The candidate has already been discarded when this is thrown. */
export class WorkspaceTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceTransferError';
  }
}

/** Workspace manifest could not be read or parsed. */
export class WorkspaceManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceManifestError';
  }
}
