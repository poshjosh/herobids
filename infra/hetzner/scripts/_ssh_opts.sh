# _ssh_opts.sh — Shared SSH options and environment helpers for Herobids deploy scripts.
#
# Source this file in deploy scripts to get:
#   SSH_OPTS              SSH options string for use with ssh/scp commands.
#   HEROBIDS_SSH_KEY      Exported for child scripts to inherit.
#   HEROBIDS_ENV          Deployment environment: staging | production. Defaults to production
#                         when unset; destructive scripts call require_explicit_env and have
#                         NO default.
#   HEROBIDS_ENV_SOURCE   Where HEROBIDS_ENV came from: `default` (this helper applied the
#                         production default), `flag` (--env / parse_env_flag), or unset
#                         (the operator exported HEROBIDS_ENV themselves). Exported so child
#                         processes see it. require_explicit_env refuses `default`, so a
#                         shell that merely sourced this file (and therefore holds an
#                         exported HEROBIDS_ENV=production) can never wipe production by
#                         running reset.sh without --env. Deliberate
#                         `export HEROBIDS_ENV=staging` still counts as explicit.
#   COMPOSE_OVERLAY       Compose overlay filename for the current environment.
#   COMPOSE_OVERLAY_PATH  Full server-side path to the compose overlay.
#   compose_files()       Prints compose file arguments for docker compose commands.
#
# Environment variables:
#   HEROBIDS_SSH_KEY      Override path to SSH private key (optional).
#                          If not set, auto-detected from terraform.tfvars,
#                          falling back to ${HEROBIDS_ENV}.tfvars.
#   HEROBIDS_ENV          Deployment environment: staging | production (default: production
#                          for non-destructive scripts only; see above).
#
# Scripts that accept --env can call parse_env_flag() to set HEROBIDS_ENV.
# Ad-hoc ssh: set HEROBIDS_ENV BEFORE sourcing this file. The key is resolved at source time.
# When using --env, it MUST be the first argument (before any other flags):
#   Correct:   script.sh --env staging --skip-deploy
#   Incorrect: script.sh --skip-deploy --env staging

# ─── Terraform directory ─────────────────────────────────────────────────

: "${TF_DIR:="$(dirname "$(dirname "${BASH_SOURCE[0]}")")"}"
export TF_DIR

# Capture whether the user explicitly set HEROBIDS_SSH_KEY before auto-detection.
# If set, auto-detection is skipped entirely — the user's key always wins.
_HEROBIDS_SSH_KEY_USER_SET="${HEROBIDS_SSH_KEY:+1}"

