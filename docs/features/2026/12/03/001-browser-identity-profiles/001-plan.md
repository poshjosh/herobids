# Implementation Plan: Browser Identity Profiles for Agent Web Tools

Status: draft for review.

## 1. Problem and goal

Agent web tools identify themselves in inconsistent ways, and none of them looks like a browser we chose.

| Tool | What it sends today | Where |
|---|---|---|
| `browse_url` | `User-Agent: OpenAIdom-Agent/1.0` (hardcoded) | `apps/worker/src/tools/web-access.ts` (~L344) |
| `read_document` | `User-Agent: OpenAIdom-Agent/1.0` (hardcoded) | `apps/worker/src/tools/web-access.ts` (~L603) |
| `make_http_request` | Nothing. Node's fetch default applies unless the agent passes a header. Headers are also dropped on redirect hops. | `apps/worker/src/tools/http-client.ts` (~L284, L352) |
| `browse_interactive` | Nothing. The Browserless Chrome default applies, which is probably `HeadlessChrome/...`. | `apps/worker/src/tools/browser.ts` (CDP connect ~L264), `browserless-adapter.ts` |
| `agent-browser` CLI (via `execute_shell`) | Nothing. Same Browserless default. | `docker/Dockerfile.agent`, `scripts/agent-entrypoint.sh` |
| `search_web` | Nothing, and nothing needed. The call goes to Tavily's API, not to a target site. | `web-access.ts` (~L196) |

Goal: every tool that talks to a third-party site presents one consistent, believable browser identity. The identity is a curated profile (User-Agent, `Accept-Language`, platform, client hints) chosen from an operator-owned file. No OpenAIdom string and no runtime default is used.

## 2. Decisions

| # | Decision | Choice | Reason |
|---|---|---|---|
| D1 | Where the curated list lives | New standalone file `config/browser-profiles.yaml`, not `default.yaml` | `default.yaml` is already large. Same pattern as `config/providers.yaml`: a separate concern, loaded by its own loader, validated with Zod at startup, not part of `AppConfigSchema`. |
| D2 | How a profile is chosen | Random from the curated set, picked once per **agent** by a stable hash of `agentId` (weighted) | One identity across all tools for that agent. It stays the same across restarts and software updates, so a site the agent logged into does not see a new browser each time. Different agents still get different browsers. |
| D3 | How the profile reaches the tools | The worker loads the file once, picks the agent's profile at launch, and forwards only that profile as `BROWSER_PROFILE_JSON` | The tools run inside the agent container. AGENTS/configuration rules say containers get only what they need through the container payload, not the whole operator config. |
| D4 | Fallback if the payload is missing | Warn and continue with no UA override (current behavior) | A missing profile is sub-optimal, not unsafe. This matters during a rollout where an agent image is newer than the worker payload. Never fall back to an OpenAIdom string. |
| D5 | `make_http_request` | Add the profile UA and `Accept-Language` only when the agent did not set them. Do not add `Accept`. | It is an API client. A browser `Accept: text/html` could change content negotiation and make JSON APIs return HTML. The agent's explicit headers always win. |
| D6 | `browse_interactive` | Apply the profile through CDP `Emulation.setUserAgentOverride` (UA, `acceptLanguage`, `platform`, `userAgentMetadata`) before the first navigation | Changes the UA header, `navigator.userAgent`, `navigator.platform` and the `Sec-CH-UA*` hints together. A UA string alone is easy to catch because the hints and `navigator.platform` would disagree with it. |
| D7 | New env var | None | The file path comes from `MONOREPO_CONFIG_DIR`, like `providers.yaml`. No env override is justified, so no `.example` file changes. |

Open questions are in section 9.

## 3. Config file: `config/browser-profiles.yaml`

Operator config, deploy/restart lifecycle, inline comments as documentation.

```yaml
# Curated browser identities for agent web tools (browse_url, read_document,
# make_http_request, browse_interactive). Each agent gets ONE profile, chosen by a
# stable hash of its agentId and weighted by `weight`.
# Keep this list current: refresh versions from the stable channels and update reviewedAt.
reviewedAt: 2026-12-03        # date the UA versions were last checked against current stable releases
staleAfterDays: 90            # the worker logs a warning at startup when reviewedAt is older than this

profiles:
  - id: chrome-windows
    weight: 4                 # relative selection weight
    userAgent: "<Chrome stable UA on Windows 10/11>"
    platform: Win32           # navigator.platform
    acceptLanguage: "en-US,en;q=0.9"
    clientHints:              # Chromium only. Omit for Firefox and Safari, which do not send Sec-CH-UA.
      brands:
        - { brand: Chromium, version: "<major>" }
        - { brand: Google Chrome, version: "<major>" }
        - { brand: Not.A/Brand, version: "99" }
      fullVersion: "<full version>"
      platform: Windows
      platformVersion: "10.0.0"
      architecture: x86
      bitness: "64"
      mobile: false
  - id: chrome-macos
    # ...
  - id: chrome-linux
    # ...
  - id: firefox-windows       # no clientHints
    # ...
  - id: safari-macos          # no clientHints
    # ...
  - id: edge-windows
    # ...
```

