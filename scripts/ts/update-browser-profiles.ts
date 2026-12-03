/**
 * update-browser-profiles.ts — keeps config/browser-profiles.yaml current.
 *
 * Each profile in the file is a curated browser identity (User-Agent, platform, client hints) that
 * agent web tools present to websites. Browser versions go stale every few weeks, so this script
 * looks up the current stable versions and rewrites the derived fields of every profile.
 *
 * Operator-owned fields are never touched: id, weight, browser, os, acceptLanguage,
 * sendsFetchMetadata, sendsFetchUser. Derived fields are rewritten: userAgent, platform,
 * clientHints. `reviewedAt` is set to today on every successful run. YAML comments survive.
 *
 * If the file does not exist, it is created with a default set of profiles.
 *
 * Usage:
 *   pnpm --filter @herobids/scripts run update-browser-profiles
 *   pnpm --filter @herobids/scripts run update-browser-profiles -- --check
 *   pnpm --filter @herobids/scripts run update-browser-profiles -- --dry-run
 *   pnpm --filter @herobids/scripts run update-browser-profiles -- --safari-version 26.1
 *
 * Options:
 *   --check                  Do not write. Exit 1 when the file differs from the current stable versions.
 *   --dry-run                Do not write. Print the resulting file to stdout.
 *   --safari-version <x[.y]> Safari has no public version feed. Pass the current version to update
 *                            safari profiles. Without it, existing safari profiles are left as they are.
 *   --file <path>            Profile file to update (default: <repo>/config/browser-profiles.yaml).
 *
 * Version sources (public, read-only GET requests, no project data is sent):
 *   Chrome   https://versionhistory.googleapis.com
 *   Edge     https://edgeupdates.microsoft.com/api/products
 *   Firefox  https://product-details.mozilla.org/1.0/firefox_versions.json
 *
 * The Chromium client-hint brand list (the "Not A Brand" grease entry and the order of the three
 * brands) follows Chromium's GetGreasedUserAgentBrandVersion and ShuffleBrandList, seeded with the
 * major version. After changing this script, compare its output with a real browser's Sec-CH-UA.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document, isMap, isSeq, parseDocument, type YAMLMap } from 'yaml';

const SCRIPT = 'update-browser-profiles';
const DEFAULT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../config/browser-profiles.yaml');
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_AFTER_DAYS = 90;
/** lineWidth 0 keeps each User-Agent on one line instead of folding it. */
const YAML_OUTPUT = { lineWidth: 0 } as const;

type Browser = 'chrome' | 'edge' | 'firefox' | 'safari';
type Os = 'windows' | 'macos' | 'linux';

const BROWSERS: readonly Browser[] = ['chrome', 'edge', 'firefox', 'safari'];
const OSES: readonly Os[] = ['windows', 'macos', 'linux'];

interface Options {
  check: boolean;
  dryRun: boolean;
  file: string;
  safariVersion: string | undefined;
}

interface ClientHints {
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  platform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  mobile: boolean;
  model: string;
  wow64: boolean;
}

interface DerivedFields {
  userAgent: string;
  platform: string;
  clientHints: ClientHints | undefined;
}

// ── Static tables (not fetched). Revisit when the OS landscape moves. ──────

interface PlatformInfo {
  /** Token inside the parentheses of a Chromium User-Agent. Frozen by Chromium's UA reduction. */
  chromiumUaToken: string;
  /** Token inside the parentheses of a Firefox User-Agent (the rv: part is added later). */
  firefoxUaToken: string;
  /** navigator.platform */
  navigatorPlatform: string;
  /** Sec-CH-UA-Platform */
  hintPlatform: string;
  /** Sec-CH-UA-Platform-Version. Empty on Linux, as in Chrome. */
  hintPlatformVersion: string;
  hintArchitecture: string;
}

const PLATFORMS: Record<Os, PlatformInfo> = {
  windows: {
    chromiumUaToken: 'Windows NT 10.0; Win64; x64',
    firefoxUaToken: 'Windows NT 10.0; Win64; x64',
    navigatorPlatform: 'Win32',
    hintPlatform: 'Windows',
    hintPlatformVersion: '15.0.0',
    hintArchitecture: 'x86',
  },
  macos: {
    chromiumUaToken: 'Macintosh; Intel Mac OS X 10_15_7',
    firefoxUaToken: 'Macintosh; Intel Mac OS X 10.15',
    navigatorPlatform: 'MacIntel',
    hintPlatform: 'macOS',
    hintPlatformVersion: '26.1.0',
    hintArchitecture: 'arm',
  },
  linux: {
    chromiumUaToken: 'X11; Linux x86_64',
    firefoxUaToken: 'X11; Linux x86_64',
    navigatorPlatform: 'Linux x86_64',
    hintPlatform: 'Linux',
    hintPlatformVersion: '',
    hintArchitecture: 'x86',
  },
};

