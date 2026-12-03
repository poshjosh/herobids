import { describe, expect, it } from 'vitest';
import {
  BrowserProfilesYamlSchema,
  ForwardedBrowserProfileSchema,
  UPDATE_BROWSER_PROFILES_COMMAND,
  buildBrowserProfilesStaleWarning,
  isBrowserProfilesStale,
  selectBrowserProfile,
  toForwardedBrowserProfile,
  type BrowserProfile,
} from './browser-profiles.js';

const chromeHints = {
  brands: [
    { brand: 'Google Chrome', version: '159' },
    { brand: 'Not/A)Brand', version: '8' },
    { brand: 'Chromium', version: '159' },
  ],
  fullVersionList: [
    { brand: 'Google Chrome', version: '159.0.8154.59' },
    { brand: 'Not/A)Brand', version: '8.0.0.0' },
    { brand: 'Chromium', version: '159.0.8154.59' },
  ],
  platform: 'Windows',
  platformVersion: '15.0.0',
  architecture: 'x86',
  bitness: '64',
  mobile: false,
  model: '',
  wow64: false,
};

function rawProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chrome-windows',
    weight: 1,
    browser: 'chrome',
    os: 'windows',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36',
    platform: 'Win32',
    acceptLanguage: 'en-US,en;q=0.9',
    clientHints: chromeHints,
    ...overrides,
  };
}

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reviewedAt: '2026-12-03',
    staleAfterDays: 90,
    profiles: [rawProfile()],
    ...overrides,
  };
}

function profiles(weights: Record<string, number>): BrowserProfile[] {
  return Object.entries(weights).map(([id, weight]) =>
    BrowserProfilesYamlSchema.parse(rawConfig({ profiles: [rawProfile({ id, weight })] })).profiles[0]!,
  );
}

describe('BrowserProfilesYamlSchema', () => {
  it('accepts a valid config and defaults the fetch metadata flags to true', () => {
    const parsed = BrowserProfilesYamlSchema.parse(rawConfig());
    expect(parsed.profiles[0]).toMatchObject({ sendsFetchMetadata: true, sendsFetchUser: true });
  });

  it('accepts a profile without clientHints and with empty platformVersion and model', () => {
    const firefox = rawProfile({ id: 'firefox-windows', browser: 'firefox', clientHints: undefined });
    const emptyStrings = rawProfile({
      id: 'chrome-linux',
      os: 'linux',
      clientHints: { ...chromeHints, platformVersion: '', model: '' },
    });
    expect(() =>
      BrowserProfilesYamlSchema.parse(rawConfig({ profiles: [firefox, emptyStrings] })),
    ).not.toThrow();
  });

  it('rejects duplicate profile ids', () => {
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile(), rawProfile()] }),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('Duplicate browser profile id');
  });

  it('rejects an empty profile list', () => {
    expect(BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [] })).success).toBe(false);
  });

  it.each([0, -1, 1.5, '2'])('rejects weight %j', (weight) => {
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ weight })] }),
    );
    expect(result.success).toBe(false);
  });

  it.each(['2026-1-3', '03/12/2026', '2026-13-01', '2026-02-30', ''])(
    'rejects reviewedAt %j',
    (reviewedAt) => {
      expect(BrowserProfilesYamlSchema.safeParse(rawConfig({ reviewedAt })).success).toBe(false);
    },
  );

  it.each([0, -5, 1.5])('rejects staleAfterDays %j', (staleAfterDays) => {
    expect(BrowserProfilesYamlSchema.safeParse(rawConfig({ staleAfterDays })).success).toBe(false);
  });

  it('rejects unknown browser and os values', () => {
    expect(
      BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [rawProfile({ browser: 'opera' })] }))
        .success,
    ).toBe(false);
    expect(
      BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [rawProfile({ os: 'android' })] }))
        .success,
    ).toBe(false);
  });

  it.each(['userAgent', 'platform', 'acceptLanguage'])('rejects an empty %s', (field) => {
    expect(
      BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [rawProfile({ [field]: '' })] }))
        .success,
    ).toBe(false);
  });

  it.each(Object.keys(chromeHints))('rejects a clientHints block missing %s', (field) => {
    const { [field]: _removed, ...incomplete } = chromeHints as Record<string, unknown>;
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ clientHints: incomplete })] }),
    );
    expect(result.success).toBe(false);
  });
});

