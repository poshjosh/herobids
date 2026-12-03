import { ForwardedBrowserProfileSchema, type ForwardedBrowserProfile } from '@herobids/domain';
import { createLogger } from '../logger.js';

const logger = createLogger('tools:browser-profile');

export type FetchSite = 'none' | 'same-origin' | 'cross-site';

export interface NavigationHeaderOptions {
  /** Per-tool Accept value (HTML for browse_url, PDF for read_document). */
  accept: string;
  fetchSite: FetchSite;
}

interface Memo {
  raw: string;
  profile: ForwardedBrowserProfile | undefined;
}

let memo: Memo | undefined;
let missingProfileWarned = false;

function parseProfile(raw: string): ForwardedBrowserProfile | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.message : String(error) },
      'BROWSER_PROFILE_JSON is not valid JSON; continuing without a browser identity',
    );
    return undefined;
  }
  const parsed = ForwardedBrowserProfileSchema.safeParse(json);
  if (!parsed.success) {
    logger.warn(
      { reason: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') },
      'BROWSER_PROFILE_JSON failed validation; continuing without a browser identity',
    );
    return undefined;
  }
  return parsed.data;
}

/**
 * The browser identity forwarded by the worker as BROWSER_PROFILE_JSON. Read at call time so
 * tests can change the env; parsing is cached by the raw string. A missing or unusable value
 * is warn-and-continue (plan D4): the caller gets undefined and must not invent a User-Agent.
 * Warnings are logged once per process (absent) or once per distinct bad value (invalid).
 */
export function getBrowserProfile(): ForwardedBrowserProfile | undefined {
  const raw = process.env['BROWSER_PROFILE_JSON'];
  if (!raw) {
    if (!missingProfileWarned) {
      missingProfileWarned = true;
      logger.warn('BROWSER_PROFILE_JSON is not set; web tools send no browser identity override');
    }
    return undefined;
  }
  if (memo && memo.raw === raw) return memo.profile;
  const profile = parseProfile(raw);
  memo = { raw, profile };
  return profile;
}

/** Escapes a value for an RFC 8941 quoted string (structured header). */
function quoteStructured(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

function buildClientHintHeaders(profile: ForwardedBrowserProfile): Record<string, string> {
  const hints = profile.clientHints;
  if (!hints) return {};
  return {
    'Sec-CH-UA': hints.brands
      .map(({ brand, version }) => `${quoteStructured(brand)};v=${quoteStructured(version)}`)
      .join(', '),
    'Sec-CH-UA-Mobile': hints.mobile ? '?1' : '?0',
    'Sec-CH-UA-Platform': quoteStructured(hints.platform),
  };
}

function buildFetchMetadataHeaders(
  profile: ForwardedBrowserProfile,
  fetchSite: FetchSite,
): Record<string, string> {
  if (!profile.sendsFetchMetadata) return {};
  return {
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': fetchSite,
    ...(profile.sendsFetchUser ? { 'Sec-Fetch-User': '?1' } : {}),
  };
}

/**
 * Headers for a page-load style request (browse_url, read_document).
 *
 * `profile` may be undefined (no BROWSER_PROFILE_JSON, see D4). The result is then just the
 * tool's own `Accept`, so callers need no branching and never fall back to a made-up User-Agent.
 */
export function buildNavigationHeaders(
  profile: ForwardedBrowserProfile | undefined,
  { accept, fetchSite }: NavigationHeaderOptions,
): Record<string, string> {
  if (!profile) return { Accept: accept };
  return {
    'User-Agent': profile.userAgent,
    Accept: accept,
    'Accept-Language': profile.acceptLanguage,
    ...buildClientHintHeaders(profile),
    ...buildFetchMetadataHeaders(profile, fetchSite),
  };
}

/**
 * Fetch-site value for a request given the previous URL in the chain. Same-site subdomain
 * hops are approximated as cross-site (plan 4.3). Unparseable URLs count as cross-site.
 */
export function resolveFetchSite(previousUrl: string | undefined, nextUrl: string): FetchSite {
  if (previousUrl === undefined) return 'none';
  try {
    return new URL(previousUrl).origin === new URL(nextUrl).origin ? 'same-origin' : 'cross-site';
  } catch {
    return 'cross-site';
  }
}

/**
 * Identity headers for make_http_request (D5): User-Agent and Accept-Language, each only when
 * the caller did not set it (case-insensitive). Never adds Accept, Sec-Fetch-* or Sec-CH-UA,
 * because an API client is not a page load. Returns a new object.
 */
export function applyDefaultIdentityHeaders(
  profile: ForwardedBrowserProfile | undefined,
  headers?: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = { ...headers };
  if (!profile) return result;
  const supplied = new Set(Object.keys(result).map((name) => name.toLowerCase()));
  if (!supplied.has('user-agent')) result['User-Agent'] = profile.userAgent;
  if (!supplied.has('accept-language')) result['Accept-Language'] = profile.acceptLanguage;
  return result;
}
