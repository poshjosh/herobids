import { describe, expect, it } from 'vitest';
import {
  BrowserProfilesYamlSchema,
  ForwardedBrowserProfileSchema,
  selectBrowserProfile,
  toForwardedBrowserProfile,
} from '@herobids/domain';
import { buildBrowserProfileJson } from './browser-profile-payload.js';

const PROFILES = BrowserProfilesYamlSchema.parse({
  reviewedAt: '2026-12-03',
  staleAfterDays: 90,
  profiles: [
    {
      id: 'firefox-windows',
      weight: 1,
      browser: 'firefox',
      os: 'windows',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0',
      platform: 'Win32',
      acceptLanguage: 'en-US,en;q=0.5',
    },
    {
      id: 'safari-macos',
      weight: 3,
      browser: 'safari',
      os: 'macos',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.2 Safari/605.1.15',
      platform: 'MacIntel',
      acceptLanguage: 'en-US,en;q=0.9',
      sendsFetchUser: false,
    },
  ],
});

describe('buildBrowserProfileJson', () => {
  it('returns undefined when no profiles config is supplied', () => {
    expect(buildBrowserProfileJson(undefined, 'agent-1')).toBeUndefined();
  });

  it('returns the forwarded form of the profile selected for the agent', () => {
    const json = buildBrowserProfileJson(PROFILES, 'agent-1');

    const expected = toForwardedBrowserProfile(selectBrowserProfile(PROFILES.profiles, 'agent-1'));
    expect(JSON.parse(json!)).toEqual(expected);
  });

  it('returns the same value on every call for the same agent', () => {
    const first = buildBrowserProfileJson(PROFILES, 'agent-stable');

    for (let call = 0; call < 5; call++) {
      expect(buildBrowserProfileJson(PROFILES, 'agent-stable')).toBe(first);
    }
  });

  it('omits weight, browser and os from the payload', () => {
    const payload = JSON.parse(buildBrowserProfileJson(PROFILES, 'agent-1')!) as Record<string, unknown>;

    expect(payload).not.toHaveProperty('weight');
    expect(payload).not.toHaveProperty('browser');
    expect(payload).not.toHaveProperty('os');
    expect(ForwardedBrowserProfileSchema.safeParse(payload).success).toBe(true);
  });

  it('gives different agents different profiles across the configured set', () => {
    const ids = new Set<string>();
    for (let index = 0; index < 50; index++) {
      const payload = JSON.parse(buildBrowserProfileJson(PROFILES, `agent-${index}`)!) as { id: string };
      ids.add(payload.id);
    }

    expect(ids).toEqual(new Set(['firefox-windows', 'safari-macos']));
  });
});
