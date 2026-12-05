#!/usr/bin/env bash
# test-require-explicit-env.sh — Destructive scripts (reset.sh, reset-and-run.sh,
# destroy.sh) must NOT default to production: they need --env or an exported
# HEROBIDS_ENV. Non-destructive scripts (logs.sh) keep the production default.
#
# Runs copies of the scripts in a mock tree with ssh/scp/terraform stubs that
# only record their calls; nothing real is contacted.
#
# Run: bash infra/hetzner/scripts/tests/test-require-explicit-env.sh
set -euo pipefail
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS_DIR="$(cd "${TESTS_DIR}/.." && pwd)"
source "${TESTS_DIR}/test-harness.sh"
TEST_TMPDIR="$(create_test_tmpdir)"
trap 'rm -rf "${TEST_TMPDIR}"' EXIT
SUITE_FAILED=0
MOCK_ROOT="$(cd "${TEST_TMPDIR}" && pwd)"
MOCK_SCRIPTS="${MOCK_ROOT}/infra/hetzner/scripts"
MOCK_BIN="${MOCK_ROOT}/bin"
CALLS="${MOCK_ROOT}/calls.log"
mkdir -p "${MOCK_SCRIPTS}" "${MOCK_BIN}"
cp "${SCRIPTS_DIR}/reset.sh" "${SCRIPTS_DIR}/reset-and-run.sh" "${SCRIPTS_DIR}/destroy.sh" \
  "${SCRIPTS_DIR}/logs.sh" "${SCRIPTS_DIR}/_ssh_opts.sh" "${MOCK_SCRIPTS}/"
: > "${MOCK_ROOT}/infra/hetzner/staging.tfvars"
: > "${MOCK_ROOT}/infra/hetzner/production.tfvars"
cat > "${MOCK_ROOT}/ops.env" <<'ENVF'
ADMIN_EMAIL=a@example.com
ADMIN_PASSWORD=pw
AUTH_EMAIL=u@example.com
AUTH_PASSWORD=pw
SETUP_DISPLAY_NAME=Tester
ENVF
cp "${MOCK_ROOT}/ops.env" "${MOCK_ROOT}/.env.ops.staging"
cp "${MOCK_ROOT}/ops.env" "${MOCK_ROOT}/.env.ops.production"
for tool in ssh scp terraform; do
  cat > "${MOCK_BIN}/${tool}" <<'STUB'
#!/usr/bin/env bash
printf '%s %s\n' "$(basename "$0")" "$*" >> "${STUB_CALLS}"
exit 0
STUB
  chmod +x "${MOCK_BIN}/${tool}"
