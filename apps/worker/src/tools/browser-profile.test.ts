import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForwardedBrowserProfileSchema, toForwardedBrowserProfile, type ForwardedBrowserProfile } from '@herobids/domain';
import { loadBrowserProfilesConfig } from '@herobids/domain/config/load-browser-profiles';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../logger.js', () => ({ createLogger: () => mockLogger }));

type BrowserProfileModule = typeof import('./browser-profile.js');

const COMMITTED_CONFIG = fileURLToPath(new URL('../../../../config/browser-profiles.yaml', import.meta.url));
const HTML_ACCEPT = 'text/html,application/xhtml+xml';

// Inline fixtures: synthetic values on purpose, so a refresh of config/browser-profiles.yaml
// (update-browser-profiles) can never change what these tests expect.
const CHROMIUM_PROFILE: ForwardedBrowserProfile = {
  id: 'fixture-chromium',
  userAgent: 'Mozilla/5.0 (FixtureOS) FixtureKit/1.0 (KHTML, like Gecko) Chrome/77.0.0.0 Safari/537.36',
  platform: 'FixturePlatform',
  acceptLanguage: 'xx-YY,xx;q=0.9',
  clientHints: {
    brands: [
      { brand: 'Fixture Browser', version: '77' },
      { brand: 'Not/A)Brand', version: '3' },
      { brand: 'Chromium', version: '77' },
    ],
    fullVersionList: [
      { brand: 'Fixture Browser', version: '77.1.2.3' },
      { brand: 'Not/A)Brand', version: '3.0.0.0' },
      { brand: 'Chromium', version: '77.1.2.3' },
    ],
    platform: 'FixtureOS',
    platformVersion: '1.2.3',
    architecture: 'fixture-arch',
    bitness: '64',
    mobile: false,
    model: '',
    wow64: false,
  },
  sendsFetchMetadata: true,
  sendsFetchUser: true,
};

const { clientHints: _clientHints, ...GECKO_PROFILE_BASE } = CHROMIUM_PROFILE;
const GECKO_PROFILE: ForwardedBrowserProfile = {
  ...GECKO_PROFILE_BASE,
  id: 'fixture-gecko',
  userAgent: 'Mozilla/5.0 (FixtureOS; rv:5.0) Gecko/20100101 FixtureFox/5.0',
  acceptLanguage: 'xx-YY,xx;q=0.5',
};

/** The Sec-CH-UA value a profile must produce: its brands in order, each as "brand";v="version". */
function expectedSecChUa(profile: ForwardedBrowserProfile): string {
  return profile.clientHints!.brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(', ');
}

/** A fresh module instance, so the warn-once state does not leak between tests. */
async function loadModule(): Promise<BrowserProfileModule> {
  vi.resetModules();
  return import('./browser-profile.js');
}

