#!/usr/bin/env bash
# run-all-tests.sh — Run the full OpenAIdom test suite.
#
# Test tiers (in order):
#   1. Unit tests          — pure logic, no external services required
#   4. Integration tests   — DB + auth flows; requires postgres & redis
#   5. Functional tests    — full API + worker in-process; requires postgres & redis
#   6. API smoke tests     — shell-based API tests (runtime-policy); requires API server
#   7. E2E tests           — Playwright browser journeys; requires the full Docker stack
#                            (opt-in: pass --e2e to include)
#
# Venue integration tests (Hyperliquid, Bybit, 1inch) are excluded — they
# require real API keys and hit live endpoints.
#
# Usage:
#   scripts/shell/tests/run-all-tests.sh           # unit + integration + functional
#   scripts/shell/tests/run-all-tests.sh --e2e     # all of the above + E2E
#
# Infrastructure lifecycle:
#   - Postgres and Redis are started via Docker Compose if not already healthy.
#   - The traderton boundary stack is brought up first for the tiers that start
#     herobids api/worker (Step 5, Step 6) — herobids' trading tools fail
#     closed without it (no opt-out; see scripts/shell/run/boundary.sh).
#   - The full stack (api, worker, web) is additionally started for --e2e, with
#     docker/xstack.override.yml so api/worker reach the boundary.
#   - Services that this script started are torn down on exit (success or failure).
#   - Services that were already running before the script are left untouched.
#
# Requirements:
#   - docker (with compose plugin)
#   - pnpm (node >=22)
#   - playwright browsers installed: pnpm --filter @herobids/e2e exec playwright install
#
# Exit codes:
#   0  — all selected test tiers passed
#   1  — one or more test tiers failed (or setup error)

set -euo pipefail

# ─── Resolve project root ────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

# One definition of the traderton-boundary bring-up — shared with with-boundary.sh.
source "${ROOT}/scripts/shell/run/boundary.sh"

# ─── Colour helpers ──────────────────────────────────────────────────────────

if [[ -t 1 ]]; then
  BOLD='\033[1m'; GREEN='\033[0;32m'; YELLOW='\033[0;33m'
  RED='\033[0;31m'; CYAN='\033[0;36m'; RESET='\033[0m'
else
  BOLD=''; GREEN=''; YELLOW=''; RED=''; CYAN=''; RESET=''
fi

log()    { echo -e "${CYAN}[tests]${RESET} $*"; }
ok()     { echo -e "${GREEN}[tests]${RESET} $*"; }
warn()   { echo -e "${YELLOW}[tests]${RESET} $*"; }
err()    { echo -e "${RED}[tests]${RESET} $*" >&2; }
header() { echo -e "\n${BOLD}${CYAN}══ $* ══${RESET}"; }

# ─── Argument parsing ────────────────────────────────────────────────────────

RUN_E2E=false
for arg in "$@"; do
  case "$arg" in
    --e2e) RUN_E2E=true ;;
    --help|-h)
      sed -n '2,/^set /p' "${BASH_SOURCE[0]}" | grep '^#' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) err "Unknown argument: $arg"; exit 1 ;;
  esac
done

# ─── NPM_TOKEN for Docker builds ─────────────────────────────────────────────
# The migrate/api/worker/web images pull @poshjosh/contracts from GitHub Packages
# via a build secret (compose `secrets.NPM_TOKEN` → `environment: NPM_TOKEN`).
# Source the token from ~/.npmrc (where the human's read:packages PAT lives) if
# it is not already exported, so `docker compose build` can pass it through.
if [[ -z "${NPM_TOKEN:-}" ]]; then
  NPM_TOKEN="$(grep -E '^//npm\.pkg\.github\.com/:_authToken=' "${HOME}/.npmrc" 2>/dev/null | head -1 | cut -d= -f2-)"
  if [[ -n "$NPM_TOKEN" ]]; then
    export NPM_TOKEN
  fi
fi

# ─── State tracking ──────────────────────────────────────────────────────────