The `<...>` values are placeholders. Fill them from the current stable releases when implementing, not from memory. Target 6 to 10 profiles across Chrome, Edge, Firefox and Safari on Windows, macOS and Linux. Desktop only.

## 4. Code changes

### 4.1 Domain (`packages/domain`)

- `src/models/browser-profiles.ts` (new): Zod schemas `BrowserProfileSchema`, `BrowserProfilesYamlSchema` and types. Validation: unique `id`, `weight` is a positive int, at least one profile, `clientHints` optional, `reviewedAt` is a date.
- `src/config/load-browser-profiles.ts` (new): `loadBrowserProfilesConfig(path)`, same shape as `loadProvidersConfig` (`readFileSync`, `parseYaml`, `Schema.parse`). Exported through the same subpath as `load-providers`.
- `src/models/browser-profiles.ts`: pure `selectBrowserProfile(profiles, agentId)`. It hashes `agentId` with sha256, maps the hash into the weighted range and returns the profile. Deterministic, no `Math.random`.
- `src/models/browser-profiles.ts`: `isBrowserProfilesStale(config, now)` for the startup warning.

### 4.2 Worker launch path (`apps/worker`)

- `src/index.ts`: load `browser-profiles.yaml` next to `providers.yaml` (`resolve(MONOREPO_CONFIG_DIR, 'browser-profiles.yaml')`). Fail fast on parse or validation errors, per "validate at config load". Log a warning when stale. Pass the loaded config into the Docker manager config and the Nomad/runtime-lifecycle config.
- `src/agents/runtime-lifecycle.ts` (`buildAgentEnv`): add `browserProfiles` to `AgentEnvConfig`. When present, set `envOut['BROWSER_PROFILE_JSON'] = JSON.stringify(selectBrowserProfile(profiles, agentId))`. `agentId` is already a parameter.
- `src/agents/docker-agent-manager.ts` (env array, ~L326): add the same entry beside `EXTERNAL_BACKEND_CONFIG_JSON`. Use one shared helper so the Docker and Nomad paths cannot drift.
- `docker-compose.yaml`: no change. `BROWSER_PROFILE_JSON` is an internal container payload field and must not appear there.

### 4.3 Agent-side module (`apps/worker/src/tools/browser-profile.ts`, new)

- Reads and Zod-parses `BROWSER_PROFILE_JSON` lazily at call time, like `file-limits.ts`, so tests can override the env.
- `getBrowserProfile(): BrowserProfile | undefined`. Logs a single warning when it is absent (D4).
- `buildNavigationHeaders(profile, { accept })`: returns `User-Agent`, `Accept-Language`, the per-tool `Accept`, and `Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform` for Chromium profiles only.
- `applyDefaultIdentityHeaders(profile, headers)`: for `make_http_request`. Adds `User-Agent` and `Accept-Language` only when the caller has not set them (case-insensitive check).

### 4.4 Tools

| Tool | Change |
|---|---|
| `browse_url` (`web-access.ts` ~L344) | Replace the hardcoded `User-Agent` with `buildNavigationHeaders(profile, { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' })`. Keep the existing `Accept` value. SSRF, redirect and size handling stay unchanged. |
| `read_document` (`web-access.ts` ~L603) | Same, with `accept: 'application/pdf,*/*;q=0.8'`. |
| `make_http_request` (`http-client.ts`) | Apply `applyDefaultIdentityHeaders` to the first request. On redirect hops, `currentHeaders` is currently reset to `undefined` (~L352). Keep dropping the agent's own headers (they may carry credentials), but re-apply the identity headers on every hop so the UA does not vanish mid-redirect. |
| `browse_interactive` (`browser.ts` ~L264) | After `cdp.connect(...)` and before `Page.navigate`, send `Emulation.setUserAgentOverride` built from the profile. Failure to apply is warn-and-continue. `Network.enable` is not needed for this call. |
| `search_web` | No change. |

### 4.5 `agent-browser` CLI (spike first)

