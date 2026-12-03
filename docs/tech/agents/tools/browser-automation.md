# Browser Automation

> See also: [Browser Pool — Current State](../../architecture/browser-pool.md) for the pool deployment, networking, and known limits.

Agents have two browser automation paths: the platform `browse_interactive` tool and the `agent-browser` CLI. Both connect to a shared Browserless pool over CDP — no Chrome runs inside agent containers.

## Architecture

```
Agent Container (<1 GB)                Browser Pool (Browserless)
+-----------------------+              +----------------------------+
| browse_interactive    |   CDP/WS     | ghcr.io/browserless/       |
|  (platform tool)      +------------->|   chromium                 |
|                       |              |  Chrome instance(s)        |
| agent-browser CLI     |   CDP/WS     |                            |
|  (via execute_shell)  +------------->| 2 GB, 2+ concurrent        |
|                       |              |   sessions                 |
| No Chrome installed   |              |                            |
+-----------------------+              +----------------------------+
```

The browser pool runs as a Nomad service job (production) or a Docker Compose service (local dev) using the `ghcr.io/browserless/chromium` image. Agents discover it via the `browserPool.url` operator config.

## `browse_interactive` Tool

A platform-native tool that provides structured browser automation via CDP. Gated behind the `system/browser` skill.

### Actions

| Action | Required params | Returns |
|---|---|---|
| `open` | `url` | Navigates to URL, acquires CDP session |
| `snapshot` | — | Accessibility tree (AX nodes), each element labelled with a ref such as `@e3`; or fallback body text |
| `click` | `selector` or `ref` | Clicks element by CSS selector or snapshot ref |
| `fill` | `selector` or `ref`, `value` | Fills form field by CSS selector or snapshot ref |
| `select` | `selector` or `ref`, `option` | Chooses a native select option or a combobox option by label or value; reads back the selection |
| `check` | `selector` or `ref` | Ticks a checkbox; no click if already checked |
| `uncheck` | `selector` or `ref` | Unticks a checkbox; no click if already unchecked |
| `press` | `key` | Sends a key (e.g. `Enter`, `Tab`, `ArrowDown`, or one character) to the focused element |
| `type` | `text`, optional `selector` or `ref` | Inserts text at the caret without key events; for fields that ignore `fill`. Reads back the value and reports a mismatch (e.g. masked inputs). |
| `upload` | `selector` or `ref`, `file` | Attaches a workspace file to a file input (max 10 MiB; path relative to workspace root) |
| `screenshot` | — | Page screenshot as base64 PNG |
| `get_text` | `selector` or `ref` | Element text content (truncated to 50 KB) |
| `close` | — | Releases browser session, records billing |

### Refs

`snapshot` labels each accessibility node that maps to a DOM node with a ref (`@e1`, `@e2`, …). Pass a ref as `ref` instead of `selector` to the element actions in the table above. The ref is resolved to a CSS path on the current page, so the same checks apply as for a selector.

- Refs come from the latest snapshot only. A new snapshot replaces them, and a failed snapshot clears them.
- An unknown ref, or one whose node has left the page, returns an error that asks for a new snapshot.
- Refs cannot be combined with `selector`, and `press`, `open`, `screenshot` and `close` do not accept them.
- Refs resolve only in the main document. Elements inside iframes or shadow DOM are not reachable by ref.

### Parameters

```typescript
{
  action: 'open' | 'snapshot' | 'click' | 'fill' | 'select' | 'check' | 'uncheck' | 'press' | 'type' | 'upload' | 'screenshot' | 'get_text' | 'close';
  url?: string;       // required for 'open'
  selector?: string;  // CSS selector for 'click', 'fill', 'select', 'check', 'uncheck', 'upload', 'get_text'; optional for 'type'
  ref?: string;       // snapshot ref such as '@e3', an alternative to 'selector'
  value?: string;     // required for 'fill'
  option?: string;    // required for 'select'
  key?: string;       // required for 'press'
  text?: string;      // required for 'type'
  file?: string;      // required for 'upload'; workspace-relative path
  waitFor?: string;   // optional CSS selector to wait for after navigation/click
}
```