INFRA_STARTED=false   # true if this script started postgres+redis
STACK_STARTED=false   # true if this script brought the full stack up
STACK_CREATED=false   # true if the stack containers did NOT exist before this
                      # script ran (script created them → safe to `down`).
                      # When false but STACK_STARTED is true, the containers
                      # pre-existed (stopped) and the script only started them
                      # → only `stop`, never destroy.

# ─── Cleanup on exit ─────────────────────────────────────────────────────────

cleanup() {
  local exit_code=$?
  echo ""
  if [[ "${STACK_STARTED}" == "true" ]]; then
    if [[ "${STACK_CREATED}" == "true" ]]; then
      warn "Tearing down full stack (created by this script)…"
      docker compose -f "${ROOT}/docker-compose.yaml" \
        down --timeout 20 2>/dev/null || true
    else
      warn "Stopping full stack (started — not created — by this script; not destroying)…"
      docker compose -f "${ROOT}/docker-compose.yaml" \
        stop api worker web 2>/dev/null || true
    fi
  elif [[ "${INFRA_STARTED}" == "true" ]]; then
    warn "Tearing down postgres + redis (started by this script)…"
    docker compose -f "${ROOT}/docker-compose.yaml" \
      stop postgres redis 2>/dev/null || true
    docker compose -f "${ROOT}/docker-compose.yaml" \
      rm -f postgres redis 2>/dev/null || true
  fi

  # traderton boundary stack (brought up for the tiers that start api/worker)
  boundary_teardown_if_started

  if [[ $exit_code -eq 0 ]]; then
    ok "All done."
  else
    err "Test run failed (exit ${exit_code})."
  fi
  exit $exit_code
}
trap cleanup EXIT

# ─── Helper: check if a compose service is healthy/running ───────────────────

service_healthy() {
  local service="$1"
  local state
  state=$(docker compose -f "${ROOT}/docker-compose.yaml" ps --format json "$service" 2>/dev/null \
    | grep -o '"Health":"[^"]*"' | head -1 | cut -d'"' -f4)
  [[ "$state" == "healthy" ]]
}

# ─── Helper: check if a compose service has a running container ───────────────
# Unlike service_healthy, this does not depend on a healthcheck being defined
# (worker and web have none), so it reliably reports whether a container is up.

service_running() {
  local service="$1"
  local state
  state=$(docker compose -f "${ROOT}/docker-compose.yaml" ps --format json "$service" 2>/dev/null \
    | grep -o '"State":"[^"]*"' | head -1 | cut -d'"' -f4)
  [[ "$state" == "running" ]]
}

# ─── Helper: check if a compose service's container exists (any state) ────────
# `ps -a` includes stopped/created containers. Used to tell "we created this
# container" (did not exist → safe to `down`) from "we only started an existing
# one" (existed but was stopped → only `stop`, never destroy).

service_exists() {
  local service="$1"
  local id
  id=$(docker compose -f "${ROOT}/docker-compose.yaml" ps -a --format json "$service" 2>/dev/null \
    | grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4)
  [[ -n "$id" ]]
}

# ─── Helper: wait for a service to become healthy ────────────────────────────

wait_healthy() {
  local service="$1"
  local retries=30
  log "Waiting for ${service} to be healthy…"
  while [[ $retries -gt 0 ]]; do
    if service_healthy "$service"; then
      ok "${service} is healthy."
      return 0
    fi
    sleep 2
    (( retries-- ))
  done
  err "${service} did not become healthy in time."
  return 1
}

# ─── Results tracking ────────────────────────────────────────────────────────

declare -a RESULTS=()
OVERALL_EXIT=0

run_tier() {
  local label="$1"
  shift
  header "${label}"
  if "$@"; then
    RESULTS+=("${GREEN}PASS${RESET}  ${label}")
  else
    RESULTS+=("${RED}FAIL${RESET}  ${label}")
    OVERALL_EXIT=1
  fi
}

# ─── Step 1: Unit tests (no stack required) ──────────────────────────────────

header "1 / Unit tests"
log "Running unit tests (vitest)…"
if (cd "${ROOT}" && pnpm test); then
  RESULTS+=("${GREEN}PASS${RESET}  Unit tests")
else
  RESULTS+=("${RED}FAIL${RESET}  Unit tests")
  OVERALL_EXIT=1