# resolve_ssh_key — discover the SSH private key with environment-aware fallback.
# Precedence:
#   1. HEROBIDS_SSH_KEY env var explicitly set by user (captured at source time)
#   2. ssh_public_key_path from ${HEROBIDS_ENV}.tfvars (e.g., staging.tfvars, production.tfvars)
#   3. ssh_public_key_path from terraform.tfvars (generic fallback, no env-specific file)
# Sets global _HEROBIDS_SSH_KEY and rebuilds SSH_OPTS.
# Safe to call multiple times — re-resolves from tfvars on each call
# unless the user explicitly provided HEROBIDS_SSH_KEY.
#
# NOTE: ${HEROBIDS_ENV}.tfvars is checked BEFORE terraform.tfvars. Environments
# commonly use different deploy keys (e.g. staging.tfvars -> herobids_deploy_key,
# production.tfvars -> herobids_deploy_key_prod). If terraform.tfvars were checked
# first and happened to exist (e.g. as a leftover/default), production commands
# would silently resolve to the wrong key. See lessons-learnt.md.
resolve_ssh_key() {
  local _HEROBIDS_SSH_KEY
  # 1. User-provided override — always wins, skip all discovery
  if [[ "${_HEROBIDS_SSH_KEY_USER_SET:-}" == "1" ]]; then
    _HEROBIDS_SSH_KEY="${HEROBIDS_SSH_KEY:-}"
    SSH_OPTS="-o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new"
    if [[ -n "${_HEROBIDS_SSH_KEY}" && -f "${_HEROBIDS_SSH_KEY}" ]]; then
      SSH_OPTS="${SSH_OPTS} -i ${_HEROBIDS_SSH_KEY}"
    fi
    export HEROBIDS_SSH_KEY="${_HEROBIDS_SSH_KEY}"
    return
  fi

  # Fresh discovery from tfvars based on current HEROBIDS_ENV
  _HEROBIDS_SSH_KEY=""

  # 2. Try environment-specific tfvars first (e.g., staging.tfvars, production.tfvars)
  local _ENV_TFVARS="${TF_DIR}/${HEROBIDS_ENV}.tfvars"
  if [[ -f "${_ENV_TFVARS}" ]]; then
    local _PUB_KEY
    _PUB_KEY=$(grep -o 'ssh_public_key_path\s*=\s*"[^"]*"' "${_ENV_TFVARS}" 2>/dev/null \
      | cut -d'"' -f2 | sed 's|^~|'"${HOME}"'|')
    if [[ -n "${_PUB_KEY}" && -f "${_PUB_KEY}" ]]; then
      _HEROBIDS_SSH_KEY="${_PUB_KEY%.pub}"
    fi
  fi

  # 3. Fallback: generic terraform.tfvars (only used when no env-specific tfvars exists)
  if [[ -z "${_HEROBIDS_SSH_KEY}" ]] || [[ ! -f "${_HEROBIDS_SSH_KEY}" ]]; then
    local _TFVARS="${TF_DIR}/terraform.tfvars"
    if [[ -f "${_TFVARS}" ]]; then
      local _PUB_KEY
      _PUB_KEY=$(grep -o 'ssh_public_key_path\s*=\s*"[^"]*"' "${_TFVARS}" 2>/dev/null \
        | cut -d'"' -f2 | sed 's|^~|'"${HOME}"'|')
      if [[ -n "${_PUB_KEY}" && -f "${_PUB_KEY}" ]]; then
        _HEROBIDS_SSH_KEY="${_PUB_KEY%.pub}"
      fi
    fi
  fi

  # Rebuild SSH_OPTS from the resolved key
  SSH_OPTS="-o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new"
  if [[ -n "${_HEROBIDS_SSH_KEY}" && -f "${_HEROBIDS_SSH_KEY}" ]]; then
    SSH_OPTS="${SSH_OPTS} -i ${_HEROBIDS_SSH_KEY}"
  fi

  if [[ -z "${_HEROBIDS_SSH_KEY}" || ! -f "${_HEROBIDS_SSH_KEY}" ]]; then
    echo "WARNING: No SSH key found. Tried HEROBIDS_SSH_KEY, ${HEROBIDS_ENV}.tfvars, and terraform.tfvars." >&2
    echo "WARNING: SSH connections may fail. Set HEROBIDS_SSH_KEY or ensure ssh_public_key_path is set in a tfvars file." >&2
  fi

  export HEROBIDS_SSH_KEY="${_HEROBIDS_SSH_KEY}"
}

# ─── Environment selection ────────────────────────────────────────────────

# Remember whether the caller exported HEROBIDS_ENV before the production default
# below is applied; require_explicit_env (destructive scripts) needs to know.
# HEROBIDS_ENV_SOURCE=default marks a value this helper invented, and is exported with
# HEROBIDS_ENV so a later script in the same shell (or a child) cannot mistake it for
# an operator choice. A value inherited with SOURCE=default stays "default".
if [[ -z "${HEROBIDS_ENV:-}" ]]; then
  HEROBIDS_ENV="production"
  HEROBIDS_ENV_SOURCE="default"
fi
export HEROBIDS_ENV_SOURCE="${HEROBIDS_ENV_SOURCE:-}"
if [[ -z "${HEROBIDS_ENV_SOURCE}" ]]; then unset HEROBIDS_ENV_SOURCE; fi

case "${HEROBIDS_ENV}" in
  staging)    COMPOSE_OVERLAY="docker-compose.staging.yaml" ;;
  production) COMPOSE_OVERLAY="docker-compose.prod.yaml" ;;
  *)          echo "ERROR: Unknown HEROBIDS_ENV=${HEROBIDS_ENV}. Must be staging or production." >&2; exit 1 ;;
esac

COMPOSE_OVERLAY_PATH="/opt/herobids/${COMPOSE_OVERLAY}"

# compose_files — prints the compose file arguments for docker compose commands.
# Usage: docker compose $(compose_files) up -d
compose_files() {
  echo "-f docker-compose.yaml -f ${COMPOSE_OVERLAY_PATH}"
}

