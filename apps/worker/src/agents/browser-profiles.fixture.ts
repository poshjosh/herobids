import { BrowserProfilesYamlSchema } from '@herobids/domain';

/**
 * Inline browser profiles for worker tests, so no test depends on the generated values in
 * config/browser-profiles.yaml. Parsed through the real schema, so the fixture cannot drift from it.
 * Test-only: excluded from the build in tsconfig.json.
 */
export const BROWSER_PROFILES = BrowserProfilesYamlSchema.parse({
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
    {
      id: 'chrome-linux',
      weight: 3,
      browser: 'chrome',
      os: 'linux',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
      acceptLanguage: 'en-US,en;q=0.9',
      clientHints: {
        brands: [
          { brand: 'Chromium', version: '150' },
          { brand: 'Google Chrome', version: '150' },
          { brand: 'Not.A/Brand', version: '99' },
        ],
        fullVersionList: [
          { brand: 'Chromium', version: '150.0.0.0' },
          { brand: 'Google Chrome', version: '150.0.0.0' },
          { brand: 'Not.A/Brand', version: '99.0.0.0' },
        ],
        platform: 'Linux',
        platformVersion: '',
        architecture: 'x86',
        bitness: '64',
        mobile: false,
        model: '',
        wow64: false,
      },
    },
  ],
});
