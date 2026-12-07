#!/usr/bin/env bash
# agent-document-download-test.sh — End-to-end check for download_agent_document.
#
# What this script validates:
#   1. Create and start an agent, wait until it is active
#   2. Send the DOCX as a web-chat attachment (multipart POST /agents/:id/message),
#      so the real "User sent document" notice path is used; the upload happens
#      AFTER start so nothing is pre-materialized at launch
#   3. GET /agents/:id/documents/available lists the document
#   4. Agent calls download_agent_document, then execute_code (Python + python-docx)
#      opens ../docs/original/<file> and prints "<author>|<paragraph count>|<first paragraph>"
#   5. Agent publishes that line as an artifact; some artifact summary must match it
#   6. GET /agents/:id/activity-feed must show download_agent_document AND execute_code
#      tool.result entries with status "ok" (the agent cannot pass via read_agent_document)
#   7. Stop and clean up the agent
#
# Why the expected value is "Chinomso Bassey Ikwuagwu|1|Jesus is Lord":
#   The author (docProps/core.xml dc:creator) exists only in the binary DOCX; it is
#   not in the extracted text served by read_agent_document, so the value cannot be
#   guessed or obtained without opening the real file. Derived with:
#     unzip -p resources/test-document.docx docProps/core.xml   # dc:creator
#     unzip -p resources/test-document.docx word/document.xml   # one <w:p>: "Jesus is Lord"
#   If resources/test-document.docx is replaced, update EXPECTED_VALUE below.
#   Comparison is tolerant: case-insensitive, whitespace/quotes/trailing period ignored.
#
# Runtime notes:
#   - execute_code installs python-docx with pip, so the agent runtime needs PyPI egress.
#   - execute_code is capped by a short timeout (about 60 s); pip install plus the
#     script must finish inside it, otherwise the agent retries or the run fails.
#   - alreadyPresent=false from download_agent_document is only guaranteed on Nomad/stub
#     (nothing is materialized live there). On Docker the worker's refreshLiveDocuments
#     timer can materialize the freshly staged upload before the agent calls the tool,
#     so the tool may return alreadyPresent=true. The script reports the observed value
#     but only asserts that the tool call succeeded.
#
# Usage:
#   scripts/shell/tests/agent-document-download-test.sh
#   scripts/shell/tests/agent-document-download-test.sh --env-file .env.ops.dev
#
#   # Skip teardown to inspect the agent manually:
#   SKIP_TEARDOWN=1 scripts/shell/tests/agent-document-download-test.sh
#
# Required env vars (in env file or environment):
#   API_BASE_URL           — e.g. http://localhost:3000
#   TEST_EMAIL             — test user email (auto-registered on first run)
#   TEST_PASSWORD          — password (≥ 8 characters)
#
# Optional:
#   POLL_TIMEOUT_SECS      — max seconds to wait for the artifact (default: 240)
#   POLL_INTERVAL_SECS     — seconds between polls (default: 10)
#   SKIP_TEARDOWN          — 1 to leave the agent running for manual inspection
#
# Exit codes:
#   0 = all checks passed
#   1 = one or more checks failed
#   2 = missing prerequisites (env vars, tools)

set -euo pipefail

# ─── Paths ───────────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
RESOURCES_DIR="$SCRIPT_DIR/resources"

# ─── Color helpers ───────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log()         { echo -e "${GREEN}[✓]${NC} $*"; }
warn()        { echo -e "${YELLOW}[!]${NC} $*"; }
fail()        { echo -e "${RED}[✗]${NC} $*" >&2; exit 1; }
info()        { echo -e "${BLUE}[→]${NC} $*"; }
prereq_fail() { echo -e "${RED}[✗]${NC} $*"; exit 2; }

# ─── Argument parsing ────────────────────────────────────────────────────────