describe('toForwardedBrowserProfile', () => {
  it('drops weight, browser and os and keeps the fields tools use', () => {
    const profile = BrowserProfilesYamlSchema.parse(
      rawConfig({ profiles: [rawProfile({ sendsFetchUser: false })] }),
    ).profiles[0]!;

    const forwarded = toForwardedBrowserProfile(profile);

    expect(forwarded).not.toHaveProperty('weight');
    expect(forwarded).not.toHaveProperty('browser');
    expect(forwarded).not.toHaveProperty('os');
    expect(forwarded).toMatchObject({
      id: 'chrome-windows',
      userAgent: profile.userAgent,
      platform: 'Win32',
      acceptLanguage: 'en-US,en;q=0.9',
      sendsFetchMetadata: true,
      sendsFetchUser: false,
    });
    expect(forwarded.clientHints).toEqual(chromeHints);
  });

  it('round-trips through the forwarded schema as it would via BROWSER_PROFILE_JSON', () => {
    const profile = BrowserProfilesYamlSchema.parse(rawConfig()).profiles[0]!;
    const forwarded = toForwardedBrowserProfile(profile);

    const reparsed = ForwardedBrowserProfileSchema.parse(JSON.parse(JSON.stringify(forwarded)));

    expect(reparsed).toEqual(forwarded);
  });
});

describe('selectBrowserProfile', () => {
  it('returns the same profile for the same agentId on every call', () => {
    const set = profiles({ a: 3, b: 2, c: 1, d: 1 });
    const first = selectBrowserProfile(set, 'agent-42');
    for (let i = 0; i < 20; i++) {
      expect(selectBrowserProfile(set, 'agent-42').id).toBe(first.id);
    }
  });

  it('respects weights over a large sample', () => {
    const set = profiles({ heavy: 6, medium: 3, light: 1 });
    const counts: Record<string, number> = { heavy: 0, medium: 0, light: 0 };
    const sample = 20_000;

    for (let i = 0; i < sample; i++) {
      const id = selectBrowserProfile(set, `agent-${i}`).id;
      counts[id] = (counts[id] ?? 0) + 1;
    }

    expect(counts['heavy']! / sample).toBeGreaterThan(0.57);
    expect(counts['heavy']! / sample).toBeLessThan(0.63);
    expect(counts['medium']! / sample).toBeGreaterThan(0.27);
    expect(counts['medium']! / sample).toBeLessThan(0.33);
    expect(counts['light']! / sample).toBeGreaterThan(0.07);
    expect(counts['light']! / sample).toBeLessThan(0.13);
  });

  it('spreads different agentIds across every profile', () => {
    const set = profiles({ a: 1, b: 1, c: 1, d: 1, e: 1 });
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(selectBrowserProfile(set, `agent-${i}`).id);
    expect(seen.size).toBe(set.length);
  });

  it('always returns the only profile when there is one', () => {
    const set = profiles({ only: 5 });
    expect(selectBrowserProfile(set, 'any-agent').id).toBe('only');
  });

  it('throws on an empty profile list', () => {
    expect(() => selectBrowserProfile([], 'agent-1')).toThrow(/at least one profile/);
  });
});

describe('isBrowserProfilesStale', () => {
  const config = { reviewedAt: '2026-12-03', staleAfterDays: 90 };

  it('is false on the review day and on the last day inside the limit', () => {
    expect(isBrowserProfilesStale(config, new Date('2026-12-03T00:00:00Z'))).toBe(false);
    // 2026-12-03 + 90 days = 2027-03-03
    expect(isBrowserProfilesStale(config, new Date('2027-03-03T00:00:00Z'))).toBe(false);
  });

  it('is true once reviewedAt is older than staleAfterDays', () => {
    expect(isBrowserProfilesStale(config, new Date('2027-03-03T00:00:01Z'))).toBe(true);
    expect(isBrowserProfilesStale(config, new Date('2027-06-01T00:00:00Z'))).toBe(true);
  });

  it('is false when reviewedAt is in the future relative to now', () => {
    expect(isBrowserProfilesStale(config, new Date('2026-01-01T00:00:00Z'))).toBe(false);
  });
});

describe('buildBrowserProfilesStaleWarning', () => {
  it('names the review date, the limit and the exact update command', () => {
    const warning = buildBrowserProfilesStaleWarning({
      reviewedAt: '2026-12-03',
      staleAfterDays: 90,
    });

    expect(warning).toContain('2026-12-03');
    expect(warning).toContain('90 days');
    expect(warning).toContain('pnpm --filter @herobids/scripts run update-browser-profiles');
    expect(UPDATE_BROWSER_PROFILES_COMMAND).toBe(
      'pnpm --filter @herobids/scripts run update-browser-profiles',
    );
  });
});
