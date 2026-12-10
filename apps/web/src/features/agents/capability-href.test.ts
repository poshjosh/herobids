import { describe, expect, it } from 'vitest';
import { isAppRelativePath } from './capability-href.js';

describe('isAppRelativePath', () => {
  it('accepts a valid app-relative path', () => {
    expect(isAppRelativePath('/agents/a1/capabilities/trading')).toBe(true);
  });

  it('rejects a javascript: URL', () => {
    expect(isAppRelativePath('javascript:alert(1)')).toBe(false);
  });

  it('rejects a protocol-relative host', () => {
    expect(isAppRelativePath('//evil.example')).toBe(false);
  });

  it('rejects an absolute https URL', () => {
    expect(isAppRelativePath('https://example.com')).toBe(false);
  });

  it('rejects a backslash or whitespace that browsers normalise into a host', () => {
    expect(isAppRelativePath('/\\evil.example')).toBe(false);
    expect(isAppRelativePath('/\t/evil.example')).toBe(false);
  });
});
