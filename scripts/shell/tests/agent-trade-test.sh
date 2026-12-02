#!/usr/bin/env bash
# agent-trade-test.sh — Shell wrapper for scripts/ts/agent-trade-test.ts
#
# Loads credentials from an env file (default: .env.ops.dev),
# validates required vars are present, then runs the TypeScript smoke test.
#
# Usage:
#   scripts/shell/tests/agent-trade-test.sh
#   scripts/shell/tests/agent-trade-test.sh --env /path/to/custom.env
#   scripts/shell/tests/agent-trade-test.sh --dry-run
#   scripts/shell/tests/agent-trade-test.sh --help
#
# Setup:
#   cp .env.ops.dev.example .env.ops.dev
#   # fill in your credentials, then:
#   chmod +x scripts/shell/tests/agent-trade-test.sh
#   scripts/shell/tests/agent-trade-test.sh
#
# ─────────────────────────────────────────────────────────────────
# Variables in .env.ops.dev
# ─────────────────────────────────────────────────────────────────
#
# Required
#   API_BASE_URL          Base URL of the OpenAIdom API
#                         Default: http://localhost:3000
#
#   TEST_EMAIL            Test user email (created automatically on first run)
#                         Default: trade-test@local.test
#   TEST_PASSWORD         Password (≥ 8 characters)
#                         Default: TradeTest123!
#
#   ADMIN_EMAIL           Admin user email (required when EXECUTION_MODE=shadow)
#                         Default: admin@herobids.local
#                         The TS script auto-promotes this user to admin via DB
#                         on first run if they don't already have is_admin=true.
#   ADMIN_PASSWORD        Admin password (≥ 8 characters)
#                         Default: AdminTest123!
#
#   VENUE                 hyperliquid (default) | bybit | 1inch
#
#   Hyperliquid secrets   (required when VENUE=hyperliquid)
#     HL_API_KEY
#     HL_SECRET
#     HL_WALLET_ADDRESS   EVM address: 0x + 40 hex chars
#
#   Bybit secrets         (required when VENUE=bybit)
#     BYBIT_API_KEY
#     BYBIT_SECRET
#
#   1inch swap secrets    (required when VENUE=1inch)
#     ONEINCH_API_KEY     1inch developer portal API key
#     ONEINCH_PRIVATE_KEY  EVM wallet private key (hex, with or without 0x prefix)
#
# Optional
#   EXECUTION_MODE        paper (default) | shadow | live
#   TICK_INTERVAL_MS      Tick interval in ms. Default: 60000 (1 min)
#   TIMEOUT_MS            Close-wait timeout in ms (and the trade watch window
#                         when REQUIRE_TRADE=1). Default: 600000 (10 min)
#   REQUIRE_TRADE         1 to require the full trade cycle. Default: unset —
#                         the trade phases are best-effort (SKIP if the LLM does
#                         not trade); the agent + bot lifecycle is always gated.
#   TRADE_WATCH_TIMEOUT_MS  Trade watch window. Default: 180000 (180s), or
#                         TIMEOUT_MS when REQUIRE_TRADE=1
#   DOCKER_COMPOSE_UP     1 to auto-start Docker stack when API is unreachable
#   DOCKER_COMPOSE_DOWN   1 to stop the Docker stack on exit (only if started here)
#   SKIP_TEARDOWN         1 to leave the agent running for manual inspection
# ─────────────────────────────────────────────────────────────────

set -euo pipefail

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ENV_FILE="$REPO_ROOT/.env.ops.dev"
DRY_RUN=0

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

