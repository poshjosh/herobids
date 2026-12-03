import {
  buildBrowserProfilesFutureDateWarning,
  buildBrowserProfilesStaleWarning,
  isBrowserProfilesReviewedInFuture,
  isBrowserProfilesStale,
  type BrowserProfilesYaml,
} from '@herobids/domain';

type ReviewDates = Pick<BrowserProfilesYaml, 'reviewedAt' | 'staleAfterDays'>;

/**
 * Startup warning for an out-of-date config/browser-profiles.yaml, or undefined when it is
 * current. The message names the script that refreshes the file.
 */
export function getBrowserProfilesStaleWarning(
  config: ReviewDates,
  now: Date,
): string | undefined {
  return isBrowserProfilesStale(config, now) ? buildBrowserProfilesStaleWarning(config) : undefined;
}

/**
 * Startup warning for a `reviewedAt` date in the future, or undefined. A future date makes the
 * staleness check pass forever, so it is reported separately. The message names the update script.
 */
export function getBrowserProfilesFutureDateWarning(
  config: ReviewDates,
  now: Date,
): string | undefined {
  return isBrowserProfilesReviewedInFuture(config, now)
    ? buildBrowserProfilesFutureDateWarning(config)
    : undefined;
}
