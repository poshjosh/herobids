import { describe, expect, it } from 'vitest';
import {
  BrowserProfilesYamlSchema,
  ForwardedBrowserProfileSchema,
  MAX_BROWSER_PROFILE_WEIGHT,
  UPDATE_BROWSER_PROFILES_COMMAND,
  buildBrowserProfilesFutureDateWarning,
  buildBrowserProfilesStaleWarning,
  isBrowserProfilesReviewedInFuture,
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

  it('accepts a weight at the upper bound', () => {
    expect(
      BrowserProfilesYamlSchema.safeParse(
        rawConfig({ profiles: [rawProfile({ weight: MAX_BROWSER_PROFILE_WEIGHT })] }),
      ).success,
    ).toBe(true);
  });

  it('rejects an empty profile list', () => {
    expect(BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [] })).success).toBe(false);
  });

  it.each([0, -1, 1.5, '2', MAX_BROWSER_PROFILE_WEIGHT + 1])('rejects weight %j', (weight) => {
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

describe('BrowserProfilesYamlSchema client hints per browser', () => {
  function parseProfile(overrides: Record<string, unknown>) {
    return BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [rawProfile(overrides)] }));
  }

  it.each(['chrome', 'edge'])('rejects %s without clientHints', (browser) => {
    const result = parseProfile({ browser, clientHints: undefined });

    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['profiles', 0, 'clientHints']);
    expect(issue?.message).toContain(`"${browser}"`);
    expect(issue?.message).toContain('required');
  });

  it.each(['firefox', 'safari'])('rejects %s with clientHints', (browser) => {
    const result = parseProfile({ browser });

    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['profiles', 0, 'clientHints']);
    expect(issue?.message).toContain(`"${browser}"`);
    expect(issue?.message).toContain('must be omitted');
  });

  it.each(['chrome', 'edge'])('accepts %s with clientHints', (browser) => {
    expect(parseProfile({ browser }).success).toBe(true);
  });

  it.each(['firefox', 'safari'])('accepts %s without clientHints', (browser) => {
    expect(parseProfile({ browser, clientHints: undefined }).success).toBe(true);
  });
});

describe('header-safe validation', () => {
  const UNSAFE_VALUES: Array<[string, string]> = [
    ['a carriage return', 'Mozilla/5.0\rX-Injected: 1'],
    ['a line feed', 'Mozilla/5.0\nX-Injected: 1'],
    ['a tab', 'Mozilla/5.0\t(X11)'],
    ['a NUL byte', 'Mozilla/5.0\u0000'],
    ['a DEL character', 'Mozilla/5.0\u007F'],
    ['a Latin-1 character', 'Mozilla/5.0 caf\u00E9'],
    ['a non-Latin-1 character', 'Mozilla/5.0 \u65E5\u672C'],
    ['a leading space', ' Mozilla/5.0'],
    ['a trailing space', 'Mozilla/5.0 '],
  ];

  // Every string field that reaches an HTTP header or a CDP parameter, as a mutation of a valid profile.
  type Mutate = (value: string) => Record<string, unknown>;
  const withHints = (patch: Record<string, unknown>) => ({ clientHints: { ...chromeHints, ...patch } });
  const FIELDS: Array<[string, Mutate]> = [
    ['userAgent', (value) => ({ userAgent: value })],
    ['acceptLanguage', (value) => ({ acceptLanguage: value })],
    ['platform', (value) => ({ platform: value })],
    ['clientHints.brands[].brand', (value) =>
      withHints({ brands: [{ brand: value, version: '159' }] })],
    ['clientHints.brands[].version', (value) =>
      withHints({ brands: [{ brand: 'Chromium', version: value }] })],
    ['clientHints.fullVersionList[].brand', (value) =>
      withHints({ fullVersionList: [{ brand: value, version: '159.0.0.0' }] })],
    ['clientHints.fullVersionList[].version', (value) =>
      withHints({ fullVersionList: [{ brand: 'Chromium', version: value }] })],
    ['clientHints.platform', (value) => withHints({ platform: value })],
    ['clientHints.platformVersion', (value) => withHints({ platformVersion: value })],
    ['clientHints.architecture', (value) => withHints({ architecture: value })],
    ['clientHints.bitness', (value) => withHints({ bitness: value })],
    ['clientHints.model', (value) => withHints({ model: value })],
  ];

  describe.each(FIELDS)('%s', (_field, mutate) => {
    it.each(UNSAFE_VALUES)('is rejected by the full schema when it has %s', (_name, value) => {
      const result = BrowserProfilesYamlSchema.safeParse(
        rawConfig({ profiles: [rawProfile(mutate(value))] }),
      );
      expect(result.success).toBe(false);
    });

    it.each(UNSAFE_VALUES)('is rejected by the forwarded schema when it has %s', (_name, value) => {
      const { weight: _w, browser: _b, os: _o, ...forwarded } = rawProfile(mutate(value));
      expect(ForwardedBrowserProfileSchema.safeParse(forwarded).success).toBe(false);
    });
  });

  it('reports the path of the offending field and not its value', () => {
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ userAgent: 'Mozilla/5.0\r\nX-Injected: 1' })] }),
    );

    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(['profiles', 0, 'userAgent']);
    expect(issue?.message).toContain('printable ASCII');
    expect(issue?.message).not.toContain('X-Injected');
  });

  it('accepts printable ASCII with inner spaces and structured-header punctuation', () => {
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({
        profiles: [
          rawProfile({
            userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)',
            acceptLanguage: 'en-US,en;q=0.9',
            clientHints: {
              ...chromeHints,
              brands: [{ brand: 'Not/A)Brand', version: '8' }],
            },
          }),
        ],
      }),
    );
    expect(result.success).toBe(true);
  });

  it('allows empty platformVersion and model but not an empty architecture', () => {
    const emptyAllowed = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ clientHints: { ...chromeHints, platformVersion: '', model: '' } })] }),
    );
    const emptyArchitecture = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ clientHints: { ...chromeHints, architecture: '' } })] }),
    );

    expect(emptyAllowed.success).toBe(true);
    expect(emptyArchitecture.success).toBe(false);
  });

  it('rejects whitespace-only values for non-empty fields', () => {
    expect(
      BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [rawProfile({ userAgent: ' ' })] }))
        .success,
    ).toBe(false);
  });
});