### Session Lifecycle

- `open` acquires a CDP endpoint from the `BrowserPoolPort` and creates a WebSocket connection.
- Subsequent actions reuse the same CDP session within a tick (multiple tool calls).
- `close` releases the session and records billing.
- On agent session teardown, `cleanupBrowserSessions()` releases any leaked sessions and records billing for each.

### SSRF Protection

`open` validates URLs before navigation:
- Only `http:` and `https:` protocols allowed.
- Hostnames that resolve to private or reserved IPs are blocked via `isHostPrivate()`.

### Capability Grant

```typescript
{
  capability: 'browse_interactive',
  tier: 'direct',
  enabled: true,
  limits: { maxPerMinute: 30, maxConcurrent: 1, timeoutMs: 60_000, maxResponseBytes: 1_048_576 },
}
```

## `agent-browser` CLI

The [agent-browser](https://github.com/vercel-labs/agent-browser) Rust CLI is installed globally in agent containers (`npm install -g agent-browser@0.14.0`). Agents use it via `execute_shell` for compatibility with external skills from the skills.sh ecosystem (which reference `Bash(agent-browser:*)`).

### Installation

The CLI is installed in `docker/Dockerfile.agent`:

```dockerfile
RUN apk add --no-cache gcompat && npm install -g agent-browser@0.14.0
```

`gcompat` provides glibc shim support — the pre-built Rust binary links against glibc but the base image is Alpine (musl).

### Connection

The CLI connects to Browserless via CDP, configured through a config file written by `agent-entrypoint.sh`:

```sh
# agent-entrypoint.sh
if [ -n "${AGENT_BROWSER_CDP_URL:-}" ]; then
  mkdir -p /home/agent/.agent-browser
  printf '{"cdp":"%s"}\n' "$AGENT_BROWSER_CDP_URL" > /home/agent/.agent-browser/config.json
  export AGENT_BROWSER_CONFIG="/home/agent/.agent-browser/config.json"
fi
```

The worker sets `AGENT_BROWSER_CDP_URL=ws://<browserless-host>:3000` when `browserPool.enabled` is true.

**Note:** The CLI does **not** use the `-p browserless` provider flag — that feature is not available in v0.14.0. It connects directly via CDP WebSocket using the `--cdp` flag or the config file.

### Usage via `execute_shell`

Agents with `standard` or `full` permission level (which grants `execute_shell`) can run:

```
execute_shell({ command: 'agent-browser open https://example.com' })
execute_shell({ command: 'agent-browser snapshot -i' })
execute_shell({ command: 'agent-browser click @e2' })
execute_shell({ command: 'agent-browser close' })
```

The CLI supports sessions (`--session <name>`), accessibility snapshots, element refs (`@eN`), screenshots, and all standard agent-browser commands. Run `agent-browser --help` for the full command list.

### Sandbox Interaction

`execute_shell` wraps all commands in `sandbox-exec.sh`, which blocks RFC 1918 addresses. Browserless runs on the Docker network at a private IP. The `SANDBOX_ALLOWED_HOSTS` mechanism (see [Tool Access and Sandboxing](../tool-access-and-sandboxing.md#sandbox_allowed_hosts)) inserts a targeted iptables ACCEPT rule for the Browserless host before the RFC 1918 reject rules.

If `browserPool.enabled` is false, `SANDBOX_ALLOWED_HOSTS` is not set and the sandbox blocks all internal addresses — `agent-browser` cannot reach Browserless.

### Known gap: no browser identity profile

The other agent web tools present the agent's browser identity profile (`BROWSER_PROFILE_JSON`; see `docs/features/2026/12/03/001-browser-identity-profiles/001-plan.md`). The `agent-browser` CLI does **not**. It shows the Browserless default identity: the User-Agent of the Chrome that the pool launches. Neither the pool config in this repo nor the CLI changes it (`DEFAULT_LAUNCH_ARGS` in `infra/nomad/browser-pool.nomad.hcl` and `docker-compose.dev.yaml` is only `--no-sandbox --disable-dev-shm-usage`), so it is probably `HeadlessChrome/<version>` (not verified against the deployed pool).

Why it cannot be set today: in `agent-browser@0.14.0`, `--user-agent`, `AGENT_BROWSER_USER_AGENT` and the `userAgent` key in `config.json` are only passed to Playwright when the CLI launches its own browser. When it attaches with `--cdp` or the `cdp` config key (our setup), `connectViaCDP` reuses the browser's existing context and ignores them. A test (local headless Chrome 156 on darwin-arm64, not Browserless or the agent image) showed that all three leave both `navigator.userAgent` and the request `User-Agent` unchanged, and that the same option does work when the CLI launches its own browser; the `connectViaCDP` source agrees. The CLI has no dedicated option for `navigator.platform` or client hints either. The `set headers` command was not tested as a workaround, and it would change only request headers, not `navigator.*` or `Sec-CH-UA*`. `scripts/agent-entrypoint.sh` therefore writes only the `cdp` key, and `BROWSER_PROFILE_JSON` is not read by it.

Where a skill allows it, agents should prefer `browse_interactive`, which applies the profile (not to popups or new tabs: the CDP override covers one page target). Skills that call `Bash(agent-browser:*)` cannot switch tools. Revisit when upgrading `agent-browser` (check whether `connectViaCDP` applies `userAgent`). Passing a launch argument to Browserless per connection was not evaluated.

## `make_http_request` Tool

A structured HTTP client for calling external APIs. Gated behind the `system/web-access` skill.

### Parameters

```typescript
{
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  url: string;                  // must be http: or https:
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;           // 1000-30000, default 15000
}
```

### Returns

```typescript
{
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}
```

### Security

- **URL denylist**: operator-configurable patterns (`httpClient.denyList`) block matching hostnames. Defaults block RFC 1918 ranges, link-local, and localhost.
- **SSRF protection**: DNS resolution check via `isHostPrivate()` blocks hostnames that resolve to private or reserved IPs.
- **Redirect re-validation**: each redirect hop re-validates the target against the denylist and SSRF check.
- **Response truncation**: body is truncated to `httpClient.maxResponseBytes` (default 50 KB from config, overridable via capability grant).

### Capability Grant

```typescript
{
  capability: 'make_http_request',
  tier: 'direct',
  enabled: true,
  limits: { maxPerMinute: 30, maxConcurrent: 3, timeoutMs: 15_000, maxResponseBytes: 262_144 },
}
```

## Browser identity

Each agent has one browser identity profile: a User-Agent, `Accept-Language`, platform and, for Chromium browsers, client hints. The worker picks it by a weighted rendezvous hash of `agentId` from [`config/browser-profiles.yaml`](../../configuration.md#configbrowser-profilesyaml) and forwards it to the container as `BROWSER_PROFILE_JSON`. The profile is not exposed to the agent as a tool option. Plan: `docs/features/2026/12/03/001-browser-identity-profiles/001-plan.md`.

| Tool | What it sends |
|---|---|
| `browse_url` | Profile `User-Agent`, `Accept-Language`, client hints (Chromium profiles) and `Sec-Fetch-*`, plus its own `Accept`. |
| `read_document` | The same, with `Accept: application/pdf,*/*;q=0.8`. One request, redirects rejected. |
| `make_http_request` | Profile `User-Agent` and `Accept-Language`, each only when the agent did not set it. |
| `browse_interactive` | A CDP `Emulation.setUserAgentOverride` call once per new session. |
| `search_web` | No change. The call goes to the search API, not to a target site. |
| `agent-browser` CLI | Not covered. See [Known gap](#known-gap-no-browser-identity-profile). |

`browse_url` and `read_document`:
- Chromium profiles add `Sec-CH-UA`, `Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform`.
- Unless the profile sets `sendsFetchMetadata: false`, they also send `Upgrade-Insecure-Requests`, `Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate` (it reaches the server as `cors`, see the limits below) and `Sec-Fetch-Site`. `Sec-Fetch-User` is added too unless the profile sets `sendsFetchUser: false`.
- `Sec-Fetch-Site` is `none` on the first request, then `same-origin` on a redirect hop to the same origin (scheme, host, port) and `cross-site` on a hop to another origin. Once a hop is cross-site, every later hop of that navigation stays `cross-site`. A move between subdomains of one site counts as cross-site.

`make_http_request`:
- It never adds `Accept`, `Sec-CH-UA*`, `Sec-Fetch-*` or `Upgrade-Insecure-Requests`, because an API call is not a page load. The "did the agent set it" check ignores header-name case.
- The profile values are applied again on every redirect hop.
- On any redirect other than 307 or 308 the agent's own headers are dropped (they may carry credentials), so an agent-supplied `User-Agent` or `Accept-Language` is replaced by the profile value from the first redirect hop on. On 307 and 308 the agent's headers are kept for a same-origin redirect; a redirect to another origin (scheme, host or port) keeps only `Content-Type`, with the method and body, so credentials do not follow.

`browse_interactive`:
- The override runs after the page, runtime and DOM domains are enabled and before the first navigation. It carries the profile's `userAgent`, `platform`, the profile's languages and, for Chromium profiles, `userAgentMetadata`, so the request header, `navigator.userAgent`, `navigator.platform` and the `Sec-CH-UA*` hints agree. The languages go as a plain list without q-weights (profile `en-US,en;q=0.9` becomes `en-US,en`). Chrome adds its own q-weights (`en-US,en;q=0.9`), so a Firefox-style `q=0.5` cannot be reproduced here. This is expected from the pre-fix observation (`en-US,en;q=0.9;q=0.9` on the wire) and a raw probe (`en-US,en` gave `en-US,en;q=0.9`), but the wire value was not re-verified after the fix. The call uses the default 10 s CDP timeout. A failed call is logged and the session continues with the browser default.
- For a Chromium profile the tool then calls `Browser.getVersion` and logs a warning when the browser's Chrome major version differs from the profile's. This diagnostic has a 2 s timeout and never delays `open` beyond that. It only logs.
- Chromium-only client hints are enforced by the profile schema: `clientHints` is required for Chrome and Edge profiles and rejected for Firefox and Safari profiles, so a Firefox or Safari profile sends no `Sec-CH-UA*`.

Limits of `browse_interactive`:
- The override applies to the one page target the session opened. Popups and new tabs opened by a page are not covered.
- The committed file has Chromium profiles only, because of this: a Firefox or Safari profile sends no `Sec-CH-UA*`, but the browser is Chrome, so on secure origins `navigator.userAgentData` is still defined (empty brands and platform), which a real Firefox or Safari does not do. Do not add such profiles for agents that use `browse_interactive`.
- `sendsFetchMetadata` and `sendsFetchUser` are ignored. For the profiles tried, Chrome adds its own `Sec-Fetch-User` and `Upgrade-Insecure-Requests`.
- On a non-secure HTTP origin Chrome sends no `Sec-CH-UA*` and has no `navigator.userAgentData`, with or without a profile.
- The override lives on the CDP socket and is applied once per session. Each new session applies it again on `open`.

Verified on 2026-12-03 against `ghcr.io/browserless/chromium:latest` (digest `sha256:15bf73bd6bc10f6b5fd690ee350c4a7afd1109783f54a7c593e6a1c5c7beb28d`, Chrome 159.0.8154.6):
- Four profiles were tried (Chrome/Windows, Edge/Windows, Firefox/Windows, Safari/macOS), plus a no-profile control.
- Browserless accepts the override. A page sees the profile in `navigator.userAgent`, `navigator.platform` and the request `User-Agent`.
- For the Chromium profiles, `Sec-CH-UA*` and `navigator.userAgentData` matched the profile's `clientHints`. The Firefox and Safari profiles sent no `Sec-CH-UA*`.
- `Browser.getVersion` works on the page-target websocket through the Browserless proxy. Its `userAgent` field still shows the default HeadlessChrome string, while `navigator.userAgent` and the request header carry the profile.
- Harness deviations: the SSRF guard resolution was patched for `localhost` and `host.docker.internal`; a TCP forwarder inside the container made the echo server a secure origin; `fetch` and `WebSocket` were wrapped to record what the tools sent. The tool code was unmodified.
- Not verified: other Chrome versions, the `Browser.getVersion` timeout path, popups and new tabs, `browse_url` redirect hops, the Node version in the agent image, the `read_document` header echo, `agent-browser`, and the wire `Accept-Language` after the R8 fix.

Limits of `browse_url` and `read_document`:
- Node's built-in fetch overwrites `Sec-Fetch-Mode` with `cors`. This was observed for `browse_url` (Node v22.22.3 in the harness; the agent image uses `node:22-alpine`, version not verified). The server sees `Sec-Fetch-Mode: cors` next to `Sec-Fetch-Dest: document` and `Sec-Fetch-User: ?1`. `read_document` uses the same code path, but the server-side header was not echoed for it. Fixing it needs a different HTTP client for these two tools.
- Undici's `Accept-Encoding` (`br, gzip, deflate` seen on https), not a browser's, was observed on `browse_url` and `make_http_request`. `read_document` uses the same fetch path, but its header echo was not verified.

Without a profile (`BROWSER_PROFILE_JSON` missing or invalid) the tools send no identity. The tool code inside the agent container logs a warning for this: once per process when the variable is absent, and once per distinct invalid value. The worker is not involved: it only warns at startup about a stale or future-dated `config/browser-profiles.yaml`, and it refuses to start on an invalid or missing file.
- `browse_url` and `read_document` send only their own `Accept`, so the runtime's default `User-Agent` applies (Node's `fetch` default).
- `make_http_request` sends only the headers the agent set, with the same Node default.
- `browse_interactive` keeps the Browserless default.

No tool falls back to an OpenAIdom string. The old `OpenAIdom-Agent/1.0` User-Agent was removed.

## Browser Session Cost Metering

Browser sessions are metered per-agent via the `UsageBillingService`. When a session is closed (either by the agent calling `close` or by the platform during cleanup), `recordBrowserSession({ durationMs, browserSessionId })` is called.

The billing event is fire-and-forget — it does not block the tool response. The rate card entry is `browser.session_ms` in `config/default.yaml`.

`make_http_request` is not separately metered — the per-call cost is negligible. It is tracked via capability engine `recordStart`/`recordEnd` for observability.

## Operator Config

### `browserPool`

```yaml
browserPool:
  enabled: true                       # feature flag — off by default
  url: "http://browser-pool:3000"     # Browserless URL (required when enabled)
  apiKey: ""                          # Browserless API token (optional for self-hosted)
  maxSessionDurationMs: 60000         # per-session hard limit
  defaultViewport:
    width: 1280
    height: 720
```

When `browserPool.enabled` is true, the worker:
1. Wires `BrowserPoolPort` into the `browse_interactive` tool context.
2. Sets `BROWSER_POOL_URL`, `AGENT_BROWSER_CDP_URL`, and `SANDBOX_ALLOWED_HOSTS` in agent container env.

### `httpClient`

```yaml
httpClient:
  enabled: true                       # on by default
  maxResponseBytes: 10485760          # 10 MiB response body cap; a body longer than one page is saved under web-cache/
  denyList:                           # blocked URL patterns
    - "10.*"
    - "172.16.*"
    - "192.168.*"
    - "169.254.*"
    - "localhost"
    - "127.0.0.1"
```

Both configs are validated at startup via Zod schemas. Missing required fields when enabled cause a fail-fast startup error.