describe('browser-profile', () => {
  const originalEnv = process.env['BROWSER_PROFILE_JSON'];

  beforeEach(() => {
    mockLogger.warn.mockClear();
    delete process.env['BROWSER_PROFILE_JSON'];
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env['BROWSER_PROFILE_JSON'];
    else process.env['BROWSER_PROFILE_JSON'] = originalEnv;
  });

  describe('getBrowserProfile', () => {
    it('returns the profile parsed from BROWSER_PROFILE_JSON', async () => {
      const { getBrowserProfile } = await loadModule();
      const profile = CHROMIUM_PROFILE;
      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(profile);

      expect(getBrowserProfile()).toEqual(profile);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('returns undefined and warns only once per process when the variable is absent', async () => {
      const { getBrowserProfile } = await loadModule();

      expect(getBrowserProfile()).toBeUndefined();
      expect(getBrowserProfile()).toBeUndefined();
      expect(getBrowserProfile()).toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('returns undefined and warns when the value is not valid JSON', async () => {
      const { getBrowserProfile } = await loadModule();
      process.env['BROWSER_PROFILE_JSON'] = '{not json';

      expect(getBrowserProfile()).toBeUndefined();
      expect(getBrowserProfile()).toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn.mock.calls[0]?.[0]).toHaveProperty('reason');
    });

    it('returns undefined and names the failing field when the profile violates the schema', async () => {
      const { getBrowserProfile } = await loadModule();
      const { userAgent: _userAgent, ...withoutUserAgent } = CHROMIUM_PROFILE;
      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(withoutUserAgent);

      expect(getBrowserProfile()).toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn.mock.calls[0]?.[0]).toEqual({ reason: expect.stringContaining('userAgent') });
    });

    it.each([
      ['a CR/LF in userAgent', 'userAgent', 'Mozilla/5.0\r\nX-Injected: 1'],
      ['a non-Latin1 character in userAgent', 'userAgent', 'Mozilla/5.0 \u65E5\u672C'],
      ['a tab in acceptLanguage', 'acceptLanguage', 'en-US,\ten;q=0.9'],
      ['a trailing space in platform', 'platform', 'FixturePlatform '],
    ])(
      'returns undefined and warns with the field path but not the value for %s',
      async (_name, field, value) => {
        const { getBrowserProfile } = await loadModule();
        process.env['BROWSER_PROFILE_JSON'] = JSON.stringify({ ...CHROMIUM_PROFILE, [field]: value });

        expect(getBrowserProfile()).toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        const [fields, message] = mockLogger.warn.mock.calls[0] ?? [];
        const reason = (fields as { reason: string }).reason;
        expect(reason).toContain(`${field}:`);
        expect(`${reason} ${String(message)}`).not.toContain(value.trim());
        expect(`${reason} ${String(message)}`).not.toContain('X-Injected');
      },
    );

    it('returns undefined and names the nested field path for a header-unsafe client hint', async () => {
      const { getBrowserProfile } = await loadModule();
      const hints = CHROMIUM_PROFILE.clientHints!;
      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify({
        ...CHROMIUM_PROFILE,
        clientHints: { ...hints, brands: [{ brand: 'Fixture\nBrowser', version: '77' }] },
      });

      expect(getBrowserProfile()).toBeUndefined();

      const reason = (mockLogger.warn.mock.calls[0]?.[0] as { reason: string }).reason;
      expect(reason).toContain('clientHints.brands.0.brand:');
    });

    it('recovers when a valid payload follows an unsafe one in the same module instance', async () => {
      const { getBrowserProfile } = await loadModule();
      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify({ ...CHROMIUM_PROFILE, userAgent: 'bad\r\nvalue' });
      expect(getBrowserProfile()).toBeUndefined();

      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(CHROMIUM_PROFILE);
      expect(getBrowserProfile()).toEqual(CHROMIUM_PROFILE);
    });

    it('reflects env changes between calls', async () => {
      const { getBrowserProfile } = await loadModule();
      const chrome = CHROMIUM_PROFILE;
      const firefox = GECKO_PROFILE;

      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(chrome);
      expect(getBrowserProfile()?.id).toBe(chrome.id);

      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(firefox);
      expect(getBrowserProfile()?.id).toBe(firefox.id);

      delete process.env['BROWSER_PROFILE_JSON'];
      expect(getBrowserProfile()).toBeUndefined();
    });
  });

  describe('buildNavigationHeaders', () => {
    it('sends the identity, per-tool Accept and Sec-CH-UA hints for a Chromium profile', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile = CHROMIUM_PROFILE;

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers['User-Agent']).toBe(profile.userAgent);
      expect(headers['Accept-Language']).toBe(profile.acceptLanguage);
      expect(headers['Accept']).toBe(HTML_ACCEPT);
      expect(headers['Sec-CH-UA']).toBe(expectedSecChUa(profile));
      expect(headers['Sec-CH-UA-Mobile']).toBe(profile.clientHints!.mobile ? '?1' : '?0');
      expect(headers['Sec-CH-UA-Platform']).toBe(`"${profile.clientHints!.platform}"`);
    });

    it('keeps the brand order of the profile and escapes quotes in brand names', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const base = CHROMIUM_PROFILE;
      const profile: ForwardedBrowserProfile = {
        ...base,
        clientHints: {
          ...base.clientHints!,
          mobile: true,
          brands: [
            { brand: 'Chromium', version: '77' },
            { brand: 'Odd "Brand"', version: '24' },
          ],
        },
      };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers['Sec-CH-UA']).toBe('"Chromium";v="77", "Odd \\"Brand\\"";v="24"');
      expect(headers['Sec-CH-UA-Mobile']).toBe('?1');
    });

    it('sends no Sec-CH-UA headers for a profile without client hints', async () => {
      const { buildNavigationHeaders } = await loadModule();

      const headers = buildNavigationHeaders(GECKO_PROFILE, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers['User-Agent']).toBe(GECKO_PROFILE.userAgent);
      expect(Object.keys(headers).filter((name) => name.startsWith('Sec-CH-UA'))).toEqual([]);
    });

    it('sends fetch metadata with the given Sec-Fetch-Site for profiles that send it', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile = CHROMIUM_PROFILE;

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'cross-site' });

      expect(headers['Upgrade-Insecure-Requests']).toBe('1');
      expect(headers['Sec-Fetch-Dest']).toBe('document');
      expect(headers['Sec-Fetch-Mode']).toBe('navigate');
      expect(headers['Sec-Fetch-Site']).toBe('cross-site');
      expect(headers['Sec-Fetch-User']).toBe('?1');
    });

    it('sends no fetch metadata at all, including Sec-Fetch-User, when sendsFetchMetadata is false', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile: ForwardedBrowserProfile = {
        ...CHROMIUM_PROFILE,
        sendsFetchMetadata: false,
      };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'same-origin' });

      const names = Object.keys(headers);
      expect(names.filter((name) => name.startsWith('Sec-Fetch-'))).toEqual([]);
      expect(names).not.toContain('Upgrade-Insecure-Requests');
      expect(headers['User-Agent']).toBe(profile.userAgent);
    });

    it('omits only Sec-Fetch-User when sendsFetchUser is false', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile: ForwardedBrowserProfile = {
        ...CHROMIUM_PROFILE,
        sendsFetchUser: false,
      };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers).not.toHaveProperty('Sec-Fetch-User');
      expect(headers['Sec-Fetch-Site']).toBe('none');
      expect(headers['Sec-Fetch-Dest']).toBe('document');
      expect(headers['Upgrade-Insecure-Requests']).toBe('1');
    });

    it('sends fetch metadata without Sec-Fetch-User for a profile with sendsFetchUser false', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile: ForwardedBrowserProfile = { ...GECKO_PROFILE, sendsFetchMetadata: true, sendsFetchUser: false };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers).not.toHaveProperty('Sec-Fetch-User');
      expect(headers['Sec-Fetch-Mode']).toBe('navigate');
    });

    it('returns only the tool Accept when there is no profile', async () => {
      const { buildNavigationHeaders } = await loadModule();

      expect(buildNavigationHeaders(undefined, { accept: HTML_ACCEPT, fetchSite: 'cross-site' })).toEqual({
        Accept: HTML_ACCEPT,
      });
    });
  });

  describe('resolveFetchSite', () => {
    it('is none on the first request', async () => {
      const { resolveFetchSite } = await loadModule();

      expect(resolveFetchSite(undefined, 'https://example.com/')).toBe('none');
    });

    it('is same-origin when scheme, host and port are unchanged', async () => {
      const { resolveFetchSite } = await loadModule();

      expect(resolveFetchSite('https://example.com/a', 'https://example.com/b?x=1')).toBe('same-origin');
      expect(resolveFetchSite('https://example.com:443/a', 'https://example.com/b')).toBe('same-origin');
    });

    it.each([
      ['a different host', 'https://example.com/a', 'https://other.com/a'],
      ['a subdomain', 'https://example.com/a', 'https://www.example.com/a'],
      ['a different scheme', 'https://example.com/a', 'http://example.com/a'],
      ['a different port', 'https://example.com/a', 'https://example.com:8443/a'],
    ])('is cross-site for %s', async (_label, previous, next) => {
      const { resolveFetchSite } = await loadModule();

      expect(resolveFetchSite(previous, next)).toBe('cross-site');
    });

    it('treats unparseable URLs as cross-site instead of throwing', async () => {
      const { resolveFetchSite } = await loadModule();

      expect(resolveFetchSite('not a url', 'https://example.com/')).toBe('cross-site');
      expect(resolveFetchSite('https://example.com/', '::bad::')).toBe('cross-site');
    });
  });

  describe('applyDefaultIdentityHeaders', () => {
    it('adds the profile User-Agent and Accept-Language when the caller sent no headers', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const profile = CHROMIUM_PROFILE;

      expect(applyDefaultIdentityHeaders(profile)).toEqual({
        'User-Agent': profile.userAgent,
        'Accept-Language': profile.acceptLanguage,
      });
    });

    it.each(['User-Agent', 'user-agent', 'USER-AGENT'])(
      'keeps the caller %s value and casing instead of the profile one',
      async (name) => {
        const { applyDefaultIdentityHeaders } = await loadModule();
        const profile = CHROMIUM_PROFILE;

        const result = applyDefaultIdentityHeaders(profile, { [name]: 'my-client/1.0' });

        expect(result[name]).toBe('my-client/1.0');
        expect(Object.keys(result).filter((key) => key.toLowerCase() === 'user-agent')).toEqual([name]);
        expect(result['Accept-Language']).toBe(profile.acceptLanguage);
      },
    );

    it('keeps a caller accept-language in any casing', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const profile = CHROMIUM_PROFILE;

      const result = applyDefaultIdentityHeaders(profile, { 'accept-language': 'de' });

      expect(result['accept-language']).toBe('de');
      expect(result).not.toHaveProperty('Accept-Language');
      expect(result['User-Agent']).toBe(profile.userAgent);
    });

    it('never adds Accept, Sec-Fetch-* or Sec-CH-UA headers', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();

      const names = Object.keys(applyDefaultIdentityHeaders(CHROMIUM_PROFILE, { 'X-Test': '1' }));

      expect(names.sort()).toEqual(['Accept-Language', 'User-Agent', 'X-Test']);
    });

    it('returns a new object and leaves the caller headers untouched', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const input = { Authorization: 'Bearer t' };

      const result = applyDefaultIdentityHeaders(CHROMIUM_PROFILE, input);

      expect(result).not.toBe(input);
      expect(input).toEqual({ Authorization: 'Bearer t' });
    });

    it('returns a copy of the caller headers unchanged when there is no profile', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const input = { Authorization: 'Bearer t' };

      const result = applyDefaultIdentityHeaders(undefined, input);

      expect(result).toEqual(input);
      expect(result).not.toBe(input);
      expect(applyDefaultIdentityHeaders(undefined)).toEqual({});
    });
  });

  describe('committed config/browser-profiles.yaml', () => {
    // Invariants only. Generated values (versions, brands, ids) change on every refresh
    // with update-browser-profiles and must not be asserted here.
    it('holds the invariants every refresh must preserve', () => {
      const config = loadBrowserProfilesConfig(COMMITTED_CONFIG);

      expect(config.profiles.length).toBeGreaterThan(0);
      const ids = config.profiles.map((profile) => profile.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const profile of config.profiles) {
        const isChromium = profile.browser === 'chrome' || profile.browser === 'edge';
        expect(profile.clientHints !== undefined, `clientHints presence for ${profile.id}`).toBe(isChromium);
        expect(profile.userAgent, `userAgent of ${profile.id}`).not.toContain('OpenAIdom');
        expect(ForwardedBrowserProfileSchema.safeParse(toForwardedBrowserProfile(profile)).success).toBe(true);
      }
    });
  });
});
