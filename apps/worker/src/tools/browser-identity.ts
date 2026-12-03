import type { ForwardedBrowserProfile } from '@herobids/domain';

/** CDP `Emulation.UserAgentMetadata`. */
export interface UserAgentMetadataParams {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
}

/** CDP `Emulation.setUserAgentOverride` parameters. */
export interface UserAgentOverrideParams {
  userAgent: string;
  /** Plain comma-separated language list (no q-weights); omitted when the profile yields none. */
  acceptLanguage?: string;
  /** navigator.platform */
  platform: string;
  /** Present for Chromium profiles only; Firefox and Safari send no client hints. */
  userAgentMetadata?: UserAgentMetadataParams;
}

/**
 * Accept-Language header value to the plain language list CDP `acceptLanguage` expects:
 * `en-US,en;q=0.9` becomes `en-US,en`. Drops q-values, empty entries, `*` and duplicates; keeps order.
 */
export function toCdpLanguageList(acceptLanguage: string): string {
  const languages: string[] = [];
  for (const entry of acceptLanguage.split(',')) {
    const language = (entry.split(';')[0] ?? '').trim();
    if (language === '' || language === '*') continue;
    if (!languages.some((seen) => seen.toLowerCase() === language.toLowerCase())) languages.push(language);
  }
  return languages.join(',');
}
/**
 * Params for `Emulation.setUserAgentOverride` from a browser profile (plan D6). One call changes
 * the User-Agent header, navigator.userAgent, navigator.platform and the Sec-CH-UA* hints
 * together, so they cannot disagree with each other.
 */
export function buildUserAgentOverrideParams(profile: ForwardedBrowserProfile): UserAgentOverrideParams {
  const params: UserAgentOverrideParams = {
    userAgent: profile.userAgent,
    platform: profile.platform,
  };
  // Chrome derives the q-weights itself (0.9, 0.8, ...) from this list, so a profile q-value such as
  // Firefox's 0.5 cannot be reproduced through this parameter; the languages and their order are kept.
  const languages = toCdpLanguageList(profile.acceptLanguage);
  if (languages !== '') params.acceptLanguage = languages;
  const hints = profile.clientHints;
  if (hints) {
    params.userAgentMetadata = {
      brands: hints.brands.map(({ brand, version }) => ({ brand, version })),
      fullVersionList: hints.fullVersionList.map(({ brand, version }) => ({ brand, version })),
      platform: hints.platform,
      platformVersion: hints.platformVersion,
      architecture: hints.architecture,
      model: hints.model,
      mobile: hints.mobile,
      bitness: hints.bitness,
      wow64: hints.wow64,
    };
  }
  return params;
}

function parseMajor(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const major = /^(\d+)/.exec(value.trim())?.[1];
  return major === undefined ? undefined : Number(major);
}

/**
 * Chrome major version the profile claims: the `Chromium` brand when client hints exist, else
 * `Chrome/<major>` from the User-Agent. Undefined for Firefox and Safari profiles.
 */
export function getProfileChromiumMajor(profile: ForwardedBrowserProfile): number | undefined {
  const brandVersion = profile.clientHints?.brands.find(({ brand }) => brand === 'Chromium')?.version;
  return parseMajor(brandVersion) ?? parseMajor(/Chrome\/(\d+)/.exec(profile.userAgent)?.[1]);
}

/** Major version in a CDP `Browser.getVersion` product string, e.g. "HeadlessChrome/159.0.1.2". */
export function parseProductChromeMajor(product: string): number | undefined {
  return parseMajor(/Chrome\/(\d+)/.exec(product)?.[1]);
}