fi

# ─── Step 1b: Agent-bot LLM inheritance verification ─────────────────────────
# Dedicated verification for bug-report 001: ensures agent-created LLM bots
# inherit the creator agent's provider/model instead of hardcoded defaults.
# Runs the focused vitest suite (4 tests) to keep feedback fast.

run_tier "Agent-bot LLM inheritance" \
  bash -c "cd '${ROOT}' && pnpm vitest run apps/worker/src/agents/agent-broker.test.ts -t 'manage_bot create_and_start.*LLM inheritance'"

# ─── Step 1c: Sandbox egress script (stubbed iptables, no Docker) ─────────────
# Bug 2026/11/14 001: a hostname in SANDBOX_ALLOWED_HOSTS must not stop an agent booting.
run_tier "Sandbox egress rules" \
  bash "${ROOT}/scripts/shell/tests/sandbox-egress-test.sh"
# ─── Step 2: Ensure postgres + redis are up ──────────────────────────────────

header "2 / Infrastructure: postgres + redis"

POSTGRES_WAS_HEALTHY=false
REDIS_WAS_HEALTHY=false

if service_healthy postgres; then
  log "postgres already healthy — skipping start."
  POSTGRES_WAS_HEALTHY=true
fi
if service_healthy redis; then
  log "redis already healthy — skipping start."
  REDIS_WAS_HEALTHY=true
fi

if [[ "${POSTGRES_WAS_HEALTHY}" == "false" || "${REDIS_WAS_HEALTHY}" == "false" ]]; then
  log "Starting postgres and redis…"
  docker compose -f "${ROOT}/docker-compose.yaml" up -d postgres redis
  INFRA_STARTED=true
fi

wait_healthy postgres
wait_healthy redis

# Run migrations (idempotent — safe to re-run)
# Always rebuild the migrate image to pick up new migration files
log "Running DB migrations…"
docker compose -f "${ROOT}/docker-compose.yaml" build migrate 2>&1 | tail -1
docker compose -f "${ROOT}/docker-compose.yaml" run --rm migrate 2>/dev/null || \
  docker compose -f "${ROOT}/docker-compose.yaml" up --no-deps --build --exit-code-from migrate migrate

# Always the local compose services (the integration tests truncate tables, so a DATABASE_URL set elsewhere is
# deliberately NOT honoured). The host ports follow the compose port settings, default 5432 and 6379.
DATABASE_URL="postgres://herobids:herobids@localhost:${POSTGRES_HOST_PORT:-5432}/herobids"
REDIS_URL="redis://localhost:${REDIS_HOST_PORT:-6379}"
export DATABASE_URL REDIS_URL

# Load CREDENTIAL_ENCRYPTION_KEY from .env if not already set in the environment
if [[ -z "${CREDENTIAL_ENCRYPTION_KEY:-}" && -f "${ROOT}/.env" ]]; then
  CREDENTIAL_ENCRYPTION_KEY="$(grep -E '^CREDENTIAL_ENCRYPTION_KEY=' "${ROOT}/.env" | cut -d= -f2- | tr -d '[:space:]')"
fi
export CREDENTIAL_ENCRYPTION_KEY

# ─── Step 3: Integration tests ───────────────────────────────────────────────

run_tier "Integration tests" \
  bash -c "cd '${ROOT}' && pnpm test:integration"

# ─── Step 4: Functional tests ────────────────────────────────────────────────

run_tier "Functional tests" \
  bash -c "cd '${ROOT}' && pnpm test:functional"

# ─── Step 5: API smoke tests (shell-based, against running API) ──────────────

API_STARTED=false
WORKER_STARTED=false
header "5 / API smoke tests"

# The traderton boundary must be up BEFORE api/worker: without it the herobids
# trading tools fail closed (TRADERTON_BOUNDARY_URL is injected via the
# xstack.override.yml we pass to the up below). Unconditional — no flag.
ensure_boundary_up

