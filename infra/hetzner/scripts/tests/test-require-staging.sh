#!/usr/bin/env bash
# Test scripts/shell/tests/_require-staging.sh and its wiring into the staging-only
# test scripts. dig, curl, ssh, terraform and docker are PATH stubs; nothing real is contacted.
set -euo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TESTS_DIR}/../../../.." && pwd)"
GUARD="${REPO_ROOT}/scripts/shell/tests/_require-staging.sh"
SHELL_TESTS="${REPO_ROOT}/scripts/shell/tests"

source "${TESTS_DIR}/test-harness.sh"

TEST_TMPDIR="$(create_test_tmpdir)"
trap 'rm -rf "${TEST_TMPDIR}"' EXIT

# run-extra-tests.sh reads an NPM token from $HOME/.npmrc and aborts (set -e) when it is absent.
printf '//npm.pkg.github.com/:_authToken=stub-token\n' >"${TEST_TMPDIR}/.npmrc"

STUB_BIN="${TEST_TMPDIR}/bin"
CALLS="${TEST_TMPDIR}/calls.log"
mkdir -p "${STUB_BIN}"

# dig/curl behave per STUB_DIG_OUT / STUB_CURL_CODE; every stub appends to CALLS.
for tool in dig curl ssh scp terraform docker; do
  cat >"${STUB_BIN}/${tool}" <<'STUB'
#!/usr/bin/env bash
printf '%s %s\n' "$(basename "$0")" "$*" >>"${STUB_CALLS}"
case "$(basename "$0")" in
  dig) printf '%s' "${STUB_DIG_OUT:-}" ;;
  curl) printf '%s' "${STUB_CURL_CODE:-000}" ;;
esac
exit 0
STUB
  chmod +x "${STUB_BIN}/${tool}"
done

# run_clean <VAR=value>... -- <command...>
# Runs the command with a scrubbed environment, the stubs first on PATH, and
# captures combined output in RUN_OUT and the exit code in RUN_RC.
RUN_OUT=""
RUN_RC=0
run_clean() {
  local vars=()
  while [[ "$1" != "--" ]]; do vars+=("$1"); shift; done
  shift
  : >"${CALLS}"
  RUN_RC=0
  RUN_OUT="$(env -u HEROBIDS_ENV -u API_BASE_URL -u BASE_URL -u CADDY_BASE_URL \
    -u HEROBIDS_SSH_KEY \
    PATH="${STUB_BIN}:${PATH}" STUB_CALLS="${CALLS}" HOME="${TEST_TMPDIR}" \
    ${vars[@]+"${vars[@]}"} "$@" 2>&1)" || RUN_RC=$?
}

# Runs one helper function in a fresh shell: bash "${GUARD_RUN}" <function>.
GUARD_RUN="${TEST_TMPDIR}/guard-run.sh"
printf '%s\n' 'source "$1"' '"$2"' >"${GUARD_RUN}"

STAGING_UP=(STUB_DIG_OUT=203.0.113.10 STUB_CURL_CODE=200)

test_begin "require_staging_target guard"

# ─── Production is refused (exit 2) ───────────────────────────────────────────
run_clean HEROBIDS_ENV=production "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "2" "exported HEROBIDS_ENV=production exits 2"
assert_contains "${RUN_OUT}" "REFUSED" "production refusal prints a message"
assert_eq "$(cat "${CALLS}")" "" "production refusal makes no dig/curl call"

run_clean HEROBIDS_ENV=PRODUCTION "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "2" "HEROBIDS_ENV is matched case-insensitively"

printf 'HEROBIDS_ENV=production\nAPI_BASE_URL=http://localhost:3000\n' >"${TEST_TMPDIR}/env.production"
run_clean "${STAGING_UP[@]}" -- bash -c 'set -a; source "$1"; set +a; source "$2"; require_staging_target' _ \
  "${TEST_TMPDIR}/env.production" "${GUARD}"
assert_eq "${RUN_RC}" "2" "HEROBIDS_ENV=production sourced from an env file exits 2"