ENV_FILE="${REPO_ROOT}/.env.ops.dev"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      [[ -z "${2:-}" ]] && prereq_fail "--env-file requires a path argument"
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '/^#/{/^#!/d;/^#$/d;s/^# \{0,1\}//p;}' "$0"
      exit 0
      ;;
    *)
      prereq_fail "Unknown option: $1  (use --help for usage)"
      ;;
  esac
done

# ─── Load env file ───────────────────────────────────────────────────────────

if [[ -n "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" ]] || prereq_fail "Environment file not found: ${ENV_FILE}"
  set -a
  # shellcheck source=/dev/null
  source "$ENV_FILE"
  set +a
  log "Loaded env file: ${ENV_FILE}"
fi

# Docx-only fingerprint of resources/test-document.docx (see header for derivation)
EXPECTED_VALUE="Chinomso Bassey Ikwuagwu|1|Jesus is Lord"

# ─── Defaults ────────────────────────────────────────────────────────────────

API_BASE_URL="${API_BASE_URL:-http://localhost:3000}"
TEST_EMAIL="${TEST_EMAIL:-doc-test@local.test}"
TEST_PASSWORD="${TEST_PASSWORD:-DocTest123!}"
POLL_TIMEOUT_SECS="${POLL_TIMEOUT_SECS:-240}"
POLL_INTERVAL_SECS="${POLL_INTERVAL_SECS:-10}"
DOCX_FILE="$RESOURCES_DIR/test-document.docx"

# ─── Prerequisites ───────────────────────────────────────────────────────────

for cmd in curl jq; do
  command -v "$cmd" >/dev/null 2>&1 || prereq_fail "'$cmd' is required but not installed."
done

[[ -f "$DOCX_FILE" ]] || prereq_fail "DOCX test document not found: $DOCX_FILE"

# ─── State ───────────────────────────────────────────────────────────────────

AGENT_ID=""
TOKEN=""
FAILURES=0

# ─── Cleanup trap ────────────────────────────────────────────────────────────

cleanup() {
  if [[ "${SKIP_TEARDOWN:-0}" == "1" ]]; then
    if [[ -n "$AGENT_ID" ]]; then
      info "SKIP_TEARDOWN=1 — leaving agent $AGENT_ID running for manual inspection"
    fi
    return
  fi

  if [[ -n "$AGENT_ID" && -n "${TOKEN:-}" ]]; then
    info "Cleaning up agent $AGENT_ID ..."
    # Stop first (ignore errors — agent may already be stopped)
    curl -sS -X POST "$API_BASE_URL/agents/$AGENT_ID/stop" \
      -H "Authorization: Bearer $TOKEN" \
      > /dev/null 2>&1 || true

    # Wait briefly for the worker to process the stop
    sleep 2

    # Delete the agent
    curl -sS -X DELETE "$API_BASE_URL/agents/$AGENT_ID" \
      -H "Authorization: Bearer $TOKEN" \
      > /dev/null 2>&1 || true
    log "Agent $AGENT_ID cleaned up"
  fi
}
trap cleanup EXIT

# ─── Helper functions ────────────────────────────────────────────────────────

# authenticate: register (if new) then login, store token in TOKEN
authenticate() {
  info "Authenticating as $TEST_EMAIL ..."

  # Try login first
  local login_resp
  login_resp=$(curl -sS -X POST "$API_BASE_URL/auth/login" \
    -H "Content-Type: application/json" \
    -d "{\"email\":\"$TEST_EMAIL\",\"password\":\"$TEST_PASSWORD\"}" 2>&1)

  local login_token
  login_token=$(echo "$login_resp" | jq -r '.token // empty')

  if [[ -n "$login_token" ]]; then
    TOKEN="$login_token"
    log "Logged in as $TEST_EMAIL"
    return
  fi

  # Login failed — try registering first
  local login_error
  login_error=$(echo "$login_resp" | jq -r '.error // empty')

  if [[ "$login_error" == "auth.login.invalid_credentials" ]]; then
    warn "Login failed — registering new account ..."
  else
    warn "Login returned: $login_resp — attempting registration anyway"
  fi

  local reg_resp
  reg_resp=$(curl -sS -X POST "$API_BASE_URL/auth/register" \
    -H "Content-Type: application/json" \
    -d "{\"email\":\"$TEST_EMAIL\",\"password\":\"$TEST_PASSWORD\"}" 2>&1)

  local reg_token
  reg_token=$(echo "$reg_resp" | jq -r '.token // empty')

  if [[ -z "$reg_token" ]]; then
    fail "Registration failed: $reg_resp"
  fi

  TOKEN="$reg_token"
  log "Registered and logged in as $TEST_EMAIL"
}