done
# run_script <script> <stdin> [VAR=value ...] -- [args...]
# HEROBIDS_ENV is scrubbed unless passed as a VAR=value.
run_script() {
  local script="$1" stdin="$2"; shift 2
  local envs=()
  while [[ "$1" != "--" ]]; do envs+=("$1"); shift; done
  shift
  : > "${CALLS}"
  RUN_EXIT=0
  RUN_OUTPUT="$(printf '%s' "${stdin}" | env -u HEROBIDS_ENV -u HEROBIDS_ENV_SOURCE -u TF_DATA_DIR ${envs[@]+"${envs[@]}"} \
    PATH="${MOCK_BIN}:${PATH}" STUB_CALLS="${CALLS}" HEROBIDS_SSH_KEY=/dev/null \
    bash "${MOCK_SCRIPTS}/${script}" "$@" 2>&1)" || RUN_EXIT=$?
  RUN_CALLS="$(cat "${CALLS}")"
}
MSG="requires an explicit environment"
# ═════════════════════════════════════════════════════════════════════════════
test_begin "reset.sh — explicit environment required"
run_script reset.sh "" -- --yes 1.2.3.4
assert_neq "${RUN_EXIT}" "0" "no env: exits non-zero"
assert_contains "${RUN_OUTPUT}" "${MSG}" "no env: clear message"
assert_eq "${RUN_CALLS}" "" "no env: no ssh/scp/terraform call (nothing wiped)"
run_script reset.sh "" -- --yes --seed
assert_neq "${RUN_EXIT}" "0" "no env, no IP: still exits non-zero with the env message"
assert_contains "${RUN_OUTPUT}" "${MSG}" "no env, no IP: env message, not an IP error"
assert_eq "${RUN_CALLS}" "" "no env, no IP: no commands run"
run_script reset.sh "" HEROBIDS_ENV= -- --yes 1.2.3.4
assert_neq "${RUN_EXIT}" "0" "HEROBIDS_ENV set but empty: exits non-zero"
assert_eq "${RUN_CALLS}" "" "HEROBIDS_ENV set but empty: no commands run"
run_script reset.sh "" -- --env staging --yes 1.2.3.4
assert_eq "${RUN_EXIT}" "0" "--env staging: proceeds"
assert_contains "${RUN_CALLS}" "ssh " "--env staging: reaches ssh"
assert_contains "${RUN_OUTPUT}" "Resetting staging server" "--env staging: targets staging"
run_script reset.sh "" -- --env=production --yes 1.2.3.4
assert_eq "${RUN_EXIT}" "0" "--env=production: proceeds"
assert_contains "${RUN_OUTPUT}" "Resetting production server" "--env=production: targets production"
run_script reset.sh "" HEROBIDS_ENV=staging -- --yes 1.2.3.4
assert_eq "${RUN_EXIT}" "0" "exported HEROBIDS_ENV=staging: proceeds"
assert_contains "${RUN_OUTPUT}" "Resetting staging server" "exported HEROBIDS_ENV: targets staging"
run_script reset.sh "" -- --help
assert_eq "${RUN_EXIT}" "0" "--help without env: exits 0"
assert_contains "${RUN_OUTPUT}" "Usage:" "--help without env: prints usage"
assert_eq "${RUN_CALLS}" "" "--help without env: no commands run"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "reset-and-run.sh — explicit environment required"
RR=(--env-file "${MOCK_ROOT}/ops.env" 1.2.3.4)
run_script reset-and-run.sh "y"$'\n' -- "${RR[@]}"
assert_neq "${RUN_EXIT}" "0" "no env: exits non-zero"
assert_contains "${RUN_OUTPUT}" "${MSG}" "no env: clear message"
assert_eq "${RUN_CALLS}" "" "no env: no ssh/scp/terraform call"
# Answer 'n' at the first prompt so the explicit-env cases stop before any ssh.
run_script reset-and-run.sh "n"$'\n' -- --env staging "${RR[@]}"
assert_eq "${RUN_EXIT}" "0" "--env staging: reaches the confirmation prompt"
assert_contains "${RUN_OUTPUT}" "Environment: staging" "--env staging: targets staging"
assert_not_contains "${RUN_OUTPUT}" "${MSG}" "--env staging: no env error"
assert_eq "${RUN_CALLS}" "" "--env staging: declined prompt runs no commands"
run_script reset-and-run.sh "n"$'\n' HEROBIDS_ENV=production -- "${RR[@]}"
assert_eq "${RUN_EXIT}" "0" "exported HEROBIDS_ENV=production: reaches the prompt"
assert_contains "${RUN_OUTPUT}" "Environment: production" "exported HEROBIDS_ENV: targets production"
run_script reset-and-run.sh "" -- --help
assert_eq "${RUN_EXIT}" "0" "--help without env: exits 0"
assert_contains "${RUN_OUTPUT}" "reset-and-run.sh" "--help without env: prints usage"
assert_eq "${RUN_CALLS}" "" "--help without env: no commands run"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "destroy.sh — shared helper keeps its guard"
run_script destroy.sh "" -- --var-file staging.tfvars --yes
assert_neq "${RUN_EXIT}" "0" "no env: exits non-zero"
assert_contains "${RUN_OUTPUT}" "${MSG}" "no env: clear message"
assert_eq "${RUN_CALLS}" "" "no env: no terraform call"
run_script destroy.sh "" -- --help
assert_eq "${RUN_EXIT}" "0" "--help without env: exits 0"
assert_eq "${RUN_CALLS}" "" "--help without env: no terraform call"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "non-destructive scripts keep the production default"
run_script logs.sh "" -- 1.2.3.4
assert_not_contains "${RUN_OUTPUT}" "${MSG}" "logs.sh without env: no explicit-env requirement"
test_end || SUITE_FAILED=1
# run_snippet <bash-snippet> [VAR=value ...]  — runs a snippet in ONE shell, so
# sourcing the helper and then invoking a script mimics an operator's session.
run_snippet() {
  local snippet="$1"; shift
  : > "${CALLS}"
  RUN_EXIT=0
  RUN_OUTPUT="$(env -u HEROBIDS_ENV -u HEROBIDS_ENV_SOURCE -u TF_DATA_DIR "$@" \
    PATH="${MOCK_BIN}:${PATH}" STUB_CALLS="${CALLS}" HEROBIDS_SSH_KEY=/dev/null \
    MOCK_SCRIPTS="${MOCK_SCRIPTS}" bash -c "${snippet}" </dev/null 2>&1)" || RUN_EXIT=$?
  RUN_CALLS="$(cat "${CALLS}")"
}
# ═════════════════════════════════════════════════════════════════════════════
test_begin "inherited production default from sourcing _ssh_opts.sh is not explicit"
run_snippet 'source "${MOCK_SCRIPTS}/_ssh_opts.sh"; bash "${MOCK_SCRIPTS}/reset.sh" --yes 1.2.3.4'
assert_neq "${RUN_EXIT}" "0" "source helper then reset.sh without --env: refused"
assert_contains "${RUN_OUTPUT}" "${MSG}" "source helper then reset.sh: explicit-env message"
assert_contains "${RUN_OUTPUT}" "only the production default" "message explains the inherited default"
assert_eq "${RUN_CALLS}" "" "source helper then reset.sh: no ssh/scp/terraform call (no side effects)"
run_snippet 'source "${MOCK_SCRIPTS}/_ssh_opts.sh"; echo "src=${HEROBIDS_ENV_SOURCE:-}"; bash "${MOCK_SCRIPTS}/destroy.sh" --var-file staging.tfvars --yes'
assert_contains "${RUN_OUTPUT}" "src=default" "helper exports HEROBIDS_ENV_SOURCE=default when applying the default"
assert_neq "${RUN_EXIT}" "0" "source helper then destroy.sh without --env: refused"
assert_eq "${RUN_CALLS}" "" "source helper then destroy.sh: no terraform call"
run_snippet 'source "${MOCK_SCRIPTS}/_ssh_opts.sh"; bash "${MOCK_SCRIPTS}/reset.sh" --env staging --yes 1.2.3.4'
assert_eq "${RUN_EXIT}" "0" "source helper then reset.sh --env staging: child with explicit --env works"
assert_contains "${RUN_OUTPUT}" "Resetting staging server" "child with --env targets staging"
run_snippet 'source "${MOCK_SCRIPTS}/_ssh_opts.sh"; bash "${MOCK_SCRIPTS}/reset.sh" --env staging --yes 1.2.3.4; bash "${MOCK_SCRIPTS}/reset.sh" --yes 1.2.3.4'
assert_contains "${RUN_OUTPUT}" "${MSG}" "a prior --env run does not make a later flagless run explicit"
run_script reset.sh "" HEROBIDS_ENV=staging -- --yes 1.2.3.4
assert_eq "${RUN_EXIT}" "0" "operator-exported HEROBIDS_ENV=staging: still works"
assert_contains "${RUN_OUTPUT}" "Resetting staging server" "exported HEROBIDS_ENV=staging targets staging"
run_script reset.sh "" HEROBIDS_ENV=staging HEROBIDS_ENV_SOURCE=flag -- --yes 1.2.3.4
assert_eq "${RUN_EXIT}" "0" "HEROBIDS_ENV_SOURCE=flag from a parent --env: accepted"
run_script reset.sh "" HEROBIDS_ENV=production HEROBIDS_ENV_SOURCE=default -- --yes 1.2.3.4
assert_neq "${RUN_EXIT}" "0" "HEROBIDS_ENV_SOURCE=default: refused"
assert_eq "${RUN_CALLS}" "" "HEROBIDS_ENV_SOURCE=default: no commands run"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "--env must be the first argument"
run_script reset.sh "" -- --yes --env staging 1.2.3.4
assert_neq "${RUN_EXIT}" "0" "reset.sh --yes --env staging: refused"
assert_contains "${RUN_OUTPUT}" "--env must be the first argument" "clear message"
assert_not_contains "${RUN_OUTPUT}" "Unknown option" "no confusing Unknown option error"
assert_eq "${RUN_CALLS}" "" "no commands run"
run_script destroy.sh "" -- --var-file staging.tfvars --env=staging
assert_contains "${RUN_OUTPUT}" "--env must be the first argument" "destroy.sh: non-leading --env= refused"
assert_eq "${RUN_CALLS}" "" "destroy.sh: no terraform call"
run_script reset.sh "" HEROBIDS_ENV=staging -- --yes --env staging 1.2.3.4
assert_not_contains "${RUN_OUTPUT}" "must be the first argument" "non-leading --env but env exported: guard passes (satisfied another way)"
run_script reset.sh "" -- --yes --help
assert_eq "${RUN_EXIT}" "0" "--help after other flags: still works"
assert_eq "${RUN_CALLS}" "" "--help: no commands run"
run_script reset.sh "" -- -h
assert_eq "${RUN_EXIT}" "0" "-h alone: works"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
echo "TF_BACKEND_BUCKET=test-bucket" > "${MOCK_ROOT}/backend.env"
test_begin "destroy.sh — production acknowledgement and staging proceed"
run_script destroy.sh "" -- --env production --yes --backend-env-file "${MOCK_ROOT}/backend.env"
assert_neq "${RUN_EXIT}" "0" "production without ack flag: refused"
assert_contains "${RUN_OUTPUT}" "--i-understand-this-is-production" "production: names the ack flag"
assert_not_contains "${RUN_CALLS}" "terraform" "production without ack: no terraform call at all"
run_script destroy.sh "" -- --env staging --yes --backend-env-file "${MOCK_ROOT}/backend.env"
assert_contains "${RUN_CALLS}" "terraform init" "staging: proceeds to terraform init"
assert_contains "${RUN_CALLS}" "herobids/staging/terraform.tfstate" "staging: init targets the staging state key"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "reset-and-run.sh — env file follows --env"
run_script reset-and-run.sh "n"$'\n' -- --env production --env-file "${MOCK_ROOT}/.env.ops.production" 1.2.3.4
assert_contains "${RUN_OUTPUT}" "Env file:    ${MOCK_ROOT}/.env.ops.production" "explicit prod env-file reported"
# Default env file: no --env-file at all.
run_script reset-and-run.sh "n"$'\n' -- --env production 1.2.3.4
assert_contains "${RUN_OUTPUT}" "Env file:    ${MOCK_ROOT}/.env.ops.production" "--env production: banner reports .env.ops.production"
assert_not_contains "${RUN_OUTPUT}" ".env.ops.staging" "--env production: staging file not used"
run_script reset-and-run.sh "n"$'\n' -- --env staging 1.2.3.4
assert_contains "${RUN_OUTPUT}" "Env file:    ${MOCK_ROOT}/.env.ops.staging" "--env staging: banner reports .env.ops.staging"
assert_not_contains "${RUN_OUTPUT}" ".env.ops.production" "--env staging: production file not used"
test_end || SUITE_FAILED=1
# ═════════════════════════════════════════════════════════════════════════════
test_begin "reset-and-run.sh — forwards --env to reset.sh"
FWD_ROOT="${MOCK_ROOT}/fwd"
mkdir -p "${FWD_ROOT}/infra/hetzner/scripts"
cp "${SCRIPTS_DIR}/reset-and-run.sh" "${SCRIPTS_DIR}/_ssh_opts.sh" "${FWD_ROOT}/infra/hetzner/scripts/"
cp "${MOCK_ROOT}/ops.env" "${FWD_ROOT}/.env.ops.production"
: > "${FWD_ROOT}/infra/hetzner/production.tfvars"
cat > "${FWD_ROOT}/infra/hetzner/scripts/reset.sh" <<'STUB'
#!/usr/bin/env bash
printf 'reset.sh %s\n' "$*" >> "${STUB_CALLS}"
exit 1
STUB
chmod +x "${FWD_ROOT}/infra/hetzner/scripts/reset.sh"
# ssh stub that returns valid server auth URLs for the pre-flight grep.
cat > "${MOCK_BIN}/ssh" <<'STUB'
#!/usr/bin/env bash
printf 'ssh %s\n' "$*" >> "${STUB_CALLS}"
case "$*" in
  *AUTH_*) printf 'AUTH_PUBLIC_BASE_URL=https://example.com\nAUTH_FRONTEND_ORIGIN=https://example.com\n' ;;
esac
exit 0
STUB
: > "${CALLS}"
RUN_EXIT=0
RUN_OUTPUT="$(printf 'y\nI agree to delete active deployment\n' | env -u HEROBIDS_ENV -u HEROBIDS_ENV_SOURCE \
  PATH="${MOCK_BIN}:${PATH}" STUB_CALLS="${CALLS}" HEROBIDS_SSH_KEY=/dev/null \
  bash "${FWD_ROOT}/infra/hetzner/scripts/reset-and-run.sh" --env production 1.2.3.4 2>&1)" || RUN_EXIT=$?
RUN_CALLS="$(cat "${CALLS}")"
assert_contains "${RUN_CALLS}" "reset.sh --env production --yes --seed 1.2.3.4" "reset.sh receives --env production"
test_end || SUITE_FAILED=1
exit "${SUITE_FAILED}"
