#!/usr/bin/env bash
# run-nomad-it.sh — runs the gated Nomad update-path integration test against a DISPOSABLE local Nomad.
#
# Exercises the REAL NomadRuntimeAdapter (update path: startCandidate, transferWorkspace, handover, retire,
# removeAgentRuntimes, candidate sweep) against a throwaway Nomad server+client running in Docker with the docker
# driver, and a test agent image built from node:22-alpine so the real busybox `tar` and `sh` are used.
# Plan: docs/features/2026/11/29/001-agent-update/001-plan.md (R5 step 4).
#
# What it creates (names start with hb-nomad-it, containers and images carry the label hb-nomad-it.run=<run id>):
#   - container hb-nomad-it-nomad          (hashicorp/nomad, privileged, docker socket mounted, 127.0.0.1:14646)
#   - image hb-nomad-it-agent:<run id>     (node:22-alpine, CMD keeps running, /workspace writable, not :latest)
#   - image hb-nomad-it-exit:<run id>      (same image, but the task exits at once; "ended before ready" path)
#   - allocation containers agent-<uuid>-<alloc> started by Nomad through the docker socket
#   - a data dir /tmp/hb-nomad-it.XXXXXX  (mode 700, bind-mounted at the same path so Nomad's alloc dirs resolve)
#   - datacenter hb-nomad-it               (the test uses it, so it cannot place jobs on any other Nomad)
#
# SAFETY: it never touches the herobids-nomad-dev cluster, port 4646, or any compose service. It binds only
# 127.0.0.1:<port>, refuses port 4646 and ports below 1024, refuses to start when the port or the container name is
# taken, and the test itself refuses a non-loopback address or port 4646.
#
# SHARED DOCKER DAEMON: the Nomad docker driver reaps "dangling" containers, i.e. every RUNNING container on the
# daemon that carries the label com.hashicorp.nomad.alloc_id and is not tracked by that Nomad client (default: scan
# every 5m, grace 5m). A disposable Nomad on the same daemon as a dev Nomad would kill the dev allocations, and a
# dev Nomad would kill ours. So this script:
#   - generates the disposable Nomad config with gc { container = true, image = false, dangling_containers
#     { enabled = false } } (it never reaps and never removes images), and
#   - REFUSES TO START while any running container carries com.hashicorp.nomad.alloc_id (another Nomad client
#     shares the daemon), unless --allow-shared-docker is given. With that flag our Nomad still touches nothing of
#     the other one, but the other Nomad's reaper can kill OUR allocation containers once they are older than its
#     creation_grace, which fails a long run. Only use the flag when you know the other Nomad has the reaper off.
#
# TEARDOWN: an EXIT/INT/TERM trap (active only after the preflight passed, so a refused second invocation destroys
# nothing) (1) stops vitest, (2) purges every Nomad job through the API, (3) removes the Nomad container, (4) removes
# the allocation containers of this run one at a time, (5) removes the data dir and the build dir. Images are kept
# (so a rerun reuses the layers) unless --remove-images is given; then only the images this run built, and the Nomad
# image only if this run pulled it, are removed. A SIGKILLed run leaves objects behind: run with --cleanup.
#
# Usage:
#   scripts/shell/tests/run-nomad-it.sh [--allow-shared-docker] [--remove-images] [-- <extra vitest args>]
#   scripts/shell/tests/run-nomad-it.sh --cleanup [--remove-images]
#
# Env:
#   NOMAD_IMAGE          Nomad image (default: hashicorp/nomad:1.9.7, the version the infra pins)
#   NOMAD_IT_PORT        Host port on 127.0.0.1 (integer >= 1024, not 4646; default: 14646)
#   NOMAD_IT_TIMEOUT_MIN Overall watchdog in minutes (default: 40); vitest is killed and teardown runs
#
# Exit code: the vitest exit code, 124 on watchdog timeout, or 1 for a setup failure.

# shellcheck disable=SC2329 # teardown and its helpers are invoked through the EXIT trap
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