# Cross-stack transport parity (Phase 3 T2.3, n36 → P3-43): the REAL herobids
# McpTransport + RestTransport against the REAL traderton boundary route
# (hard-coded localhost:8080; MCP enabled via the herobids-owned xstack
# overlay). HEROBIDS_XSTACK_TRANSPORT_PARITY is process-scoped so G3's shell
# stays clean; no URL is read from the ambient env (the test asserts
# baseUrl === http://localhost:8080 before any call).
run_tier "Cross-stack transport parity (rest + mcp)" \
  bash -c "cd '${ROOT}' && HEROBIDS_XSTACK_TRANSPORT_PARITY=1 node --env-file=.env node_modules/vitest/vitest.mjs run apps/worker/src/__tests__/xstack/transport-parity.xstack.test.ts"

log "Starting API + worker …"
docker compose -f "${ROOT}/docker-compose.yaml" -f "${HEROBIDS_OVERLAY}" up -d --build api worker
API_STARTED=true
WORKER_STARTED=true
wait_healthy api

run_tier "API smoke (runtime-policy)" \
  bash -c "cd '${ROOT}' && API_BASE_URL=http://localhost:3000 scripts/shell/tests/runtime-policy-e2e.sh"

run_tier "API smoke (agent-evaluation)" \
  bash -c "cd '${ROOT}' && DEFAULT_PROVIDER='${DEFAULT_PROVIDER:-ollama}' DEFAULT_LIGHT_MODEL='${DEFAULT_LIGHT_MODEL:-qwen3.6:35b-a3b-q4_K_M}' DEFAULT_HEAVY_MODEL='${DEFAULT_HEAVY_MODEL:-qwen3.6:35b-a3b-q4_K_M}' API_BASE_URL=http://localhost:3000 scripts/shell/tests/agent-evaluation-test.sh"

run_tier "API smoke (strategy-presets)" \
  bash -c "cd '${ROOT}' && API_BASE_URL=http://localhost:3000 scripts/shell/tests/test-presets.sh"

run_tier "API smoke (external-skills)" \
  bash -c "cd '${ROOT}' && API_BASE_URL=http://localhost:3000 scripts/shell/tests/external-skills-smoke-test.sh"

log "Stopping API + worker …"
docker compose -f "${ROOT}/docker-compose.yaml" -f "${HEROBIDS_OVERLAY}" stop api worker 2>/dev/null || true
docker compose -f "${ROOT}/docker-compose.yaml" -f "${HEROBIDS_OVERLAY}" rm -f api worker 2>/dev/null || true
API_STARTED=false
WORKER_STARTED=false

# Re-seed system skills after functional tests (they truncate the skills table)
if [[ "${RUN_E2E}" == "true" ]]; then
  log "Re-seeding system skills for E2E…"
  docker compose -f "${ROOT}/docker-compose.yaml" exec -T postgres psql -U herobids -d herobids <<'PSQL' 2>/dev/null || log "WARN: skill reseed failed (non-fatal)"
INSERT INTO "skills" (
  "id", "author_id", "name", "description", "instructions",
  "required_tools", "context_requirements", "required_guardrails",
  "capability_families", "suggested_tick_interval_ms", "publication_status",
  "current_revision_id", "price_cents", "auto_published_by_plan", "tags",
  "created_at", "updated_at"
) VALUES
  (
    'programming', NULL,
    'Programming',
    'Run sandboxed code for analysis, calculations, and implementation support.',
    $$You have access to programming tools.

- Use `execute_code` to run sandboxed JavaScript for analysis, calculations, and implementation support.
- Use `send_message` to report findings or ask for clarification when needed.
- Use `publish_artifact` when a structured output is more useful than plain text.$$,
    ARRAY['execute_code', 'send_message', 'publish_artifact'],
    ARRAY['costs', 'session_elapsed'],
    ARRAY['token-budget'],
    ARRAY[]::text[], 900000, 'published', 'programming:system:1', 0, false, ARRAY[]::text[], now(), now()
  ),
  (
    'web-access', NULL,
    'Web Access',
    'Search the internet, read web pages, and fetch documents for research and information gathering.',
    $$You have access to internet research tools.

- Use `search_web(query)` to search the internet. Returns a list of results with titles, URLs, and text extracts.
- Use `browse_url(url)` to fetch and read the contents of a specific web page. Only `https://` URLs are allowed.
- Use `read_document(url)` to fetch and extract text from a document URL (e.g. PDF). Only `https://` URLs are allowed.
- Use `send_message` to share findings with the user.
- Use `publish_artifact` when findings are substantial enough to warrant a structured output.$$,
    ARRAY['search_web', 'browse_url', 'read_document', 'send_message', 'publish_artifact'],
    ARRAY['costs', 'session_elapsed'],
    ARRAY['token-budget'],
    ARRAY[]::text[], 900000, 'published', 'web-access:system:1', 0, false, ARRAY[]::text[], now(), now()
  )
  -- WP7 (D8): the `task-management` system skill was removed; its task and
  -- reminder tools now ship with the auto-injected base skill, so it is no
  -- longer seeded here.
