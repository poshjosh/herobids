import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toForwardedBrowserProfile, type ForwardedBrowserProfile } from '@herobids/domain';
import { loadBrowserProfilesConfig } from '@herobids/domain/config/load-browser-profiles';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../logger.js', () => ({ createLogger: () => mockLogger }));

type BrowserProfileModule = typeof import('./browser-profile.js');

const COMMITTED_CONFIG = fileURLToPath(new URL('../../../../config/browser-profiles.yaml', import.meta.url));
const HTML_ACCEPT = 'text/html,application/xhtml+xml';

function committedProfile(id: string): ForwardedBrowserProfile {
  const profile = loadBrowserProfilesConfig(COMMITTED_CONFIG).profiles.find((p) => p.id === id);
  if (!profile) throw new Error(`profile ${id} missing from config/browser-profiles.yaml`);
  return toForwardedBrowserProfile(profile);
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
      const profile = committedProfile('chrome-windows');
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
      const { userAgent: _userAgent, ...withoutUserAgent } = committedProfile('chrome-windows');
      process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(withoutUserAgent);

      expect(getBrowserProfile()).toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn.mock.calls[0]?.[0]).toEqual({ reason: expect.stringContaining('userAgent') });
    });

    it('reflects env changes between calls', async () => {
      const { getBrowserProfile } = await loadModule();
      const chrome = committedProfile('chrome-windows');
      const firefox = committedProfile('firefox-windows');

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
      const profile = committedProfile('chrome-windows');

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers['User-Agent']).toBe(profile.userAgent);
      expect(headers['Accept-Language']).toBe(profile.acceptLanguage);
      expect(headers['Accept']).toBe(HTML_ACCEPT);
      expect(headers['Sec-CH-UA']).toBe('"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"');
      expect(headers['Sec-CH-UA-Mobile']).toBe('?0');
      expect(headers['Sec-CH-UA-Platform']).toBe('"Windows"');
    });

    it('keeps the brand order of the profile and escapes quotes in brand names', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const base = committedProfile('chrome-windows');
      const profile: ForwardedBrowserProfile = {
        ...base,
        clientHints: {
          ...base.clientHints!,
          mobile: true,
          brands: [
            { brand: 'Chromium', version: '159' },
            { brand: 'Odd "Brand"', version: '24' },
          ],
        },
      };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers['Sec-CH-UA']).toBe('"Chromium";v="159", "Odd \\"Brand\\"";v="24"');
      expect(headers['Sec-CH-UA-Mobile']).toBe('?1');
    });

    it.each(['firefox-windows', 'safari-macos'])('sends no Sec-CH-UA headers for %s', async (id) => {
      const { buildNavigationHeaders } = await loadModule();

      const headers = buildNavigationHeaders(committedProfile(id), { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(Object.keys(headers).filter((name) => name.startsWith('Sec-CH-UA'))).toEqual([]);
    });

    it('sends fetch metadata with the given Sec-Fetch-Site for profiles that send it', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile = committedProfile('chrome-windows');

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
        ...committedProfile('chrome-windows'),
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
        ...committedProfile('chrome-windows'),
        sendsFetchUser: false,
      };

      const headers = buildNavigationHeaders(profile, { accept: HTML_ACCEPT, fetchSite: 'none' });

      expect(headers).not.toHaveProperty('Sec-Fetch-User');
      expect(headers['Sec-Fetch-Site']).toBe('none');
      expect(headers['Sec-Fetch-Dest']).toBe('document');
      expect(headers['Upgrade-Insecure-Requests']).toBe('1');
    });

    it('applies the committed Safari rules: fetch metadata without Sec-Fetch-User', async () => {
      const { buildNavigationHeaders } = await loadModule();
      const profile = committedProfile('safari-macos');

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
      const profile = committedProfile('chrome-windows');

      expect(applyDefaultIdentityHeaders(profile)).toEqual({
        'User-Agent': profile.userAgent,
        'Accept-Language': profile.acceptLanguage,
      });
    });

    it.each(['User-Agent', 'user-agent', 'USER-AGENT'])(
      'keeps the caller %s value and casing instead of the profile one',
      async (name) => {
        const { applyDefaultIdentityHeaders } = await loadModule();
        const profile = committedProfile('chrome-windows');

        const result = applyDefaultIdentityHeaders(profile, { [name]: 'my-client/1.0' });

        expect(result[name]).toBe('my-client/1.0');
        expect(Object.keys(result).filter((key) => key.toLowerCase() === 'user-agent')).toEqual([name]);
        expect(result['Accept-Language']).toBe(profile.acceptLanguage);
      },
    );

    it('keeps a caller accept-language in any casing', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const profile = committedProfile('chrome-windows');

      const result = applyDefaultIdentityHeaders(profile, { 'accept-language': 'de' });

      expect(result['accept-language']).toBe('de');
      expect(result).not.toHaveProperty('Accept-Language');
      expect(result['User-Agent']).toBe(profile.userAgent);
    });

    it('never adds Accept, Sec-Fetch-* or Sec-CH-UA headers', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();

      const names = Object.keys(applyDefaultIdentityHeaders(committedProfile('chrome-windows'), { 'X-Test': '1' }));

      expect(names.sort()).toEqual(['Accept-Language', 'User-Agent', 'X-Test']);
    });

    it('returns a new object and leaves the caller headers untouched', async () => {
      const { applyDefaultIdentityHeaders } = await loadModule();
      const input = { Authorization: 'Bearer t' };

      const result = applyDefaultIdentityHeaders(committedProfile('chrome-windows'), input);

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
});