export HEROBIDS_ENV COMPOSE_OVERLAY COMPOSE_OVERLAY_PATH

# Resolve SSH key now that HEROBIDS_ENV is known
resolve_ssh_key

# require_explicit_env — guard for DESTRUCTIVE scripts (reset, destroy). The
# production default above is right for read/deploy scripts but wrong for ones
# that wipe data: a forgotten flag must never mean "production".
# Call right after sourcing this file, passing the script's arguments:
#   require_explicit_env "$@"
# Passes when the FIRST argument is --env/--env=*, or HEROBIDS_ENV is non-empty and
# HEROBIDS_ENV_SOURCE is not `default` (i.e. the operator exported it deliberately,
# not inherited from a shell that merely sourced this helper). --help/-h anywhere
# always passes so usage stays reachable. A non-leading --env is rejected because
# parse_env_flag only honours a leading one.
# Exits 1 with a message otherwise (nothing has run yet at that point).
require_explicit_env() {
  local _arg _has_env_flag=0 _has_help=0
  for _arg in "$@"; do
    case "${_arg}" in
      --help|-h) _has_help=1 ;;
      --env|--env=*) _has_env_flag=1 ;;
    esac
  done
  [[ "${_has_help}" == 1 ]] && return 0
  case "${1:-}" in
    --env|--env=*) return 0 ;;
  esac
  if [[ -n "${HEROBIDS_ENV:-}" && "${HEROBIDS_ENV_SOURCE:-}" != "default" ]]; then
    return 0
  fi
  if [[ "${_has_env_flag}" == 1 ]]; then
    echo "ERROR: --env must be the first argument (e.g. ${0##*/} --env staging --yes)." >&2
    exit 1
  fi
  echo "ERROR: ${0##*/} is destructive and requires an explicit environment." >&2
  echo "  Pass --env staging (or --env production) as the FIRST argument, or export HEROBIDS_ENV yourself." >&2
  if [[ "${HEROBIDS_ENV_SOURCE:-}" == "default" ]]; then
    echo "  HEROBIDS_ENV=${HEROBIDS_ENV:-} here is only the production default applied by sourcing _ssh_opts.sh, not an explicit choice." >&2
  fi
  echo "  There is no default — this guards against wiping the wrong environment." >&2
  exit 1
}
# parse_env_flag — parse --env <name> from the current argument list.
# Call this after sourcing _ssh_opts.sh, before your own arg parsing.
#
# IMPORTANT: --env must appear BEFORE any other flags (e.g., --skip-deploy, --yes).
# parse_env_flag stops scanning at the first non---env argument.
# Correct:   script.sh --env staging --skip-deploy
# Incorrect: script.sh --skip-deploy --env staging
#
# Usage: parse_env_flag "$@"; shift $((HEROBIDS_ENV_SHIFT)) 2>/dev/null || true
# Sets HEROBIDS_ENV and HEROBIDS_ENV_SHIFT (number of args consumed).
parse_env_flag() {
  HEROBIDS_ENV_SHIFT=0
  local _args=("$@")
  local _i=0
  while [[ $_i -lt ${#_args[@]} ]]; do
    case "${_args[$_i]}" in
      --env)
        _i=$((_i + 1))
        if [[ $_i -ge ${#_args[@]} || -z "${_args[$_i]}" ]]; then
          echo "ERROR: --env requires a value (staging or production)." >&2
          exit 1
        fi
        HEROBIDS_ENV="${_args[$_i]}"
        _i=$((_i + 1))
        ;;
      --env=*)
        HEROBIDS_ENV="${_args[$_i]#*=}"
        _i=$((_i + 1))
        ;;
      *)
        break
        ;;
    esac
  done
  HEROBIDS_ENV_SHIFT=$_i
  if [[ $_i -gt 0 ]]; then export HEROBIDS_ENV_SOURCE=flag; fi

  # Re-derive compose overlay from the (possibly updated) HEROBIDS_ENV
  case "${HEROBIDS_ENV}" in
    staging)    COMPOSE_OVERLAY="docker-compose.staging.yaml" ;;
    production) COMPOSE_OVERLAY="docker-compose.prod.yaml" ;;
    *)          echo "ERROR: Unknown HEROBIDS_ENV=${HEROBIDS_ENV}. Must be staging or production." >&2; exit 1 ;;
  esac
  COMPOSE_OVERLAY_PATH="/opt/herobids/${COMPOSE_OVERLAY}"
  export HEROBIDS_ENV COMPOSE_OVERLAY COMPOSE_OVERLAY_PATH

  # Re-resolve SSH key for the new environment
  resolve_ssh_key
}

