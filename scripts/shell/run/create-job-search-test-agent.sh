#!/usr/bin/env bash
# create-job-search-test-agent.sh — Create the job-search test agent.
#
# The job-search test agent is the one reproducible subject that
# `evaluate-job-search-agent` measures for the skill harness roadmap
# (docs/features/2026/12/04/001-skill-harness/000-roadmap.md, section 8.1).
# Use the same script, interval and model for every measurement row.
#
# The agent has:
#   - skillIds ["openaidom/skills/job-search"] and no other skill selected
#   - a job text (docs/agents/prompts/job-search-test-agent-prompt.md) that
#     answers the skill's Configure step and holds a fictional candidate
#   - anthropic/claude-haiku-5.5 for both scout and judge, on OpenRouter
#   - a 1 minute tick interval (tickIntervalMs 60000) and the same 1 minute
#     search interval in the job text. 1 minute is the lowest value every layer
#     accepts: the web form (MIN_TICK_INTERVAL_MINUTES = 1), the operator floor
#     for nonTradingDefaults.tickIntervalMs (60000) and the job-search skill's
#     own minimum run allowance (1 minute). POST /agents alone would accept
#     1000 ms, which no UI path allows and which would make the agent a busy
#     loop. Owner instruction 2026-12-04: shortest interval, to finish 4 judge
#     runs quickly (roadmap 8.1).
#
# Prerequisites:
#   - The API must be healthy (scripts/shell/run/build-and-run.sh).
#   - The user in .env.ops.<env> must exist (quick-setup.sh or the seed admin).
#   - An LLM key for the provider must be set in .env.
#
# Usage:
#   scripts/shell/run/create-job-search-test-agent.sh [--env dev|staging|production]
#   scripts/shell/run/create-job-search-test-agent.sh --start
#   scripts/shell/run/create-job-search-test-agent.sh --dry-run
#   scripts/shell/run/create-job-search-test-agent.sh --help
#
# Options:
#   --start      Start the agent after creating it (or when it already exists).
#   --dry-run    Validate inputs and print the payload without calling the API.
#
# Environment overrides:
#   AGENT_NAME         Agent name (default: job-search-test)
#   AGENT_PROVIDER     LLM provider (default: openrouter)
#   AGENT_LIGHT_MODEL  Scout model (default: anthropic/claude-haiku-5.5)
#   AGENT_HEAVY_MODEL  Judge model (default: anthropic/claude-haiku-5.5)
#   AGENT_TICK_INTERVAL_MS  Tick interval in ms (default: 60000). The job text's
#                      search interval must match it; change both together.
#   AGENT_PROMPT_FILE  Job text file (default: docs/agents/prompts/job-search-test-agent-prompt.md)

set -euo pipefail

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DRY_RUN=0
START_AGENT=0
TARGET_ENV="dev"

# ---------------------------------------------------------------------------
# Agent definition
# ---------------------------------------------------------------------------

# The skill under test is the only one selected. The platform adds the base
# and harness skills itself; nothing is assigned by hand.
AGENT_SKILL_IDS='["openaidom/skills/job-search"]'

AGENT_NAME="${AGENT_NAME:-job-search-test}"
AGENT_PROVIDER="${AGENT_PROVIDER:-openrouter}"
AGENT_LIGHT_MODEL="${AGENT_LIGHT_MODEL:-anthropic/claude-haiku-5.5}"
AGENT_HEAVY_MODEL="${AGENT_HEAVY_MODEL:-anthropic/claude-haiku-5.5}"
AGENT_TICK_INTERVAL_MS="${AGENT_TICK_INTERVAL_MS:-60000}"
AGENT_PROMPT_FILE="${AGENT_PROMPT_FILE:-$REPO_ROOT/docs/agents/prompts/job-search-test-agent-prompt.md}"

# POST /agents accepts a prompt of at most 8000 characters.
MAX_PROMPT_CHARS=8000

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

log_info()    { echo "[INFO]  $*"; }
log_ok()      { echo "[OK]    $*"; }
log_warn()    { echo "[WARN]  $*" >&2; }
log_error()   { echo "[ERROR] $*" >&2; }
log_section() { echo; echo "=== $* ==="; }

die() {
  log_error "$*"
  exit 1
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env)
      [[ -z "${2:-}" ]] && die "--env requires a value (dev, staging, or production)"
      TARGET_ENV="$2"
      shift 2
      ;;
    --env=*)
      TARGET_ENV="${1#*=}"
      shift
      ;;
    --start)
      START_AGENT=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      awk '/^[^#]/{exit} /^#/{sub(/^# ?/,""); print}' "$0"
      exit 0
      ;;
    *)
      die "Unknown argument: $1  (use --help for usage)"
      ;;
  esac