describe('unknown keys', () => {
  it('rejects a misspelled operator flag on a profile', () => {
    const result = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ sendsFetchMetdata: false })] }),
    );

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
    expect(JSON.stringify(result.error?.issues[0])).toContain('sendsFetchMetdata');
  });

  it('rejects an unknown top-level key', () => {
    expect(BrowserProfilesYamlSchema.safeParse(rawConfig({ staleAfterDay: 30 })).success).toBe(false);
  });

  it('rejects an unknown key in clientHints and in a brand entry', () => {
    const hintsTypo = BrowserProfilesYamlSchema.safeParse(
      rawConfig({ profiles: [rawProfile({ clientHints: { ...chromeHints, wow: false } })] }),
    );
    const brandTypo = BrowserProfilesYamlSchema.safeParse(
      rawConfig({
        profiles: [
          rawProfile({
            clientHints: { ...chromeHints, brands: [{ brand: 'Chromium', version: '159', extra: 1 }] },
          }),
        ],
      }),
    );

    expect(hintsTypo.success).toBe(false);
    expect(brandTypo.success).toBe(false);
  });

  it('keeps accepting every key the update script writes, including the optional ones', () => {
    const scriptProfile = rawProfile({ sendsFetchUser: false, sendsFetchMetadata: true });
    expect(
      BrowserProfilesYamlSchema.safeParse(rawConfig({ profiles: [scriptProfile] })).success,
    ).toBe(true);
  });

  it('ignores unknown top-level keys of a forwarded payload so a newer worker cannot disable the identity', () => {
    const { weight: _w, browser: _b, os: _o, ...forwarded } = rawProfile({ futureField: true });
    const parsed = ForwardedBrowserProfileSchema.safeParse(forwarded);

    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty('futureField');
  });
  it('ignores unknown keys inside clientHints and brand entries of a forwarded payload', () => {
    const { weight: _w, browser: _b, os: _o, ...forwarded } = rawProfile({
      clientHints: {
        ...chromeHints,
        formFactors: ['Desktop'],
        brands: [{ brand: 'Chromium', version: '159', extra: 1 }],
      },
    });
    const parsed = ForwardedBrowserProfileSchema.safeParse(forwarded);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.clientHints).not.toHaveProperty('formFactors');
    expect(parsed.data?.clientHints?.brands[0]).toEqual({ brand: 'Chromium', version: '159' });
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
  const agentIds = (count: number) => Array.from({ length: count }, (_, i) => `agent-${i}`);
  const selectAll = (set: readonly BrowserProfile[], ids: readonly string[]) =>
    ids.map((id) => selectBrowserProfile(set, id).id);

  // Golden values. They pin the algorithm (weighted rendezvous over sha256 of
  // `agentId:profileId`), so a change to any of them means every deployed agent gets a
  // different browser identity. Update them only for a deliberate, announced identity reset.
  describe('golden assignments', () => {
    const fixture = profiles({
      'chrome-windows': 40,
      'chrome-macos': 25,
      'edge-windows': 15,
      'firefox-linux': 12,
      'safari-macos': 8,
    });
    const GOLDEN: ReadonlyArray<readonly [string, string]> = [
      ['agent-1', 'safari-macos'],
      ['agent-2', 'chrome-windows'],
      ['agent-3', 'chrome-windows'],
      ['agent-4', 'chrome-windows'],
      ['agent-5', 'firefox-linux'],
      ['agent-6', 'edge-windows'],
      ['agent-7', 'chrome-windows'],
      ['agent-8', 'chrome-macos'],
      ['agent-9', 'chrome-windows'],
      ['agent-10', 'chrome-macos'],
      ['agent-11', 'chrome-windows'],
      ['agent-12', 'chrome-macos'],
    ];

    it.each(GOLDEN)('keeps %s on profile %s', (agentId, expectedProfileId) => {
      expect(selectBrowserProfile(fixture, agentId).id).toBe(expectedProfileId);
    });

    it('covers every profile of the fixture', () => {
      expect(new Set(GOLDEN.map(([, profileId]) => profileId)).size).toBe(fixture.length);
    });
  });

  it('returns the same profile for the same agentId on every call', () => {
    const set = profiles({ a: 3, b: 2, c: 1, d: 1 });
    const first = selectBrowserProfile(set, 'agent-42');
    for (let i = 0; i < 20; i++) {
      expect(selectBrowserProfile(set, 'agent-42').id).toBe(first.id);
    }
  });

  it('returns the same profile whatever the order of the profile list', () => {
    const set = profiles({ a: 5, b: 3, c: 2, d: 1, e: 4 });
    const reversed = [...set].reverse();
    const rotated = [...set.slice(2), ...set.slice(0, 2)];
    const ids = agentIds(500);

    const expected = selectAll(set, ids);

    expect(selectAll(reversed, ids)).toEqual(expected);
    expect(selectAll(rotated, ids)).toEqual(expected);
  });

  it('respects weights over a large sample', () => {
    const set = profiles({ heavy: 6, medium: 3, light: 1 });
    const counts: Record<string, number> = { heavy: 0, medium: 0, light: 0 };
    const sample = 20_000;

    for (const id of selectAll(set, agentIds(sample))) counts[id] = (counts[id] ?? 0) + 1;

    // Standard deviation of a share is at most sqrt(0.25 / 20000) = 0.0035; 0.02 is about 5.7 sigma.
    const tolerance = 0.02;
    expect(Math.abs(counts['heavy']! / sample - 0.6)).toBeLessThan(tolerance);
    expect(Math.abs(counts['medium']! / sample - 0.3)).toBeLessThan(tolerance);
    expect(Math.abs(counts['light']! / sample - 0.1)).toBeLessThan(tolerance);
  });

  it('spreads different agentIds across every profile', () => {
    const set = profiles({ a: 1, b: 1, c: 1, d: 1, e: 1 });
    expect(new Set(selectAll(set, agentIds(200))).size).toBe(set.length);
  });

  it('moves only the agents that pick a newly added profile', () => {
    const before = profiles({ a: 4, b: 3, c: 2, d: 1 });
    const after = [...before, ...profiles({ e: 2 })];
    const ids = agentIds(6000);
    const selectedBefore = selectAll(before, ids);
    const selectedAfter = selectAll(after, ids);

    const moved = ids.filter((_, i) => selectedBefore[i] !== selectedAfter[i]);

    for (const agentId of moved) {
      expect(selectBrowserProfile(after, agentId).id).toBe('e');
    }
    // The new profile holds 2 of 12 weight units. Standard deviation of the share is about 0.005.
    expect(Math.abs(moved.length / ids.length - 2 / 12)).toBeLessThan(0.03);
  });

  it('moves only the agents of a removed profile', () => {
    const before = profiles({ a: 4, b: 3, c: 2, d: 1 });
    const after = before.filter((profile) => profile.id !== 'b');
    const ids = agentIds(3000);
    const selectedBefore = selectAll(before, ids);
    const selectedAfter = selectAll(after, ids);

    ids.forEach((_, i) => {
      if (selectedBefore[i] === 'b') {
        expect(selectedAfter[i]).not.toBe('b');
      } else {
        expect(selectedAfter[i]).toBe(selectedBefore[i]);
      }
    });
    expect(selectedBefore).toContain('b');
  });

  it.each([
    ['raised', 6],
    ['lowered', 1],
  ])('moves agents only to or from a profile whose weight is %s', (_label, newWeight) => {
    const before = profiles({ a: 4, b: 3, c: 2, d: 1 });
    const after = profiles({ a: 4, b: newWeight, c: 2, d: 1 });
    const ids = agentIds(3000);
    const selectedBefore = selectAll(before, ids);
    const selectedAfter = selectAll(after, ids);

    let movedCount = 0;
    ids.forEach((_, i) => {
      if (selectedBefore[i] === selectedAfter[i]) return;
      movedCount += 1;
      const touchesReweighted = selectedBefore[i] === 'b' || selectedAfter[i] === 'b';
      expect(touchesReweighted).toBe(true);
      // A heavier profile only attracts agents, a lighter one only loses them.
      expect(newWeight > 3 ? selectedAfter[i] : selectedBefore[i]).toBe('b');
    });
    expect(movedCount).toBeGreaterThan(0);
  });

  it('always returns the only profile when there is one', () => {
    const set = profiles({ only: 5 });
    expect(selectBrowserProfile(set, 'any-agent').id).toBe('only');
  });

  it('handles the maximum weight without breaking the numbers', () => {
    const set = profiles({
      a: MAX_BROWSER_PROFILE_WEIGHT,
      b: MAX_BROWSER_PROFILE_WEIGHT,
      c: 1,
    });
    const sample = 4000;
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };

    for (const id of selectAll(set, agentIds(sample))) counts[id] = (counts[id] ?? 0) + 1;

    expect(counts['a']! + counts['b']! + counts['c']!).toBe(sample);
    expect(Math.abs(counts['a']! / sample - 0.5)).toBeLessThan(0.04);
    expect(Math.abs(counts['b']! / sample - 0.5)).toBeLessThan(0.04);
  });

  it('throws on an empty profile list', () => {
    expect(() => selectBrowserProfile([], 'agent-1')).toThrow(/at least one profile/);
  });
});