log()  { echo "[$(date '+%H:%M:%S')] $*"; }
ok()   { echo "[$(date '+%H:%M:%S')]  ✓ $*"; }
warn() { echo "[$(date '+%H:%M:%S')]  ⚠ $*" >&2; }
die()  { echo "[$(date '+%H:%M:%S')]  ✗ $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)
      ENV_FILE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      sed -n '2,/^set -euo/p' "$0" | grep '^#' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      die "Unknown argument: $1  (use --help for usage)"
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Load env file
# CLI-provided env vars take precedence over values in the env file.
# Capture them before sourcing so we can restore them afterward.
# (Uses individual variables for bash 3.x compat — no associative arrays.)
# ---------------------------------------------------------------------------

# Snapshot: <VAR>_ISSET=1 if the var was already in the environment
_PRE_DOCKER_COMPOSE_UP_SET="${DOCKER_COMPOSE_UP+1}"
_PRE_DOCKER_COMPOSE_UP_VAL="${DOCKER_COMPOSE_UP:-}"
_PRE_DOCKER_COMPOSE_DOWN_SET="${DOCKER_COMPOSE_DOWN+1}"
_PRE_DOCKER_COMPOSE_DOWN_VAL="${DOCKER_COMPOSE_DOWN:-}"
_PRE_SKIP_TEARDOWN_SET="${SKIP_TEARDOWN+1}"
_PRE_SKIP_TEARDOWN_VAL="${SKIP_TEARDOWN:-}"
_PRE_EXECUTION_MODE_SET="${EXECUTION_MODE+1}"
_PRE_EXECUTION_MODE_VAL="${EXECUTION_MODE:-}"
_PRE_VENUE_SET="${VENUE+1}"
_PRE_VENUE_VAL="${VENUE:-}"
_PRE_ADMIN_EMAIL_SET="${ADMIN_EMAIL+1}"
_PRE_ADMIN_EMAIL_VAL="${ADMIN_EMAIL:-}"
_PRE_ADMIN_PASSWORD_SET="${ADMIN_PASSWORD+1}"
_PRE_ADMIN_PASSWORD_VAL="${ADMIN_PASSWORD:-}"

if [[ -f "$ENV_FILE" ]]; then
  log "Loading env from $ENV_FILE"
  # shellcheck disable=SC1090
  set -a
  source "$ENV_FILE"
  set +a
else
  warn "Env file not found: $ENV_FILE"
  warn "Continuing with environment variables already set in the shell."
  warn "To create the file: cp .env.ops.dev.example .env.ops.dev"
fi

# Restore CLI overrides so they take precedence over env file values
[[ "$_PRE_DOCKER_COMPOSE_UP_SET"   == "1" ]] && export DOCKER_COMPOSE_UP="$_PRE_DOCKER_COMPOSE_UP_VAL"
[[ "$_PRE_DOCKER_COMPOSE_DOWN_SET" == "1" ]] && export DOCKER_COMPOSE_DOWN="$_PRE_DOCKER_COMPOSE_DOWN_VAL"
[[ "$_PRE_SKIP_TEARDOWN_SET"       == "1" ]] && export SKIP_TEARDOWN="$_PRE_SKIP_TEARDOWN_VAL"
[[ "$_PRE_EXECUTION_MODE_SET"      == "1" ]] && export EXECUTION_MODE="$_PRE_EXECUTION_MODE_VAL"
[[ "$_PRE_VENUE_SET"               == "1" ]] && export VENUE="$_PRE_VENUE_VAL"
[[ "$_PRE_ADMIN_EMAIL_SET"         == "1" ]] && export ADMIN_EMAIL="$_PRE_ADMIN_EMAIL_VAL"
[[ "$_PRE_ADMIN_PASSWORD_SET"      == "1" ]] && export ADMIN_PASSWORD="$_PRE_ADMIN_PASSWORD_VAL"
unset _PRE_DOCKER_COMPOSE_UP_SET _PRE_DOCKER_COMPOSE_UP_VAL \
      _PRE_DOCKER_COMPOSE_DOWN_SET _PRE_DOCKER_COMPOSE_DOWN_VAL \
      _PRE_SKIP_TEARDOWN_SET _PRE_SKIP_TEARDOWN_VAL \
      _PRE_EXECUTION_MODE_SET _PRE_EXECUTION_MODE_VAL \
      _PRE_VENUE_SET _PRE_VENUE_VAL \
      _PRE_ADMIN_EMAIL_SET _PRE_ADMIN_EMAIL_VAL \
      _PRE_ADMIN_PASSWORD_SET _PRE_ADMIN_PASSWORD_VAL

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------

: "${API_BASE_URL:=http://localhost:3000}"
: "${TEST_EMAIL:=trade-test@local.test}"
: "${TEST_PASSWORD:=TradeTest123!}"
: "${ADMIN_EMAIL:=admin@herobids.local}"
: "${ADMIN_PASSWORD:=AdminTest123!}"
: "${VENUE:=hyperliquid}"
: "${EXECUTION_MODE:=paper}"
: "${TICK_INTERVAL_MS:=60000}"
: "${TIMEOUT_MS:=600000}"
: "${DOCKER_COMPOSE_UP:=0}"
: "${DOCKER_COMPOSE_DOWN:=0}"
: "${SKIP_TEARDOWN:=0}"

# ---------------------------------------------------------------------------
# Validate admin credentials when using shadow mode
# ---------------------------------------------------------------------------

if [[ "${EXECUTION_MODE}" == "shadow" ]]; then
  if [[ -z "${ADMIN_EMAIL:-}" || -z "${ADMIN_PASSWORD:-}" ]]; then
    die "EXECUTION_MODE=shadow requires ADMIN_EMAIL and ADMIN_PASSWORD to be set. Add them to ${ENV_FILE} or export them in the shell."
  fi
  ok "Admin credentials present for shadow mode"
fi

# ---------------------------------------------------------------------------
# Export DATABASE_URL for the TS script (used to promote admin user if needed)
# ---------------------------------------------------------------------------

: "${DATABASE_URL:=postgres://herobids:herobids@localhost:${POSTGRES_HOST_PORT:-5432}/herobids}"
export DATABASE_URL

# ---------------------------------------------------------------------------
# Validate required secrets per venue
# ---------------------------------------------------------------------------

validate_secrets() {
  local venue="$1"
  case "$venue" in
    hyperliquid)
      [[ -n "${HL_API_KEY:-}"       ]] || die "HL_API_KEY is required for venue=hyperliquid"
      [[ -n "${HL_SECRET:-}"        ]] || die "HL_SECRET is required for venue=hyperliquid"
      [[ -n "${HL_WALLET_ADDRESS:-}" ]] || die "HL_WALLET_ADDRESS is required for venue=hyperliquid"
      ok "Hyperliquid credentials present"
      ;;
    bybit)
      [[ -n "${BYBIT_API_KEY:-}" ]] || die "BYBIT_API_KEY is required for venue=bybit"
      [[ -n "${BYBIT_SECRET:-}"  ]] || die "BYBIT_SECRET is required for venue=bybit"
      ok "Bybit credentials present"
      ;;
    1inch)
      [[ -n "${ONEINCH_API_KEY:-}"    ]] || die "ONEINCH_API_KEY is required for venue=1inch"
      [[ -n "${ONEINCH_PRIVATE_KEY:-}" ]] || die "ONEINCH_PRIVATE_KEY is required for venue=1inch"
      ok "1inch credentials present"
      ;;
    *)
      die "Unsupported VENUE: $venue. Supported: hyperliquid, bybit, 1inch"
      ;;
  esac
}

