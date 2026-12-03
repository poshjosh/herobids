# Implementation Plan: Browser Identity Profiles for Agent Web Tools

Status: decisions confirmed by the owner (2026-12-03; D12 added the same day: Chromium profiles only). Implementation (W1 to W8) and rework R1 to R9 are complete. The Browserless check (R7) is done and its findings are in section 14. One item is open for the owner (the `Sec-Fetch-Mode` limitation); the Firefox/Safari `navigator.userAgentData` item is resolved by D12 (Chromium-only profiles), pending final review.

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
| D4 | Fallback if the payload is missing | Warn and continue with no identity override. `browse_url` and `read_document` then send only their own `Accept`, `make_http_request` sends only the agent's headers, and the runtime default User-Agent applies (Node's fetch default; the Browserless default for the browser). | A missing profile is sub-optimal, not unsafe. This matters during a rollout where an agent image is newer than the worker payload. This is not the previous behavior (`OpenAIdom-Agent/1.0`): never fall back to an OpenAIdom string. |
| D5 | `make_http_request` | Add the profile UA and `Accept-Language` only when the agent did not set them. Do not add `Accept`. On a redirect other than 307/308 the agent's own headers are dropped (they may carry credentials), so an agent-supplied `User-Agent` or `Accept-Language` is replaced by the profile values from the first hop on. The identity headers are re-applied on every hop. | It is an API client. A browser `Accept: text/html` could change content negotiation and make JSON APIs return HTML. The agent's explicit headers win on the first request. |
| D6 | `browse_interactive` | Apply the profile through CDP `Emulation.setUserAgentOverride` (UA, languages, `platform`, `userAgentMetadata`) before the first navigation. The profile's `acceptLanguage` is sent as a plain language list without q-weights (`en-US,en;q=0.9` becomes `en-US,en`); Chrome adds its own q-weights, so a Firefox-style `q=0.5` cannot be reproduced. | Changes the UA header, `navigator.userAgent`, `navigator.platform` and the `Sec-CH-UA*` hints together. A UA string alone is easy to catch because the hints and `navigator.platform` would disagree with it. |
| D7 | New env var | None | The file path comes from `MONOREPO_CONFIG_DIR`, like `providers.yaml`. No env override is justified, so no `.example` file changes. |
| D8 | Selection scope (owner decision) | **Per agent**, not per runtime session | Confirmed in section 9, question 1. |
| D9 | Fetch metadata headers (owner decision) | `browse_url` and `read_document` also send `Sec-Fetch-*` and `Upgrade-Insecure-Requests`. `make_http_request` does not. | Confirmed in section 9, question 2. Real browsers send them on page loads, and a browser UA without them is easy to spot. API calls from `make_http_request` are not page loads, so they stay without them (same reasoning as D5). See section 14, defect 2: `Sec-Fetch-Mode` arrives as `cors`. |
| D10 | `agent-browser` gap (owner decision) | If the spike finds no way to set a UA on that CLI, **ship anyway and document the gap** | Confirmed in section 9, question 3. The other tools get the identity now. Agents are steered to `browse_interactive` where a skill allows it. |
| D11 | Keeping the list current (owner decision) | A script, `scripts/ts/update-browser-profiles.ts`, rewrites the version-dependent fields. The startup staleness warning names the script. No owner rota, no scheduled job. | Confirmed in section 9, question 4. See section 3.1. |
| D12 | Browser families in the default file (owner decision, 2026-12-03) | Chromium profiles only: Chrome (Windows, macOS, Linux) and Edge (Windows). Firefox and Safari profiles are removed from `config/browser-profiles.yaml` and from the script's defaults. | The browser pool is real Chrome. Section 14 defect 3 showed Firefox and Safari profiles still expose `navigator.userAgentData` in `browse_interactive`, and a Chrome engine behind a Firefox or Safari identity differs in many other ways. Schema and script keep supporting those browsers for operators who add them. |

Open questions are in section 9.

## 3. Config file: `config/browser-profiles.yaml`

Operator config, deploy/restart lifecycle, inline comments as documentation.

```yaml
# Curated browser identities for agent web tools (browse_url, read_document,
# make_http_request, browse_interactive). Each agent gets ONE profile, chosen by a stable
# hash of its agentId and weighted by `weight`.
#
# Operator-owned fields: id, weight, browser, os, acceptLanguage, sendsFetchMetadata, sendsFetchUser.
# Derived fields (userAgent, platform, clientHints) and reviewedAt are rewritten by:
#   pnpm --filter @herobids/scripts run update-browser-profiles
# Do not edit derived fields by hand.
reviewedAt: 2026-12-03          # set by the script; the worker warns at startup when older than staleAfterDays
staleAfterDays: 90
profiles:
  - id: chrome-windows
    weight: 4                   # relative selection weight
    browser: chrome             # chrome | edge | firefox | safari (used by the update script)
    os: windows                 # windows | macos | linux (used by the update script)
    acceptLanguage: en-US,en;q=0.9
    # sendsFetchMetadata: true  # optional, default true. false = send no Sec-Fetch-* and no Upgrade-Insecure-Requests
    # sendsFetchUser: true      # optional, default true. false = omit Sec-Fetch-User only (Safari does this)
    userAgent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36
    platform: Win32             # navigator.platform
    clientHints:                # Chromium browsers only. Firefox and Safari send no Sec-CH-UA.
      brands:                   # order and the "Not.A/Brand" entry follow Chromium's rules for this major version
        - { brand: Google Chrome, version: "159" }
        - { brand: Not/A)Brand, version: "8" }
        - { brand: Chromium, version: "159" }
      fullVersionList:
        - { brand: Google Chrome, version: 159.0.8154.59 }
        - { brand: Not/A)Brand, version: 8.0.0.0 }
        - { brand: Chromium, version: 159.0.8154.59 }
      platform: Windows
      platformVersion: 15.0.0
      architecture: x86
      bitness: "64"
      mobile: false
      model: ""
      wow64: false
  # chrome-macos, chrome-linux and edge-windows follow the same shape.
```

The values above are real output of the update script on 2026-12-03 (Chrome 159). Do not copy them by hand: run the script. Default set (D12): 4 desktop Chromium profiles (Chrome on Windows, macOS and Linux; Edge on Windows). Firefox and Safari profiles were part of the first version of the file and were removed (D12); the schema and the script still support them for operators who add them.

### 3.1 Keeping the file current: `update-browser-profiles` script (D11)

Script: `scripts/ts/update-browser-profiles.ts`. Package script: `update-browser-profiles` in `scripts/package.json`. New dependency: `yaml@^2.9.0` in the `@herobids/scripts` package, the same version the domain package already uses. It is needed to edit the file while keeping comments and operator edits.

```bash
pnpm --filter @herobids/scripts run update-browser-profiles                       # refresh and write
pnpm --filter @herobids/scripts run update-browser-profiles -- --check            # no write; exit 1 if out of date
pnpm --filter @herobids/scripts run update-browser-profiles -- --dry-run          # print the result
pnpm --filter @herobids/scripts run update-browser-profiles -- --safari-version 26.1
```

What it does:

- Looks up the current stable versions: Chrome (Google Version History API, per OS), Edge (Microsoft Edge updates API), Firefox (Mozilla product-details). All three are public, read-only GET requests that send no project data. Each lookup times out after 15 seconds. Any failed lookup aborts the run without touching the file.
- Rewrites only the derived fields of each profile (`userAgent`, `platform`, `clientHints`) and sets `reviewedAt` to today. It never changes `id`, `weight`, `browser`, `os`, `acceptLanguage` or the fetch-metadata flags. YAML comments survive.
- Builds the Chromium `Sec-CH-UA` brand list with the same rules Chromium uses: the "Not A Brand" entry and the order of the three brands depend on the major version. I checked the rules against the current Chromium source (`user_agent_utils.cc`).
- Creates the file with the default profiles when it does not exist.
- Safari has no public version feed. Without `--safari-version` the script leaves existing Safari profiles as they are and prints a note. When the Safari profile is created for the first time, the flag is required.
- Writes atomically (temp file, then rename).

Staleness warning (section 4.2): the stale check counts whole UTC days (the time of day does not matter), and a `reviewedAt` in the future produces its own startup warning. The startup log names this command, for example `config/browser-profiles.yaml was last reviewed 2026-12-03 (limit 90 days). Run: pnpm --filter @herobids/scripts run update-browser-profiles`.

Static values the script does not fetch (OS version in client hints, CPU architecture) live in one table at the top of the script. Review them if the OS landscape changes.

Tested manually on 2026-12-03 against a temp file: creates the file; a second `--check` exits 0; after editing a User-Agent, `--check` exits 1; a normal run restores it and keeps an operator's changed `weight` and trailing comment; `pnpm lint` passes.

## 4. Code changes

### 4.1 Domain (`packages/domain`)

- `src/models/browser-profiles.ts` (new): Zod schemas `BrowserProfileSchema`, `BrowserProfilesYamlSchema` and types. Validation: unique `id`, `weight` is a positive int up to 1000, at least one profile, `browser` and `os` enums, `clientHints` (brands, fullVersionList, platform, platformVersion, architecture, bitness, mobile, model, wow64) required for chrome and edge and forbidden for firefox and safari, `userAgent`, `acceptLanguage`, `platform` and the client-hint strings header-safe (printable ASCII, no control characters, no leading or trailing whitespace), unknown keys rejected in the operator file (the forwarded payload strips them instead), `sendsFetchMetadata` and `sendsFetchUser` optional booleans defaulting to true, `reviewedAt` a real `YYYY-MM-DD` date, `staleAfterDays` a positive int.
- `src/config/load-browser-profiles.ts` (new): `loadBrowserProfilesConfig(path)`, same shape as `loadProvidersConfig` (`readFileSync`, `parseYaml`, `Schema.parse`). Exported through its own subpath `@herobids/domain/config/load-browser-profiles`, the same pattern as `load-providers`.
- `src/models/browser-profiles.ts`: pure `selectBrowserProfile(profiles, agentId)`, weighted rendezvous hashing. Each profile scores `-weight / ln(u)`, where `u` comes from sha256 of `agentId:profileId`, and the highest score wins. Deterministic, no `Math.random`, independent of profile order. Editing profiles or weights moves only the agents whose winner changes.
- `src/models/browser-profiles.ts`: `isBrowserProfilesStale(config, now)` for the startup warning (whole UTC days), and `isBrowserProfilesReviewedInFuture(config, now)` for the future-date warning. The forwarded profile (`BROWSER_PROFILE_JSON`) carries the fields the tools use and omits `weight`, `browser` and `os`.

### 4.2 Worker launch path (`apps/worker`)

- `src/index.ts`: load `browser-profiles.yaml` next to `providers.yaml` (`resolve(MONOREPO_CONFIG_DIR, 'browser-profiles.yaml')`). Fail fast on parse or validation errors, per "validate at config load". Log a warning when stale (whole UTC days) and a separate warning when `reviewedAt` is in the future. Both messages name the update script (section 3.1). Pass the loaded config into the Docker manager config and the Nomad/runtime-lifecycle config.
- `src/agents/runtime-lifecycle.ts` (`buildAgentEnv`): add `browserProfiles` to `AgentEnvConfig`. When present, set `envOut['BROWSER_PROFILE_JSON'] = JSON.stringify(selectBrowserProfile(profiles, agentId))`. `agentId` is already a parameter.
- `src/agents/docker-agent-manager.ts` (env array, ~L326): add the same entry beside `EXTERNAL_BACKEND_CONFIG_JSON`. Use one shared helper so the Docker and Nomad paths cannot drift.
- `docker-compose.yaml`: no change. `BROWSER_PROFILE_JSON` is an internal container payload field and must not appear there.

### 4.3 Agent-side module (`apps/worker/src/tools/browser-profile.ts`, new)

- Reads and Zod-parses `BROWSER_PROFILE_JSON` lazily at call time, like `file-limits.ts`, so tests can override the env.
- `getBrowserProfile(): BrowserProfile | undefined`. Logs a single warning when it is absent (D4).
- `buildNavigationHeaders(profile, { accept, fetchSite })`: returns `User-Agent`, `Accept-Language`, the per-tool `Accept`, and `Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform` for Chromium profiles only. When the profile's `sendsFetchMetadata` is not false it also returns `Upgrade-Insecure-Requests: 1`, `Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-User: ?1` (skipped when `sendsFetchUser` is false) and `Sec-Fetch-Site` set from `fetchSite`.
- `fetchSite` is `none` on the first request (as if the user typed the URL). On a redirect hop it is `same-origin` when the origin (scheme, host, port) is unchanged and `cross-site` when it changes. Once a hop is cross-site, later hops of the same navigation stay `cross-site`. Same-site subdomain cases are approximated as `cross-site` in the first version.
- `applyDefaultIdentityHeaders(profile, headers)`: for `make_http_request`. Adds `User-Agent` and `Accept-Language` only when the caller has not set them (case-insensitive check).

### 4.4 Tools

| Tool | Change |
|---|---|
| `browse_url` (`web-access.ts` ~L344) | Replace the hardcoded `User-Agent` with `buildNavigationHeaders(profile, { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', fetchSite })`. Keep the existing `Accept` value. The call sits inside the manual redirect loop, so `fetchSite` is recomputed for each hop. SSRF, redirect and size handling stay unchanged. |
| `read_document` (`web-access.ts` ~L603) | Same, with `accept: 'application/pdf,*/*;q=0.8'`. Opening a PDF link is a navigation, so it gets the same `Sec-Fetch-*` set. |
| `make_http_request` (`http-client.ts`) | Apply `applyDefaultIdentityHeaders` to the first request. On redirect hops, `currentHeaders` is currently reset to `undefined` (~L352). Keep dropping the agent's own headers (they may carry credentials), but re-apply the identity headers on every hop so the UA does not vanish mid-redirect. |
| `browse_interactive` (`browser.ts` ~L264) | After `cdp.connect(...)` and before `Page.navigate`, send `Emulation.setUserAgentOverride` built from the profile: `userAgent`, `platform`, `acceptLanguage` as a plain language list without q-weights (Chrome adds its own; see D6), and `userAgentMetadata` taken from `clientHints` (omitted for Firefox and Safari). Failure to apply is warn-and-continue. `Network.enable` is not needed for this call. |
| `search_web` | No change. |

### 4.5 `agent-browser` CLI (spike first)

The CLI connects to the same Browserless pool over CDP (`AGENT_BROWSER_CDP_URL`), so it bypasses the `browse_interactive` code path. Before the spike, it was not confirmed whether `agent-browser@0.14.0` supports a user-agent option, or whether such an option applies when attaching over CDP. Plan:

1. Spike: run `agent-browser --help` in the built agent image and check the keys accepted by `~/.agent-browser/config.json`.
2. If a config key or flag exists and works over CDP: have the worker also pass the UA, and have `scripts/agent-entrypoint.sh` write it into the two `config.json` files it already creates. Parse `BROWSER_PROFILE_JSON` with `node -e`, because the Alpine image may not have `jq`.
3. If not supported (D10): **ship without it and document the gap** here, in `docs/tech/` tool notes and in the operator guide. Agents keep using it with the Browserless default identity. Check whether the Browserless version in use accepts a per-connection user-agent launch argument on the CDP URL before choosing that route.

**Outcome (W7 spike, 2026-12-03, `agent-browser@0.14.0`):** the CLI has a user-agent option (`--user-agent`, `AGENT_BROWSER_USER_AGENT`, config key `userAgent`), but it is applied only when the CLI launches its own browser. When attached over CDP (`--cdp` or the config `cdp` key, our setup), `connectViaCDP` ignores it. Confirmed in the v0.14.0 source and with a local headless Chrome 156 (darwin-arm64): `navigator.userAgent` and the request `User-Agent` stayed at the browser default, while a control run without CDP applied the UA. There is no option for `Accept-Language`, platform or client hints. Per D10 we ship without it: `scripts/agent-entrypoint.sh` is unchanged and the gap is documented in `docs/tech/agents/tools/browser-automation.md`. Not evaluated: a per-connection Browserless launch argument, the `set headers` command, the Linux/Alpine build. The Browserless pool sets no UA (`DEFAULT_LAUNCH_ARGS` is `--no-sandbox --disable-dev-shm-usage`). Revisit on an `agent-browser` upgrade.

This step does not block 4.1 to 4.4.

## 5. Consistency with the real browser

Faking the UA only works if the rest of the browser agrees with it.

- Chromium profiles must send `Sec-CH-UA*` that match the UA. Firefox and Safari profiles must send none.
- The claimed Chrome major version should track the Chrome that Browserless actually runs. A page can detect a mismatch with feature detection. At `browse_interactive` session open, call `Browser.getVersion` and log a warning when the major version differs from the profile's. Log only, no failure.
- `Emulation.setUserAgentOverride` applies per page target. Popups and new tabs opened by a page are not covered. List that as a known limitation unless the spike shows `Target.setAutoAttach` is cheap.
- Limitations found in the R7 check (section 14). (a) and (d) are Node/undici behavior (Node v22.22.3 observed in the harness; the agent image uses `node:22-alpine`, version not verified). (b), (c) and (e) are Chrome behavior, seen on Browserless Chrome 159; other Chrome versions were not checked.
  - (a) Node/undici: `browse_url` goes through Node's built-in fetch, which overwrites `Sec-Fetch-Mode` with `cors`. The server sees it next to `Sec-Fetch-Dest: document` and `Sec-Fetch-User: ?1`. Observed for `browse_url`; `read_document` uses the same code path, but the server-side header was not echoed. Fixing it needs a different HTTP client for those two tools.
  - (b) Chrome: Firefox and Safari profiles in `browse_interactive` still expose `navigator.userAgentData` (empty brands and platform) on secure origins, and send no `Sec-CH-UA*`.
  - (c) Chrome: `browse_interactive` ignores `sendsFetchMetadata` and `sendsFetchUser`. For the profiles tried, Chrome adds its own `Sec-Fetch-User` and `Upgrade-Insecure-Requests`.
  - (d) Node/undici: the HTTP tools send undici's `Accept-Encoding` (`br, gzip, deflate` seen on https), not a browser's. Observed on `browse_url` and `make_http_request`; `read_document` uses the same fetch path, but its header echo was not verified.
  - (e) Chrome: on a non-secure HTTP origin Chrome sends no `Sec-CH-UA*` and has no `navigator.userAgentData`, with or without a profile.
- `Browser.getVersion` works on the page-target websocket through the Browserless proxy. Its `userAgent` field still shows the default HeadlessChrome string, while `navigator.userAgent` and the request header carry the profile.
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
- `isBrowserProfilesStale` is true only after `staleAfterDays`, and the worker warning text contains the script command.
- Schema rejects duplicate ids, an empty list, a bad `weight`, and a Chromium-style `clientHints` block with missing fields.
- `browse_url` and `read_document` send the profile UA and no `OpenAIdom` string.
- `browse_url` sends `Sec-Fetch-*` (see section 14, defect 2: `Sec-Fetch-Mode` arrives as `cors`) and `Upgrade-Insecure-Requests` with `Sec-Fetch-Site: none` on the first request and `cross-site` after a redirect to another host. A profile with `sendsFetchMetadata: false` sends none of them, and one with `sendsFetchUser: false` omits only `Sec-Fetch-User`. `make_http_request` never sends them.
- `make_http_request` keeps an agent-supplied `User-Agent`, adds the profile UA when none is given, does not add `Accept`, and re-applies identity headers across a redirect without forwarding the agent's `Authorization`.
- `browse_interactive` sends `Emulation.setUserAgentOverride` before `Page.navigate` (CDP stub), and continues when the call fails.
- `buildAgentEnv` and the Docker manager both set `BROWSER_PROFILE_JSON`, and the value matches `selectBrowserProfile(profiles, agentId)`.
- Manual check on a dev stack: from one agent, call `make_http_request` and `browse_url` against an echo endpoint and open `browse_interactive` on a UA-echo page. All three should show the same UA, and `navigator.platform` and client hints should match.
- Finish with `pnpm lint`, `pnpm build` and `pnpm test`. No `.env*` change, so no `.example` change.

## 8. Rollout

1. Merge the domain schema and loader, the update script, and `config/browser-profiles.yaml` (created by running the script). Nothing reads them yet.
2. Merge the worker launch changes (`BROWSER_PROFILE_JSON`). Agents on the old image ignore the new env var.
3. Merge the agent-side tool changes. Per D4, an agent image that is newer than its worker payload keeps working without a UA override.
4. Relaunch one dev agent and verify the manual check in section 7 before wider rollout. Agents pick up the identity on their next relaunch or update, not live.

## 9. Open questions

1. **Resolved: per agent** (D2, D8). One stable identity for the agent's lifetime, kept across restarts and software updates.
2. **Resolved: include `Sec-Fetch-*` and `Upgrade-Insecure-Requests`** on `browse_url` and `read_document` (D9, sections 3, 4.3, 4.4, 7).
3. **Resolved: ship and document the gap** if the spike finds no UA option for `agent-browser` (D10, section 4.5).
4. **Resolved: a refresh script**, with the startup warning pointing to it (D11, section 3.1). No owner rota or scheduled job for now.

## 10. Out of scope

- `execute_shell` and `execute_code` commands (`curl`, `wget`, scripts), which choose their own UA.
- The ForexFactory scraper UA in `marketData` config. It already uses a Chrome-style UA and belongs to a different component.
- Proxy, IP rotation and any other fingerprint evasion.
- Changing SSRF protection, the deny list or redirect limits. This change does not affect them.
- Honoring site terms or `robots.txt`. A browser UA does not change those obligations.

## 11. Work items and status

The update script (section 3.1) is already implemented and committed. The items below cover everything else. Each item is implemented, reviewed and committed on its own, in this order.