# terraform_output — environment-aware terraform output wrapper.
# Usage: terraform_output [-raw] <output_name>
# Runs in a subshell from TF_DIR. Each environment's state lives at its own S3
# key (herobids/<env>/terraform.tfstate), and the key is fixed at `terraform
# init` time — `workspace select` alone does NOT switch environments. So this
# re-inits the backend for HEROBIDS_ENV on every call, then selects the
# workspace. Without this, outputs come from whichever key was last init'ed on
# this machine (e.g. env:/staging/herobids/production/... — a stale legacy
# state). See docs/bug-reports/2026/10/08/001-*.md.
# Each env gets its own TF_DATA_DIR (${TF_DIR}/.terraform-envs/<env>) instead of
# the shared ${TF_DIR}/.terraform. `init` validates the locally selected
# workspace against the new key, so re-initing the shared dir with a selection
# left over from the other env aborts ("Currently selected workspace
# "production" does not exist"), and re-initing it also repointed the operator's
# manual sessions. Same isolation as provision-staging.sh. Inherited
# TF_WORKSPACE / TF_CLI_ARGS* are unset so they cannot override the selection
# or inject arguments.
# See docs/bug-reports/2026/10/08/005-*.md.
# `workspace select` (never `new`, never output-first) is the existence check:
# `terraform output` in a missing workspace writes an empty state object to S3.
# Backend creds come from the environment; if TF_BACKEND_BUCKET is unset,
# ${TF_DIR}/.env.backend is sourced (inside the subshell only).
# Prints the output value to stdout; errors go to stderr.
terraform_output() {
  (
    # Source before cd: TF_DIR may be relative to the caller's cwd.
    if [[ -z "${TF_BACKEND_BUCKET:-}" && -f "${TF_DIR}/.env.backend" ]]; then
      set -a
      # shellcheck disable=SC1091
      source "${TF_DIR}/.env.backend"
      set +a
    fi
    cd "${TF_DIR}" || { echo "ERROR: Cannot access terraform directory ${TF_DIR}" >&2; exit 1; }
    [[ -n "${TF_BACKEND_BUCKET:-}" && -n "${TF_BACKEND_REGION:-}" ]] || {
      echo "ERROR: TF_BACKEND_BUCKET / TF_BACKEND_REGION not set (and not found in ${TF_DIR}/.env.backend)." >&2
      echo "Provide S3 backend credentials (e.g. --backend-env-file .env.backend)." >&2
      exit 1
    }
    local init_args=(-input=false -reconfigure
      "-backend-config=bucket=${TF_BACKEND_BUCKET}"
      "-backend-config=key=herobids/${HEROBIDS_ENV}/terraform.tfstate"
      "-backend-config=region=${TF_BACKEND_REGION}"
    )
    if [[ -n "${TF_BACKEND_DYNAMODB_TABLE:-}" ]]; then
      init_args+=("-backend-config=dynamodb_table=${TF_BACKEND_DYNAMODB_TABLE}")
    fi
    # Relative to TF_DIR (we cd'ed above). Gitignored.
    export TF_DATA_DIR=".terraform-envs/${HEROBIDS_ENV}"
    unset TF_WORKSPACE TF_CLI_ARGS TF_CLI_ARGS_init TF_CLI_ARGS_workspace TF_CLI_ARGS_output
    terraform init "${init_args[@]}" >/dev/null || {
      echo "ERROR: terraform init failed for backend key herobids/${HEROBIDS_ENV}/terraform.tfstate (TF_DATA_DIR=${TF_DIR}/${TF_DATA_DIR})." >&2
      exit 1
    }
    terraform workspace select "${HEROBIDS_ENV}" >/dev/null 2>&1 || {
      echo "ERROR: Terraform workspace '${HEROBIDS_ENV}' does not exist." >&2
      echo "Run provision.sh --env ${HEROBIDS_ENV} first to create it." >&2
      exit 1
    }
    terraform output "$@"
  )
}

# resolve_ssh_key is kept defined — parse_env_flag() calls it
# when --env overrides HEROBIDS_ENV at runtime.
# Local variables inside the function are already scoped with `local`.