done

case "$TARGET_ENV" in
  dev|development) TARGET_ENV="dev" ;;
  staging)         TARGET_ENV="staging" ;;
  production|prod) TARGET_ENV="production" ;;
  *)
    die "Unknown environment: ${TARGET_ENV}. Valid values: dev, staging, production"
    ;;
esac

# ---------------------------------------------------------------------------
# Resolve env file and prompt
# ---------------------------------------------------------------------------

ENV_FILE="$REPO_ROOT/.env.ops.${TARGET_ENV}"

if [[ ! -f "$ENV_FILE" ]]; then
  die "${ENV_FILE} not found.
  Create it:
    cp .env.ops.dev.example ${ENV_FILE}
    # edit and fill in values"
fi

[[ -f "$AGENT_PROMPT_FILE" ]] || die "Prompt file not found: ${AGENT_PROMPT_FILE}"

# Overrides given on the command line must survive sourcing the env file.
_override_name="$AGENT_NAME"
_override_provider="$AGENT_PROVIDER"
_override_light="$AGENT_LIGHT_MODEL"
_override_heavy="$AGENT_HEAVY_MODEL"
_override_tick="$AGENT_TICK_INTERVAL_MS"

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

AGENT_NAME="$_override_name"
AGENT_PROVIDER="$_override_provider"
AGENT_LIGHT_MODEL="$_override_light"
AGENT_HEAVY_MODEL="$_override_heavy"
AGENT_TICK_INTERVAL_MS="$_override_tick"

[[ "$AGENT_TICK_INTERVAL_MS" =~ ^[0-9]+$ ]] || die "AGENT_TICK_INTERVAL_MS must be an integer number of milliseconds."

AGENT_PROMPT="$(cat "$AGENT_PROMPT_FILE")"
if [[ "${#AGENT_PROMPT}" -gt "$MAX_PROMPT_CHARS" ]]; then
  die "Prompt is ${#AGENT_PROMPT} characters; POST /agents accepts at most ${MAX_PROMPT_CHARS}."
fi

log_info "Environment : ${TARGET_ENV}"
log_info "Env file    : ${ENV_FILE}"

# ---------------------------------------------------------------------------
# Validate required variables
# ---------------------------------------------------------------------------

MISSING=0

require_var() {
  local var="$1"
  if [[ -z "${!var:-}" ]]; then
    log_error "Required variable not set: $var"
    MISSING=1
  fi
}

require_var API_BASE_URL
require_var AUTH_EMAIL
require_var AUTH_PASSWORD

if [[ "$MISSING" -eq 1 ]]; then
  die "One or more required variables are missing. Check ${ENV_FILE}."
fi

log_ok "All required variables present"
log_info "API          : ${API_BASE_URL}"
log_info "Agent name   : ${AGENT_NAME}"
log_info "Skills       : ${AGENT_SKILL_IDS}"
log_info "Provider     : ${AGENT_PROVIDER}"
log_info "Light model  : ${AGENT_LIGHT_MODEL}"
log_info "Heavy model  : ${AGENT_HEAVY_MODEL}"
log_info "Tick interval: ${AGENT_TICK_INTERVAL_MS} ms"
log_info "Prompt file  : ${AGENT_PROMPT_FILE} (${#AGENT_PROMPT} characters)"

# ---------------------------------------------------------------------------
# Dependency check
# ---------------------------------------------------------------------------

for cmd in curl jq; do
  command -v "$cmd" &>/dev/null || die "'$cmd' is required but not installed."
done

build_agent_payload() {
  jq -n \
    --arg name "$AGENT_NAME" \
    --arg prompt "$AGENT_PROMPT" \
    --arg provider "$AGENT_PROVIDER" \
    --arg lightModel "$AGENT_LIGHT_MODEL" \
    --arg heavyModel "$AGENT_HEAVY_MODEL" \
    --argjson skillIds "$AGENT_SKILL_IDS" \
    --argjson tickIntervalMs "$AGENT_TICK_INTERVAL_MS" \
    '{
      name: $name,
      prompt: $prompt,
      provider: $provider,
      lightModel: $lightModel,
      heavyModel: $heavyModel,
      skillIds: $skillIds,
      tickIntervalMs: $tickIntervalMs
    }'
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "Dry-run mode: validation passed, skipping API calls"
  log_info "Payload (prompt shortened):"
  build_agent_payload | jq '.prompt |= (.[0:80] + "...")'
  exit 0
fi

# ---------------------------------------------------------------------------
# API helpers
# ---------------------------------------------------------------------------

HTTP_STATUS=""
RESPONSE_BODY=""
AUTH_TOKEN=""

