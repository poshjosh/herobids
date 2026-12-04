#!/usr/bin/env bash
# =============================================================================
# Build a LOCAL-ONLY agent image whose skills repos resolve to local clones.
#
# Why: a platform agent installs external skills (`npx skills add owner/repo@skill`)
# from the skills repository's default branch on GitHub, so it cannot see commits
# that exist only in a local checkout. This script builds
# `herobids-agent:local-skills` FROM `herobids-agent:latest`, copies bare clones of
# the sibling skills repos into it and maps the GitHub URLs to them with a system
# git config (`url.<clone>.insteadOf`). The real `npx skills add` then runs
# unchanged against the local commits. Nothing is pushed; no shared service is
# touched. The CLI still reads the npm registry and skills.sh audit data as for
# every agent.
#
# Test/dev use only. Never push or deploy the resulting image.
#
# See docs/features/2026/12/04/001-skill-harness/000-roadmap.md section 2.4 and
# 001-skill-requirements.md sections 10 (P5) and 14.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

BASE_IMAGE="${BASE_IMAGE:-herobids-agent:latest}"
LOCAL_IMAGE="${LOCAL_IMAGE:-herobids-agent:local-skills}"
OPENAIDOM_SKILLS_DIR="${OPENAIDOM_SKILLS_DIR:-$REPO_ROOT/../openaidom-skills}"
TRADERTON_SKILLS_DIR="${TRADERTON_SKILLS_DIR:-$REPO_ROOT/../traderton-skills}"
COMPOSE_BASE=(-f docker-compose.yaml -f docker-compose.dev.yaml)

usage() {
  cat <<EOF
Usage: $(basename "$0") [build | apply | restore | --help]

  build    (default) Build ${LOCAL_IMAGE} FROM ${BASE_IMAGE} with bare clones of the
           local skills repos and the git insteadOf mapping.
  apply    Recreate the compose worker so it launches agents from ${LOCAL_IMAGE}
           (a temporary compose overlay sets AGENT_IMAGE; no repo file is changed).
  restore  Recreate the compose worker with the default image (${BASE_IMAGE}).
  --help   Show this help.

Environment overrides:
  OPENAIDOM_SKILLS_DIR  default: ../openaidom-skills (relative to the repo root)
  TRADERTON_SKILLS_DIR  default: ../traderton-skills
  BASE_IMAGE            default: herobids-agent:latest (build it first, e.g. via
                        scripts/shell/run/build-and-run.sh)
  LOCAL_IMAGE           default: herobids-agent:local-skills
  EXTRA_COMPOSE_FILES   optional extra compose overlays for apply and restore, as
                        build-and-run.sh takes them (for example "-f docker/xstack.override.yml")

Only COMMITTED state of the skills repos is cloned; commit locally first. Mapped
URLs: https://github.com/openaidom/skills.git, https://github.com/traderton/skills.git.

Typical flow:
  $(basename "$0") build && $(basename "$0") apply   # test against local commits
  $(basename "$0") restore                           # afterwards
EOF
}

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"; }
die() { log "ERROR: $1"; exit 1; }

require_tools() {
  command -v docker >/dev/null 2>&1 || die "docker not found"
  command -v git >/dev/null 2>&1 || die "git not found"
}

build_image() {
  require_tools
  [[ -d "$OPENAIDOM_SKILLS_DIR/.git" ]] || die "not a git checkout: $OPENAIDOM_SKILLS_DIR"
  [[ -d "$TRADERTON_SKILLS_DIR/.git" ]] || die "not a git checkout: $TRADERTON_SKILLS_DIR"
  docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 || die "base image $BASE_IMAGE not found; build it first"

  local ctx
  ctx="$(mktemp -d)"
  # Expand now: a function-local variable is out of scope when the EXIT trap runs.
  # shellcheck disable=SC2064
  trap "rm -rf '$ctx'" EXIT

  # Local bare clones: committed state only, no network, no push.
  git clone --bare --quiet "$OPENAIDOM_SKILLS_DIR" "$ctx/openaidom-skills.git"
  git clone --bare --quiet "$TRADERTON_SKILLS_DIR" "$ctx/traderton-skills.git"

  cat >"$ctx/Dockerfile" <<EOF
FROM ${BASE_IMAGE}
COPY openaidom-skills.git /opt/local-skills/openaidom/skills.git
COPY traderton-skills.git /opt/local-skills/traderton/skills.git
RUN git config --system safe.directory '*' && \\
    git config --system url./opt/local-skills/openaidom/skills.git.insteadOf https://github.com/openaidom/skills.git && \\
    git config --system url./opt/local-skills/traderton/skills.git.insteadOf https://github.com/traderton/skills.git
EOF

  log "Building ${LOCAL_IMAGE} FROM ${BASE_IMAGE}"
  log "  openaidom/skills -> $(git -C "$OPENAIDOM_SKILLS_DIR" rev-parse --short HEAD)"
  log "  traderton/skills -> $(git -C "$TRADERTON_SKILLS_DIR" rev-parse --short HEAD)"
  docker build -t "$LOCAL_IMAGE" "$ctx"
  log "Built ${LOCAL_IMAGE}. Run '$(basename "$0") apply' to point the worker at it."
}

# Compose substitutes variables from the dev env file, as build-and-run.sh does.
load_dev_env() {
  local env_file="$REPO_ROOT/.env.ops.dev"
  if [[ -f "$env_file" ]]; then
    set -a
    # shellcheck source=/dev/null
    source "$env_file"
    set +a
  fi
}

apply_overlay() {
  require_tools
  load_dev_env
  docker image inspect "$LOCAL_IMAGE" >/dev/null 2>&1 || die "$LOCAL_IMAGE not found; run 'build' first"
  # A temp directory, not `mktemp <template>.yml`: BSD (macOS) mktemp reuses one name for a template with a suffix,
  # so a second `apply` failed on the file left by the first.
  local overlay_dir overlay
  overlay_dir="$(mktemp -d)"
  overlay="$overlay_dir/local-skills.override.yml"
  # shellcheck disable=SC2064
  trap "rm -rf '$overlay_dir'" EXIT
  cat >"$overlay" <<EOF
# LOCAL TEST ONLY: launch agents from the derived image that resolves the skills repos to local clones.
services:
  worker:
    environment:
      AGENT_IMAGE: ${LOCAL_IMAGE}
EOF
  log "Recreating worker with AGENT_IMAGE=${LOCAL_IMAGE}"
  # EXTRA_COMPOSE_FILES: the same optional `-f <file>` overlays build-and-run.sh takes (for example the cross-stack
  # docker/xstack.override.yml), so recreating the worker keeps its boundary settings.
  # shellcheck disable=SC2086
  (cd "$REPO_ROOT" && docker compose "${COMPOSE_BASE[@]}" ${EXTRA_COMPOSE_FILES:-} -f "$overlay" up -d --no-deps worker)
}

restore_default() {
  require_tools
  load_dev_env
  log "Recreating worker with the default agent image"
  # shellcheck disable=SC2086
  (cd "$REPO_ROOT" && docker compose "${COMPOSE_BASE[@]}" ${EXTRA_COMPOSE_FILES:-} up -d --no-deps worker)
}

case "${1:-build}" in
  build) build_image ;;
  apply) apply_overlay ;;
  restore) restore_default ;;
  -h | --help | help) usage ;;
  *) usage >&2; exit 2 ;;
esac