NOMAD_IMAGE="${NOMAD_IMAGE:-hashicorp/nomad:1.9.7}"
NOMAD_IT_PORT="${NOMAD_IT_PORT:-14646}"
NOMAD_IT_TIMEOUT_MIN="${NOMAD_IT_TIMEOUT_MIN:-40}"
NOMAD_DC="hb-nomad-it"
NOMAD_NAME="hb-nomad-it-nomad"
NOMAD_ALLOC_LABEL="com.hashicorp.nomad.alloc_id"
RUN_ID="$(date +%Y%m%d%H%M%S)-$$"
AGENT_IMAGE="hb-nomad-it-agent:${RUN_ID}"
EXIT_IMAGE="hb-nomad-it-exit:${RUN_ID}"
ADDR="http://127.0.0.1:${NOMAD_IT_PORT}"
DATA_DIR=""
BUILD_DIR=""
REMOVE_IMAGES=0
ALLOW_SHARED_DOCKER=0
CLEANUP_MODE=0
VITEST_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --remove-images) REMOVE_IMAGES=1 ;;
    --allow-shared-docker) ALLOW_SHARED_DOCKER=1 ;;
    --cleanup) CLEANUP_MODE=1 ;;
    --) shift; VITEST_ARGS=("$@"); break ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done

log() { echo "[nomad-it] $*"; }
die() { echo "[nomad-it] ERROR: $*" >&2; exit 1; }

command -v docker > /dev/null || die "docker is required"
docker info > /dev/null 2>&1 || die "the docker daemon is not reachable"

# Removes one container at a time; a bulk `docker rm` once failed against this daemon.
remove_container() {
  docker rm -f -v "$1" > /dev/null 2>&1 || docker rm -f "$1" > /dev/null 2>&1 || log "could not remove container $1"
}

# Removes a data dir created by this script. Root-owned files from the privileged container are removed by a
# throwaway container (no pull, no network) when a plain rm cannot.
remove_data_dir() {
  local dir="$1" helper_image="${2:-}"
  case "${dir}" in /tmp/hb-nomad-it.*|/tmp/hb-nomad-it-*) ;; *) return 0 ;; esac
  [ -d "${dir}" ] && [ ! -L "${dir}" ] || return 0
  rm -rf "${dir}" 2> /dev/null
  if [ -d "${dir}" ] && [ -n "${helper_image}" ]; then
    docker run --rm --pull=never --network none -v "${dir}:/clean" "${helper_image}" \
      sh -c 'rm -rf /clean/* /clean/.[!.]* 2>/dev/null; true' > /dev/null 2>&1 || true
    rm -rf "${dir}" 2> /dev/null
  fi
  if [ -d "${dir}" ]; then log "data dir ${dir} could not be removed; remove it by hand"; fi
}

# ── --cleanup: leftovers of SIGKILLed runs, only objects named or labelled hb-nomad-it ───────────────────────

cleanup_leftovers() {
  local pid
  pid="$(docker inspect -f '{{index .Config.Labels "hb-nomad-it.pid"}}' "${NOMAD_NAME}" 2> /dev/null || true)"
  if [ -n "${pid}" ] && kill -0 "${pid}" 2> /dev/null; then
    die "a run is still in progress (pid ${pid}); stop it first"
  fi
  local images ids id image pass
  images="$(docker images --format '{{.Repository}}:{{.Tag}}' 2> /dev/null | grep -E '^hb-nomad-it-(agent|exit):' || true)"
  # The Nomad container first, so it cannot restart anything while the allocation containers are removed.
  for id in $(docker ps -aq --filter "name=^${NOMAD_NAME}\$" 2> /dev/null); do remove_container "${id}"; done
  for pass in 1 2; do
    for id in $({
      docker ps -aq --filter "label=hb-nomad-it.run"
      docker ps -aq --filter "name=^hb-nomad-it-"
      for image in ${images}; do docker ps -aq --filter "ancestor=${image}"; done
    } 2> /dev/null | sort -u); do
      remove_container "${id}"
    done
    [ "${pass}" = "1" ] && sleep 1
  done
  local helper_image dir
  helper_image="$(echo "${images}" | head -1)"
  for dir in /tmp/hb-nomad-it.* /tmp/hb-nomad-it-*; do remove_data_dir "${dir}" "${helper_image}"; done
  if [ "${REMOVE_IMAGES}" = "1" ]; then
    for image in ${images}; do docker rmi "${image}" > /dev/null 2>&1 || log "could not remove image ${image}"; done
  fi
  log "cleanup done"
}