api_call() {
  local method="$1"
  local path="$2"
  local body="${3:-}"

  local tmp_file
  tmp_file="$(mktemp)"
  # Ensure temp file is removed on exit even if the script aborts
  trap 'rm -f "$tmp_file"' EXIT

  local curl_args=(
    --silent
    --output "$tmp_file"
    --write-out '%{http_code}'
    --request "$method"
    --url "${API_BASE_URL}${path}"
  )

  if [[ -n "${AUTH_TOKEN:-}" ]]; then
    curl_args+=(--header "Authorization: Bearer ${AUTH_TOKEN}")
  fi

  # Only a request with a body gets a JSON content type: the API answers 400
  # to an empty body sent as application/json (POST /agents/:id/start).
  if [[ -n "$body" ]]; then
    curl_args+=(--header 'Content-Type: application/json' --data "$body")
  fi

  HTTP_STATUS="$(curl "${curl_args[@]}")"
  RESPONSE_BODY="$(cat "$tmp_file")"
  rm -f "$tmp_file"
  trap - EXIT
}

# ---------------------------------------------------------------------------
# Step 1 — Authenticate
# ---------------------------------------------------------------------------

log_section "Step 1: Authenticate"

api_call POST /auth/login "$(jq -n \
  --arg email    "$AUTH_EMAIL" \
  --arg password "$AUTH_PASSWORD" \
  '{ email: $email, password: $password }')"

if [[ "$HTTP_STATUS" -eq 200 ]]; then
  AUTH_TOKEN="$(echo "$RESPONSE_BODY" | jq -r '.token')"
  log_ok "Logged in as ${AUTH_EMAIL}"
else
  log_error "Login failed (HTTP ${HTTP_STATUS}): $RESPONSE_BODY"
  die "Authentication failed. Make sure the user in ${ENV_FILE} exists (quick-setup.sh)."
fi

# ---------------------------------------------------------------------------
# Step 2 — Create the agent (idempotent by name)
# ---------------------------------------------------------------------------

log_section "Step 2: Create agent '${AGENT_NAME}'"

AGENT_ID=""

api_call GET /agents
if [[ "$HTTP_STATUS" -eq 200 ]]; then
  AGENT_ID="$(echo "$RESPONSE_BODY" | jq -r --arg name "$AGENT_NAME" '.[] | select(.name == $name) | .id' | head -1)"
fi

if [[ -n "$AGENT_ID" && "$AGENT_ID" != "null" ]]; then
  log_ok "Agent '${AGENT_NAME}' already exists (id=${AGENT_ID}) — skipping creation"
  log_warn "An existing agent keeps its old settings. To measure a fresh agent, delete it or set AGENT_NAME."
else
  api_call POST /agents "$(build_agent_payload)"

  if [[ "$HTTP_STATUS" -ne 201 ]]; then
    log_error "Failed to create agent '${AGENT_NAME}' (HTTP ${HTTP_STATUS}): $RESPONSE_BODY"
    die "Agent creation failed."
  fi

  AGENT_ID="$(echo "$RESPONSE_BODY" | jq -r '.id')"
  log_ok "Created agent '${AGENT_NAME}' (id=${AGENT_ID})"
fi

# ---------------------------------------------------------------------------
# Step 3 — Start (optional)
# ---------------------------------------------------------------------------

if [[ "$START_AGENT" -eq 1 ]]; then
  log_section "Step 3: Start agent"

  api_call POST "/agents/${AGENT_ID}/start"

  if [[ "$HTTP_STATUS" -ge 200 && "$HTTP_STATUS" -lt 300 ]]; then
    log_ok "Start requested for agent ${AGENT_ID}"
  else
    log_error "Failed to start agent ${AGENT_ID} (HTTP ${HTTP_STATUS}): $RESPONSE_BODY"
    die "Agent start failed."
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

log_section "Job-search test agent"
log_info "  id            : ${AGENT_ID}"
log_info "  skills        : ${AGENT_SKILL_IDS}"
log_info "  provider      : ${AGENT_PROVIDER}"
log_info "  light model   : ${AGENT_LIGHT_MODEL}"
log_info "  heavy model   : ${AGENT_HEAVY_MODEL}"
log_info "  tick interval : ${AGENT_TICK_INTERVAL_MS} ms (job text search interval: 1 minute)"
if [[ "$START_AGENT" -eq 0 ]]; then
  log_info "The agent is stopped. Start it with --start or POST /agents/${AGENT_ID}/start."
fi
log_info "Evaluate after 4 judge runs: .github/skills/evaluate-job-search-agent/SKILL.md (agent-id=${AGENT_ID} baseline=builtin)"
