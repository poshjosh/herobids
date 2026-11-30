import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  AppConfigSchema,
  findExternalBackendProtocolViolations,
  findLocalhostAuthViolations,
  resolveExternalBackend,
} from '@herobids/domain';
import type { AppConfig, ResolvedExternalBackend, Result } from '@herobids/domain';

// Resolve monorepo root relative to this file (works for both src/ and dist/ execution)
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const MONOREPO_CONFIG_DIR = resolve(MODULE_DIR, '../../../config');

type EnvType = 'string' | 'number' | 'boolean';

interface EnvOverride {
  path: string;
  type: EnvType;
}

const ENV_OVERRIDES: Record<string, EnvOverride> = {
  DATABASE_URL: { path: 'database.url', type: 'string' },
  REDIS_URL: { path: 'redis.url', type: 'string' },
  // Venues
  JUPITER_API_KEY: { path: 'venues.jupiter.apiKey', type: 'string' },
  ONEINCH_API_KEY: { path: 'venues.1inch.apiKey', type: 'string' },
  // Alerts
  ALERTS_ENABLED: { path: 'alerts.enabled', type: 'boolean' },
  TELEGRAM_BOT_TOKEN: { path: 'messaging.chat.telegram.botToken', type: 'string' },
  TELEGRAM_WEBHOOK_SECRET: { path: 'messaging.chat.telegram.webhookSecret', type: 'string' },
  TELEGRAM_WEBHOOK_URL: { path: 'messaging.chat.telegram.webhookUrl', type: 'string' },
  OPERATOR_ALERT_TELEGRAM_CHAT_ID: { path: 'alerts.operator.telegramChatId', type: 'string' },
  // Web Push (081 D1): the one secret in messaging.notifications, env-only.
  VAPID_PRIVATE_KEY: { path: 'messaging.notifications.webPush.vapidPrivateKey', type: 'string' },
  // Email — outbound provider (SES)
  EMAIL_PROVIDER: { path: 'alerts.email.provider', type: 'string' },
  EMAIL_FROM_EMAIL: { path: 'alerts.email.fromEmail', type: 'string' },
  EMAIL_REPLY_TO_EMAIL: { path: 'alerts.email.replyToEmail', type: 'string' },
  EMAIL_TIMEOUT_MS: { path: 'alerts.email.timeoutMs', type: 'number' },
  AGENT_UPDATE_QUIESCE_TIMEOUT_MS: { path: 'agentUpdate.quiesceTimeoutMs', type: 'number' },
  AGENT_UPDATE_ROLLBACK_WINDOW_MS: { path: 'agentUpdate.rollbackWindowMs', type: 'number' },
  AWS_REGION: { path: 'alerts.email.ses.region', type: 'string' },
  SES_CONFIGURATION_SET_NAME: { path: 'alerts.email.ses.configurationSetName', type: 'string' },
  // Market data providers
  BIRDEYE_API_KEY: { path: 'marketData.birdeye.apiKey', type: 'string' },
  COINGECKO_API_KEY: { path: 'marketData.geckoterminal.apiKey', type: 'string' },
  COINMARKETCAP_API_KEY: { path: 'marketData.coinMarketCap.apiKey', type: 'string' },
  // LLM runtime
  LLM_PROVIDER: { path: 'llm.provider', type: 'string' },
  LLM_MODEL: { path: 'llm.model', type: 'string' },
  LLM_BASE_URL: { path: 'llm.baseUrl', type: 'string' },
  LLM_MAX_TOKENS: { path: 'llm.maxTokens', type: 'number' },
  LLM_TIMEOUT_MS: { path: 'llm.timeoutMs', type: 'number' },
  LLM_TICK_INTERVAL_MS: { path: 'llm.tickIntervalMs', type: 'number' },
  LLM_HEARTBEAT_INTERVAL_MS: { path: 'llm.heartbeatIntervalMs', type: 'number' },
  LLM_SERVER_COST_USD_PER_HOUR: { path: 'llm.serverCostUsdPerHour', type: 'number' },
  // Billing
  BILLING_PRIMARY_PROVIDER: { path: 'billing.primaryProvider', type: 'string' },
  STRIPE_SECRET_KEY: { path: 'billing.stripe.secretKey', type: 'string' },
  STRIPE_WEBHOOK_SECRET: { path: 'billing.stripe.webhookSecret', type: 'string' },
  CREEM_API_KEY: { path: 'billing.creem.apiKey', type: 'string' },
  CREEM_WEBHOOK_SECRET: { path: 'billing.creem.webhookSecret', type: 'string' },
  // Auth
  AUTH_PUBLIC_BASE_URL: { path: 'auth.publicBaseUrl', type: 'string' },
  AUTH_JWT_SECRET: { path: 'auth.jwtSecret', type: 'string' },
  AUTH_JWT_TTL_SECS: { path: 'auth.jwtTtlSecs', type: 'number' },
  GOOGLE_CLIENT_ID: { path: 'auth.googleClientId', type: 'string' },
  GOOGLE_CLIENT_SECRET: { path: 'auth.googleClientSecret', type: 'string' },
  // Evaluation
  EVALUATION_STORAGE_ROOT: { path: 'evaluation.storageRoot', type: 'string' },
  // Gmail OAuth integration
  GMAIL_CLIENT_ID: { path: 'integrations.gmail.clientId', type: 'string' },
  GMAIL_CLIENT_SECRET: { path: 'integrations.gmail.clientSecret', type: 'string' },
  GMAIL_REDIRECT_URI: { path: 'integrations.gmail.redirectUri', type: 'string' },
  // Shared-service connectivity — override with private IPs for cluster deployments
  SHARED_REDIS_HOST: { path: 'sharedServices.redisHost', type: 'string' },
  SHARED_REDIS_PORT: { path: 'sharedServices.redisPort', type: 'number' },
  SHARED_POSTGRES_HOST: { path: 'sharedServices.postgresHost', type: 'string' },
  SHARED_POSTGRES_PORT: { path: 'sharedServices.postgresPort', type: 'number' },
  SHARED_POSTGRES_USER: { path: 'sharedServices.postgresUser', type: 'string' },
  SHARED_POSTGRES_PASSWORD: { path: 'sharedServices.postgresPassword', type: 'string' },
  SHARED_POSTGRES_DATABASE: { path: 'sharedServices.postgresDatabase', type: 'string' },
  SHARED_API_BASE_URL: { path: 'sharedServices.apiBaseUrl', type: 'string' },
  // Nomad
  NOMAD_TOKEN: { path: 'nomad.token', type: 'string' },
  NOMAD_ADDR: { path: 'nomad.addr', type: 'string' },
  NOMAD_MAX_AGENT_NODES: { path: 'nomad.maxAgentNodes', type: 'number' },
  NOMAD_AGENT_MEMORY_RESERVATION_MB: { path: 'nomad.agentMemoryReservationMb', type: 'number' },
  NOMAD_AGENT_CPU_RESERVATION_MHZ: { path: 'nomad.agentCpuReservationMhz', type: 'number' },
  NOMAD_AUTOSCALE_NODE_POOL: { path: 'nomad.nodePool', type: 'string' },
  // External backend `traderton` (P3-16) — targets the externalBackends.traderton
  // registry entry in default.yaml. The HMAC secret is NOT an override: the
  // entry's caller.hmacSecretRef names the env var (TRADERTON_BOUNDARY_HMAC_SECRET)
  // and resolveConfiguredExternalBackend reads it.
  TRADERTON_BOUNDARY_URL: { path: 'externalBackends.traderton.endpoint.baseUrl', type: 'string' },
  TRADERTON_BOUNDARY_CONSUMER_ID: { path: 'externalBackends.traderton.caller.consumerId', type: 'string' },
  TRADERTON_BOUNDARY_KEY_ID: { path: 'externalBackends.traderton.caller.keyId', type: 'string' },
  TRADERTON_BOUNDARY_TIMEOUT_MS: { path: 'externalBackends.traderton.endpoint.requestTimeoutMs', type: 'number' },
};

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const srcVal = source[key];
    const tgtVal = result[key];
    if (srcVal && typeof srcVal === 'object' && !Array.isArray(srcVal) && tgtVal && typeof tgtVal === 'object' && !Array.isArray(tgtVal)) {
      result[key] = deepMerge(tgtVal as Record<string, unknown>, srcVal as Record<string, unknown>);
    } else {
      result[key] = srcVal;
    }
  }
  return result;
}