if [ "${CLEANUP_MODE}" = "1" ]; then
  cleanup_leftovers
  exit 0
fi

command -v curl > /dev/null || die "curl is required"
command -v jq > /dev/null || die "jq is required"
command -v pnpm > /dev/null || die "pnpm is required"

[[ "${NOMAD_IT_PORT}" =~ ^[0-9]+$ ]] || die "NOMAD_IT_PORT must be an integer, got '${NOMAD_IT_PORT}'"
[ "$((10#${NOMAD_IT_PORT}))" -ge 1024 ] && [ "$((10#${NOMAD_IT_PORT}))" -le 65535 ] || die "NOMAD_IT_PORT must be between 1024 and 65535"
[ "$((10#${NOMAD_IT_PORT}))" -ne 4646 ] || die "port 4646 is reserved for the shared dev cluster; use another port"
[[ "${NOMAD_IT_TIMEOUT_MIN}" =~ ^[0-9]+$ ]] && [ "$((10#${NOMAD_IT_TIMEOUT_MIN}))" -ge 1 ] || die "NOMAD_IT_TIMEOUT_MIN must be a positive integer"

# ── Teardown (installed before anything is created, inert until the preflight passed) ────────────────────────

OWNED=0            # 1 only after the preflight passed: before that, teardown must not remove anything
NOMAD_CID=""       # id of the Nomad container this run started
BUILT_AGENT=0
BUILT_EXIT=0
PULLED_NOMAD=0
VITEST_PID=""
TIMED_OUT=0

# Containers of THIS run: by the run label (images carry it, containers inherit it) and by the per-run images.
list_run_containers() {
  { docker ps -aq --filter "label=hb-nomad-it.run=${RUN_ID}"
    if [ "${BUILT_AGENT}" = "1" ]; then docker ps -aq --filter "ancestor=${AGENT_IMAGE}"; fi
    if [ "${BUILT_EXIT}" = "1" ]; then docker ps -aq --filter "ancestor=${EXIT_IMAGE}"; fi
  } 2> /dev/null | sort -u
}

running_alloc_containers() {
  { if [ "${BUILT_AGENT}" = "1" ]; then docker ps -q --filter "ancestor=${AGENT_IMAGE}"; fi
    if [ "${BUILT_EXIT}" = "1" ]; then docker ps -q --filter "ancestor=${EXIT_IMAGE}"; fi
  } 2> /dev/null | sort -u
}

kill_vitest() {
  [ -n "${VITEST_PID}" ] || return 0
  kill -0 "${VITEST_PID}" 2> /dev/null || return 0
  # Job control gives the background job its own process group, so pnpm and node die together.
  kill -TERM -- "-${VITEST_PID}" 2> /dev/null || kill -TERM "${VITEST_PID}" 2> /dev/null || true
  local waited=0
  while [ "${waited}" -lt 10 ] && kill -0 "${VITEST_PID}" 2> /dev/null; do sleep 1; waited=$((waited + 1)); done
  if kill -0 "${VITEST_PID}" 2> /dev/null; then
    kill -KILL -- "-${VITEST_PID}" 2> /dev/null || kill -KILL "${VITEST_PID}" 2> /dev/null || true
  fi
}

purge_all_jobs() {
  # The Nomad here is ours and disposable, so every job in it was created by the test. Only run it when the
  # container really is ours and running, so a stray process on the port can never be touched.
  [ -n "${NOMAD_CID}" ] || return 0
  docker ps -q --filter "id=${NOMAD_CID}" | grep -q . || return 0
  local ids id
  ids="$(curl -s --max-time 5 "${ADDR}/v1/jobs" | jq -r '.[].ID' 2> /dev/null | sort -u)"
  for id in ${ids}; do
    case "${id}" in
      agent-*) curl -s --max-time 10 -X DELETE "${ADDR}/v1/job/${id}?purge=true" > /dev/null || true ;;
    esac
  done
  # Give the docker driver a moment to stop the allocation containers (running ones only; exited ones are removed later).
  local waited=0
  while [ "${waited}" -lt 30 ]; do
    running_alloc_containers | grep -q . || break
    sleep 1
    waited=$((waited + 1))
  done
}