ON CONFLICT ("id") DO UPDATE SET
  "name"                       = EXCLUDED."name",
  "description"                = EXCLUDED."description",
  "instructions"               = EXCLUDED."instructions",
  "required_tools"             = EXCLUDED."required_tools",
  "context_requirements"       = EXCLUDED."context_requirements",
  "required_guardrails"        = EXCLUDED."required_guardrails",
  "capability_families"        = EXCLUDED."capability_families",
  "suggested_tick_interval_ms" = EXCLUDED."suggested_tick_interval_ms",
  "publication_status"         = EXCLUDED."publication_status",
  "current_revision_id"        = EXCLUDED."current_revision_id",
  "updated_at"                 = now()
WHERE "skills"."author_id" IS NULL;

-- Only sweep built-in SYSTEM skills here. External skills.sh skills also have
-- author_id IS NULL but own a `:external:1` revision that the API startup
-- cataloguer (ensureExternalSkillIds) created and that skills.current_revision_id
-- points at — deleting it here would leave a dangling FK and break trading-agent
-- creation. Exclude them via source_ref IS NOT NULL.
DELETE FROM "skill_revisions"
WHERE "skill_id" IN (
    SELECT "id" FROM "skills" WHERE "author_id" IS NULL AND "source_ref" IS NULL
  )
  AND "id" NOT LIKE '%:system:%';

INSERT INTO "skill_revisions" (
  "id", "skill_id", "version", "name", "description", "instructions",
  "required_tools", "context_requirements", "required_guardrails",
  "capability_families", "suggested_tick_interval_ms", "tags",
  "change_summary", "created_by_user_id", "created_at"
)
SELECT
  (s."id" || ':system:1') AS "id",
  s."id" AS "skill_id",
  1 AS "version",
  s."name", s."description", s."instructions",
  s."required_tools", s."context_requirements", s."required_guardrails",
  s."capability_families", s."suggested_tick_interval_ms",
  COALESCE(s."tags", '{}'::text[]) AS "tags",
  'reseed' AS "change_summary",
  NULL AS "created_by_user_id",
  COALESCE(s."created_at", now()) AS "created_at"
FROM "skills" s
WHERE s."author_id" IS NULL AND s."source_ref" IS NULL
ON CONFLICT ("id") DO NOTHING;
PSQL
fi

# ─── Step 6: E2E tests (opt-in) ──────────────────────────────────────────────