function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (!current[part] || typeof current[part] !== 'object') {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]!] = value;
}

function coerceEnvValue(raw: string, type: EnvType): unknown {
  switch (type) {
    case 'number': return Number(raw);
    case 'boolean': {
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      throw new Error(`Invalid boolean env value: "${raw}" — must be true, false, 1, or 0`);
    }
    default: return raw;
  }
}

function applyEnvOverrides(merged: Record<string, unknown>): void {
  for (const [envVar, override] of Object.entries(ENV_OVERRIDES)) {
    const value = process.env[envVar];
    // Skip undefined and empty strings — empty string from docker-compose ${VAR:-} must not
    // stomp defaults set in default.yaml.
    if (value !== undefined && value !== '') {
      setNestedValue(merged, override.path, coerceEnvValue(value, override.type));
    }
  }
}

export function loadConfig(configDir?: string): AppConfig {
  const dir = configDir ?? MONOREPO_CONFIG_DIR;
  const defaultPath = resolve(dir, 'default.yaml');

  if (!existsSync(defaultPath)) {
    throw new Error(`Config file not found: ${defaultPath}`);
  }

  const base = parseYaml(readFileSync(defaultPath, 'utf8')) as Record<string, unknown>;

  const env = process.env['NODE_ENV'] ?? 'development';
  const envPath = resolve(dir, `${env}.yaml`);
  const envOverlay = existsSync(envPath)
    ? (parseYaml(readFileSync(envPath, 'utf8')) as Record<string, unknown>)
    : {};

  const merged = deepMerge(base, envOverlay);
  applyEnvOverrides(merged);

  const config = AppConfigSchema.parse(merged);

  // D19 (P3-18): protocol mcp is development/test only. Uses the same `env` the
  // billing checks below use (NODE_ENV, defaulting to development).
  const protocolViolations = findExternalBackendProtocolViolations(config.externalBackends, env);
  if (protocolViolations.length > 0) {
    throw new Error(`Invalid externalBackends config: ${protocolViolations.join('; ')}`);
  }

  // Staging and production must not build login or connection links on localhost.
  const localAuthViolations = findLocalhostAuthViolations({ publicBaseUrl: config.auth.publicBaseUrl }, env);
  if (localAuthViolations.length > 0) {
    throw new Error(`Invalid auth config: ${localAuthViolations.join('; ')}`);
  }

  if (env === 'production' && config.billing.primaryProvider === 'mock') {
    throw new Error(
      "billing.primaryProvider is 'mock' in a production environment — " +
      "set BILLING_PRIMARY_PROVIDER=creem (or stripe) in .env.prod or override billing.primaryProvider in config/production.yaml",
    );
  }

  // Warn if staging is accidentally connected to a real billing provider.
  // Staging should always use mock billing unless explicitly testing payments.
  if (env === 'staging' && config.billing.primaryProvider !== 'mock') {
    console.warn(
      `⚠️  staging is using billing.primaryProvider='${config.billing.primaryProvider}' (not mock). ` +
      'Real charges may apply. Override with BILLING_PRIMARY_PROVIDER=mock in .env.staging if unintended.',
    );
  }

  return config;
}

/**
 * Resolve a registered external backend + its HMAC secret from the env var its
 * `caller.hmacSecretRef` names. The only process.env read for backend secrets
 * (configuration best practice: env is read in the loader module).
 */
export function resolveConfiguredExternalBackend(
  config: AppConfig,
  backendId: string | undefined,
): Result<ResolvedExternalBackend> {
  return resolveExternalBackend(config.externalBackends, backendId, process.env);
}