validate_secrets "$VENUE"

# ---------------------------------------------------------------------------
# Validate tsx is available
# ---------------------------------------------------------------------------

if ! command -v tsx &>/dev/null && ! command -v pnpm &>/dev/null; then
  die "Neither tsx nor pnpm found. Install pnpm (https://pnpm.io) or tsx (npm i -g tsx)."
fi

# ---------------------------------------------------------------------------
# Summary / dry-run
# ---------------------------------------------------------------------------

log ""
log "=== Agent Trade Test ==="
log "  API:            $API_BASE_URL"
log "  Venue:          $VENUE"
log "  Execution mode: $EXECUTION_MODE"
log "  Tick interval:  $((TICK_INTERVAL_MS / 1000))s"
log "  Timeout:        $((TIMEOUT_MS / 1000))s"
log "  Require trade:  ${REQUIRE_TRADE:-0} (1 = trade cycle mandatory; default best-effort)"
log "  Env file:       $ENV_FILE"
log ""

if [[ "$DRY_RUN" -eq 1 ]]; then
  ok "Dry run — config validated, no API calls made."
  exit 0
fi

# ---------------------------------------------------------------------------
# Export vars so the TS script picks them up
# ---------------------------------------------------------------------------

export API_BASE_URL TEST_EMAIL TEST_PASSWORD VENUE EXECUTION_MODE \
       TICK_INTERVAL_MS TIMEOUT_MS DOCKER_COMPOSE_UP DOCKER_COMPOSE_DOWN SKIP_TEARDOWN