teardown() {
  local code=$?
  trap '' INT TERM # a second Ctrl-C must not abort the cleanup
  if [ "${OWNED}" != "1" ]; then exit "${code}"; fi
  log "teardown"
  kill_vitest
  purge_all_jobs
  # Stop Nomad first so it cannot recreate or restart anything while the containers are removed.
  [ -z "${NOMAD_CID}" ] || remove_container "${NOMAD_CID}"
  local id pass
  for pass in 1 2; do
    for id in $(list_run_containers); do remove_container "${id}"; done
    [ "${pass}" = "1" ] && sleep 1
  done
  if [ -n "${DATA_DIR}" ]; then
    remove_data_dir "${DATA_DIR}" "$([ "${BUILT_AGENT}" = "1" ] && echo "${AGENT_IMAGE}")"
  fi
  if [ -n "${BUILD_DIR}" ] && [ -d "${BUILD_DIR}" ]; then rm -rf "${BUILD_DIR}"; fi
  if [ "${REMOVE_IMAGES}" = "1" ]; then
    # Only what this run built, and the Nomad image only when this run pulled it.
    if [ "${BUILT_EXIT}" = "1" ]; then docker rmi "${EXIT_IMAGE}" > /dev/null 2>&1 || log "could not remove ${EXIT_IMAGE}"; fi
    if [ "${BUILT_AGENT}" = "1" ]; then docker rmi "${AGENT_IMAGE}" > /dev/null 2>&1 || log "could not remove ${AGENT_IMAGE}"; fi
    if [ "${PULLED_NOMAD}" = "1" ]; then docker rmi "${NOMAD_IMAGE}" > /dev/null 2>&1 || log "could not remove ${NOMAD_IMAGE}"; fi
  fi
  local leftovers
  leftovers="$(list_run_containers | tr '\n' ' ')"
  if [ -n "${leftovers// /}" ]; then
    log "WARNING: containers still present: ${leftovers}"
    [ "${code}" -ne 0 ] || code=1
  else
    log "teardown complete: no containers of run ${RUN_ID} remain"
  fi
  exit "${code}"
}
trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── Preflight ────────────────────────────────────────────────────────────────────────────────────────────────

if docker ps -aq --filter "name=^${NOMAD_NAME}\$" | grep -q .; then
  die "container ${NOMAD_NAME} already exists (another run, or a leftover: try --cleanup)"
fi
shared="$(docker ps --filter "label=${NOMAD_ALLOC_LABEL}" --format '{{.Names}} ({{.Image}})' 2> /dev/null)"
if [ -n "${shared}" ]; then
  if [ "${ALLOW_SHARED_DOCKER}" = "1" ]; then
    log "WARNING: another Nomad client shares this docker daemon (--allow-shared-docker); its dangling-container reaper may kill this run's containers:"
    # shellcheck disable=SC2001 # a per-line prefix is clearer with sed than with parameter expansion
    echo "${shared}" | sed 's/^/[nomad-it]   /'
  else
    # shellcheck disable=SC2001
    echo "${shared}" | sed 's/^/[nomad-it]   /' >&2
    die "running containers carry ${NOMAD_ALLOC_LABEL}: another Nomad client uses this docker daemon and the two would reap each other's containers. Stop it, remove leftovers with --cleanup, or pass --allow-shared-docker (see the header)"
  fi
fi
if curl -s --max-time 2 "http://127.0.0.1:${NOMAD_IT_PORT}/v1/status/leader" > /dev/null 2>&1; then
  die "something already listens on 127.0.0.1:${NOMAD_IT_PORT}"
fi
OWNED=1

# ── Images ───────────────────────────────────────────────────────────────────────────────────────────────────

