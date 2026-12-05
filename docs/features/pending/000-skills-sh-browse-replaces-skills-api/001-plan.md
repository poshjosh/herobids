# Plan: Browse and stats from skills.sh, retire the self-hosted skills-api

Status: draft for owner review (2026-12-05). Nothing in this plan has been executed. Only repo files were read, and the public skills.sh endpoint was queried with GET.

Parent: `docs/features/2026/08/30/001-unified-skill-catalog/` (introduced the self-hosted `@mastra/skills-api`).
Related: `docs/bug-reports/2026/11/01/001-agent-inbound-user-messages-not-read-by-runtime.md` (where the validation failures were first noted).

## 1. Goal

Remove the self-hosted `skills-api` container. Serve external-skill browse and stats from skills.sh directly, with a cache that keeps working when skills.sh fails.

## 2. Why

The `skills-api` refresh has failed on every run since 2026-10-28 ("Skill count dropped by 71.1% (34311 → 9911)").

- Upstream (`mastra-ai/skills-api`, `src/scheduler/refresh.ts`) refuses to save a scrape that is more than 50% smaller than the data on disk. The 50% is hardcoded.
- The data on disk is the January snapshot (34311 skills, `scrapedAt 2026-01-30`) cloned into the `skills-api-data` volume. Compose only clones when `repo/` is missing, so the baseline never changes.
- skills.sh now reports `total: 9907`. A failed validation never overwrites the baseline, so it cannot recover.
- Result: browse and stats serve a frozen January snapshot.

Verified on the local volume `herobids_skills-api-data` and against the live endpoint. Not verified: staging and production (they override `skills-api`, see §3, and were not accessed).

## 3. Findings (read-only)

### The live endpoint (queried 2026-12-05)
`GET https://skills.sh/api/skills/all-time/<page>`, page index starts at 0.

- Fixed 200 skills per page. Page 49 returned 107, page 50 returned an empty list with HTTP 200. `total` is 9907, so there are 50 pages.
- Sorted by `installs`, descending (page 0 starts at 4.6M installs, page 1 at 458k, page 49 ends at 7).
- Fields per skill: `source` ("owner/repo"), `skillId`, `name`, `installs`, `weeklyInstalls`, and sometimes `isOfficial`. No description, no owner/repo fields.
- Response carries `total`, `hasMore`, `page`.
- It is the same endpoint upstream skills-api scrapes. It is undocumented, so it can change without notice (that is risk R1).

### Current code
- `packages/domain/src/external-skill-provider-http.ts` (`ExternalSkillProviderHttp`) is the whole implementation. It is used by:
  - `apps/api/src/index.ts` (L416-426): browse, stats, search.
  - `apps/worker/src/agent.ts` (L2150-2173) inside agent containers: **search only** (`tools/skills.ts` L948). Config arrives as `EXTERNAL_SKILLS_CONFIG_JSON`.
- Search already uses skills.sh `/api/search`. It **falls back to skills-api** when skills.sh fails (`fetchMastraSearch`). That fallback goes away with this change.
- Browse calls `GET {baseUrl}/api/skills?sortBy=installs&sortOrder=desc&page&pageSize`. Stats calls `{baseUrl}/api/skills/stats`.
- The only stats field consumers read is `totalSkills` (`apps/api/src/routes/skills.ts` L840). `totalSources` and `totalOwners` are read nowhere else (grep).
- The route calls `browse({page, pageSize})` with `pageSize ≤ 100` (route schema max) and, in the merged local+external listing, with a computed `extPage`/`extPageSize = remaining` (L810-814).
- skills-api returned `displayName` ("Find Skills", from `name` split on `-`). skills.sh only has `name` ("find-skills"). Without mapping, the UI label changes.
- The ref format `owner/repo/skillId` is unchanged: skills.sh `source` is "owner/repo".
- The provider lives in `packages/domain` (zero dependencies). It cannot import Redis. The API already has a shared ioredis client (`redisClient`, `apps/api/src/index.ts` L186).
- Config: `externalSkills` in `packages/domain/src/config/schema.ts` L2149-2157, `config/default.yaml` L1074-1087. The zod object is not `.strict()`, so a leftover `apiBaseUrl` in an old config is ignored rather than rejected.
- Infra touching `skills-api`:
  - `docker-compose.yaml`: service (L197-), volume `skills-api-data`, `depends_on` in api (L121-124) and worker (L184-187).
  - `docker-compose.staging.yaml`, `docker-compose.prod.yaml`: overrides. Production sets `S3_BUCKET: herobids-skills-data`, `S3_REGION: eu-central-1`, so production persists its scrape in S3.
  - `scripts/shell/run/with-boundary.sh` (L176, L250), `scripts/shell/tests/external-skills-smoke-test.sh` (prerequisites).

## 4. Design