if [[ "${RUN_E2E}" == "true" ]]; then
  header "6 / Full stack for E2E"

  # Boundary again before api/worker: idempotent (reuses if already serving
  # from Step 5, or re-raises it if it died mid-run). No flag — unconditional.
  ensure_boundary_up

  # Inspect the stack state BEFORE we touch it, so cleanup can do the right
  # thing:
  #   - already running          → reuse, leave untouched on exit
  #   - exists but stopped        → we start it → only `stop` on exit
  #   - does not exist            → we create it → safe to `down` on exit
  STACK_WAS_RUNNING=true
  STACK_PREEXISTED=true
  for svc in api worker web; do
    if ! service_running "$svc"; then
      STACK_WAS_RUNNING=false
    fi
    if ! service_exists "$svc"; then
      STACK_PREEXISTED=false
    fi
  done

  if [[ "${STACK_WAS_RUNNING}" == "true" ]]; then
    log "Full stack (api, worker, web) already running — reusing it (will not tear down)."
  else
    log "Building and starting full stack (api, worker, web) with the boundary overlay…"
    docker compose -f "${ROOT}/docker-compose.yaml" -f "${HEROBIDS_OVERLAY}" up -d --build api worker web
    STACK_STARTED=true
    # If any service container had to be created by us, we own the containers
    # and may fully `down`. If they all pre-existed (merely stopped), we only
    # started them → cleanup must only `stop`, not destroy.
    if [[ "${STACK_PREEXISTED}" == "false" ]]; then
      STACK_CREATED=true
    fi
  fi

  # api health is the gate; web + worker follow
  wait_healthy api

  log "Waiting for web (port 5173)…"
  retries=30
  while [[ $retries -gt 0 ]]; do
    if curl -sf http://localhost:5173 > /dev/null 2>&1; then
      ok "Web is reachable."
      break
    fi
    sleep 2
    (( retries-- ))
  done
  if [[ $retries -eq 0 ]]; then
    err "Web did not become reachable at http://localhost:5173"
    RESULTS+=("${RED}FAIL${RESET}  E2E tests (stack did not start)")
    OVERALL_EXIT=1
  else
    run_tier "E2E tests (Playwright)" \
      bash -c "cd '${ROOT}/tests/e2e' && BASE_URL=http://localhost:5173 pnpm test"
  fi
  header "6b / Connection cycle (link, wake, wallet, account and funding tools)"
  # The cycle test's connection link is produced by the agent's first LLM tick,
  # driven by the worker. The worker has no healthcheck, so gate on its log line
  # that the runtime launcher is up before starting the test's 180s clock —
  # otherwise a cold worker (just started above) races the timeout (passes when
  # run standalone against a warm stack, times out here). Also give the cold run
  # more headroom via CYCLE_LINK_TIMEOUT_MS.
  log "Waiting for the worker runtime launcher to be ready…"
  worker_ready=false
  for _ in $(seq 1 60); do
    # Read the logs into a variable first. Piping into `grep -q` makes grep exit at the first
    # match, which breaks the pipe; with `pipefail` that reports failure even though the line
    # was found, so the gate would never see it (bug 2026/11/14 001).
    worker_logs="$(docker compose -f "${ROOT}/docker-compose.yaml" logs worker 2>/dev/null || true)"
    if grep -q "Agent runtime launcher initialized" <<< "${worker_logs}"; then
      worker_ready=true
      break
    fi
    sleep 2
  done
  if [[ "${worker_ready}" == "true" ]]; then
    ok "Worker runtime launcher is ready."
  else
    warn "Worker runtime launcher readiness log not seen after ~120s; running 6b anyway."
    docker compose -f "${ROOT}/docker-compose.yaml" ps worker 2>&1 || true
    docker compose -f "${ROOT}/docker-compose.yaml" logs worker --tail 30 2>&1 || true
  fi
  if CYCLE_LINK_TIMEOUT_MS="${CYCLE_LINK_TIMEOUT_MS:-300000}" \
      bash "${ROOT}/scripts/shell/tests/connection-cycle-test.sh"; then
    RESULTS+=("${GREEN}PASS${RESET}  Connection cycle")
  else
    RESULTS+=("${RED}FAIL${RESET}  Connection cycle")
    OVERALL_EXIT=1
    # The stack is torn down on exit, so capture what explains the failure now: the worker's
    # recent log and the output of any agent container that exited at start.
    warn "Connection cycle failed — worker log (last 60 lines):"
    docker compose -f "${ROOT}/docker-compose.yaml" logs worker --tail 60 2>&1 || true
    for agent_container in $(docker ps -aq --filter "name=herobids-agent-" --filter "status=exited"); do
      warn "Exited agent container ${agent_container} — output (last 20 lines):"
      docker logs --tail 20 "${agent_container}" 2>&1 || true
    done
  fi
else
  header "6 / E2E tests (skipped)"
  warn "Pass --e2e to include Playwright end-to-end tests."
fi

# ─── Summary ─────────────────────────────────────────────────────────────────

header "Summary"
for r in "${RESULTS[@]}"; do
  echo -e "  ${r}"
done
echo ""

exit $OVERALL_EXIT
