#!/usr/bin/env bash
# test-ops-require-env.sh — scripts/shell/ops/start-stopped-agents.sh and
# download-eval-reports.sh must not silently target staging: an explicit env
# (--env / HEROBIDS_ENV) is required. curl is a PATH stub that records calls;
# nothing real is contacted.
#
# Run: bash infra/hetzner/scripts/tests/test-ops-require-env.sh
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TESTS_DIR}/../../../.." && pwd)"
OPS_DIR="${REPO_ROOT}/scripts/shell/ops"
source "${TESTS_DIR}/test-harness.sh"
TEST_TMPDIR="$(create_test_tmpdir)"
trap 'rm -rf "${TEST_TMPDIR}"' EXIT
SUITE_FAILED=0
MOCK_BIN="${TEST_TMPDIR}/bin"
CALLS="${TEST_TMPDIR}/calls.log"
mkdir -p "${MOCK_BIN}"
cat > "${MOCK_BIN}/curl" <<'STUB'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >> "${STUB_CALLS}"
exit 7
STUB
chmod +x "${MOCK_BIN}/curl"
# run_ops <script> [VAR=value ...] -- [args...]  (HEROBIDS_ENV scrubbed unless given)
run_ops() {
  local script="$1"; shift
  local envs=()
  while [[ "$1" != "--" ]]; do envs+=("$1"); shift; done
  shift
  : > "${CALLS}"
  RUN_EXIT=0
  RUN_OUTPUT="$(env -u HEROBIDS_ENV ${envs[@]+"${envs[@]}"} PATH="${MOCK_BIN}:${PATH}" STUB_CALLS="${CALLS}" \
    bash "${OPS_DIR}/${script}" "$@" </dev/null 2>&1)" || RUN_EXIT=$?
  RUN_CALLS="$(cat "${CALLS}")"
}
# ═════════════════════════════════════════════════════════════════════════════
test_begin "start-stopped-agents.sh — explicit env required"
run_ops start-stopped-agents.sh -- --dry-run
assert_neq "${RUN_EXIT}" "0" "no env: exits non-zero"
assert_contains "${RUN_OUTPUT}" "explicit environment is required" "no env: clear message"
assert_not_contains "${RUN_OUTPUT}" "staging.openaidom.com" "no env: does not fall back to staging"
assert_eq "${RUN_CALLS}" "" "no env: no network call"
run_ops start-stopped-agents.sh -- --help
assert_eq "${RUN_EXIT}" "0" "--help without env: exits 0"
assert_contains "${RUN_OUTPUT}" "REQUIRED" "--help without env: documents the requirement"
run_ops start-stopped-agents.sh -- --env bogus
assert_neq "${RUN_EXIT}" "0" "unknown env: exits non-zero"
assert_eq "${RUN_CALLS}" "" "unknown env: no network call"
# Explicit env passes the guard; the next failure is the missing/unreadable
# credentials or the stubbed curl, never the env requirement.
run_ops start-stopped-agents.sh -- --env dev --dry-run
assert_not_contains "${RUN_OUTPUT}" "explicit environment is required" "--env dev: passes the env guard"
run_ops start-stopped-agents.sh HEROBIDS_ENV=dev -- --dry-run
assert_not_contains "${RUN_OUTPUT}" "explicit environment is required" "exported HEROBIDS_ENV=dev: passes the env guard"
# prod and production both resolve to .env.ops.production (the file on disk).
for _name in prod production; do
  run_ops start-stopped-agents.sh -- --env "${_name}" --dry-run
  assert_not_contains "${RUN_OUTPUT}" ".env.ops.prod" "--env ${_name}: does not look up .env.ops.prod"
  assert_not_contains "${RUN_OUTPUT}" "Env file not found" "--env ${_name}: env file is found"
done
run_ops start-stopped-agents.sh -- --help
assert_contains "${RUN_OUTPUT}" "production" "help mentions production"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "download-eval-reports.sh — explicit env required"
if (( BASH_VERSINFO[0] < 4 )) && [[ ! -x /opt/homebrew/bin/bash ]]; then
  echo "  SKIP: download-eval-reports.sh needs bash >= 4; bash ${BASH_VERSION} cannot run it"
else
  run_ops download-eval-reports.sh -- 
  assert_neq "${RUN_EXIT}" "0" "no env: exits non-zero"
  assert_contains "${RUN_OUTPUT}" "HEROBIDS_ENV is required" "no env: clear message"
  assert_eq "${RUN_CALLS}" "" "no env: no network call"
  run_ops download-eval-reports.sh HEROBIDS_ENV=bogus -- 
  assert_neq "${RUN_EXIT}" "0" "unknown env: exits non-zero"
  assert_eq "${RUN_CALLS}" "" "unknown env: no network call"
  for _name in prod production; do
    run_ops download-eval-reports.sh HEROBIDS_ENV="${_name}" -- 
    assert_not_contains "${RUN_OUTPUT}" "Env file not found" "HEROBIDS_ENV=${_name}: .env.ops.production is found"
    assert_not_contains "${RUN_OUTPUT}" "HEROBIDS_ENV must be" "HEROBIDS_ENV=${_name}: accepted"
  done
fi
test_end || SUITE_FAILED=1
exit "${SUITE_FAILED}"