| # | Item | Plan sections | Status |
|---|---|---|---|
| W1 | Domain: Zod schemas, `loadBrowserProfilesConfig`, `selectBrowserProfile`, `isBrowserProfilesStale`, exports. Generate and commit `config/browser-profiles.yaml` by running the update script (`--safari-version` is needed for Safari). Unit tests. | 3, 3.1, 4.1, 7 | DONE |
| W2 | Worker launch path: load the file in `apps/worker/src/index.ts` (fail fast, stale warning naming the script), shared helper, `BROWSER_PROFILE_JSON` in `buildAgentEnv` and the Docker manager. Tests. | 4.2, 7 | DONE |
| W3 | Agent-side module `apps/worker/src/tools/browser-profile.ts`: `getBrowserProfile`, `buildNavigationHeaders`, `applyDefaultIdentityHeaders`. Tests. | 4.3, 7 | DONE |
| W4 | `browse_url` and `read_document` use the profile (UA, `Accept-Language`, client hints, `Sec-Fetch-*`), `fetchSite` per redirect hop. Remove `OpenAIdom-Agent/1.0`. Tests. | 4.4, 7 | DONE |
| W5 | `make_http_request`: default UA and `Accept-Language` only when absent, re-applied on redirect hops, no `Accept` added. Tests. | 4.4, 7 | DONE |
| W6 | `browse_interactive`: `Emulation.setUserAgentOverride` before the first navigation (warn-and-continue), `Browser.getVersion` major-version mismatch warning. Tests with a CDP stub. | 4.4, 5, 7 | DONE |
| W7 | `agent-browser` spike: check whether `agent-browser@0.14.0` supports a UA over CDP. Implement through the entrypoint if it does; otherwise document the gap (D10). | 4.5 | DONE |
| W8 | Documentation (`docs/best-practices/configuration.md`, `docs/tech/configuration.md`) and `CHANGELOG.md`. | 6 | DONE |

## 12. Outstanding Issues

Issues from each item's last code review (no critical or high issues), grouped by item.

### W1: Domain schema, loader, config file

Medium:
1. `packages/domain/src/models/browser-profiles.ts` (~L123-129): selection by cumulative weight is order- and weight-dependent. Adding, removing, reordering or reweighting profiles reshuffles many agents, which weakens D2 (stable identity). Option: weighted rendezvous hashing (score from sha256 of `agentId:profileId`), or document the limitation.
2. `browser-profiles.test.ts` (~L169-211): no golden test pinning a few agent ids to profile ids. A hash change would silently change every agent's identity.
3. `browser-profiles.ts` (~L46-61): the schema does not require `clientHints` for chrome/edge or forbid it for firefox/safari (section 5). Only the committed-config test enforces it. Add a `superRefine` and tests.
4. `browser-profiles.ts` (~L139-141) and its test (~L216-220): the stale check uses fractional days from UTC midnight; the test title "last day inside the limit" is misleading. Prefer whole UTC days.

Low:
5. Schemas strip unknown keys, so a typo in an optional flag (for example `sendsFetchMetdata`) is ignored. Consider `.strict()`.
6. `weight` has no upper bound. Add `.max` or `.safe()`.
7. `reviewedAt` can be in the future, which disables the stale warning.
8. Magic constants `6` and "48 bits" in the hash slice should be named. The final throw in `selectBrowserProfile` is unreachable.
9. Test gaps: no invalid-YAML-syntax loader test. The distribution band of 3% is looser than needed.
10. Generated YAML (script, not W1): `edge-windows` Chromium full version is `158.0.0.0`, a likely tell. Chrome Linux and Edge are on 158 while Windows and macOS are on 159. Chrome macOS `platformVersion` is 26.1.0 while the Safari profile is 27.2. Safari 27.2 itself came from Apple's security releases page and has no feed to confirm it.
11. `selectBrowserProfile` is exported from the domain barrel that `apps/web` imports. It uses `node:crypto` (default import, same as `config/presets.ts`). It is tree-shaken out of the web bundle, but web code calling it later would fail at runtime. Optionally keep it off the barrel.

### W2: Worker launch path

Medium:
1. `apps/worker/src/index.ts` (~L364, ~L422): `browserProfiles` is optional on `AgentEnvConfig` and `DockerAgentManagerConfig`. Removing either line in `index.ts` still compiles and passes every test, and would silently turn on the D4 no-override fallback for every agent. Add a wiring guard (a testable assembly function or a launcher-env test), or a startup info log with the number of profiles loaded.
2. The `BROWSER_PROFILES` test fixture is copied into three test files (`browser-profile-payload.test.ts`, `runtime-lifecycle.test.ts`, `docker-agent-manager.test.ts`). Share one fixture. The Docker parity test compares two outputs of the same helper, so it proves wiring only: add an assertion that decodes the Docker value and compares it to `toForwardedBrowserProfile(selectBrowserProfile(...))`.

Low:
3. `docker-agent-manager.test.ts` (~L455-461): the new `describe` was inserted under the banner comment of the orphan-detection block. Move it above that banner.
4. `index.ts` (~L111): the stale warning is a bare interpolated string. Consider `logger.warn({ reviewedAt, staleAfterDays }, ...)`.
5. The fail-fast error from `loadBrowserProfilesConfig` does not name the file (same as `providers.yaml`). Optionally wrap it once in `index.ts`.
6. The file is loaded for every runtime backend, including `stub`, so a broken file also stops local dev that never launches an agent. Consistent with `providers.yaml`; known behavior.
7. In production the Docker branch builds the container env from `envConfig` through `AgentRuntimeLauncher`, so the manager's own `browserProfiles` path is only used on the legacy `dockerConfig` path. Nothing to change.
8. The forwarded payload includes `id` (the plan omits only `weight`, `browser`, `os`). The agent-side parser (W3) must accept it.
9. Not verified: Hetzner deploy scripts and CI image builds were not checked for `config/browser-profiles.yaml` (the root and worker Dockerfiles copy the whole `config/` directory).

### W3: Agent-side module

