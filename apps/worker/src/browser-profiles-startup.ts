import {
  buildBrowserProfilesStaleWarning,
  isBrowserProfilesStale,
  type BrowserProfilesYaml,
} from '@herobids/domain';

/**
 * Startup warning for an out-of-date config/browser-profiles.yaml, or undefined when it is
 * current. The message names the script that refreshes the file.
 */
export function getBrowserProfilesStaleWarning(
  config: Pick<BrowserProfilesYaml, 'reviewedAt' | 'staleAfterDays'>,
  now: Date,
): string | undefined {
  return isBrowserProfilesStale(config, now) ? buildBrowserProfilesStaleWarning(config) : undefined;
}
