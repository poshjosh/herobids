import { describe, expect, it } from 'vitest';
import type { ForwardedBrowserProfile } from '@herobids/domain';
import {
  buildUserAgentOverrideParams,
  getProfileChromiumMajor,
  parseProductChromeMajor,
  toCdpLanguageList,
} from './browser-identity.js';

function makeProfile(overrides: Partial<ForwardedBrowserProfile> = {}): ForwardedBrowserProfile {
  return {
    id: 'unit-profile',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/151.0.0.0 Safari/537.36',
    platform: 'Win32',
    acceptLanguage: 'en-GB,en;q=0.8',
    sendsFetchMetadata: true,
    sendsFetchUser: true,
    ...overrides,
  };
}

const CLIENT_HINTS: NonNullable<ForwardedBrowserProfile['clientHints']> = {
  brands: [
    { brand: 'Not/A)Brand', version: '8' },
    { brand: 'Chromium', version: '151' },
  ],
  fullVersionList: [
    { brand: 'Not/A)Brand', version: '8.0.0.0' },
    { brand: 'Chromium', version: '151.0.1.2' },
  ],
  platform: 'Windows',
  platformVersion: '15.0.0',
  architecture: 'x86',
  bitness: '64',
  mobile: false,
  model: '',
  wow64: false,
};

describe('buildUserAgentOverrideParams', () => {
  it('maps every client hint field into userAgentMetadata for a Chromium profile', () => {
    const params = buildUserAgentOverrideParams(makeProfile({ clientHints: CLIENT_HINTS }));

    expect(params).toEqual({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/151.0.0.0 Safari/537.36',
      acceptLanguage: 'en-GB,en',
      platform: 'Win32',
      userAgentMetadata: CLIENT_HINTS,
    });
  });

  it('omits userAgentMetadata when the profile has no client hints', () => {
    const params = buildUserAgentOverrideParams(makeProfile());

    expect(params).not.toHaveProperty('userAgentMetadata');
    expect(params.platform).toBe('Win32');
  });

  it('keeps an empty model and platformVersion rather than dropping them', () => {
    const params = buildUserAgentOverrideParams(
      makeProfile({ clientHints: { ...CLIENT_HINTS, model: '', platformVersion: '' } }),
    );

    expect(params.userAgentMetadata).toMatchObject({ model: '', platformVersion: '' });
  });

  it('does not share brand arrays or objects with the profile', () => {
    const profile = makeProfile({ clientHints: CLIENT_HINTS });
    const params = buildUserAgentOverrideParams(profile);

    expect(params.userAgentMetadata!.brands).not.toBe(profile.clientHints!.brands);
    expect(params.userAgentMetadata!.brands[0]).not.toBe(profile.clientHints!.brands[0]);
  });
});

describe('buildUserAgentOverrideParams acceptLanguage', () => {
  it('passes the language list without q-weights', () => {
    const params = buildUserAgentOverrideParams(makeProfile({ acceptLanguage: 'en-US,en;q=0.5' }));
    expect(params.acceptLanguage).toBe('en-US,en');
  });
  it('omits acceptLanguage when the profile yields no languages', () => {
    const params = buildUserAgentOverrideParams(makeProfile({ acceptLanguage: '*' }));
    expect(params).not.toHaveProperty('acceptLanguage');
  });
});
describe('toCdpLanguageList', () => {
  it.each([
    ['en-US,en;q=0.9', 'en-US,en'],
    ['en-US,en;q=0.5', 'en-US,en'],
    ['de-DE,de;q=0.9,en;q=0.8', 'de-DE,de,en'],
    [' en-US , en ; Q=0.9 ', 'en-US,en'],
    ['en-US,*;q=0.5', 'en-US'],
    ['en-US,,en', 'en-US,en'],
    ['en,EN;q=0.8,en-US', 'en,en-US'],
    ['fr-FR', 'fr-FR'],
  ])('converts %j to %j', (header, list) => {
    expect(toCdpLanguageList(header)).toBe(list);
  });
  it.each([[''], ['  '], ['*'], [' , ;q=0.5 ,*']])('returns an empty string for %j', (header) => {
    expect(toCdpLanguageList(header)).toBe('');
  });
});
describe('getProfileChromiumMajor', () => {
  it('reads the Chromium brand when client hints exist', () => {
    const profile = makeProfile({
      userAgent: 'Mozilla/5.0 Chrome/100.0.0.0',
      clientHints: CLIENT_HINTS,
    });

    expect(getProfileChromiumMajor(profile)).toBe(151);
  });

  it('falls back to Chrome/<major> in the User-Agent without client hints', () => {
    expect(getProfileChromiumMajor(makeProfile())).toBe(151);
  });

  it('falls back to the User-Agent when client hints list no Chromium brand', () => {
    const profile = makeProfile({
      clientHints: { ...CLIENT_HINTS, brands: [{ brand: 'Not/A)Brand', version: '8' }] },
    });

    expect(getProfileChromiumMajor(profile)).toBe(151);
  });

  it('is undefined for a Firefox style profile', () => {
    const profile = makeProfile({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0' });

    expect(getProfileChromiumMajor(profile)).toBeUndefined();
  });
});

describe('parseProductChromeMajor', () => {
  it.each([
    ['Chrome/159.0.8154.59', 159],
    ['HeadlessChrome/156.0.8078.4', 156],
  ])('reads the major from %s', (product, major) => {
    expect(parseProductChromeMajor(product)).toBe(major);
  });

  it('is undefined for a product string without Chrome', () => {
    expect(parseProductChromeMajor('Firefox/150.0')).toBeUndefined();
  });
});