# ─── Step 1 — API health check ───────────────────────────────────────────────

echo ""
info "Step 1/7: API health check"

HEALTH=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$API_BASE_URL/health" 2>&1) || true
if [[ "$HEALTH" != "200" ]]; then
  prereq_fail "API not reachable (HTTP $HEALTH at $API_BASE_URL/health)"
fi
log "API healthy ($API_BASE_URL/health)"

# ─── Step 2 — Authenticate ───────────────────────────────────────────────────

echo ""
info "Step 2/7: Authenticate"

authenticate

# ─── Step 3 — Create agent ───────────────────────────────────────────────────

echo ""
info "Step 3/7: Create agent (file-management + programming)"

# file-management exposes download_agent_document; programming exposes execute_code.
CREATE_PAYLOAD=$(cat <<'AGENTJSON'
{
  "name": "Doc Download Test Agent",
  "prompt": "You are a document processor. When the user's message contains a 'User sent document' notice with a document id, do exactly this, in order:\n1. Call download_agent_document with that documentId (do NOT use read_agent_document). Note the returned path (docs/original/<file>).\n2. Call execute_code with language='python' and dependencies=['python-docx']. The code must open the file at '../' + the returned path using docx.Document d, and print exactly one line: d.core_properties.author + '|' + str(len(d.paragraphs)) + '|' + d.paragraphs[0].text\n3. Call publish_artifact with artifactType='text', summary=the exact printed line (nothing else), body=the same text.\n4. Do nothing else. Do not call any other tools.\nAfter publishing - STOP.",
  "provider": "ollama",
  "lightModel": "qwen3:8b",
  "heavyModel": "qwen3.6:35b-a3b-q4_K_M",
  "tickIntervalMs": 15000,
  "skillIds": ["file-management", "programming"]
}
AGENTJSON
)