log "building ${AGENT_IMAGE} and ${EXIT_IMAGE} from node:22-alpine (real busybox tar and sh)"
BUILD_DIR="$(mktemp -d)" || die "cannot create a build dir"
cat > "${BUILD_DIR}/keepalive.sh" <<'SH' || die "cannot write keepalive.sh"
#!/bin/sh
# Keeps the container running and exits promptly on SIGTERM (sleep runs in the background, wait is interruptible).
trap 'exit 0' TERM INT
while :; do sleep 3600 & wait $!; done
SH
cat > "${BUILD_DIR}/Dockerfile" <<'DOCKERFILE' || die "cannot write the Dockerfile"
FROM node:22-alpine
# /workspace holds the agent's files. sandbox/ mirrors the production image, which creates it empty.
RUN mkdir -p /workspace/sandbox && chmod 777 /workspace /workspace/sandbox
COPY keepalive.sh /usr/local/bin/keepalive.sh
RUN chmod 755 /usr/local/bin/keepalive.sh
WORKDIR /workspace
CMD ["/usr/local/bin/keepalive.sh"]
DOCKERFILE
# The run label is part of the image config, so each run's image has its own id and the ancestor filters of one
# run can never match the containers of another. Containers inherit the label.
docker build -q --label "hb-nomad-it.run=${RUN_ID}" -t "${AGENT_IMAGE}" "${BUILD_DIR}" > /dev/null || die "image build failed"
BUILT_AGENT=1
printf 'FROM %s\nCMD ["sh", "-c", "exit 3"]\n' "${AGENT_IMAGE}" > "${BUILD_DIR}/Dockerfile.exit" || die "cannot write Dockerfile.exit"
docker build -q --label "hb-nomad-it.run=${RUN_ID}" -t "${EXIT_IMAGE}" -f "${BUILD_DIR}/Dockerfile.exit" "${BUILD_DIR}" > /dev/null || die "exit image build failed"
BUILT_EXIT=1
rm -rf "${BUILD_DIR}"

if ! docker image inspect "${NOMAD_IMAGE}" > /dev/null 2>&1; then
  log "pulling ${NOMAD_IMAGE}"
  docker pull -q "${NOMAD_IMAGE}" > /dev/null || die "could not pull ${NOMAD_IMAGE}"
  PULLED_NOMAD=1
fi

# ── Nomad (server + client in one container, docker driver through the host socket) ────────────────────────────

DATA_DIR="$(mktemp -d /tmp/hb-nomad-it.XXXXXX)" || die "cannot create the data dir"
cat > "${DATA_DIR}/nomad.hcl" <<HCL || die "cannot write nomad.hcl"
data_dir   = "${DATA_DIR}/data"
bind_addr  = "0.0.0.0"
log_level  = "INFO"
datacenter = "${NOMAD_DC}"
server {
  enabled          = true
  bootstrap_expect = 1
}
client {
  enabled = true
  # Docker Desktop on Apple Silicon reports no CPU frequency, so Nomad fingerprints 0 MHz and places nothing.
  cpu_total_compute = 20000
}
plugin "docker" {
  config {
    allow_privileged = false
    # This Nomad shares the docker daemon (and its socket) with whatever else runs there. The dangling-container
    # reaper kills every running container that carries the Nomad alloc label and that this client does not
    # track, which would be another Nomad's allocations. Images are kept so a rerun and the teardown can use them.
    gc {
      container = true
      image     = false
      dangling_containers {
        enabled = false
      }
    }
    # The jobs use no host volumes, only Nomad's own alloc/local/secrets binds.
    volumes {
      enabled = false
    }
  }
}
HCL

log "starting ${NOMAD_NAME} (${NOMAD_IMAGE}) on 127.0.0.1:${NOMAD_IT_PORT}"
# On cgroup v2 (Docker Desktop) Nomad writes the container's root cgroup.subtree_control, which the kernel refuses
# while a process still lives in that cgroup ("device or resource busy"). The entrypoint moves itself into a child
# cgroup first and enables the controllers, the same trick docker-in-docker uses, then execs Nomad.
# shellcheck disable=SC2016 # the script is for the shell inside the container, so it must not expand here
NOMAD_ENTRY='
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  echo $$ > /sys/fs/cgroup/init/cgroup.procs
  sed -e "s/ / +/g" -e "s/^/+/" < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control