describe('isBrowserProfilesStale', () => {
  const config = { reviewedAt: '2026-12-03', staleAfterDays: 90 };
  // reviewedAt + 90 whole days
  const LAST_FRESH_DAY = '2027-03-03';
  const FIRST_STALE_DAY = '2027-03-04';

  it('is false on the review day', () => {
    expect(isBrowserProfilesStale(config, new Date('2026-12-03T00:00:00Z'))).toBe(false);
    expect(isBrowserProfilesStale(config, new Date('2026-12-03T23:59:59Z'))).toBe(false);
  });

  it.each(['00:00:00.000', '12:00:00.000', '23:59:59.999'])(
    'is false on day staleAfterDays at %sZ, whatever the time of day',
    (time) => {
      expect(isBrowserProfilesStale(config, new Date(`${LAST_FRESH_DAY}T${time}Z`))).toBe(false);
    },
  );

  it.each(['00:00:00.000', '12:00:00.000', '23:59:59.999'])(
    'is true on day staleAfterDays + 1 at %sZ, whatever the time of day',
    (time) => {
      expect(isBrowserProfilesStale(config, new Date(`${FIRST_STALE_DAY}T${time}Z`))).toBe(true);
    },
  );

  it('is true long after the limit', () => {
    expect(isBrowserProfilesStale(config, new Date('2027-06-01T00:00:00Z'))).toBe(true);
  });

  it('is false when reviewedAt is in the future relative to now', () => {
    expect(isBrowserProfilesStale(config, new Date('2026-01-01T00:00:00Z'))).toBe(false);
  });
});

describe('isBrowserProfilesReviewedInFuture', () => {
  const config = { reviewedAt: '2026-12-03' };

  it('is true when reviewedAt is a later UTC day than now', () => {
    expect(isBrowserProfilesReviewedInFuture(config, new Date('2026-12-02T23:59:59Z'))).toBe(true);
  });

  it('is false on the review day at any time of day', () => {
    expect(isBrowserProfilesReviewedInFuture(config, new Date('2026-12-03T00:00:00Z'))).toBe(false);
    expect(isBrowserProfilesReviewedInFuture(config, new Date('2026-12-03T23:59:59Z'))).toBe(false);
  });

  it('is false after the review day', () => {
    expect(isBrowserProfilesReviewedInFuture(config, new Date('2027-01-01T00:00:00Z'))).toBe(false);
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

describe('buildBrowserProfilesFutureDateWarning', () => {
  it('says the date looks wrong and names the review date and the update command', () => {
    const warning = buildBrowserProfilesFutureDateWarning({ reviewedAt: '2099-01-01' });

    expect(warning).toContain('2099-01-01');
    expect(warning).toContain('looks wrong');
    expect(warning).toContain(UPDATE_BROWSER_PROFILES_COMMAND);
  });
});