### 4.1 Provider (`packages/domain`)
- **Browse.** Map `(page, pageSize)` to a global offset, `offset = (page-1) * pageSize`. Fetch the upstream pages that cover `[offset, offset+pageSize)`, which is `floor(offset/200)` to `floor((offset+pageSize-1)/200)`. At most 2 pages for `pageSize ≤ 100`. Concatenate and slice. `totalCount` is the upstream `total`. A page past the end returns empty `results` with the real `totalCount`.
- **Stats.** `{ totalSkills: total }` from upstream page 0.
  - Remove `totalSources` and `totalOwners` from `ExternalSkillStats` (unused, and skills.sh does not provide them). Update `packages/domain/src/__tests__/skill-catalog-types.test.ts`.
- **Mapping.** Cache the mapped `ExternalSkillSummary`, not the raw response. Raw items carry a `weeklyInstalls` array that nothing uses. `name` becomes the formatted display name (split on `-`, capitalise), as skills-api did. `description` stays `''` as today.
- **Validation.** One zod schema for the page (`skills[]` with `source`, `skillId`, `name`, `installs`; `total`; `hasMore`; `page`), `.passthrough()` on the item so new upstream fields do not break us. An invalid response is a failure (it triggers the stale fallback), never an empty "success".
- **Search.** Keep skills.sh `/api/search` and its per-query stale cache. Remove the skills-api fallback. When skills.sh fails and nothing is cached, return the empty page with a warning (the same contract as today's final fallback).
- **Cache.**
  - New port `ExternalSkillCache` in `packages/domain/src/ports/`: `get(key) → {value, fetchedAt} | null` and `set(key, value, maxAgeMs)`. JSON values.
  - A default in-memory implementation lives in the provider module. Agent containers, tests and local runs without Redis use it.
  - The provider takes the cache as an optional constructor argument.
  - Entry is fresh while `now - fetchedAt < browseCacheTtlMs`. On expiry it refetches. **If the refetch fails and an entry exists (up to `catalogStaleMaxAgeMs` old), serve it and log a warning.** With no entry at all, return an empty page / `null` stats, as today.
  - Concurrent requests for the same key share one in-flight fetch (stops a cold-start stampede).
  - Cache errors (Redis down) are logged and treated as a miss. They never fail a request.
  - Keys: `external-skills:catalog:page:<n>` (one per upstream page). Stats read `total` from page 0, so there is no separate stats key. The whole catalog is about 50 pages of small mapped objects, so storing every page is cheap.

### 4.2 Redis adapter (`apps/api`)
- `RedisExternalSkillCache` implements the port on the existing `redisClient`. Value is JSON with `fetchedAt`; Redis TTL is `catalogStaleMaxAgeMs` so stale entries are eventually evicted.
- Wired in `apps/api/src/index.ts` where the provider is built. Agent containers keep the in-memory cache (they only search).
- Follow the existing Redis key convention in `apps/api` (check for a keys helper before inventing the prefix).

### 4.3 Config
Operator config (`externalSkills`), per `docs/best-practices/configuration.md`:

| Field | Change |
|---|---|
| `apiBaseUrl` | Remove. |
| `searchApiBaseUrl` | Keep (`https://skills.sh`). Now also the catalog base URL. Update the comment, do not rename (avoids a config break for no gain). |
| `browseCacheTtlMs` | New. Default 900000 (15 min). Range 10000 to 86400000. Replaces the hardcoded 5 min stats TTL. |
| `catalogStaleMaxAgeMs` | New. Default 604800000 (7 days). How old an entry may be when served as a fallback. |
| `browseTimeoutMs`, `statsTimeoutMs` | Keep. They now apply to the skills.sh page fetch. |

- Update `config/default.yaml`, the schema, `external-skills-config.test.ts`, and the `externalSkills` mention in `docs/tech/configuration.md`.
- The YAML comments advertise `EXTERNAL_SKILLS_*` env overrides. I did not find where they are wired (grep found no mapping in `apps` or `packages`). The implementer must check, and only list an override that exists. If a real env override is added or changed, update the `.example` twin in the same change (AGENTS.md).
- The search cache TTL (60 s) is an existing internal constant. Out of scope.

### 4.4 Infra and docs
- `docker-compose.yaml`: remove the `skills-api` service, the `skills-api-data` volume, and both `depends_on` entries.
- `docker-compose.staging.yaml`, `docker-compose.prod.yaml`: remove the `skills-api` overrides.
- `scripts/shell/run/with-boundary.sh`: drop `skills-api` from the stop and up commands.
- `scripts/shell/tests/external-skills-smoke-test.sh`: drop the skills-api prerequisite, keep the browse and search checks.
- Docs: add a note to `docs/features/2026/08/30/001-unified-skill-catalog/002-changelog.md` (superseded), and correct the "34,000+" figures in that feature's plan. File a bug report in `docs/bug-reports/2026/12/05/` for the stale-baseline failure and link it here.

## 5. Phases

Each phase is verified before the next. Nothing is deployed by this plan.

1. **Cache port and provider.** Port plus in-memory cache. Browse, stats and search changes in `ExternalSkillProviderHttp`. Tests (§6). Gate: `pnpm --filter @herobids/domain` tests and build pass.
2. **Config.** Schema, `default.yaml`, config tests, `docs/tech/configuration.md`. Update the worker's agent-side fallback defaults in `apps/worker/src/agent.ts` (L2163-2169), which still default `baseUrl` to `http://skills-api:3456`. Gate: config tests pass.
3. **Redis adapter and wiring** in `apps/api`. Unit test with a fake Redis. Gate: `apps/api` tests pass.
4. **Local end-to-end** (no deploy). Start the API against real skills.sh, then check §6 manual cases. Gate: owner-visible results match.
5. **Infra and docs removal** (§4.4), including the smoke test. Gate: `docker compose config` for base, staging and prod still validates (staging only matters until plan `2026/12/05/001` removes it).
6. **Final checks.** `pnpm lint`, `pnpm build`, `pnpm test`, then `scripts/shell/tests/run-all-tests.sh --e2e` if the owner wants the full run.

### Rollout (owner-run, outside this plan's execution)
- The API and worker no longer depend on `skills-api` after phase 3, so one release is enough. Deploy, check the marketplace browse page on production, then confirm the container is gone. If the deploy does not remove orphaned containers, stopping the old `skills-api` container on the host is a server change that needs owner approval.
- Running agent containers keep the old image until they are updated. For them the only change is that the skills.sh failure fallback now points at a host that no longer exists, so search degrades to an empty page instead of the old 34k fallback. Normal search is unaffected.
- The S3 bucket `herobids-skills-data` (production) is orphaned after this. Deleting it is a shared-infrastructure change. Not part of this plan, owner decides (Q2).

## 6. Tests (behavior-named, in the existing `external-skill-provider-http.test.ts` unless noted)

- Browse returns the requested slice and the upstream `total` as `totalCount`.
- Browse spanning an upstream page boundary (for example page 7 with pageSize 30, offset 180 to 209) fetches two upstream pages and returns a contiguous slice.
- Browse past the last page returns no results and the real total.
- Browse formats `find-skills` as "Find Skills" and builds `owner/repo/skillId` refs.
- A cached fresh page is served without a fetch. An expired page is refetched.
- When a refetch fails (timeout, non-2xx, invalid body), the stale entry is served and a warning is logged. With no entry, an empty page is returned.
- An entry older than `catalogStaleMaxAgeMs` is not served on failure.
- Concurrent browse calls for the same page make one upstream request.
- Stats return `totalSkills` from page 0 and fall back to the last good value on failure.
- Search no longer calls the old base URL when skills.sh fails (assert no request to it), and returns an empty page.
- A throwing cache (get or set) does not fail the request.
- Config tests: defaults, bounds of the two new fields, a leftover `apiBaseUrl` is ignored.
- `apps/api`: the Redis adapter round-trips a value with its `fetchedAt`, applies the Redis TTL, and treats malformed JSON as a miss.

Manual checks (phase 4), run against the live endpoint with the API running locally:
- `GET /skills?sourceKind=external&page=1&pageSize=20` returns 20 items, first is `find-skills`, `totalCount` about 9.9k.
- The same with `page=7&pageSize=30` (offset 180 to 209, crosses the upstream page boundary), `page=11&pageSize=20` (starts on upstream page 1), and the last page.
- Block outbound access to skills.sh (for example an invalid `searchApiBaseUrl`) after a warm cache. The same requests still succeed from cache. With a cold cache they return an empty list and the marketplace UI still renders local skills.
- Restart the API with Redis up and skills.sh blocked. Browse is still served from Redis.

## 7. Risks and open points

| # | Risk or question | Handling |
|---|---|---|
| R1 | The skills.sh endpoint is undocumented and could change shape, move behind auth, or rate-limit us. This is the same dependency upstream had, now direct. | Zod validation, stale-while-error with a 7 day ceiling, short timeouts, and the smoke test catches a shape change. Request volume is small (about 2 upstream calls per cold browse request, cached 15 min). Rate limits are unknown. |
| R2 | Visible change: the browse catalog goes from a stale 34k to the real ~9.9k. Search (600k+ claim in the docs, not re-checked) is unaffected. | State it in the changelog. The 34k was the stale snapshot, not the real catalog. |
| R3 | Display names are derived from `name`, so they can differ slightly from skills-api for unusual names. | Same formatting rule skills-api used. Covered by a test. |
| R4 | Redis outage. | Treated as a cache miss, falls back to the in-memory copy and then to a live fetch. |
| R5 | Production's skills-api data lives in S3, which this plan does not inspect or delete. | Q2. |

Questions for the owner:
- Q1. TTL defaults: 15 minutes fresh and 7 days stale ceiling. OK, or different?
- Q2. After rollout, should the `herobids-skills-data` S3 bucket be deleted, or kept for now?

## 8. Effort

About half a day: provider and cache about 2 hours, Redis adapter and config about 1 hour, infra and docs removal about 1 hour, tests and local verification the rest.