# Denylist bypasses and every non-allowlisted host: all must exit 2 naming the host.
for url in https://openaidom.com https://www.openaidom.com https://api.openaidom.com https://app.openaidom.com \
  https://openaidom.com/api https://OpenAIdom.com:443/api http://user@openaidom.com/ https://openaidom.com. \
  'https://openaidom.com#x' 'https://openaidom%2ecom/api' 'https://openaidom.com\x' \
  https://grafana.openaidom.com https://65.108.1.2/api https://65.108.1.2:8443 \
  https://OPENAIDOM.COM/ https://openaidom.com:8080/ 'https://staging.openaidom.com@openaidom.com' \
  'https://staging.openaidom.com\@openaidom.com/x' 'https://openaidom.com?x=staging.openaidom.com' \
  'https://%6fpenaidom.com' https://notopenaidom.com https://staging.openaidom.com.evil.com \
  https://xstaging.openaidom.com 'https://openaidom.com%00.staging.openaidom.com' 'https://%2e%2e' \
  https://169.254.169.254/ https://[2001:db8::1]/ ; do
  run_clean BASE_URL="${url}" "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
  assert_eq "${RUN_RC}" "2" "BASE_URL=${url} exits 2"
  assert_contains "${RUN_OUT}" "REFUSED" "BASE_URL=${url} prints a refusal naming the host"
done
run_clean BASE_URL=https://grafana.openaidom.com "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" refuse_production_target
assert_contains "${RUN_OUT}" "'grafana.openaidom.com'" "refusal names the offending host"
run_clean API_BASE_URL=https://openaidom.com/api "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "2" "API_BASE_URL on the production host exits 2"
run_clean CADDY_BASE_URL=https://www.openaidom.com "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "2" "CADDY_BASE_URL on the production host exits 2"
run_clean API_BASE_URL=https://openaidom.com/api -- bash "${GUARD_RUN}" "${GUARD}" refuse_production_target
assert_eq "${RUN_RC}" "2" "refuse_production_target alone also exits 2"
# Allowlisted hosts (normalisation: case, port, trailing dot, path, userinfo, brackets).
for url in http://localhost:3000 http://LOCALHOST/api http://127.0.0.1:3000/x 'http://[::1]:3000/x' 'http://[::1]' \
  http://host.docker.internal:3000 https://staging.openaidom.com https://STAGING.openaidom.com:443/api \
  https://staging.openaidom.com. https://api.staging.openaidom.com/x https://a.b.staging.openaidom.com \
  'https://user:pw@staging.openaidom.com/x' 'https://staging.openaidom.com#frag' 'https://staging%2eopenaidom.com' \
  localhost:3000; do
  run_clean BASE_URL="${url}" "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
  assert_eq "${RUN_RC}" "0" "BASE_URL=${url} is allowed"
done
run_clean BASE_URL= API_BASE_URL= "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" refuse_production_target
assert_eq "${RUN_RC}" "0" "empty URL variables are fine"
# ─── Staging missing (exit 3) ─────────────────────────────────────────────────
run_clean STUB_DIG_OUT= STUB_CURL_CODE=200 -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "3" "empty dig result exits 3"
assert_contains "${RUN_OUT}" "Staging is not provisioned" "missing DNS prints the not-provisioned message"
assert_contains "${RUN_OUT}" "infra/hetzner/docs/runbooks/recreate-staging.md" "message points at the runbook"

run_clean STUB_DIG_OUT=203.0.113.10 STUB_CURL_CODE=000 -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "3" "unreachable /health (curl 000) exits 3"
assert_contains "${RUN_OUT}" "Staging is not provisioned" "unreachable /health prints the not-provisioned message"

run_clean STUB_DIG_OUT=203.0.113.10 STUB_CURL_CODE=502 -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "3" "non-200 /health exits 3"