const CHROMIUM_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const FIREFOX_ACCEPT_LANGUAGE = 'en-US,en;q=0.5';
const SAFARI_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

interface ProfileSeed {
  id: string;
  weight: number;
  browser: Browser;
  os: Os;
  acceptLanguage: string;
  /** Safari does not send Sec-Fetch-User. */
  sendsFetchUser?: false;
}

const DEFAULT_PROFILES: readonly ProfileSeed[] = [
  { id: 'chrome-windows', weight: 4, browser: 'chrome', os: 'windows', acceptLanguage: CHROMIUM_ACCEPT_LANGUAGE },
  { id: 'chrome-macos', weight: 3, browser: 'chrome', os: 'macos', acceptLanguage: CHROMIUM_ACCEPT_LANGUAGE },
  { id: 'chrome-linux', weight: 1, browser: 'chrome', os: 'linux', acceptLanguage: CHROMIUM_ACCEPT_LANGUAGE },
  { id: 'edge-windows', weight: 2, browser: 'edge', os: 'windows', acceptLanguage: CHROMIUM_ACCEPT_LANGUAGE },
  { id: 'firefox-windows', weight: 2, browser: 'firefox', os: 'windows', acceptLanguage: FIREFOX_ACCEPT_LANGUAGE },
  { id: 'firefox-macos', weight: 1, browser: 'firefox', os: 'macos', acceptLanguage: FIREFOX_ACCEPT_LANGUAGE },
  { id: 'safari-macos', weight: 2, browser: 'safari', os: 'macos', acceptLanguage: SAFARI_ACCEPT_LANGUAGE, sendsFetchUser: false },
];

const FILE_HEADER_COMMENT = [
  ' Curated browser identities for agent web tools (browse_url, read_document,',
  ' make_http_request, browse_interactive). Each agent gets ONE profile, chosen by a stable',
  ' hash of its agentId and weighted by `weight`.',
  ' ',
  ' Operator-owned fields: id, weight, browser, os, acceptLanguage, sendsFetchMetadata, sendsFetchUser.',
  ' Derived fields (userAgent, platform, clientHints) and reviewedAt are rewritten by:',
  `   pnpm --filter @herobids/scripts run ${SCRIPT}`,
  ' Do not edit derived fields by hand.',
].join('\n');

// ── Small helpers ──────────────────────────────────────────────────────────

function fail(message: string): never {
  throw new Error(message);
}

function pick<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) fail(`internal error: index ${index} out of range`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asVersion(value: unknown, source: string): string {
  if (typeof value !== 'string' || !/^\d+(\.\d+){1,3}$/.test(value)) {
    fail(`${source}: unexpected version value ${JSON.stringify(value)}`);
  }
  return value;
}

function major(version: string): number {
  return Number.parseInt(version.split('.')[0] ?? '', 10);
}

/** Numeric dotted-version comparison: negative when a < b. */
function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { check: false, dryRun: false, file: DEFAULT_FILE, safariVersion: undefined };
  const args = argv.filter((arg) => arg !== '--');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--file') options.file = resolve(args[++i] ?? fail('--file needs a path'));
    else if (arg === '--safari-version') {
      const value = args[++i] ?? fail('--safari-version needs a value, for example 26.1');
      if (!/^\d+(\.\d+)?$/.test(value)) fail(`--safari-version must look like 26 or 26.1, got "${value}"`);
      options.safariVersion = value;
    } else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else fail(`unknown argument "${arg}". Use --help.`);
  }
  if (options.check && options.dryRun) fail('--check and --dry-run cannot be combined');
  return options;
}

// ── Version lookups ────────────────────────────────────────────────────────

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) fail(`${url} responded with HTTP ${response.status}`);
  return response.json();
}

