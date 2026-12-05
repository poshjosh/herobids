# _require-staging.sh — Fail-closed guards for tests that must never touch production.
#
# Source this file; it defines functions and has no side effects on source.
#
#   refuse_production_target   Exit 2 unless every target URL is on the ALLOWLIST.
#                              Local-only checks, no network. Use it for tiers
#                              that create users/agents against API_BASE_URL.
#   staging_exists             Return 0 when the staging stack is up, else print why
#                              to stderr and return 1. Never exits.
#   require_staging_target     refuse_production_target, then exit 3 when
#                              staging_exists fails.
#
# Exit codes:
#   2  not an allowed target: HEROBIDS_ENV=production, or the host of API_BASE_URL /
#      BASE_URL / CADDY_BASE_URL is not on the allowlist. There is NO override flag.
#   3  staging stack is not provisioned (no A record, /health is not 200, or
#      dig/curl is not installed so it cannot be verified).
#
# Allowlist (an ALLOWLIST, not a denylist; unknown hosts are refused):
#   localhost, 127.0.0.1, ::1 / [::1], host.docker.internal,
#   staging.openaidom.com and *.staging.openaidom.com.
# Every other host is refused, including all other *.openaidom.com names
# (production, grafana., ...) and raw IPs other than 127.0.0.1.
# The host is normalised before comparing: lowercased; scheme, userinfo and
# everything from the first of / ? # \ removed; percent-decoded; port and a
# trailing dot removed. Empty/unset variables are skipped (the scripts' own
# defaults apply, and those are staging).
#
# Inputs (read at call time, so values sourced from an env file are honoured):
#   HEROBIDS_ENV, API_BASE_URL, BASE_URL, CADDY_BASE_URL
#
# `dig` and `curl` are resolved through PATH so tests can stub them.
#
# Known gaps (deliberately NOT guarded here; document-only):
#   Standalone tier scripts accept a production API_BASE_URL when run directly,
#   for example agent-trade-test.sh, bot-trade-test.sh, connection-cycle-test.sh
#   and the other API-driven *-test.sh scripts. Only run-extra-tests.sh guards
#   the tiered path (tiers 3-6). Do not run those scripts by hand against production.
_REQUIRE_STAGING_HOST="staging.openaidom.com"
_REQUIRE_STAGING_RECIPE="infra/hetzner/docs/runbooks/recreate-staging.md"

# _rs_host_of <url> [strict-slash] — print the normalised host, or nothing if it
# cannot be determined safely (callers treat an empty result as "refuse").
# By default the authority ends at the first / ? # \ (browser/WHATWG rule). With a
# second argument it ends only at / ? # (curl-style), so a backslash stays inside
# userinfo; refuse_production_target requires BOTH readings to be allowed.
_rs_host_of() {
  local host="$1" cut='[/?#\\]'
  [[ -z "${2:-}" ]] || cut='[/?#]'

  host="$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]')"
  # A NUL would be dropped by the decoder below and could splice labels together.
  [[ "${host}" != *%00* ]] || return 0
  host="${host#*://}"
  host="${host%%${cut}*}"    # authority ends at the first / ? # (and \)
  host="${host##*@}"         # userinfo
  if [[ "${host}" == *%* ]]; then
    host="$(printf '%b' "$(printf '%s' "${host}" | sed 's/%\([0-9a-f][0-9a-f]\)/\\x\1/g')")"
    host="$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]')"
  fi
  if [[ "${host}" == \[*\]* ]]; then   # [v6] or [v6]:port
    host="${host#\[}"
    host="${host%%\]*}"
  elif [[ "${host}" != *:*:* ]]; then  # not a bare IPv6 literal: drop :port
    host="${host%%:*}"
  fi
  host="${host%.}"
  printf '%s' "${host}"
}

# _rs_host_allowed <normalised-host> — 0 if on the allowlist.
_rs_host_allowed() {
  local host="$1"
  case "${host}" in
    localhost | 127.0.0.1 | ::1 | host.docker.internal | staging.openaidom.com) return 0 ;;
  esac
  # *.staging.openaidom.com: require plain DNS labels so decoded junk never matches.
  [[ "${host}" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+staging\.openaidom\.com$ ]]
}

refuse_production_target() {
  local env_value
  env_value="$(printf '%s' "${HEROBIDS_ENV:-}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${env_value}" == "production" ]]; then
    echo "REFUSED: HEROBIDS_ENV=production. This test must not run against production." >&2
    echo "Use --env staging (see ${_REQUIRE_STAGING_RECIPE}) or the local stack." >&2
    exit 2
  fi
  local var url host
  for var in API_BASE_URL BASE_URL CADDY_BASE_URL; do
    url="${!var:-}"
    [[ -n "${url}" ]] || continue
    host="$(_rs_host_of "${url}")"
    if _rs_host_allowed "${host}"; then
      host="$(_rs_host_of "${url}" strict-slash)"   # parser-differential check
    fi
    if ! _rs_host_allowed "${host}"; then
      echo "REFUSED: ${var}=${url} resolves to host '${host}', which is not an allowed test target." >&2
      echo "Allowed: localhost, 127.0.0.1, ::1, host.docker.internal, staging.openaidom.com, *.staging.openaidom.com." >&2
      echo "This test creates users/agents or churns infrastructure; it must not run against production." >&2
      exit 2
    fi
  done
}

staging_exists() {
  local host="${_REQUIRE_STAGING_HOST}" resolved status
  if ! command -v dig >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    echo "Cannot verify staging: 'dig' and 'curl' are both required but one is not installed." >&2
    return 1
  fi
  # Only an address answer counts (CNAME lines alone do not prove the name resolves).
  resolved="$(dig +short +time=3 +tries=1 "${host}" 2>/dev/null \
    | grep -E '^([0-9]{1,3}\.){3}[0-9]{1,3}$|^[0-9a-f]*:[0-9a-f:]+$' || true)"
  if [[ -z "${resolved}" ]]; then
    echo "Staging is not provisioned: ${host} has no DNS record. See ${_REQUIRE_STAGING_RECIPE}." >&2
    return 1
  fi
  status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${host}/health" 2>/dev/null || true)"
  if [[ "${status}" != "200" ]]; then
    echo "Staging is not provisioned: GET https://${host}/health returned '${status:-000}', expected 200. See ${_REQUIRE_STAGING_RECIPE}." >&2
    return 1
  fi
}

require_staging_target() {
  refuse_production_target
  staging_exists || exit 3
}