Medium:
1. `browser-profile.test.ts` (~L96-102, L120): tests assert generated values from `config/browser-profiles.yaml` (the literal `Sec-CH-UA` string for Chrome 159 and Safari's `sendsFetchUser: false`). The next run of the update script will fail correct tests. Build expected values from the profile or use an inline fixture, and keep the committed-config test only for properties that must always hold.
2. `buildNavigationHeaders` sends `Sec-CH-UA*` and `Sec-Fetch-*` for any URL scheme. Real Chrome sends them only to secure origins. Not an issue for `browse_url` and `read_document` today (https only); revisit if an `http` caller appears (an optional `secureContext` option).
3. `resolveFetchSite` compares only the previous hop with the next hop, while browsers consider the whole redirect chain (a chain a.com, b.com, b.com/x ends as `cross-site` in a browser but `same-origin` here). W4 should keep `cross-site` sticky across hops. The code compares `origin` (scheme, host, port); the plan text says "host unchanged".
4. The domain `ForwardedBrowserProfileSchema` only requires `min(1)` on `userAgent`, `acceptLanguage` and brand strings. A value with CR/LF or characters above U+00FF would make `fetch` throw in W4/W5. Source is operator-controlled YAML, so likelihood is low. Option: a header-safe refinement in the schema or in `getBrowserProfile`.

Low:
5. `getBrowserProfile` returns the cached object by reference. Make it `Readonly` or clone.
6. `buildNavigationHeaders` emits mixed-case header names. Use one casing convention if W4 merges header sources.
7. Test gaps: invalid value followed by a valid one in the same module instance, empty-string env value, `fetchSite: 'same-origin'` pass-through.
8. `resolveFetchSite` cannot return `same-site` (`example.com` to `www.example.com` is `cross-site`). Accepted approximation in section 4.3.

### W4: `browse_url` and `read_document`

Low:
1. No test for a throwing `fetch` (invalid header value). Today a `TypeError` is caught by the existing outer catch and returned as a non-fault, non-retryable failure; the failure is permanent for that agent. Better fixed by the header-safe schema refinement (W3 issue 4).
2. D4 says the no-profile fallback is "current behavior", but the previous behavior was `OpenAIdom-Agent/1.0`. With no profile the tools now send only `Accept` (Node's fetch then sends its own default User-Agent). This follows "never fall back to an OpenAIdom string"; reword D4 and the CHANGELOG entry (W8).
3. Two "no OpenAIdom" assertions in `web-access.test.ts` (~L712, ~L801) can never fail because the fixture has no such string. Assert the exact fixture UA instead.
4. Sticky-logic test gaps: same-origin hop then cross-site hop, and cross-site hop then a hop back to the original origin.
5. Cosmetic: the redirect loop uses `hopFetchSite`, `chainIsCrossSite ||=` and a ternary; a single `fetchSite` variable would be simpler.
6. `read_document` hardcodes `fetchSite: 'none'` (it rejects redirects). Revisit if it ever follows redirects.

### W5: `make_http_request`

Medium:
1. Pre-existing, not introduced by W5: 307/308 redirects keep the agent's headers (including `Authorization`) even when the redirect target is a different origin (`http-client.ts` ~L351-353). Filed as `docs/bug-reports/2026/12/03/002-make-http-request-forwards-agent-headers-on-cross-origin-307-308.md`.

Low:
2. On 301/302/303 hops the agent's own `User-Agent` and `Accept-Language` are replaced by the profile values (the agent's headers are dropped). Plan-conformant and tested, but it is a small tension with D5 ("the agent's explicit headers always win"). Note it in the CHANGELOG (W8), or carry only those two non-credential headers across hops.
3. `http-client.ts` (~L295): the `profile ? apply(...) : currentHeaders` ternary needs a comment. It keeps `headers` as `undefined` rather than `{}` when there is no profile.
4. The test "returns a non-fault failure when fetch rejects with a TypeError" only exercises the existing catch block. Rename it, or replace it with a test for the header-safe schema refinement (W3 issue 4).
5. Missing tests: non-mutation of the agent's headers (frozen input), and `it.each` over 301/302/303 and 307/308.

### W6: `browse_interactive`

Medium:
1. `browser.ts` (~L296-337): the override and `Browser.getVersion` each wait up to the default 10 s CDP command timeout. If both hang, `open` waits up to 20 s extra before `Page.navigate`, although the version check is only a diagnostic. Shorten the `Browser.getVersion` call (`{ timeoutMs: ~2000 }`) or run it after navigation, keep the override awaited, and add a fake-timer test where a method never replies.
2. Test gaps: "does not warn when the Chrome majors match" would pass even if `Browser.getVersion` were never called (assert it was sent); no case where `Browser.getVersion` returns no `product`.

Low:
3. The ordering test only checks override before `Page.navigate`; assert the full sequence (`Page.enable`, `Runtime.enable`, `DOM.enable`, override, `Browser.getVersion`, `Page.navigate`).
4. `browser.ts` (~L303): the spread `{ ...buildUserAgentOverrideParams(profile) }` is needed for the `Record<string, unknown>` parameter; add a comment or use a `type` alias.
5. Record in the docs (W8): the override applies per page target (popups and new tabs are not covered); Firefox and Safari profiles may still expose Chrome's `navigator.userAgentData` (unconfirmed); the override ends with the CDP socket.
6. The version-mismatch warning fires on every new session, which can be noisy with many agents on one stale profile. Optionally dedupe by `profileId` and `browserMajor`.
7. Older `open` tests in `browser.test.ts` do not clear `BROWSER_PROFILE_JSON`; delete it in the file-level `beforeEach`.
8. Not verified against a real Browserless instance: that `Browser.getVersion` and the override work on its proxied page endpoint (checked only on raw headless Chrome 156), and what a page sees in `navigator.userAgent` and `Sec-CH-UA*` (manual check in section 7).

### W7: `agent-browser` spike

Medium:
1. The operator guide still has no note about the `agent-browser` gap (plan 4.5 step 3 names the plan, the `docs/tech/` tool notes and the operator guide). Add it with W8 or accept the tool note as sufficient.

Low:
2. The "prefer `browse_interactive`" advice has no link to where `browse_interactive` is described, and skills from skills.sh that call `Bash(agent-browser:*)` cannot switch tools.
3. Optional back-links to the new section from `docs/tech/architecture/browser-pool.md` (~L9, ~L49) and `docs/best-practices/docker.md` (~L69).
4. Unrelated doc errors found: `docs/features/2026/08/31/002-agent-browser-cli/000-notes.md` says the `agent-browser` daemon is Rust, but 0.14.0's daemon is Node/Playwright (`dist/daemon.js`); the entrypoint snippet in `browser-automation.md` omits the root-home config write the real script does.
5. Not evaluated: a per-connection Browserless launch argument, the `set headers` command, the Linux/Alpine binary. The Browserless image is `ghcr.io/browserless/chromium:latest` (unpinned), so its default UA can change.

### W8: Documentation and CHANGELOG

Medium:
1. `docs/tech/agents/tools/browser-automation.md` (end of `## Browser identity`): "the worker logs a warning" for a missing or invalid `BROWSER_PROFILE_JSON` is wrong. The tool code inside the agent container logs it (once per process when absent, once per distinct bad value). The worker only logs the stale warning and throws on an invalid file.
2. `docs/tech/configuration.md` (~L75): "`staleAfterDays` (default 90)" is not a schema default. `reviewedAt` and `staleAfterDays` are required; only the update script writes 90 when creating the file or when the key is missing. A hand-edited file without the key makes the worker fail at startup.
3. `docs/best-practices/configuration.md` (~L398): the container-payload paragraph still says the fields "must always be derived from resolved `appConfig` in `index.ts`", but `BROWSER_PROFILE_JSON` comes from the separately loaded `config/browser-profiles.yaml`.
4. `CHANGELOG.md`: the first bullet is about 780 characters and repeats operator detail from `docs/tech/configuration.md`. Cut it to the change, a pointer to the doc, and the startup requirement.
5. `CHANGELOG.md`: "Without a profile the tools send only their own `Accept`" is true only for `browse_url` and `read_document`. `make_http_request` sends only the agent's headers and `browse_interactive` keeps the Browserless default.
6. `CHANGELOG.md`: it says the worker "fails to start on an invalid file". A missing `config/browser-profiles.yaml` also stops the worker, for every runtime backend. Hetzner deploy scripts and CI were not checked for the file (W2 issue 9).

Low:
7. `docs/tech/agents/tools/file-tools.md` (~L132): the sentence says `make_http_request` sends "the agent's browser identity (User-Agent and related headers)". It sends only `User-Agent` and `Accept-Language`, only when the agent did not set them. Make it exact or drop it.
8. `browser-automation.md` (~L217): "The override ends with the CDP socket. A new session starts without it until `open` applies it again" is confusing. Say each new session applies it again on `open`.
9. CHANGELOG redirect note says "301, 302 or 303"; the code drops the agent's headers for any redirect other than 307/308.
10. The `## Browser identity` table cells in `browser-automation.md` are 600 to 700 characters; consider bullets per tool.
11. `docs/tech/configuration.md`: the `browser-profiles.yaml` section is long next to the `providers.yaml` one; "`clientHints` for Chromium browsers only" is a convention, not enforced by the schema (W1 issue 3); `--file <path>` is not listed.
12. Cosmetic: the new line in the `docs/best-practices/configuration.md` file tree breaks the arrow column. The `agent-browser` row of the component table in `docs/tech/architecture/browser-pool.md` has no link to the known gap.

### Final review of W1 to W8 (gaps vs the plan)

No critical findings. Gaps found are tracked as rework items R1 to R7 in section 13. Findings that are not part of the rework:

- Pre-existing, separate from this feature (W5 #1): `make_http_request` forwards `Authorization` on a cross-origin 307/308. Needs its own bug report and fix.
- Plan 4.5 step 3 asked for an operator-guide note about the `agent-browser` gap. No operator guide for it exists; the tool note, `docker.md` and `browser-pool.md` carry it. Accepted unless an operator guide is created.
- `docs/runbooks/useful-commands.md` does not list `update-browser-profiles` (handled in R6).
- Generated data: `edge-windows` has a `158.0.0.0` Chromium full version; Chrome Linux and Edge are one major behind Windows and macOS; Safari 27.2 has no feed to confirm it.
- Plan wording: `resolveFetchSite` compares `origin` (scheme, host, port), the plan says "host unchanged" (handled in R6).
- Nits left as they are: `read_document` hardcodes `fetchSite: 'none'`, `getBrowserProfile` returns the cached object by reference, mixed header-name casing, per-session mismatch-warning noise, older `open` tests do not clear `BROWSER_PROFILE_JSON`, `Sec-CH-UA*` and `Sec-Fetch-*` are sent for any scheme.

## 13. Rework items from the final review

Order matters: R2 before R3, so the golden tests use the final schema. Each item is implemented, reviewed and committed on its own.

| # | Item | Source | Status |
|---|---|---|---|
| R1 | `browser-profile.test.ts`: stop asserting generated values from `config/browser-profiles.yaml` (the literal `Sec-CH-UA` string and fixed profile ids). Build expectations from the profile's own `clientHints`, or use inline fixtures. Keep a committed-config test for invariants only. Also make the two "no OpenAIdom" assertions in `web-access.test.ts` meaningful (assert the exact fixture UA). | Final review High #2, W3 #1, W4 #3 | DONE |
| R2 | Schema: `superRefine` requiring `clientHints` for chrome and edge and forbidding it for firefox and safari; header-safe validation (printable ASCII, no control characters) on `userAgent`, `acceptLanguage`, `platform` and every client-hint string, so a bad value fails fast at worker start and `getBrowserProfile` falls back to D4. Replace the weak `TypeError` test in `http-client.test.ts` with schema tests. Also: `.strict()` on the operator-authored schemas (the forwarded payload strips unknown keys at every level so a newer worker cannot disable an older agent's identity), `weight` upper bound, whole-UTC-day stale check, future-dated `reviewedAt` warning. | Final review Medium #4, #5, Low #11, #15; W1 #3 to #8; W3 #4; W5 #4 | DONE |
| R3 | `selectBrowserProfile`: weighted rendezvous hashing (score from sha256 of `agentId:profileId`, `score = -weight / ln(u)`, highest score wins, equivalent to the lowest `-ln(u) / weight`), so editing profiles or weights moves only the agents whose winner changed. Golden tests pinning several agent ids to profile ids, a test that adding a profile moves only a small share of agents, and a test that weights are respected. Update the docs sentence that states the old limitation. Also name the hash constants and remove the unreachable throw (moved here from R2). | Final review Medium #3, W1 #1, #2, #8 | DONE |
| R4 | Wiring: make `browserProfiles` required in `AgentEnvConfig` (compile error if `index.ts` drops it); `AgentRuntimeLauncher` tests that `launch()` and `buildCandidateConfig()` output `BROWSER_PROFILE_JSON` equal to `toForwardedBrowserProfile(selectBrowserProfile(...))`; decode-and-compare assertion in the Docker manager parity test; one shared test fixture instead of three copies; startup info log with the number of profiles loaded; move the misplaced banner comment in `docker-agent-manager.test.ts`. | Final review Medium #6, #7; W2 #1 to #3 | DONE |
| R5 | `browse_interactive`: call `Browser.getVersion` with a short timeout (about 2000 ms) so the diagnostic cannot delay `open`; fake-timer test where a method never replies (`open` still succeeds, session kept); assert `Browser.getVersion` is sent when majors match and cover a reply with no `product`; full-sequence ordering assertion; comment on the spread in `browser.ts`; clear `BROWSER_PROFILE_JSON` in the file-level `beforeEach`. | Final review Medium #8; W6 #1 to #4, #7 | DONE |
| R6 | Documentation: fix every inaccuracy listed under W8 (who logs the missing-payload warning, `staleAfterDays` has no schema default, the container-payload sentence, the CHANGELOG bullets, `file-tools.md`, the CDP override sentence, 301/302/303 wording); add `update-browser-profiles` to `docs/runbooks/useful-commands.md`; correct plan 4.3 to say `resolveFetchSite` compares origin; record the D5 note about agent-supplied headers on redirect hops in D5; update the docs that described the old selection limitation after R3. | Final review Medium #9, Low #12 to #14, #17; W8 #1 to #12 | DONE |
| R7 | Manual verification against a real Browserless (section 7, last bullet; section 8 step 4): run a Browserless container and a local echo server, exercise `browse_interactive` (UA, `navigator.platform`, `Sec-CH-UA*`, `Browser.getVersion` on the proxied page endpoint), `browse_url`, `read_document` and `make_http_request` with one profile, and record the result in the plan. Runs after R1 to R6 so it tests the final code. | Final review High #1; W6 #8 | DONE |
| R8 | `browse_interactive`: send `acceptLanguage` to `Emulation.setUserAgentOverride` as a plain language list without q-weights (Chrome adds its own: `en-US,en;q=0.9` becomes `en-US,en;q=0.9;q=0.9` today). Derive the list from the profile's `acceptLanguage`; add a unit test; record that Chrome's own q-values apply (a Firefox-style `q=0.5` cannot be produced through this parameter). | R7 defect 1 | DONE |
| R9 | Documentation of confirmed limitations from the R7 run (see section 14) and of the R8 change (D6 and section 4.4 say the profile `acceptLanguage` is passed as is, `browser-automation.md` ~L224 says the override "carries the profile's `acceptLanguage`", the CHANGELOG has no line for it; they must say a plain language list is sent, Chrome adds its own q-weights, a Firefox-style `q=0.5` cannot be reproduced): `Sec-Fetch-Mode` overwritten by Node's fetch, Firefox and Safari profiles still expose `navigator.userAgentData` in `browse_interactive`, `browse_interactive` ignores `sendsFetchMetadata` and `sendsFetchUser`, undici's `Accept-Encoding`, `Browser.getVersion` works on the proxied page endpoint. Update plan sections 4.4, 5 and the Outstanding Issues for W6 #8 and W4. | R7 defects 2 to 4 | DONE |

### R1: Test decoupling

Low:
1. The `Sec-Fetch-User` rule for Safari (`sendsFetchUser: false`) is an operator-owned field in the committed YAML, but the invariants test no longer checks it. Optionally assert `sendsFetchUser` is false exactly for Safari profiles, if the team agrees.
2. The Gecko `sendsFetchUser: false` test in `browser-profile.test.ts` (~L224-232) largely repeats the Chromium variant.
3. `browser-profile.test.ts` (~L147): the expected `Sec-CH-UA-Mobile` uses a ternary instead of the literal `'?0'` (literals exist elsewhere in the file).
4. The committed-config invariants test is one `it` with a vague name; splitting it into three named tests would make failures clearer.
5. Cosmetic: many tests alias `const profile = CHROMIUM_PROFILE;`.

### R2: Schema hardening

Low:
1. `headerSafe()` chains `.regex` and `.refine`, so a value with a leading or trailing control character reports two messages. Optionally merge into one `superRefine`.
2. `daysSinceReview` returns `NaN` for an unvalidated `reviewedAt`, and both date helpers then return `false` silently. Only validated config reaches them today; add "expects a validated date" to their doc comments.
3. Missing tests: day arithmetic with a timezone-offset `Date` (for example `2026-12-03T23:30:00-05:00`); the `index.ts` wiring of the future-date warning (matches the repo pattern for `index.ts`).
4. `id` is intentionally outside header-safe validation (it reaches logs, not headers); add a comment saying so.
5. `docs/tech/configuration.md` does not yet list the new validation rules (clientHints required or forbidden by browser, header-safe strings, strict keys, weight cap, future-dated `reviewedAt`) and still describes the stale check in fractional days (R6).
6. Cosmetic: the import line in `apps/worker/src/index.ts` (~L12) is over 100 characters.
7. A YAML merge key or anchor in an operator-edited file is now rejected (`unrecognized_keys`) where it used to be dropped. Accepted.
8. Applied from the R2 review: the forwarded payload schema no longer rejects unknown keys inside `clientHints` and brand entries (only the operator-authored file is strict), with a test.

### R3: Rendezvous selection

Medium:
1. Docs still describe the old limitation: `docs/tech/configuration.md` (~L68, "Adding, removing, reordering or reweighting profiles can move many agents"), and plan section 4.1 describes the old cumulative-weight algorithm. Rewrite: only agents whose winner changes move, reordering moves none, renaming a profile `id` counts as remove plus add (R6).
2. The "maximum weight" test (`browser-profiles.test.ts` ~L513) only checks that two weight-1000 profiles split about 50/50, which any correct weighting does. It does not exercise `u` near 0 or 1. Add a stubbed-digest test (all-zero and all-0xFF digests via `vi.spyOn` on the default `crypto` import) asserting finite scores and a valid pick, and optionally `{a: 1000, c: 1}` with `c` rare. The same stub can cover the tie-break.

Low:
3. The golden tests pin the hash-input format but not the `u` mapping constants (changing the `+ 0.5` offset or the byte count leaves all 12 assignments identical). Add one pinned score for a known pair, or accept.
4. Duplicate profile ids make the result order dependent (the schema forbids duplicates). Non-positive or NaN weights are now silent (the schema forbids them). Noted in the function's doc comment.
5. The hash input `${agentId}:${profileId}` is not escaped; a `:` in either id could collide. Profile ids allow `:` (`z.string().min(1)`); real agent ids are UUIDs. Negligible.
6. Applied from the review: the plan's R3 formula text was wrong (`-ln(u) / weight` with highest wins gives probability proportional to 1/weight); corrected to `score = -weight / ln(u)`. The function's doc comment now says renaming a profile reassigns agents and that unique ids and positive weights are expected.

### R4: Wiring guard and launcher tests

Medium:
1. No command type-checks worker test files: root `pnpm lint` (`tsc --noEmit` on a root tsconfig with `files: []`) checks nothing, and `apps/worker/tsconfig.json` excludes `*.test.ts`. A scratch type-check of the worker tests reported hundreds of pre-existing errors in files this change does not touch. The "required field means a compile error" guarantee therefore holds for production code only (`index.ts`, checked by `tsc --build`). Follow-up: make lint cover tests (a test tsconfig, or `tsc -b`). The `AgentEnvConfig` literals and the `nomadTaskEnv` type in the touched test files were fixed and type-checked with a scratch config.

Low:
2. `buildBrowserProfileJson` and the `if (browserProfileJson)` guard in `buildAgentEnv` keep an `undefined` path that the type no longer allows on the launcher path. Still needed for the optional Docker manager config (legacy path).
3. `index.ts` log fields: `staleAfterDays` is irrelevant to the future-date warning; the two destructured module-level constants add noise.
4. The nomad launcher tests mostly check that `buildNomadJobSpec` copies `config.env` into the task env; they add little beyond the stub-launcher tests.

### R5: `browse_interactive` version-check timeout

Low:
1. A hung `Emulation.setUserAgentOverride` still costs up to 10 s (the default; `Page.enable`, `Runtime.enable` and `DOM.enable` already share it), and the version check then up to 2 s more. Optional: skip the version check when the override timed out. No test covers a hung override.
2. A timed-out `Browser.getVersion` is logged at `debug`, the same as "method not found", so a slow Browserless proxy skips the mismatch warning silently. Consider `info` for the timeout case.
3. The fake-timer test does not assert that no timer is left over (`expect(vi.getTimerCount()).toBe(0)`).
4. Existing gap, not touched: if `ws.send` throws synchronously inside `CdpClient.send`, the pending entry and timer stay until the timeout fires.
5. W6 items #1 to #4 and #7 are resolved by R5; #5, #6 and #8 remain open (docs, mismatch-warning dedupe, real Browserless in R7).

### R6: Documentation fixes

Low:
1. Hetzner deploy scripts and CI were not checked for shipping `config/browser-profiles.yaml` (only the root and worker Dockerfiles, which copy `/app/config`). The worker now stops at startup if the file is missing. Confirm before the next deploy.
2. `docs/tech/agents/tools/browser-automation.md`: the "Chromium-only client hints are enforced" bullet sits under `browse_interactive` but applies to all tools (enforced at worker start on the operator file); the `browse_url` table cell does not mention the `sendsFetchMetadata: false` condition; "the worker is not involved" is ambiguous (say "the worker process").
3. `docs/tech/agents/tools/file-tools.md` (~L133): "only when the agent did not set them" omits that after a non-307/308 redirect the profile values replace the agent's.
4. `docs/best-practices/configuration.md` file tree: the new line breaks the arrow column.
5. The CHANGELOG entry no longer names the refresh script or the stale warning (they are in `docs/tech/configuration.md` and the runbook).
6. Applied from the review: operator-owned and derived field list and the flag semantics restored in `docs/tech/configuration.md`; "restart the worker" added to the refresh text and the runbook (per-line comments added); "reassigns agents"; "weighted rendezvous hash" wording in the two docs that said "weighted hash".

### R9: Limitation docs

Low:
1. The CHANGELOG has no one-liner for the user-visible gap that `browse_url` and `read_document` send `Sec-Fetch-Mode: cors`; the known-gap bullet covers only `agent-browser`.
2. The `acceptLanguage` parenthetical in `docs/tech/configuration.md` makes the operator-owned field list harder to scan.
3. Plan Outstanding Issues W6 #5 ("unconfirmed"), W6 #8 ("only raw headless Chrome 156") and R8 #1 ("moved into R9") are superseded by section 14 and R9; left as history.
4. The wire `Accept-Language` after R8 and the `read_document` header echo were not re-verified (see section 14).

## 14. R7 result: manual verification against a real Browserless (2026-12-03)

Setup: `ghcr.io/browserless/chromium:latest` (digest `sha256:15bf73bd6bc10f6b5fd690ee350c4a7afd1109783f54a7c593e6a1c5c7beb28d`, Chrome 159.0.8154.6, launch args `--no-sandbox --disable-dev-shm-usage`), the committed code built into `apps/worker/dist`, four profiles (chrome-windows, edge-windows, firefox-windows, safari-macos) selected through `buildBrowserProfileJson`, plus a no-profile control. Harness deviations: the SSRF guard resolution was patched for `localhost` and `host.docker.internal` only; a TCP forwarder inside the container made the echo server a secure origin (Chrome sends `Sec-CH-UA*` and exposes `navigator.userAgentData` only on secure origins); `fetch` and `WebSocket` were wrapped to record what the tools sent. Public requests: `https://httpbin.org/headers` (header echo, 18 requests) and a small public PDF from w3.org (6 requests); no project data was sent.

Confirmed:
- The same User-Agent reaches the wire on `browse_url`, `make_http_request`, `read_document` and `browse_interactive` for all four profiles; `navigator.platform` matches the profile (Win32 / MacIntel).
- Chromium profiles: `Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform` and `navigator.userAgentData` (including high-entropy values) match the profile's `clientHints`. Firefox and Safari profiles send no `Sec-CH-UA*`.
- `Emulation.setUserAgentOverride` is accepted by Browserless (reply `{}`), sent after the three enables and before `Page.navigate`, once per session (a second `open` reuses it).
- `Browser.getVersion` works on the `/json/new` page-target websocket through the Browserless proxy (`product: Chrome/159.0.8154.6`); its `userAgent` field still shows the default HeadlessChrome string.
- The version-mismatch warning is logged when the majors differ (edge profile claims 158, browser runs 159) and not when they match.
- `make_http_request` adds only `User-Agent` and `Accept-Language`, and an agent-supplied `User-Agent` wins. `sendsFetchUser: false` (Safari) omits `Sec-Fetch-User` in `browse_url`. Without a profile the tools fall back as designed (one warning, the browser keeps its default identity).

Defects and limitations found:
1. `browse_interactive` sends a malformed `Accept-Language` for every profile: `en-US,en;q=0.9;q=0.9`, and `navigator.languages` is `["en-US","en;q=0.9"]`. Chrome treats the override value as a language list and adds q-weights itself (a raw CDP probe with `en-US,en` produced the header `en-US,en;q=0.9` and `navigator.languages` `["en-US","en"]`). Fixed in R8 (`toCdpLanguageList`); not re-run against Browserless.
2. `browse_url` and `read_document` send `Sec-Fetch-Mode: cors` instead of `navigate`: Node's built-in fetch (undici, Node v22.22.3 in the harness) overwrites that header, so `Sec-Fetch-Dest: document` and `Sec-Fetch-User: ?1` arrive next to `Sec-Fetch-Mode: cors`. Fixing it needs a different HTTP client for these two tools (the `undici` package's `request()` or `node:https`) and is an owner decision (D9 expected a complete set). Not done; see the summary to the owner.
3. Firefox and Safari profiles still expose `navigator.userAgentData` in `browse_interactive` on secure origins (empty brands and platform); a real Firefox or Safari does not define it. No `Sec-CH-UA*` headers are sent. Resolved by D12: the Firefox and Safari profiles were removed from the default file.
4. `browse_interactive` ignores `sendsFetchMetadata` and `sendsFetchUser`: Chrome adds its own `Sec-Fetch-User` and `Upgrade-Insecure-Requests`.
5. Notes: on a non-secure HTTP origin Chrome sends no `Sec-CH-UA*` and has no `navigator.userAgentData`, with or without a profile. `make_http_request` and `browse_url` send undici's `Accept-Encoding: br, gzip, deflate`, not a browser's.

Scope of this run: the worker-to-container leg (`config/browser-profiles.yaml` to `BROWSER_PROFILE_JSON` in the Docker and Nomad launch paths) was covered by unit tests only; the harness called `buildBrowserProfileJson` directly. Relaunching one dev agent (section 8, step 4) is still to be done before a wider rollout.

Not verified: Chrome versions other than 159, the `Browser.getVersion` timeout path, popups and new tabs, `browse_url` redirect hops, the Node version inside the agent image, the server-side header echo for `read_document`, `agent-browser`.

Side effect on the dev machine: the image pull moved the local `ghcr.io/browserless/chromium:latest` tag to the new digest; the previous image (`fff5f5bf6d04`) is untagged but still present (`docker tag fff5f5bf6d04 ghcr.io/browserless/chromium:latest` restores it).

### R8: `acceptLanguage` list form

Medium:
1. Docs describe the old behavior (plan D6 and 4.4, `docs/tech/agents/tools/browser-automation.md` ~L224) and the CHANGELOG has no line for the fix. Moved into R9.
2. When the derived language list is empty (a profile value such as `*`), `acceptLanguage` is omitted and the browser default language is used silently. The schema only requires a non-empty header-safe string. Log one warning in `browser.ts` (~L309) or validate the derived list.

Low:
3. Order follows header position and is not sorted by q (`en;q=0.5,de;q=0.9` becomes `en,de`); `q=0` entries are kept. Profiles are descending in practice.
4. Test gaps: `zh-CN,zh;q=0.9` and an extension tag such as `en-US-u-ca-gregory`; a case in `browser.test.ts` where the override is sent without `acceptLanguage`.
5. The Chrome q-weight behavior in the code comment rests on the R7 observation and was not re-verified after the fix; re-run the Browserless echo once to confirm the wire header is `en-US,en;q=0.9`.

### Final review after R1 to R9

No critical or high findings. Remaining items:

Medium:
1. Section 7 manual check and section 8 step 4 were run as a harness against a real Browserless, not on a relaunched dev agent (stated in section 14). Do it before a wider rollout.
2. R8 #2 stays open: a profile `acceptLanguage` that yields no languages (for example `*`) passes the schema and `browse_interactive` silently uses the browser default language.

Low:
3. Owner decision pending (section 14): `browse_url` and `read_document` send `Sec-Fetch-Mode: cors` (needs a different HTTP client). The Firefox and Safari `navigator.userAgentData` item is resolved by D12.
4. The popups and new tabs limitation is by design and was not tested.
5. `edge-windows` Chromium full version `158.0.0.0` and the Chrome 158 vs 159 spread in the generated file; re-run the update script to refresh.
6. `make_http_request` forwards `Authorization` on a cross-origin 307/308 (W5 #1): separate bug.
7. `pnpm lint` does not type-check test files (R4 #1). One worker test (`nomad-source-tar.test.ts`) failed once under load and passed alone; unrelated to this feature.

Update after the final review (D12): the second owner decision (Firefox and Safari profiles exposing `navigator.userAgentData` in `browse_interactive`) is resolved by removing the Firefox and Safari profiles from `config/browser-profiles.yaml` and from the script's defaults. Only the `Sec-Fetch-Mode: cors` item is still open.
