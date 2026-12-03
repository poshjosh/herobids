import {
  selectBrowserProfile,
  toForwardedBrowserProfile,
  type BrowserProfilesYaml,
} from '@herobids/domain';

/**
 * Value of the BROWSER_PROFILE_JSON container env var: the agent's stable browser identity,
 * stripped to the fields web tools use. Single source for the Docker and Nomad launch paths
 * so they cannot drift. Undefined when no profiles config was loaded.
 */
export function buildBrowserProfileJson(
  browserProfiles: BrowserProfilesYaml | undefined,
  agentId: string,
): string | undefined {
  if (!browserProfiles) return undefined;
  const profile = selectBrowserProfile(browserProfiles.profiles, agentId);
  return JSON.stringify(toForwardedBrowserProfile(profile));
}