run_clean STUB_DIG_OUT=$'alias.example.net.' STUB_CURL_CODE=200 -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "3" "a CNAME-only dig answer (no address) exits 3"
run_clean "${STAGING_UP[@]}" -- bash -c 'PATH="$1"; source "$2"; require_staging_target' _ "/usr/bin-nonexistent" "${GUARD}"
assert_eq "${RUN_RC}" "3" "missing dig/curl exits 3"
assert_contains "${RUN_OUT}" "Cannot verify staging" "missing dig/curl prints a clear message"
run_clean "${STAGING_UP[@]}" REQUIRE_STAGING_HOST=example.com -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_contains "$(cat "${CALLS}")" "staging.openaidom.com" "REQUIRE_STAGING_HOST is ignored (always probes staging.openaidom.com)"
# ─── Staging present ──────────────────────────────────────────────────────────
run_clean "${STAGING_UP[@]}" HEROBIDS_ENV=staging API_BASE_URL=https://staging.openaidom.com/api -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "0" "staging present passes"
assert_contains "$(cat "${CALLS}")" "dig +short +time=3 +tries=1 staging.openaidom.com" "dig is asked about staging.openaidom.com"
assert_contains "$(cat "${CALLS}")" "https://staging.openaidom.com/health" "GET /health on staging is checked"

run_clean "${STAGING_UP[@]}" -- bash "${GUARD_RUN}" "${GUARD}" require_staging_target
assert_eq "${RUN_RC}" "0" "unset HEROBIDS_ENV and no URLs passes when staging is up"

# ─── Wiring: each script refuses production before doing anything else ───────
refuses_production() {
  local desc="$1"; shift
  run_clean "${STAGING_UP[@]}" -- "$@"
  assert_eq "${RUN_RC}" "2" "${desc}: exits 2"
  assert_eq "$(cat "${CALLS}")" "" "${desc}: no ssh/scp/terraform/curl/dig/docker call"
}

for script in autoscale-smoke-test.sh autoscale-capacity-trigger-test.sh autoscale-agent-trigger-test.sh; do
  refuses_production "${script} --env production" bash "${SHELL_TESTS}/${script}" --env production
  refuses_production "${script} without --env (defaults to production)" bash "${SHELL_TESTS}/${script}"
  refuses_production "${script} with exported HEROBIDS_ENV=production" \
    env HEROBIDS_ENV=production bash "${SHELL_TESTS}/${script}"
done

run_clean "${STAGING_UP[@]}" -- bash "${SHELL_TESTS}/autoscale-smoke-test.sh" --help
assert_eq "${RUN_RC}" "0" "autoscale-smoke-test.sh --help still works without --env"
assert_contains "${RUN_OUT}" "Only staging is accepted" "help documents the staging-only rule"

run_clean "${STAGING_UP[@]}" -- bash "${SHELL_TESTS}/autoscale-smoke-test.sh" -h
assert_eq "${RUN_RC}" "0" "autoscale-smoke-test.sh -h works as a real flag"
for script in autoscale-smoke-test.sh autoscale-capacity-trigger-test.sh autoscale-agent-trigger-test.sh; do
  # --help as the VALUE of --backend-env-file is not a help request: the guard must still run.
  run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/${script}" --env staging --backend-env-file --help
  assert_eq "${RUN_RC}" "3" "${script}: '--backend-env-file --help' does not skip the guard"
  run_clean "${STAGING_UP[@]}" -- bash "${SHELL_TESTS}/${script}" --env production --backend-env-file --help
  assert_eq "${RUN_RC}" "2" "${script}: '--env production --backend-env-file --help' still refuses production"
  run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/${script}" --help
  assert_eq "${RUN_RC}" "0" "${script}: a real --help flag still prints help"
done
run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/autoscale-smoke-test.sh" --env staging
assert_eq "${RUN_RC}" "3" "autoscale-smoke-test.sh --env staging exits 3 when staging is missing"
assert_eq "$(grep -c '^ssh\|^scp\|^terraform' "${CALLS}" || true)" "0" "missing staging: no ssh/scp/terraform call"

# An env file passed to the agent trigger test can export a production API_BASE_URL.
printf 'TEST_EMAIL=a@example.test\nTEST_PASSWORD=x\nAPI_BASE_URL=https://openaidom.com/api\n' >"${TEST_TMPDIR}/env.ops.prodlike"
run_clean "${STAGING_UP[@]}" -- bash "${SHELL_TESTS}/autoscale-agent-trigger-test.sh" --env staging \
  --env-file "${TEST_TMPDIR}/env.ops.prodlike" --backend-env-file "${TEST_TMPDIR}/none"
assert_eq "${RUN_RC}" "2" "agent trigger test: production API_BASE_URL from --env-file exits 2"
assert_eq "$(grep -c '^ssh\|^scp\|^terraform' "${CALLS}" || true)" "0" "agent trigger test: no ssh/scp/terraform call"

