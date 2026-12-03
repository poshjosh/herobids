import { describe, expect, it } from 'vitest';
import { UPDATE_BROWSER_PROFILES_COMMAND } from '@herobids/domain';
import { getBrowserProfilesStaleWarning } from './browser-profiles-startup.js';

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