The CLI connects to the same Browserless pool over CDP (`AGENT_BROWSER_CDP_URL`), so it bypasses the `browse_interactive` code path. I did not confirm whether `agent-browser@0.14.0` supports a user-agent option, or whether such an option applies when attaching over CDP (upstream issue #34 asks for `--user-agent`, but I did not confirm its status). Plan:

1. Spike: run `agent-browser --help` in the built agent image and check the keys accepted by `~/.agent-browser/config.json`.
2. If a config key or flag exists and works over CDP: have the worker also pass the UA, and have `scripts/agent-entrypoint.sh` write it into the two `config.json` files it already creates. Parse `BROWSER_PROFILE_JSON` with `node -e`, because the Alpine image may not have `jq`.
3. If not supported: ship without it, and record the gap here and in the tool docs. Check whether the Browserless version in use accepts a per-connection user-agent launch argument on the CDP URL before choosing that route.

This step does not block 4.1 to 4.4.

## 5. Consistency with the real browser

Faking the UA only works if the rest of the browser agrees with it.

- Chromium profiles must send `Sec-CH-UA*` that match the UA. Firefox and Safari profiles must send none.
- The claimed Chrome major version should track the Chrome that Browserless actually runs. A page can detect a mismatch with feature detection. At `browse_interactive` session open, call `Browser.getVersion` and log a warning when the major version differs from the profile's. Log only, no failure.
- `Emulation.setUserAgentOverride` applies per page target. Popups and new tabs opened by a page are not covered. List that as a known limitation unless the spike shows `Target.setAutoAttach` is cheap.
- `defaultViewport` in `browserPool` config is 1280x720. That is plausible for the desktop profiles, so no viewport change is planned.

## 6. Documentation

- `docs/best-practices/configuration.md`: add `browser-profiles.yaml` to the file structure list. Add `BROWSER_PROFILE_JSON` to the container payload fields list.
- `docs/tech/configuration.md`: add a `config/browser-profiles.yaml` section next to `config/providers.yaml`: purpose, how a profile is chosen, how to refresh versions.
- Agent tool docs and skill text in `packages/domain/src/skills.ts`: no change needed. The identity is not exposed to the agent as a tool option.
- `CHANGELOG.md`: "Agent web tools present a curated browser identity instead of `OpenAIdom-Agent/1.0`."
- An ADR is optional. The decision is small and the choice of "separate file plus container payload" follows ADR 010 and the providers pattern.

## 7. Verification

Tests are behavior-focused.

- `selectBrowserProfile` is stable for the same `agentId` and respects weights over a large sample.
- Schema rejects duplicate ids, an empty list, a bad `weight`, and a Chromium-style `clientHints` block with missing fields.
- `browse_url` and `read_document` send the profile UA and no `OpenAIdom` string.
- `make_http_request` keeps an agent-supplied `User-Agent`, adds the profile UA when none is given, does not add `Accept`, and re-applies identity headers across a redirect without forwarding the agent's `Authorization`.
- `browse_interactive` sends `Emulation.setUserAgentOverride` before `Page.navigate` (CDP stub), and continues when the call fails.
- `buildAgentEnv` and the Docker manager both set `BROWSER_PROFILE_JSON`, and the value matches `selectBrowserProfile(profiles, agentId)`.
- Manual check on a dev stack: from one agent, call `make_http_request` and `browse_url` against an echo endpoint and open `browse_interactive` on a UA-echo page. All three should show the same UA, and `navigator.platform` and client hints should match.
- Finish with `pnpm lint`, `pnpm build` and `pnpm test`. No `.env*` change, so no `.example` change.

## 8. Rollout

1. Merge domain schema, loader and the `browser-profiles.yaml` file. Nothing reads them yet.
2. Merge the worker launch changes (`BROWSER_PROFILE_JSON`). Agents on the old image ignore the new env var.
3. Merge the agent-side tool changes. Per D4, an agent image that is newer than its worker payload keeps working without a UA override.
4. Relaunch one dev agent and verify the manual check in section 7 before wider rollout. Agents pick up the identity on their next relaunch or update, not live.

## 9. Open questions

1. Per agent (D2) or per runtime session? Per agent keeps one stable identity for the agent's lifetime. Per session rotates on every relaunch. Default in this plan: per agent.
2. Should `Sec-Fetch-*` headers (`Sec-Fetch-Mode`, `Sec-Fetch-Dest`, `Upgrade-Insecure-Requests`) be added to `browse_url`? Real browsers send them, but the first version leaves them out to keep the change small.
3. Does the `agent-browser` spike (4.5) produce a usable option, or do we accept the gap for now?
4. Who owns refreshing the profile versions? The `reviewedAt` warning only prompts. Needs an owner or a periodic task.

## 10. Out of scope

- `execute_shell` and `execute_code` commands (`curl`, `wget`, scripts), which choose their own UA.
- The ForexFactory scraper UA in `marketData` config. It already uses a Chrome-style UA and belongs to a different component.
- Proxy, IP rotation and any other fingerprint evasion.
- Changing SSRF protection, the deny list or redirect limits. This change does not affect them.
- Honoring site terms or `robots.txt`. A browser UA does not change those obligations.