async function latestChromeVersion(os: Os): Promise<string> {
  const platform = { windows: 'win', macos: 'mac', linux: 'linux' }[os];
  const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/${platform}/channels/stable/versions?pageSize=1&orderBy=version%20desc`;
  const body = await fetchJson(url);
  const first = isRecord(body) && Array.isArray(body['versions']) ? body['versions'][0] : undefined;
  return asVersion(isRecord(first) ? first['version'] : undefined, url);
}

async function latestEdgeVersion(os: Os): Promise<string> {
  if (os === 'linux') fail('edge profiles on linux are not supported by this script');
  const url = 'https://edgeupdates.microsoft.com/api/products';
  const body = await fetchJson(url);
  if (!Array.isArray(body)) fail(`${url}: expected an array`);
  const stable = body.find((product) => isRecord(product) && product['Product'] === 'Stable');
  const releases = isRecord(stable) && Array.isArray(stable['Releases']) ? stable['Releases'] : [];
  const wantedPlatform = os === 'windows' ? 'Windows' : 'MacOS';
  const versions = releases
    .filter((release): release is Record<string, unknown> => isRecord(release))
    .filter((release) => release['Platform'] === wantedPlatform)
    .filter((release) => os !== 'windows' || release['Architecture'] === 'x64')
    .map((release) => asVersion(release['ProductVersion'], url));
  const newest = versions.sort(compareVersions).at(-1);
  return newest ?? fail(`${url}: no stable Edge release found for ${os}`);
}

async function latestFirefoxVersion(): Promise<string> {
  const url = 'https://product-details.mozilla.org/1.0/firefox_versions.json';
  const body = await fetchJson(url);
  return asVersion(isRecord(body) ? body['LATEST_FIREFOX_VERSION'] : undefined, url);
}

/** Looks each (browser, os) pair up once, however many profiles use it. */
function createVersionResolver(): (browser: Browser, os: Os) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (browser, os) => {
    const key = browser === 'firefox' ? 'firefox' : `${browser}:${os}`;
    let pending = cache.get(key);
    if (!pending) {
      if (browser === 'chrome') pending = latestChromeVersion(os);
      else if (browser === 'edge') pending = latestEdgeVersion(os);
      else if (browser === 'firefox') pending = latestFirefoxVersion();
      else pending = Promise.reject(new Error('safari versions are not looked up'));
      cache.set(key, pending);
    }
    return pending;
  };
}

// ── Identity construction ──────────────────────────────────────────────────

const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'] as const;
const GREASE_VERSIONS = ['8', '99', '24'] as const;
const BRAND_ORDERS: readonly (readonly number[])[] = [
  [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
];

function buildClientHints(brand: 'Google Chrome' | 'Microsoft Edge', version: string, os: Os): ClientHints {
  const seed = major(version);
  const greaseVersion = pick(GREASE_VERSIONS, seed % GREASE_VERSIONS.length);
  const greaseBrand = `Not${pick(GREASE_CHARS, seed % GREASE_CHARS.length)}A${pick(GREASE_CHARS, (seed + 1) % GREASE_CHARS.length)}Brand`;
  const majorText = String(seed);
  // Edge's own build number is not the Chromium build, so Chromium's full version is approximated.
  const chromiumFull = brand === 'Google Chrome' ? version : `${majorText}.0.0.0`;
  const entries = [
    { brand: greaseBrand, version: greaseVersion, full: `${greaseVersion}.0.0.0` },
    { brand: 'Chromium', version: majorText, full: chromiumFull },
    { brand, version: majorText, full: version },
  ];
  // Chromium places entry i at position order[i].
  const order = pick(BRAND_ORDERS, seed % BRAND_ORDERS.length);
  const placed: (typeof entries)[number][] = [];
  entries.forEach((entry, i) => {
    placed[pick(order, i)] = entry;
  });
  const platform = PLATFORMS[os];
  return {
    brands: placed.map((entry) => ({ brand: entry.brand, version: entry.version })),
    fullVersionList: placed.map((entry) => ({ brand: entry.brand, version: entry.full })),
    platform: platform.hintPlatform,
    platformVersion: platform.hintPlatformVersion,
    architecture: platform.hintArchitecture,
    bitness: '64',
    mobile: false,
    model: '',
    wow64: false,
  };
}

function buildDerivedFields(browser: Browser, os: Os, version: string): DerivedFields {
  const platform = PLATFORMS[os];
  const majorText = String(major(version));
  const chromiumBase = `Mozilla/5.0 (${platform.chromiumUaToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorText}.0.0.0 Safari/537.36`;
  switch (browser) {
    case 'chrome':
      return { userAgent: chromiumBase, platform: platform.navigatorPlatform, clientHints: buildClientHints('Google Chrome', version, os) };
    case 'edge':
      return {
        userAgent: `${chromiumBase} Edg/${majorText}.0.0.0`,
        platform: platform.navigatorPlatform,
        clientHints: buildClientHints('Microsoft Edge', version, os),
      };
    case 'firefox':
      return {
        userAgent: `Mozilla/5.0 (${platform.firefoxUaToken}; rv:${majorText}.0) Gecko/20100101 Firefox/${majorText}.0`,
        platform: platform.navigatorPlatform,
        clientHints: undefined,
      };
    case 'safari':
      if (os !== 'macos') fail('safari profiles are only supported on macos');
      return {
        userAgent: `Mozilla/5.0 (${platform.chromiumUaToken}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Safari/605.1.15`,
        platform: platform.navigatorPlatform,
        clientHints: undefined,
      };
  }
}

// ── File handling ──────────────────────────────────────────────────────────

function loadOrCreateDocument(options: Options): { doc: Document; created: boolean } {
  if (existsSync(options.file)) {
    const doc = parseDocument(readFileSync(options.file, 'utf8'));
    if (doc.errors.length > 0) fail(`${options.file} is not valid YAML: ${doc.errors[0]?.message}`);
    return { doc, created: false };
  }
  const seeds = DEFAULT_PROFILES.filter((seed) => {
    if (seed.browser === 'safari' && !options.safariVersion) {
      console.warn(`[${SCRIPT}] skipping ${seed.id}: pass --safari-version to include safari profiles`);
      return false;
    }
    return true;
  });
  const doc = new Document({ reviewedAt: today(), staleAfterDays: DEFAULT_STALE_AFTER_DAYS, profiles: seeds });
  doc.commentBefore = FILE_HEADER_COMMENT;
  return { doc, created: true };
}

function readEnum<T extends string>(entry: YAMLMap, key: string, allowed: readonly T[], id: string): T {
  const value = entry.get(key);
  const match = allowed.find((candidate) => candidate === value);
  return match ?? fail(`profile "${id}": "${key}" must be one of ${allowed.join(', ')}`);
}

function existingSafariVersion(entry: YAMLMap): string | undefined {
  const userAgent = entry.get('userAgent');
  return typeof userAgent === 'string' ? /Version\/(\d+(?:\.\d+)?) Safari/.exec(userAgent)?.[1] : undefined;
}

interface ProfileReport {
  id: string;
  before: string | undefined;
  after: string | undefined;
  note?: string;
}

async function refreshProfiles(doc: Document, options: Options): Promise<ProfileReport[]> {
  const profiles = doc.get('profiles');
  if (!isSeq(profiles) || profiles.items.length === 0) fail('"profiles" must be a non-empty list');
  const resolveVersion = createVersionResolver();
  const reports: ProfileReport[] = [];

  for (const item of profiles.items) {
    if (!isMap(item)) fail('every entry in "profiles" must be a mapping');
    const id = String(item.get('id') ?? fail('every profile needs an "id"'));
    const browser = readEnum(item, 'browser', BROWSERS, id);
    const os = readEnum(item, 'os', OSES, id);
    const before = typeof item.get('userAgent') === 'string' ? String(item.get('userAgent')) : undefined;

    let version: string | undefined;
    let note: string | undefined;
    if (browser === 'safari') {
      version = options.safariVersion ?? existingSafariVersion(item);
      if (!options.safariVersion) note = 'safari version not verified, pass --safari-version to update it';
      if (!version) fail(`profile "${id}": no safari version known, pass --safari-version`);
    } else {
      version = await resolveVersion(browser, os);
    }

    const derived = buildDerivedFields(browser, os, version);
    item.set('userAgent', derived.userAgent);
    item.set('platform', derived.platform);
    if (derived.clientHints) item.set('clientHints', doc.createNode(derived.clientHints));
    else item.delete('clientHints');
    reports.push({ id, before, after: derived.userAgent, ...(note ? { note } : {}) });
  }

  doc.set('reviewedAt', today());
  if (!doc.has('staleAfterDays')) doc.set('staleAfterDays', DEFAULT_STALE_AFTER_DAYS);
  return reports;
}

/** Everything except reviewedAt, so a check does not fail only because the date moved. */
function comparableContent(doc: Document): string {
  const value: unknown = doc.toJS();
  if (!isRecord(value)) return '';
  const { reviewedAt: _reviewedAt, ...rest } = value;
  return JSON.stringify(rest);
}

function writeAtomically(file: string, content: string): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, content, 'utf8');
  renameSync(temporary, file);
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { doc, created } = loadOrCreateDocument(options);
  const previousContent = created ? '' : comparableContent(parseDocument(doc.toString(YAML_OUTPUT)));

  const reports = await refreshProfiles(doc, options);
  const changed = comparableContent(doc) !== previousContent;

  for (const report of reports) {
    const status = report.before === report.after ? 'unchanged' : 'updated';
    console.log(`[${SCRIPT}] ${report.id}: ${status}${report.note ? ` (${report.note})` : ''}`);
    if (status === 'updated') {
      if (report.before) console.log(`    - ${report.before}`);
      console.log(`    + ${report.after}`);
    }
  }

  if (options.check) {
    if (changed) {
      console.error(`[${SCRIPT}] ${options.file} is out of date. Run: pnpm --filter @herobids/scripts run ${SCRIPT}`);
      process.exitCode = 1;
    } else {
      console.log(`[${SCRIPT}] ${options.file} is up to date.`);
    }
    return;
  }

  if (options.dryRun) {
    console.log(`\n${doc.toString(YAML_OUTPUT)}`);
    return;
  }

  writeAtomically(options.file, doc.toString(YAML_OUTPUT));
  console.log(`[${SCRIPT}] ${created ? 'created' : 'wrote'} ${options.file} (reviewedAt ${today()}).`);
}

main().catch((error: unknown) => {
  console.error(`[${SCRIPT}] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