fi
exec nomad agent -config="$1"
'
NOMAD_CID="$(docker run -d --name "${NOMAD_NAME}" --privileged --cgroupns=private \
  --label "hb-nomad-it.run=${RUN_ID}" --label "hb-nomad-it.pid=$$" \
  -p "127.0.0.1:${NOMAD_IT_PORT}:4646" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "${DATA_DIR}:${DATA_DIR}" \
  --entrypoint sh \
  "${NOMAD_IMAGE}" -c "${NOMAD_ENTRY}" nomad "${DATA_DIR}/nomad.hcl")" || die "could not start ${NOMAD_NAME}"

log "waiting for Nomad to be ready (leader, a ready node, healthy docker driver)"
ready=0
for _ in $(seq 1 90); do
  if ! docker ps -q --filter "id=${NOMAD_CID}" | grep -q .; then
    docker logs --tail 40 "${NOMAD_CID}" 2>&1 | tail -40
    die "${NOMAD_NAME} exited"
  fi
  if curl -s --max-time 2 "${ADDR}/v1/nodes" 2> /dev/null \
    | jq -e 'any(.[]; .Status == "ready" and .Drivers.docker.Healthy == true)' > /dev/null 2>&1; then
    node_id="$(curl -s --max-time 2 "${ADDR}/v1/nodes" | jq -r '.[0].ID')"
    # A node that fingerprinted no CPU can place nothing, so wait for a non-zero share count too.
    if curl -s --max-time 2 "${ADDR}/v1/node/${node_id}" | jq -e '.NodeResources.Cpu.CpuShares > 0' > /dev/null 2>&1; then
      ready=1
      break
    fi
  fi
  sleep 1
done
if [ "${ready}" != "1" ]; then
  docker logs --tail 60 "${NOMAD_CID}" 2>&1 | tail -60
  die "Nomad did not become ready with a healthy docker driver"
fi
curl -s --max-time 5 "${ADDR}/v1/agent/self" | jq -e --arg dc "${NOMAD_DC}" '.config.Datacenter == $dc' > /dev/null 2>&1 \
  || die "the Nomad on ${ADDR} does not report datacenter ${NOMAD_DC}"
log "Nomad ready: $(curl -s --max-time 5 "${ADDR}/v1/agent/self" | jq -r '.config.Version.Version // .member.Tags.build') (datacenter ${NOMAD_DC})"

# ── Test (background, so the trap and the watchdog can stop it) ──────────────────────────────────────────────

log "running the gated integration test (watchdog ${NOMAD_IT_TIMEOUT_MIN} min)"
cd "${REPO_ROOT}" || die "cannot cd to ${REPO_ROOT}"
set -m # own process group for the job: kill_vitest takes pnpm and node down together
HEROBIDS_NOMAD_IT=1 \
HEROBIDS_NOMAD_IT_ADDR="${ADDR}" \
HEROBIDS_NOMAD_IT_IMAGE="${AGENT_IMAGE}" \
HEROBIDS_NOMAD_IT_EXIT_IMAGE="${EXIT_IMAGE}" \
HEROBIDS_NOMAD_IT_DATACENTER="${NOMAD_DC}" \
HEROBIDS_NOMAD_IT_RUN_ID="${RUN_ID}" \
  pnpm exec vitest run --fileParallelism=false apps/worker/src/agents/nomad-runtime-adapter.update.integration.test.ts \
  ${VITEST_ARGS[@]+"${VITEST_ARGS[@]}"} < /dev/null &
VITEST_PID=$!
set +m

deadline=$(($(date +%s) + 10#${NOMAD_IT_TIMEOUT_MIN} * 60))
while kill -0 "${VITEST_PID}" 2> /dev/null; do
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    TIMED_OUT=1
    log "watchdog: the test ran longer than ${NOMAD_IT_TIMEOUT_MIN} minutes, stopping it"
    kill_vitest
    break
  fi
  sleep 1
done
wait "${VITEST_PID}" 2> /dev/null
vitest_code=$?
VITEST_PID=""
[ "${TIMED_OUT}" != "1" ] || exit 124
exit "${vitest_code}"