refuses_production "caddy-routing-smoke-test.sh https://openaidom.com" bash "${SHELL_TESTS}/caddy-routing-smoke-test.sh" https://openaidom.com
refuses_production "caddy-routing-smoke-test.sh BASE_URL=production" \
  env BASE_URL=https://www.openaidom.com bash "${SHELL_TESTS}/caddy-routing-smoke-test.sh"
run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/caddy-routing-smoke-test.sh"
assert_eq "${RUN_RC}" "3" "caddy-routing-smoke-test.sh exits 3 when staging is missing"

# ─── run-extra-tests.sh ───────────────────────────────────────────────────────
printf 'API_BASE_URL=https://openaidom.com/api\n' >"${TEST_TMPDIR}/env.ops.production"
for tier in 3 6; do
  refuses_production "run-extra-tests.sh --tier ${tier} with a production API_BASE_URL" \
    bash "${SHELL_TESTS}/run-extra-tests.sh" --tier "${tier}" --env-file "${TEST_TMPDIR}/env.ops.production"
done
refuses_production "run-extra-tests.sh --tier 4 with HEROBIDS_ENV=production in the env file" \
  bash -c 'printf "HEROBIDS_ENV=production\n" >"$1/env.ops.prod2"; exec bash "$2" --tier 4 --env-file "$1/env.ops.prod2"' \
  _ "${TEST_TMPDIR}" "${SHELL_TESTS}/run-extra-tests.sh"

assert_contains "${RUN_OUT}" "REFUSED" "run-extra-tests.sh refusal is the guard's message, not an unrelated failure"

# Staging missing: tier 6 is SKIPPED (not aborted), visible in the summary, exit 0, no stack started.
run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/run-extra-tests.sh" --tier 6 --env-file "${TEST_TMPDIR}/none"
assert_eq "${RUN_RC}" "0" "run-extra-tests.sh --tier 6 skips (exit 0) when staging is missing"
assert_contains "${RUN_OUT}" "SKIP" "skipped tier 6 is visible in the summary"
assert_contains "${RUN_OUT}" "staging stack not provisioned" "skip message says why"
assert_not_contains "$(cat "${CALLS}")" "docker" "tier 6 with staging missing starts no docker stack"
assert_not_contains "$(cat "${CALLS}")" "ssh" "tier 6 with staging missing makes no ssh call"
# `--all`-style selection (tiers 1-6) with staging missing must not abort before tier 1:
# the staging check is deferred, so tier 1 starts. (Tier 1 itself is not run to completion here:
# a stub runs in its place.)
STUB_ROOT="${TEST_TMPDIR}/stubroot"
STUB_TESTS="${STUB_ROOT}/scripts/shell/tests"
mkdir -p "${STUB_TESTS}"
ln -s "${REPO_ROOT}/scripts/shell/run" "${STUB_ROOT}/scripts/shell/run"
cp "${SHELL_TESTS}/run-extra-tests.sh" "${SHELL_TESTS}/_require-staging.sh" "${STUB_TESTS}/"
printf '#!/usr/bin/env bash\necho TIER1-STUB-RAN\n' >"${STUB_TESTS}/agent-bot-e2e-test.sh"
chmod +x "${STUB_TESTS}/agent-bot-e2e-test.sh"
run_clean STUB_DIG_OUT= -- bash "${STUB_TESTS}/run-extra-tests.sh" --tier 1,6 --env-file "${TEST_TMPDIR}/none"
assert_eq "${RUN_RC}" "0" "tiers 1+6 with staging missing: exit 0"
assert_contains "${RUN_OUT}" "TIER1-STUB-RAN" "tier 1 runs before the staging check can matter"
assert_contains "${RUN_OUT}" "PASS" "tier 1 reported PASS"
assert_contains "${RUN_OUT}" "SKIP" "tier 6 reported SKIP"
run_clean STUB_DIG_OUT= -- bash "${SHELL_TESTS}/run-extra-tests.sh" --tier 1 --dry-run
assert_eq "${RUN_RC}" "0" "dry-run tier 1 needs no staging"
assert_eq "$(grep -c '^dig' "${CALLS}" || true)" "0" "staging is not probed unless tier 6 is selected"
test_end
