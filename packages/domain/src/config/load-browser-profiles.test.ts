import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBrowserProfilesConfig } from './load-browser-profiles.js';

const COMMITTED_CONFIG = fileURLToPath(
  new URL('../../../../config/browser-profiles.yaml', import.meta.url),
);

describe('loadBrowserProfilesConfig', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function writeTempFile(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'browser-profiles-'));
    tempDirs.push(dir);
    const path = join(dir, 'browser-profiles.yaml');
    writeFileSync(path, content);
    return path;
  }

  it('loads the committed config/browser-profiles.yaml', () => {
    const config = loadBrowserProfilesConfig(COMMITTED_CONFIG);

    expect(config.profiles.length).toBeGreaterThan(0);
    expect(config.reviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const profile of config.profiles) {
      expect(profile.userAgent).not.toMatch(/OpenAIdom/i);
      // Chromium profiles carry client hints; Firefox and Safari must not.
      const isChromium = profile.browser === 'chrome' || profile.browser === 'edge';
      expect(profile.clientHints !== undefined).toBe(isChromium);
    }
  });

  it('throws a validation error for a file that violates the schema', () => {
    const path = writeTempFile('reviewedAt: 2026-12-03\nstaleAfterDays: 90\nprofiles: []\n');
    expect(() => loadBrowserProfilesConfig(path)).toThrow();
  });

  it('throws when the file does not exist', () => {
    expect(() => loadBrowserProfilesConfig('/nonexistent/browser-profiles.yaml')).toThrow(/ENOENT/);
  });
});
