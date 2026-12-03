import { describe, expect, it } from 'vitest';
import { UPDATE_BROWSER_PROFILES_COMMAND } from '@herobids/domain';
import { getBrowserProfilesFutureDateWarning, getBrowserProfilesStaleWarning } from './browser-profiles-startup.js';

const CONFIG = { reviewedAt: '2026-01-01', staleAfterDays: 90 };

describe('getBrowserProfilesStaleWarning', () => {
  it('returns a warning naming the update script when reviewedAt is older than the limit', () => {
    const warning = getBrowserProfilesStaleWarning(CONFIG, new Date('2026-06-01T00:00:00Z'));

    expect(warning).toContain(UPDATE_BROWSER_PROFILES_COMMAND);
    expect(warning).toContain('2026-01-01');
  });

  it('returns undefined when the file was reviewed within the limit', () => {
    expect(getBrowserProfilesStaleWarning(CONFIG, new Date('2026-02-01T00:00:00Z'))).toBeUndefined();
  });
});

describe('getBrowserProfilesFutureDateWarning', () => {
  it('returns a warning that says the date looks wrong and names the update script when reviewedAt is in the future', () => {
    const warning = getBrowserProfilesFutureDateWarning(CONFIG, new Date('2025-12-31T23:59:59Z'));
    expect(warning).toContain('looks wrong');
    expect(warning).toContain('2026-01-01');
    expect(warning).toContain(UPDATE_BROWSER_PROFILES_COMMAND);
  });

  it('returns undefined when reviewedAt is today', () => {
    expect(getBrowserProfilesFutureDateWarning(CONFIG, new Date('2026-01-01T00:00:00Z'))).toBeUndefined();
  });

  it('returns undefined when reviewedAt is in the past, even if stale', () => {
    expect(getBrowserProfilesFutureDateWarning(CONFIG, new Date('2027-01-01T00:00:00Z'))).toBeUndefined();
  });

  it('does not report a future-dated file as stale', () => {
    expect(getBrowserProfilesStaleWarning(CONFIG, new Date('2025-01-01T00:00:00Z'))).toBeUndefined();
  });
});
