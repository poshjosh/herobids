import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import {
  BrowserProfilesYamlSchema,
  type BrowserProfilesYaml,
} from '../models/browser-profiles.js';

/**
 * Load and validate the browser identity profiles from config/browser-profiles.yaml.
 *
 * @throws {ZodError} on schema validation failure
 * @throws {YAMLParseError} on invalid YAML syntax
 * @throws {NodeJS.ErrnoException} on file read errors (e.g., ENOENT)
 */
export function loadBrowserProfilesConfig(path: string): BrowserProfilesYaml {
  const raw = readFileSync(path, 'utf-8');
  const parsed = parseYaml(raw);
  return BrowserProfilesYamlSchema.parse(parsed);
}
