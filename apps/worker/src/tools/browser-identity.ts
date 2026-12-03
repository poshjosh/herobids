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
  acceptLanguage: string;
  /** navigator.platform */
  platform: string;
  /** Present for Chromium profiles only; Firefox and Safari send no client hints. */
  userAgentMetadata?: UserAgentMetadataParams;
}

/**
 * Params for `Emulation.setUserAgentOverride` from a browser profile (plan D6). One call changes
 * the User-Agent header, navigator.userAgent, navigator.platform and the Sec-CH-UA* hints
 * together, so they cannot disagree with each other.
 */
export function buildUserAgentOverrideParams(profile: ForwardedBrowserProfile): UserAgentOverrideParams {
  const params: UserAgentOverrideParams = {
    userAgent: profile.userAgent,
    acceptLanguage: profile.acceptLanguage,
    platform: profile.platform,
  };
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