CREATE_RESP=$(curl -sS -X POST "$API_BASE_URL/agents" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$CREATE_PAYLOAD" 2>&1)

AGENT_ID=$(echo "$CREATE_RESP" | jq -r '.id // empty')
if [[ -z "$AGENT_ID" ]]; then
  fail "Failed to create agent: $CREATE_RESP"
fi
log "Agent created: $AGENT_ID"

# ─── Step 4 — Start agent ────────────────────────────────────────────────────

echo ""
info "Step 4/7: Start agent"

START_RESP=$(curl -sS -X POST "$API_BASE_URL/agents/$AGENT_ID/start" \
  -H "Authorization: Bearer $TOKEN" 2>&1)

START_STATUS=$(echo "$START_RESP" | jq -r '.status // empty')
SESSION_ID=$(echo "$START_RESP" | jq -r '.sessionId // empty')

if [[ "$START_STATUS" != "starting" ]]; then
  fail "Failed to start agent: $START_RESP"
fi
log "Agent starting (session: $SESSION_ID)"

info "Waiting for agent to reach 'active' state ..."
AGENT_STATUS=""
for _ in $(seq 1 30); do
  AGENT_STATE=$(curl -sS "$API_BASE_URL/agents/$AGENT_ID" \
    -H "Authorization: Bearer $TOKEN" 2>&1)
  AGENT_STATUS=$(echo "$AGENT_STATE" | jq -r '.status // empty')

  if [[ "$AGENT_STATUS" == "active" ]]; then
    log "Agent is active"
    break
  elif [[ "$AGENT_STATUS" == "crashed" || "$AGENT_STATUS" == "stopped" ]]; then
    fail "Agent entered terminal state '$AGENT_STATUS' before producing an artifact"
  fi

  sleep 2
done

if [[ "$AGENT_STATUS" != "active" ]]; then
  fail "Agent did not reach 'active' state within 60s (current: $AGENT_STATUS)"
fi

# ─── Step 5 — Send the DOCX as a web-chat attachment ─────────────────────────

echo ""
info "Step 5/7: Send DOCX as chat attachment (agent is already active)"

# Multipart: text field "message" + one file part. The route stores the document and
# appends the "User sent document ... (document id ...)" notice to the message.
NOTIFY_CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API_BASE_URL/agents/$AGENT_ID/message" \
  -H "Authorization: Bearer $TOKEN" \
  -F "message=Please process the attached document." \
  -F "file=@$DOCX_FILE;type=application/vnd.openxmlformats-officedocument.wordprocessingml.document")
if [[ "$NOTIFY_CODE" != "202" ]]; then
  fail "Could not send DOCX attachment message to agent (HTTP $NOTIFY_CODE)"
fi
log "Sent DOCX attachment message to agent"

AVAILABLE_RESP=$(curl -sS "$API_BASE_URL/agents/$AGENT_ID/documents/available" \
  -H "Authorization: Bearer $TOKEN" 2>&1)
AVAILABLE_STATE=$(echo "$AVAILABLE_RESP" | jq -r \
  '[.documents[]? | select(.filename | test("test-document\\.docx$"))][0].lifecycleState // empty' 2>/dev/null || true)
if [[ "$AVAILABLE_STATE" == "staged" || "$AVAILABLE_STATE" == "materialized" ]]; then
  log "GET /documents/available lists the document ($AVAILABLE_STATE)"
else
  warn "GET /documents/available did not list test-document.docx: $AVAILABLE_RESP"
  FAILURES=$((FAILURES + 1))
fi

# ─── Step 6 — Poll for a matching artifact ───────────────────────────────────

echo ""
info "Step 6/7: Poll for a publish_artifact matching the DOCX fingerprint (timeout: ${POLL_TIMEOUT_SECS}s)"

# Tolerant comparison: case-insensitive; whitespace, quotes, backticks and trailing periods ignored.
STRIP_RE='[[:space:]"'"'"'`]'
# shellcheck disable=SC2016 # $re is a jq variable, not a shell one
JQ_NORMALIZE='def n: ascii_downcase | gsub($re; "") | sub("\\.+$"; "");'

ARTIFACT_ID=""
ARTIFACT_SUMMARY=""
ARTIFACT_BODY=""
ARTIFACTS_RESP="[]"
START_TS=$(date +%s)

while true; do
  ELAPSED=$(($(date +%s) - START_TS))
  if [[ $ELAPSED -ge $POLL_TIMEOUT_SECS ]]; then
    break
  fi

  ARTIFACTS_RESP=$(curl -sS "$API_BASE_URL/agents/$AGENT_ID/artifacts?limit=50" \
    -H "Authorization: Bearer $TOKEN" 2>&1 || true)

  # Any artifact whose summary matches wins; other artifacts are ignored.
  MATCH=$(echo "$ARTIFACTS_RESP" | jq -c --arg exp "$EXPECTED_VALUE" --arg re "$STRIP_RE" \
    "$JQ_NORMALIZE"' ($exp | n) as $e
     | [.[]? | select(((.summary // "") | n) == $e)][0] // empty' 2>/dev/null || true)

  if [[ -n "$MATCH" ]]; then
    ARTIFACT_ID=$(echo "$MATCH" | jq -r '.id // empty')
    ARTIFACT_SUMMARY=$(echo "$MATCH" | jq -r '.summary // empty')
    ARTIFACT_BODY=$(echo "$MATCH" | jq -r '.location.body // empty')
    break
  fi

  COUNT=$(echo "$ARTIFACTS_RESP" | jq -r 'if type == "array" then length else 0 end' 2>/dev/null || echo 0)
  printf "  [%3ds] no matching artifact yet (%s artifact(s) seen), waiting %ds ...\n" "$ELAPSED" "$COUNT" "$POLL_INTERVAL_SECS"
  sleep "$POLL_INTERVAL_SECS"
done

if [[ -z "$ARTIFACT_ID" ]]; then
  warn "No matching artifact within ${POLL_TIMEOUT_SECS}s. Expected: '$EXPECTED_VALUE'. Artifact summaries seen:"
  echo "$ARTIFACTS_RESP" | jq -r '.[]? | "  - " + (.summary // "")' 2>/dev/null || true
  warn "Recent activity:"
  curl -sS "$API_BASE_URL/agents/$AGENT_ID/activity-feed?limit=10" \
    -H "Authorization: Bearer $TOKEN" 2>&1 | jq '.' || true
  fail "Agent did not publish an artifact matching '$EXPECTED_VALUE' within ${POLL_TIMEOUT_SECS}s"
fi

echo ""
log "Matching artifact received: $ARTIFACT_SUMMARY"
[[ -n "$ARTIFACT_BODY" ]] && log "  Body preview: ${ARTIFACT_BODY:0:200}"

# ─── Step 7 — Verify the tools actually ran ──────────────────────────────────

echo ""
info "Step 7/7: Verify download_agent_document and execute_code succeeded (activity feed)"

# tool.result entries carry detail.payload.{toolName,status,summary}; status is "ok" | "error".
# The summary holds the serialized tool result, which includes alreadyPresent for the download tool.
FEED_RESP=$(curl -sS "$API_BASE_URL/agents/$AGENT_ID/activity-feed?limit=200" \
  -H "Authorization: Bearer $TOKEN" 2>&1 || true)

for TOOL in download_agent_document execute_code; do
  TOOL_OK=$(echo "$FEED_RESP" | jq -r --arg t "$TOOL" \
    '[.entries[]? | select(.eventType == "tool.result" and .detail.payload.toolName == $t and .detail.payload.status == "ok")] | length' \
    2>/dev/null || echo 0)
  if [[ "${TOOL_OK:-0}" -ge 1 ]]; then
    log "Activity feed shows $TOOL succeeded"
  else
    warn "Activity feed shows no successful $TOOL result"
    FAILURES=$((FAILURES + 1))
  fi
done

ALREADY_PRESENT=$(echo "$FEED_RESP" | jq -r \
  '[.entries[]? | select(.eventType == "tool.result" and .detail.payload.toolName == "download_agent_document" and .detail.payload.status == "ok")][0].detail.payload.summary // empty' \
  2>/dev/null | grep -o '"alreadyPresent":[a-z]*' || true)
info "download_agent_document result: ${ALREADY_PRESENT:-alreadyPresent not reported} (false is only guaranteed on Nomad/stub; see header)"

# ─── Done ────────────────────────────────────────────────────────────────────

echo ""
echo "=============================================="
if [[ $FAILURES -gt 0 ]]; then
  echo -e "${RED}[✗]${NC} Agent document download test FAILED ($FAILURES check(s))"
else
  log "Agent document download test passed"
fi
log "Agent ID: $AGENT_ID"
log "Artifact ID: ${ARTIFACT_ID:-none}"
echo "=============================================="

if [[ "${SKIP_TEARDOWN:-0}" == "1" ]]; then
  info "SKIP_TEARDOWN=1 — agent left running. Stop with:"
  echo "  curl -X POST $API_BASE_URL/agents/$AGENT_ID/stop -H 'Authorization: Bearer $TOKEN'"
  echo "  curl -X DELETE $API_BASE_URL/agents/$AGENT_ID -H 'Authorization: Bearer $TOKEN'"
fi

[[ $FAILURES -eq 0 ]] || exit 1
exit 0