# Pass through venue-specific secrets that are already exported via the source above.
# (set -a / set +a above ensures they're exported, but be explicit for clarity.)
if [[ "$VENUE" == "hyperliquid" ]]; then
  export HL_API_KEY HL_SECRET HL_WALLET_ADDRESS
elif [[ "$VENUE" == "bybit" ]]; then
  export BYBIT_API_KEY BYBIT_SECRET
fi

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

# ── Pre-check: Ollama readiness (not just reachability) ──────────────────────
# The agent trade test needs the agent to REASON via the LLM and create a bot
# within a 30s deadline. A reachable-but-cold Ollama (models not pulled, or
# pulled but not loaded into memory) blows that deadline and the test fails
# spuriously. So we gate on three things and self-skip otherwise (exit 0
# standalone; TEST_SKIP_EXIT_CODE under run-extra-tests.sh, reported as SKIP):
#   1. /api/tags reachable (server up)
#   2. the configured light + heavy models are present in /api/tags
#   3. a warmup /api/generate on the light model responds within a deadline
#      (this both proves responsiveness AND loads the model into memory)
if [[ "${LLM_PROVIDER:-}" == "ollama" ]]; then
  ollama_skip() {
    warn "Skipping agent trade test — $1"
    warn "Start Ollama and ensure models (${LLM_LIGHT_MODEL:-qwen3:8b}, ${LLM_HEAVY_MODEL:-qwen3.6:35b-a3b-q4_K_M}) are pulled and warm."
    # 0 when run standalone; run-extra-tests.sh sets TEST_SKIP_EXIT_CODE=77 so
    # the suite reports SKIP rather than PASS.
    exit "${TEST_SKIP_EXIT_CODE:-0}"
  }

  OLLAMA_URL="${OLLAMA_BASE_URL:-http://localhost:11434}"
  OLLAMA_WARMUP_TIMEOUT_S="${OLLAMA_WARMUP_TIMEOUT_S:-45}"

  # 1. reachable
  TAGS_JSON=$(curl -s --max-time 5 "${OLLAMA_URL}/api/tags" 2>/dev/null || echo "")
  if [[ -z "${TAGS_JSON}" ]]; then
    ollama_skip "Ollama not reachable at ${OLLAMA_URL} (/api/tags)."
  fi

  # 2. required models present (match by name, tolerant of exact tag)
  for _m in "${LLM_LIGHT_MODEL:-qwen3:8b}" "${LLM_HEAVY_MODEL:-qwen3.6:35b-a3b-q4_K_M}"; do
    if ! echo "${TAGS_JSON}" | grep -qF "\"${_m}\""; then
      ollama_skip "required model '${_m}' not present in Ollama /api/tags."
    fi
  done

  # 3. responsive: a trivial generate on the light model within the deadline.
  #    --max-time bounds the whole request; a cold/overloaded server that can't
  #    answer a 1-token prompt in time is not fit to run the agent reasoning.
  WARMUP_CODE=$(curl -s -o /dev/null -w '%{http_code}' \
    --max-time "${OLLAMA_WARMUP_TIMEOUT_S}" \
    "${OLLAMA_URL}/api/generate" \
    -d "{\"model\":\"${LLM_LIGHT_MODEL:-qwen3:8b}\",\"prompt\":\"ok\",\"stream\":false,\"options\":{\"num_predict\":1}}" \
    2>/dev/null || echo "000")
  if [[ "${WARMUP_CODE}" != "200" ]]; then
    ollama_skip "Ollama did not answer a warmup generate within ${OLLAMA_WARMUP_TIMEOUT_S}s (HTTP ${WARMUP_CODE}) — reachable but not responsive."
  fi
fi

TS_SCRIPT="$REPO_ROOT/scripts/ts/agent-trade-test.ts"

if command -v pnpm &>/dev/null; then
  exec pnpm --filter @herobids/scripts exec tsx "$TS_SCRIPT"
else
  exec tsx "$TS_SCRIPT"
fi
