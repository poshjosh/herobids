import { describe, expect, it } from 'vitest';
import {
  ForwardedBrowserProfileSchema,
  selectBrowserProfile,
  toForwardedBrowserProfile,
} from '@herobids/domain';
import { buildBrowserProfileJson } from './browser-profile-payload.js';
import { BROWSER_PROFILES } from './browser-profiles.fixture.js';


describe('buildBrowserProfileJson', () => {
  it('returns undefined when no profiles config is supplied', () => {
    expect(buildBrowserProfileJson(undefined, 'agent-1')).toBeUndefined();
  });

  it('returns the forwarded form of the profile selected for the agent', () => {
    const json = buildBrowserProfileJson(BROWSER_PROFILES, 'agent-1');

    const expected = toForwardedBrowserProfile(selectBrowserProfile(BROWSER_PROFILES.profiles, 'agent-1'));
    expect(JSON.parse(json!)).toEqual(expected);
  });

  it('returns the same value on every call for the same agent', () => {
    const first = buildBrowserProfileJson(BROWSER_PROFILES, 'agent-stable');

    for (let call = 0; call < 5; call++) {
      expect(buildBrowserProfileJson(BROWSER_PROFILES, 'agent-stable')).toBe(first);
    }
  });

  it('omits weight, browser and os from the payload', () => {
    const payload = JSON.parse(buildBrowserProfileJson(BROWSER_PROFILES, 'agent-1')!) as Record<string, unknown>;

    expect(payload).not.toHaveProperty('weight');
    expect(payload).not.toHaveProperty('browser');
    expect(payload).not.toHaveProperty('os');
    expect(ForwardedBrowserProfileSchema.safeParse(payload).success).toBe(true);
  });

  it('gives different agents different profiles across the configured set', () => {
    const ids = new Set<string>();
    for (let index = 0; index < 50; index++) {
      const payload = JSON.parse(buildBrowserProfileJson(BROWSER_PROFILES, `agent-${index}`)!) as { id: string };
      ids.add(payload.id);
    }

    expect(ids).toEqual(new Set(BROWSER_PROFILES.profiles.map((profile) => profile.id)));
  });
});
