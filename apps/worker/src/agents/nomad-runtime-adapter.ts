import type {
  RuntimePort,
  RuntimeLaunchConfig,
  RuntimeHandle,
  RuntimeInspectResult,
  RuntimeReconcileResult,
  RuntimeTerminationHandler,
  RuntimeTerminationEvent,
  RuntimeError,
  RuntimeStartupObservation,
  RuntimeStatus,
  RuntimeStopOptions,
  RuntimeCandidateLaunchConfig,
  RemoveAgentRuntimesResult,
  WorkspaceManifestEntry,
  WorkspaceTransferResult,
} from '@herobids/domain';
import { ok, err, isPinnedImageRef, type Result } from '@herobids/domain';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';
import { NomadClient as NomadClientImpl } from './nomad-client.js';
import {
  ByteCapExceededError,
  capByteStream,
  execInAllocation as defaultExecInAllocation,
  type NomadExecOptions,
  type NomadExecSession,
} from './nomad-exec.js';
import { computeTarWorkspaceManifest } from './workspace-manifest.js';
import { getWorkspaceQuotaBytes } from '../tools/file-limits.js';
import { createLogger } from '../logger.js';

const logger = createLogger('nomad-runtime-adapter');

// ── Nomad-Specific Types ────────────────────────────────────────────────────

/**
 * Nomad job configuration for an agent runtime allocation.
 */
export interface NomadAgentJobConfig {
  /** Nomad region (default: 'global'). */
  region?: string;
  /** Nomad datacenters to target. */
  datacenters: string[];
  /** Nomad namespace for agent isolation. */
  namespace?: string;
  /** Job priority (0-100, higher = more important). */
  priority?: number;
  /** Constraint expressions for node selection. */
  constraints?: Array<{
    attribute: string;
    operator: '=' | '!=' | '>' | '<' | 'regexp' | 'set_contains';
    value: string;
  }>;
}

/**
 * Nomad-specific config passed to the adapter constructor.
 */
export interface NomadRuntimeAdapterConfig {
  /** Nomad API base URL (e.g. 'http://nomad-server:4646'). */
  nomadAddr: string;
  /** Nomad ACL token for authenticated API access. */
  token?: string;
  /** Nomad region. */
  region?: string;
  /** Nomad datacenters for agent job placement. */
  datacenters: string[];
  /** Nomad namespace for agent jobs. */
  namespace?: string;
  /** Agent Docker image to use in task config.
   * @deprecated Image is sourced from {@link RuntimeLaunchConfig.image} at launch time.
   * Kept for potential future use (e.g. default fallback). */
  agentImage: string;
  /** Docker network for agent tasks. */
  dockerNetwork?: string;
  /** Request NET_ADMIN and SYS_ADMIN for agent tasks (see NomadConfigSchema.sandboxCapsEnabled). */
  sandboxCapsEnabled?: boolean;
  /** Default resource profile applied when not specified per-tier. */
  defaultResources: {
    memoryLimitMb: number;
    memoryReservationMb?: number;
    cpuShares: number;
    tempStorageMb: number;
    maxProcesses: number;
  };
  /** Interval (ms) between termination polls. */
  terminationPollIntervalMs?: number;
  /** Exec transport override for tests. Defaults to the Nomad exec websocket. */
  execInAllocation?: (options: NomadExecOptions) => Promise<NomadExecSession>;
  /** Nomad API request timeout in ms. */
  requestTimeoutMs?: number;
  /** How long an update candidate may take to have a running allocation that accepts exec (ms). */
  candidateReadyTimeoutMs: number;
  /** Interval between candidate readiness checks (ms). */
  candidateReadyPollIntervalMs: number;
  /**
   * Shared Nomad HTTP client. When provided, the adapter delegates all Nomad
   * API calls through this client instead of building its own fetch logic.
   * This allows the client to be shared with other consumers (e.g. service
   * discovery). If omitted, the adapter creates an internal client from
   * `nomadAddr`, `token`, and `requestTimeoutMs`.
   */
  nomadClient?: NomadClientImpl;
}

// ── Nomad API Response Types ────────────────────────────────────────────────

interface NomadJob {
  ID: string;
  Name: string;
  Status: string;
  Meta?: Record<string, string>;
  Version?: number;
  /** Nanoseconds since epoch. */
  SubmitTime?: number;
  JobSummary?: {
    Children?: {
      Dead: number;
      Running: number;
      Pending: number;
    };
  };
}

interface NomadAllocation {
  ID: string;
  JobID: string;
  JobVersion?: number;
  NodeID?: string;
  TaskGroup: string;
  ClientStatus: string;
  DesiredStatus: string;
  CreateTime: number;
  ModifyTime: number;
  TaskStates?: Record<string, {
    State: string;
    Failed: boolean;
    Events?: Array<{
      Type: string;
      DisplayMessage: string;
    }>;
  }>;
}

interface NomadJobListEntry {
  ID: string;
  Name: string;
  Status: string;
  Type: string;
  JobSummary?: NomadJob['JobSummary'];
  /** Nanoseconds since epoch. */
  SubmitTime?: number;
}

/** An update candidate job found in Nomad, for the recovery sweep. */
export interface NomadCandidateJob {
  /** Job ID, `agent-<agentId>-<8 hex>`. */
  runtimeRef: string;
  agentId: string;
  /** When the job was last submitted. Null when Nomad reports none, and the sweep then never purges it. */
  submittedAt: Date | null;
  /**
   * `herobids.agentId` from the job's Meta. Null when the Meta key is absent or the job could not be read. A
   * job only belongs to `agentId` when this equals it, so the sweep never acts on a name match alone.
   */
  metaAgentId: string | null;
  /**
   * `herobids.sessionId` from the job's Meta, the session the job was launched for. Null when the key is absent
   * or the job could not be read. The sweep purges a job only when this names a session it can read and judge.
   */
  metaSessionId: string | null;
}

// ── Nomad Job Spec Builder ──────────────────────────────────────────────────

const AGENT_JOB_PREFIX = 'agent-';

export function agentJobId(agentId: string): string {
  return `${AGENT_JOB_PREFIX}${agentId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Digest only when the ref is pinned by digest. Operator tag pins (`:sha-<commit>`) yield null:
 * on Nomad the image ref is the version identity, and no registry lookup resolves a digest.
 */
function digestFromImageRef(imageRef: string): string | null {
  const match = /@(sha256:[0-9a-f]{64})$/.exec(imageRef);
  return match ? match[1]! : null;
}

function nanosToDate(nanos: unknown): Date | null {
  if (typeof nanos !== 'number' || !Number.isFinite(nanos) || nanos <= 0) return null;
  const date = new Date(nanos / 1_000_000);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Candidate jobs are `agent-<agentId>-<updateShortId>`. Agent IDs are UUIDs and the short ID is 8 hex. */
const CANDIDATE_JOB_PATTERN =
  /^agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{8}$/i;
const UPDATE_SHORT_ID_PATTERN = /^[0-9a-f]{8}$/i;
const UPDATE_SHORT_ID_LENGTH = 8;

function candidateJobId(agentId: string, updateShortId: string): string {
  return `${AGENT_JOB_PREFIX}${agentId}-${updateShortId}`;
}

function isCandidateJobId(jobId: string): boolean {
  return CANDIDATE_JOB_PATTERN.test(jobId);
}

/** True for exactly `agent-<agentId>` or `agent-<agentId>-<8 hex>`. Never a prefix match on another agent. */
function isJobOfAgent(jobId: string, agentId: string): boolean {
  const liveJobId = agentJobId(agentId);
  if (jobId === liveJobId) return true;
  if (!jobId.startsWith(`${liveJobId}-`)) return false;
  const suffix = jobId.slice(liveJobId.length + 1);
  return suffix.length === UPDATE_SHORT_ID_LENGTH && UPDATE_SHORT_ID_PATTERN.test(suffix);
}

/** Allocation client statuses that never return to running. */
const TERMINAL_ALLOCATION_STATUSES: ReadonlySet<string> = new Set(['failed', 'complete', 'lost']);
/** A candidate that was not ready is purged, and the purge is tried once more if it fails. */
const CANDIDATE_PURGE_ATTEMPTS = 2;

/**
 * How long `retire` and `discardCandidate` wait for a purged job's allocations to reach a terminal state.
 * The purge only asks Nomad to stop the job. Nomad sends SIGTERM and its kill_timeout (5 s by default) starts at
 * that moment, after which the task is killed, so the agent's 8 s shutdown drain is cut off at about 5 s. This repo
 * sets no kill_timeout or shutdown_delay in the job spec. 30 s is a margin over that, not 8 + 5. An allocation that
 * is still alive after that is reported as `runtime.stop_timeout` rather than waited on forever.
 */
const ALLOCATION_EXIT_TIMEOUT_MS = 30_000;

type CandidateReadiness =
  | { kind: 'ready' }
  | { kind: 'waiting'; reason: string }
  | { kind: 'terminal'; reason: string };

/**
 * Exit code the workspace read uses for "a file changed while tar read it". It sits outside the codes tar itself
 * uses (0 to 2), and 75 is EX_TEMPFAIL, the sysexits "try again later" status.
 *
 * Why not read tar's own exit code: GNU tar exits 1 for "file changed as we read it", "File shrank by N bytes" and
 * "File removed before we read it", and 2 for fatal errors, so 1 is distinguishable. busybox tar (the agent image,
 * `node:22-alpine`, busybox 1.37) exits 1 for EVERY error. It has no changed-file detection: a file that shrinks
 * mid-read aborts with `tar: short read` (exit 1), a file that grows is silently cut at its header size (exit 0),
 * and an unreadable or vanished file is also exit 1. Checked against both tars in containers. The message is the
 * only thing that tells busybox's changed-file case apart, and the exec session carries no stderr, so the read runs
 * through a small shell wrapper that matches the message and maps it to this code. Growth on busybox stays
 * invisible to tar and is caught by the M1 versus M2 manifest comparison. Any other tar failure keeps its code.
 */
export const SOURCE_CHANGED_EXIT_CODE = 75;
/**
 * Whole stderr lines (extended regex, matched case-insensitively) that mean a file changed under tar.
 * Anchored at both ends, so a file NAME that contains the phrase cannot match. busybox quotes a name in the middle
 * of its message (`tar: can't open 'workspace/short read.txt': Permission denied`), and GNU tar puts the message
 * after the name, so every changed-file message ends the line and no other message does:
 * - busybox: the line is exactly `tar: short read`.
 * - GNU: `tar: <path>: file changed as we read it`, `tar: <path>: File removed before we read it`, and
 *   `tar: <path>: File shrank by N byte(s); padding with zeros`.
 * Not covered: a file name with a literal newline, which busybox prints unescaped, can fake a line. The effect is a
 * false "agent busy" on that agent's own update, so it is accepted.
 */
const SOURCE_CHANGED_MESSAGE_PATTERN =
  '^tar: (short read|.+: (file changed as we read it|file removed before we read it|file shrank by [0-9]+ bytes?(;.*)?))$';
const TAR_WORKSPACE_ARGS = 'tar -cf - -C / workspace';
/**
 * `tar` of `/workspace` with its stderr kept in a temp file and mapped to {@link SOURCE_CHANGED_EXIT_CODE}.
 * Without `mktemp` it runs plain tar, which keeps tar's own code. The temp file is removed on every path, and
 * `err` is never `/dev/null`, so the cleanup cannot touch a device.
 *
 * tar runs in the background and the shell `wait`s for it, so a signal sent to the shell alone is handled at once
 * instead of after tar ends. A trap that only ran `rm` would resume the shell and swallow the signal, so HUP, INT
 * and TERM each exit with the usual 128 + n code, and the EXIT trap then kills tar and removes the temp file.
 * Plain POSIX sh, so it runs on dash and busybox ash.
 *
 * After a clean tar the script waits for stdin to close before it exits, so the exit frame cannot overtake the
 * last stdout frames (the Nomad 1.9.7 exec behaviour that cut the staging workspace read of 3.6 MB short).
 * Callers must close stdin once they have read the end-of-archive marker.
 */
const SOURCE_TAR_SCRIPT = [
  `err=$(mktemp 2>/dev/null) || err=''`,
  `pid=''`,
  `cleanup() { [ -z "$pid" ] || kill "$pid" 2>/dev/null; [ -z "$err" ] || rm -f "$err"; }`,
  `trap cleanup EXIT`,
  `trap 'exit 143' TERM`,
  `trap 'exit 129' HUP`,
  `trap 'exit 130' INT`,
  `if [ -n "$err" ]; then ${TAR_WORKSPACE_ARGS} 2>"$err" & else ${TAR_WORKSPACE_ARGS} & fi`,
  'pid=$!',
  'wait "$pid"',
  'rc=$?',
  `pid=''`,
  `if [ "$rc" -ne 0 ] && [ -n "$err" ] && grep -qiE '${SOURCE_CHANGED_MESSAGE_PATTERN}' "$err"; then rc=${SOURCE_CHANGED_EXIT_CODE}; fi`,
  // After a clean tar, stay alive until the caller closes stdin (it does so once it has read the whole archive).
  // Nomad exec can drop the unsent tail of stdout when the process exits, so an exit right after the last write
  // loses data. A failed tar exits at once: its archive is cut anyway and the caller only needs the exit code.
  // fd 3 keeps the real stdin, because a background job otherwise gets /dev/null as stdin.
  'if [ "$rc" -eq 0 ]; then',
  '  exec 3<&0',
  '  cat <&3 >/dev/null &',
  '  pid=$!',
  '  wait "$pid"',
  `  pid=''`,
  'fi',
  'exit "$rc"',
].join('\n');
export const SOURCE_TAR_COMMAND: readonly string[] = ['sh', '-c', SOURCE_TAR_SCRIPT];

/** Task name used by the agent job spec. Exec and workspace reads target it. */
const AGENT_TASK_NAME = 'agent';
/** Workspace transfers and manifests stream the whole tree, so they get the same deadline as Docker. */
const WORKSPACE_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
/** Headroom over the workspace quota for tar headers and padding. */
const TAR_OVERHEAD_BYTES = 64 * 1024 * 1024;
/** Hard ceiling, kept below 2^31 (the signed 32-bit limit) for safe offset and size handling in tar tooling. */
const WORKSPACE_TRANSFER_HARD_CAP_BYTES = 2_000_000_000;

/** Largest tar stream accepted for a workspace. Derived from the workspace quota. */
function workspaceTransferCapBytes(): number {
  return Math.min(getWorkspaceQuotaBytes() + TAR_OVERHEAD_BYTES, WORKSPACE_TRANSFER_HARD_CAP_BYTES);
}

/** Agent ID encoded in a well-formed candidate job ID, else null. */
function agentIdFromCandidateJobId(jobId: string): string | null {
  return isCandidateJobId(jobId) ? jobId.slice(AGENT_JOB_PREFIX.length, -(UPDATE_SHORT_ID_LENGTH + 1)) : null;
}

function agentIdFromJobId(jobId: string): string | null {
  if (!jobId.startsWith(AGENT_JOB_PREFIX)) return null;
  // Candidates are not the live agent. Returning null keeps listing and reconcile from treating them as one.
  if (isCandidateJobId(jobId)) return null;
  return jobId.slice(AGENT_JOB_PREFIX.length);
}

/**
 * Normalize a runtime ID to the Nomad job ID format.
 * Accepts both raw agent IDs (e.g. "abc123") and job IDs (e.g. "agent-abc123").
 * This allows callers like `stopByAgentId` to pass either form.
 */
function toJobId(runtimeId: string): string {
  return runtimeId.startsWith(AGENT_JOB_PREFIX) ? runtimeId : agentJobId(runtimeId);
}

export interface NomadJobSpec {
  Job: {
    ID: string;
    Name: string;
    Type: 'service';
    Datacenters: string[];
    Namespace?: string;
    Region?: string;
    Priority?: number;
    Meta: Record<string, string>;
    TaskGroups: Array<{
      Name: string;
      Count: number;
      Tasks: Array<{
        Name: string;
        Driver: 'docker';
        // Env is a TASK-level attribute (sibling to Config), NOT part of the
        // docker driver's config block. Nomad rejects `env` inside `config`
        // ("No argument or block type is named env").
        Env?: Record<string, string>;
        Config: {
          image: string;
          labels: Array<Record<string, string>>;
          network_mode?: string;
          pids_limit?: number;
          cap_add?: string[];
        };
        Resources: {
          MemoryMB: number;
          MemoryMaxMB?: number;
          CPU: number;
        };
        LogConfig?: {
          MaxFiles: number;
          MaxFileSizeMB: number;
        };
      }>;
      RestartPolicy: {
        Attempts: number;
        Mode: 'fail';
        Interval?: number;
        Delay?: number;
      };
      Networks?: Array<{
        Mode: string;
      }>;
    }>;
  };
}

export function buildNomadJobSpec(
  config: RuntimeLaunchConfig,
  adapterConfig: NomadRuntimeAdapterConfig,
): NomadJobSpec {
  const resources = config.resources;
  const memoryLimitMb = resources.memoryLimitMb ?? adapterConfig.defaultResources.memoryLimitMb;
  // Scheduling reservation: use the configured soft reservation if present,
  // otherwise fall back to half the hard limit for soft-overcommit, then to
  // the adapter default. The reservation must never exceed the hard limit.
  const memoryReservationMb = resources.memoryReservationMb
    ?? Math.min(
      Math.floor(memoryLimitMb / 2),
      adapterConfig.defaultResources.memoryLimitMb,
    );
  const effectiveMemoryReservationMb = Math.min(memoryReservationMb, memoryLimitMb);
  const cpuShares = resources.cpuShares ?? adapterConfig.defaultResources.cpuShares;
  const maxProcesses = resources.maxProcesses ?? adapterConfig.defaultResources.maxProcesses;

  // Build Nomad-flavoured labels. Nomad's docker driver (v1.9) expects `labels`
  // as a list of maps (`[]map[string]string`) — the JSON form of HCL
  // `labels { key = "value" }` blocks — NOT a flat map and NOT "k=v" strings.
  // A single map carrying all label pairs is the idiomatic payload. Job-level
  // metadata stays in `Meta` (flat map) below.
  const dockerLabels: Array<Record<string, string>> = [{
    ...config.labels,
    'herobids.managed-by': 'nomad',
  }];

  const jobMeta: Record<string, string> = {
    'herobids.role': 'agent',
    'herobids.agentId': config.agentId,
    'herobids.sessionId': config.sessionId,
  };

  const spec: NomadJobSpec = {
    Job: {
      ID: agentJobId(config.agentId),
      Name: `agent-${config.agentId}`,
      Type: 'service',
      Datacenters: adapterConfig.datacenters,
      Meta: jobMeta,
      TaskGroups: [
        {
          Name: 'agent',
          Count: 1,
          Tasks: [
            {
              Name: 'agent',
              Driver: 'docker',
              Env: config.env,
              Config: {
                image: config.image,
                labels: dockerLabels,
                // network_mode only included when set
                ...(adapterConfig.dockerNetwork ? { network_mode: adapterConfig.dockerNetwork } : {}),
                pids_limit: maxProcesses,
                // Only when enabled: every client must allow NET_ADMIN in plugin "docker" allow_caps.
                // NET_ADMIN only, not SYS_ADMIN: the sandbox installs iptables rules at container
                // start (scripts/sandbox-egress.sh) and no longer creates a network namespace.
                ...(adapterConfig.sandboxCapsEnabled ? { cap_add: ['NET_ADMIN'] } : {}),
              } as NomadJobSpec['Job']['TaskGroups'][0]['Tasks'][0]['Config'],
              Resources: {
                MemoryMB: effectiveMemoryReservationMb, // soft scheduling reservation (from resourceProfiles in config/default.yaml)
                MemoryMaxMB: memoryLimitMb,             // hard OOM ceiling (from resourceProfiles in config/default.yaml)
                // NOTE: The infra-side autoscaler uses a separate `agent_memory_reservation_mb`
                // (from staging.tfvars / production.tfvars) to estimate free slots across the cluster.
                // That value should approximate the most common MemoryMB here (typically 256 for free/starter).
                // See: config/default.yaml → agentRuntime.resourceProfiles for the app-side values.
                CPU: cpuShares,
              },
              LogConfig: {
                MaxFiles: 3,
                MaxFileSizeMB: 10,
              },
            },
          ],
          RestartPolicy: {
            Attempts: 0, // OpenAIdom manages restarts, not Nomad
            Mode: 'fail',
          },
        },
      ],
    },
  };

  if (adapterConfig.namespace) {
    spec.Job.Namespace = adapterConfig.namespace;
  }
  if (adapterConfig.region) {
    spec.Job.Region = adapterConfig.region;
  }

  return spec;
}

// ── Status Mapping ──────────────────────────────────────────────────────────

/**
 * Map Nomad allocation client status to {@link RuntimeStatus}.
 *
 * Nomad ClientStatus values:
 *   pending  → unknown (not yet running)
 *   running  → running
 *   complete → stopped (voluntary exit with code 0)
 *   failed   → crashed (non-zero exit, OOM, or driver error)
 *   lost     → crashed (node lost contact)
 */
function nomadClientStatusToRuntimeStatus(
  clientStatus: string,
  taskState?: { State: string; Failed: boolean },
): RuntimeStatus {
  switch (clientStatus) {
    case 'running':
      return 'running';
    case 'complete':
      return 'stopped';
    case 'failed':
    case 'lost':
      return 'crashed';
    case 'pending':
    default:
      // A pending allocation that has a task in 'dead' with Failed=true
      // implies a startup failure (image pull error, config error, etc.)
      if (taskState?.Failed) {
        return 'crashed';
      }
      return 'unknown';
  }
}

// ── HTTP Helpers ────────────────────────────────────────────────────────────

/** The source tar reported a file that changed while it was read. Becomes {@link RUNTIME_ERROR_CODES.WORKSPACE_CHANGED}. */
class SourceChangedError extends Error {
  constructor() {
    super('workspace changed while it was read');
    this.name = 'SourceChangedError';
  }
}

function sourceChangedError(jobId: string): RuntimeError {
  return {
    code: RUNTIME_ERROR_CODES.WORKSPACE_CHANGED,
    message: `workspace of ${jobId} changed while it was read`,
    context: { jobId },
  };
}

/** Exit code of an exec whose stdout reader already failed. Drains stdout so the process can finish. Null when unknown. */
async function readExitCodeAfterFailure(session: NomadExecSession): Promise<number | null> {
  const exitWaitMs = 15_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    session.discardStdout();
    // A clean tar waits for stdin to close before it exits. A failed one has already exited, so closing may fail.
    await session.closeStdin().catch(() => undefined);
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), exitWaitMs); });
    return await Promise.race([session.exitCode, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

class NomadApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'NomadApiError';
  }
}

// ── Adapter ─────────────────────────────────────────────────────────────────

/**
 * NomadRuntimeAdapter — {@link RuntimePort} backed by HashiCorp Nomad.
 *
 * Translates {@link RuntimeLaunchConfig} → Nomad job spec JSON, submits jobs
 * via the Nomad HTTP API (PUT /v1/jobs), and maps Nomad allocation states
 * to {@link RuntimeStatus}.
 *
 * ## Termination Detection
 *
 * Replaces Docker event-stream dependence with periodic Nomad allocation
 * polling. The adapter tracks known allocations and compares statuses on
 * each poll — detecting transitions from running → dead/failed/lost.
 *
 * ## Crash Semantics
 *
 * - **voluntary stop**: Nomad job stopped via API → ClientStatus 'complete'
 * - **startup failure**: image pull error, config error → task Failed=true before running
 * - **runtime crash**: OOM, exit code ≠ 0 → ClientStatus 'failed' or 'lost'
 */
export class NomadRuntimeAdapter implements RuntimePort {
  private readonly nomadAddr: string;
  private readonly config: NomadRuntimeAdapterConfig;
  private readonly terminationHandlers = new Set<RuntimeTerminationHandler>();
  private readonly knownAllocations = new Map<string, { agentId: string; sessionId: string; status: RuntimeStatus }>();
  /** Purged jobs of a deleted agent whose allocations had not exited when a delete attempt gave up. A retry waits on them by ID, since they are no longer listed. In-process: assumes the worker runs as one replica. */
  private readonly jobsAwaitingExit = new Map<string, Set<string>>();
  private terminationTimer: ReturnType<typeof setInterval> | null = null;
  private readonly requestTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly client: NomadClientImpl;
  private readonly execInAllocation: (options: NomadExecOptions) => Promise<NomadExecSession>;

  constructor(config: NomadRuntimeAdapterConfig) {
    this.config = config;
    this.execInAllocation = config.execInAllocation ?? defaultExecInAllocation;
    this.nomadAddr = config.nomadAddr.replace(/\/+$/, ''); // strip trailing slashes
    this.requestTimeoutMs = config.requestTimeoutMs ?? 10_000;
    this.pollIntervalMs = config.terminationPollIntervalMs ?? 30_000;

    // Use the shared NomadClient when provided, otherwise build one internally
    // from the config fields (backward-compatible with callers that don't pass
    // a shared client).
    if (config.nomadClient) {
      this.client = config.nomadClient;
    } else {
      this.client = new NomadClientImpl({
        addr: config.nomadAddr,
        token: config.token,
        timeoutMs: this.requestTimeoutMs,
      });
    }

    logger.info({ nomadAddr: this.nomadAddr, namespace: config.namespace }, 'NomadRuntimeAdapter initialized');
  }

  // ── RuntimePort Implementation ──────────────────────────────────────────

  async launch(
    config: RuntimeLaunchConfig,
  ): Promise<{ ok: true; data: RuntimeHandle } | { ok: false; error: RuntimeError }> {
    try {
      const jobSpec = buildNomadJobSpec(config, this.config);
      const jobId = agentJobId(config.agentId);

      // Nomad PUT is idempotent — no pre-check needed. If the job already
      // exists Nomad returns 200 with the existing JobModifyIndex.
      const response = await this.nomadRequest(this._jobPath(jobId), {
        method: 'PUT',
        body: JSON.stringify(jobSpec),
      });

      // Nomad returns 200 with job registration info on success
      if (!response.ok) {
        const body = await response.text();
        throw new NomadApiError(
          `Nomad PUT /v1/job/${jobId} failed (${response.status}): ${body}`,
          response.status,
        );
      }

      // Track the allocation for termination polling
      this.knownAllocations.set(jobId, {
        agentId: config.agentId,
        sessionId: config.sessionId,
        status: 'unknown',
      });

      // Start termination polling on first launch
      this.ensureTerminationPolling();

      const handle: RuntimeHandle = {
        runtimeId: jobId,
        agentId: config.agentId,
        sessionId: config.sessionId,
        startedAt: new Date().toISOString(),
        imageRef: config.image,
        imageDigest: digestFromImageRef(config.image),
        runtimeRef: jobId,
      };

      logger.info({ jobId, agentId: config.agentId }, 'Nomad job registered');
      return ok(handle);
    } catch (error) {
      if (error instanceof NomadApiError) {
        return err({
          code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
          message: error.message,
          context: { agentId: config.agentId, statusCode: error.statusCode },
        });
      }
      return err({
        code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
        message: error instanceof Error ? error.message : 'Nomad launch failed',
        context: { agentId: config.agentId },
      });
    }
  }

  async stop(
    runtimeId: string,
    options?: RuntimeStopOptions,
  ): Promise<{ ok: true; data: void } | { ok: false; error: RuntimeError }> {
    const jobId = toJobId(runtimeId);
    try {
      // Stable job IDs are per agent, not per session: a stale session must not purge a newer session's job.
      if (options?.sessionId !== undefined) {
        const job = await this.fetchJob(jobId);
        if (!job) {
          this.knownAllocations.delete(jobId);
          this.knownAllocations.delete(runtimeId);
          return ok(undefined);
        }
        if (job.Meta?.['herobids.sessionId'] !== options.sessionId) {
          return err({
            code: RUNTIME_ERROR_CODES.SESSION_MISMATCH,
            message: `Nomad job ${jobId} belongs to a different session; purge skipped`,
            context: { runtimeId, jobId, sessionId: options.sessionId },
          });
        }
      }
      // DELETE with purge=true stops the job and removes it from Nomad state
      const response = await this.nomadRequest(
        this._jobPath(jobId, { purge: 'true' }),
        { method: 'DELETE' },
      );

      if (!response.ok && response.status !== 404) {
        const body = await response.text();
        throw new NomadApiError(
          `Nomad DELETE /v1/job/${jobId} failed (${response.status}): ${body}`,
          response.status,
        );
      }

      this.knownAllocations.delete(jobId);
      // Also remove the unprefixed entry if it exists (from stopByAgentId calls)
      this.knownAllocations.delete(runtimeId);
      logger.info({ runtimeId, jobId }, 'Nomad job stopped and purged');
      return ok(undefined);
    } catch (error) {
      if (error instanceof NomadApiError) {
        return err({
          code: RUNTIME_ERROR_CODES.STOP_FAILED,
          message: error.message,
          context: { runtimeId, jobId, statusCode: error.statusCode },
        });
      }
      return err({
        code: RUNTIME_ERROR_CODES.STOP_FAILED,
        message: error instanceof Error ? error.message : 'Nomad stop failed',
        context: { runtimeId, jobId },
      });
    }
  }

  async kill(
    runtimeId: string,
  ): Promise<{ ok: true; data: void } | { ok: false; error: RuntimeError }> {
    const jobId = toJobId(runtimeId);
    try {
      // Find the allocation for this job and force-stop it.
      const allocations = await this.fetchJobAllocations(jobId);
      if (allocations.length > 0) {
        // Signal the allocation to stop immediately
        for (const alloc of allocations) {
          if (alloc.ClientStatus === 'running' || alloc.ClientStatus === 'pending') {
            await this.nomadRequest(
              `/v1/client/allocation/${encodeURIComponent(alloc.ID)}/stop`,
              { method: 'PUT' },
            );
          }
        }
      }

      // Then purge the job to clean up
      const response = await this.nomadRequest(
        this._jobPath(jobId, { purge: 'true' }),
        { method: 'DELETE' },
      );

      if (!response.ok && response.status !== 404) {
        const body = await response.text();
        throw new NomadApiError(
          `Nomad DELETE /v1/job/${jobId} failed (${response.status}): ${body}`,
          response.status,
        );
      }

      this.knownAllocations.delete(jobId);
      this.knownAllocations.delete(runtimeId);
      logger.info({ runtimeId, jobId }, 'Nomad job killed and purged');
      return ok(undefined);
    } catch (error) {
      if (error instanceof NomadApiError) {
        return err({
          code: RUNTIME_ERROR_CODES.KILL_FAILED,
          message: error.message,
          context: { runtimeId, jobId, statusCode: error.statusCode },
        });
      }
      return err({
        code: RUNTIME_ERROR_CODES.KILL_FAILED,
        message: error instanceof Error ? error.message : 'Nomad kill failed',
        context: { runtimeId, jobId },
      });
    }
  }

  async inspect(
    runtimeId: string,
  ): Promise<{ ok: true; data: RuntimeInspectResult } | { ok: false; error: RuntimeError }> {
    const jobId = toJobId(runtimeId);
    try {
      const job = await this.fetchJob(jobId);
      if (!job) {
        return err({
          code: RUNTIME_ERROR_CODES.NOT_FOUND,
          message: `Nomad job ${jobId} not found`,
          context: { runtimeId, jobId },
        });
      }

      const agentId = agentIdFromJobId(jobId) ?? agentIdFromCandidateJobId(jobId) ?? runtimeId;
      const allocations = await this.fetchJobAllocations(jobId);
      const alloc = allocations[0]; // agent jobs have exactly one allocation

      let status: RuntimeStatus = 'unknown';
      if (alloc) {
        const taskState = alloc.TaskStates ? Object.values(alloc.TaskStates)[0] : undefined;
        status = nomadClientStatusToRuntimeStatus(alloc.ClientStatus, taskState);
      }

      return ok({
        runtimeId,
        agentId,
        status,
        startedAt: alloc?.CreateTime
          ? new Date(alloc.CreateTime / 1_000_000).toISOString()
          : undefined,
        finishedAt: undefined, // Nomad doesn't expose this directly in job summary
      });
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.INSPECT_FAILED,
        message: error instanceof Error ? error.message : 'Nomad inspect failed',
        context: { runtimeId },
      });
    }
  }

  /**
   * Placement is judged only from allocations of the current job version
   * (matching JobVersion). `inspect` deliberately does not apply this rule.
   */
  async observeStartup(
    runtimeId: string,
    sessionId: string,
  ): Promise<{ ok: true; data: RuntimeStartupObservation } | { ok: false; error: RuntimeError }> {
    const jobId = toJobId(runtimeId);
    try {
      const job = await this.fetchJob(jobId);
      if (!job) {
        return err({
          code: RUNTIME_ERROR_CODES.NOT_FOUND,
          message: `Nomad job ${jobId} not found`,
          context: { runtimeId, jobId },
        });
      }
      if (job.Meta?.['herobids.sessionId'] !== sessionId) {
        return err({
          code: RUNTIME_ERROR_CODES.NOT_FOUND,
          message: `Nomad job ${jobId} is not registered for session ${sessionId}`,
          context: { runtimeId, jobId, sessionId },
        });
      }

      const registeredAt = nanosToDate(job.SubmitTime);
      if (job.SubmitTime === undefined || !registeredAt) {
        return err({
          code: RUNTIME_ERROR_CODES.INSPECT_FAILED,
          message: `Nomad job ${jobId} has an invalid SubmitTime`,
          context: { runtimeId, jobId },
        });
      }
      if (typeof job.Version !== 'number' || !Number.isInteger(job.Version) || job.Version < 0) {
        return err({
          code: RUNTIME_ERROR_CODES.INSPECT_FAILED,
          message: `Nomad job ${jobId} has an invalid Version`,
          context: { runtimeId, jobId },
        });
      }

      const allocations = await this.fetchJobAllocations(jobId);
      const placements: Array<{ allocationId: string; nodeId: string; createTime: number; placedAt: Date }> = [];
      for (const alloc of allocations) {
        const nodeId = alloc.NodeID;
        if (
          !nodeId ||
          alloc.DesiredStatus !== 'run' ||
          (alloc.ClientStatus !== 'pending' && alloc.ClientStatus !== 'running') ||
          alloc.JobVersion !== job.Version
        ) {
          continue;
        }
        const placedAt = nanosToDate(alloc.CreateTime);
        if (!placedAt) {
          return err({
            code: RUNTIME_ERROR_CODES.INSPECT_FAILED,
            message: `Nomad allocation ${alloc.ID} has an invalid CreateTime`,
            context: { runtimeId, jobId, allocationId: alloc.ID },
          });
        }
        placements.push({ allocationId: alloc.ID, nodeId, createTime: alloc.CreateTime, placedAt });
      }

      if (placements.length === 0) {
        // fetchJobAllocations maps 404 to [], so re-check the job to avoid reporting a purged job as queued.
        if (!(await this.fetchJob(jobId))) {
          return err({
            code: RUNTIME_ERROR_CODES.NOT_FOUND,
            message: `Nomad job ${jobId} not found`,
            context: { runtimeId, jobId },
          });
        }
        return ok({ kind: 'queued', registeredAt });
      }

      placements.sort((a, b) =>
        a.createTime !== b.createTime
          ? a.createTime - b.createTime
          : a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0,
      );
      const earliest = placements[0]!;
      return ok({
        kind: 'placed',
        placedAt: earliest.placedAt,
        allocationId: earliest.allocationId,
        nodeId: earliest.nodeId,
      });
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.INSPECT_FAILED,
        message: error instanceof Error ? error.message : 'Nomad startup observation failed',
        context: { runtimeId, sessionId },
      });
    }
  }

  async list(): Promise<{ ok: true; data: RuntimeInspectResult[] } | { ok: false; error: RuntimeError }> {
    try {
      const jobs = await this.fetchAgentJobs();
      const results: RuntimeInspectResult[] = [];

      for (const job of jobs) {
        const agentId = this.agentIdForJob(job.ID);
        if (!agentId) continue;

        // Determine status from job summary when possible (avoids N+1 allocation lookups)
        let status: RuntimeStatus = 'unknown';
        const summary = job.JobSummary;
        if (summary?.Children) {
          if (summary.Children.Running > 0) {
            status = 'running';
          } else if (summary.Children.Dead > 0 && summary.Children.Running === 0) {
            status = job.Status === 'dead' ? 'crashed' : 'stopped';
          }
        }

        results.push({
          runtimeId: job.ID,
          agentId,
          status,
        });
      }

      return ok(results);
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.LIST_FAILED,
        message: error instanceof Error ? error.message : 'Nomad list failed',
      });
    }
  }

  async reconcile(): Promise<{ ok: true; data: RuntimeReconcileResult } | { ok: false; error: RuntimeError }> {
    try {
      const jobs = await this.fetchAgentJobs();
      // Keyed by job ID: a replaced canonical job that is still lingering and the promoted candidate share one agent ID.
      const actualJobs = new Map<string, { agentId: string; job: NomadJobListEntry }>();

      for (const job of jobs) {
        const agentId = this.agentIdForJob(job.ID);
        if (agentId) {
          actualJobs.set(job.ID, { agentId, job });
        }
      }

      // Compare desired (tracked allocations) vs actual (Nomad jobs)
      const desiredIds = new Set(this.knownAllocations.keys());
      const actualIds = new Set(actualJobs.keys());

      // Orphans: jobs in Nomad that we don't track locally
      const orphans = [...actualIds].filter((id) => !desiredIds.has(id));

      // Missing: tracked locally but not found in Nomad
      const missing = [...desiredIds].filter((id) => !actualIds.has(id))
        .map((id) => {
          const tracked = this.knownAllocations.get(id);
          return tracked?.agentId ?? id;
        });

      // Update local tracking from actual state
      for (const [jobId, { agentId }] of actualJobs) {
        if (!this.knownAllocations.has(jobId)) {
          // Discovered a running job we didn't know about — track it
          this.knownAllocations.set(jobId, {
            agentId,
            sessionId: '', // unknown
            status: 'running',
          });
        }
      }

      // Clean up stale tracking entries for missing jobs
      for (const jobId of missing) {
        this.knownAllocations.delete(jobId);
      }

      return ok({
        orphans,
        missing,
        runningCount: actualJobs.size,
      });
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.RECONCILE_FAILED,
        message: error instanceof Error ? error.message : 'Nomad reconcile failed',
      });
    }
  }

  /**
   * Launch an update candidate as `agent-<agentId>-<updateShortId>`. It runs in standby on the pinned image
   * (a tag or a digest ref) and is never tracked as the live agent. Attempts stay at 0. Resolves once the
   * allocation is running and accepts exec, so the workspace transfer can start right away.
   */
  async startCandidate(
    config: RuntimeCandidateLaunchConfig,
  ): Promise<Result<RuntimeHandle, RuntimeError>> {
    if (!UPDATE_SHORT_ID_PATTERN.test(config.updateShortId)) {
      return err({
        code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
        message: 'Update candidate short id must be 8 hex characters',
      });
    }
    // On Nomad the image ref is the version identity, so a tag pin is enough. A floating ref is not.
    if (!isPinnedImageRef(config.image)) {
      return err({
        code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
        message: 'Update candidate requires a tagged or digest-pinned image (not latest)',
      });
    }

    const jobId = candidateJobId(config.agentId, config.updateShortId);
    try {
      await this.submitCandidateJob(jobId, config);
    } catch (error) {
      // The request may have registered the job before it failed (a lost response), so name it for the caller to
      // discard. Purging a job that does not exist succeeds.
      return err({
        code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
        message: error instanceof Error ? error.message : 'Update candidate launch failed',
        context: { runtimeRef: jobId },
      });
    }

    // The job is only submitted at this point. Callers copy the workspace next, which needs a running allocation.
    const ready = await this.awaitCandidateReady(jobId);
    if (!ready.ok) return ready;

    return ok({
      runtimeId: jobId,
      agentId: config.agentId,
      sessionId: config.sessionId,
      startedAt: new Date().toISOString(),
      imageRef: config.image,
      imageDigest: digestFromImageRef(config.image),
      runtimeRef: jobId,
    });
  }

  private async submitCandidateJob(jobId: string, config: RuntimeCandidateLaunchConfig): Promise<void> {
    const spec = buildNomadJobSpec(config, this.config);
    spec.Job.ID = jobId;
    spec.Job.Name = jobId;

    const response = await this.nomadRequest(this._jobPath(jobId), {
      method: 'PUT',
      body: JSON.stringify(spec),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new NomadApiError(
        `Nomad PUT /v1/job/${jobId} failed (${response.status}): ${body}`,
        response.status,
      );
    }
    logger.info({ jobId, agentId: config.agentId }, 'Update candidate job submitted');
  }

  /**
   * Waits until the candidate has one running allocation that accepts exec, within the operator-configured
   * timeout. A timeout, or an allocation that ended without ever running, purges the submitted job and returns
   * LAUNCH_FAILED, so the caller has nothing to clean up. If the purge fails twice, the error context carries the
   * job as `runtimeRef`, which lets the handover discard it.
   */
  private async awaitCandidateReady(jobId: string): Promise<Result<void, RuntimeError>> {
    const { candidateReadyTimeoutMs: timeoutMs, candidateReadyPollIntervalMs: intervalMs } = this.config;
    const deadline = Date.now() + timeoutMs;
    let failure: Extract<CandidateReadiness, { kind: 'waiting' | 'terminal' }>;
    for (;;) {
      const readiness = await this.checkCandidateReadiness(jobId, deadline);
      if (readiness.kind === 'ready') return ok(undefined);
      failure = readiness;
      // A terminal allocation is not going to become ready, so waiting out the timeout only delays the failure.
      if (readiness.kind === 'terminal' || Date.now() + intervalMs > deadline) break;
      await sleep(intervalMs);
      // No budget left for another probe. The last real reason stays, rather than a bare "deadline reached".
      if (Date.now() >= deadline) break;
    }

    const ended = failure.kind === 'terminal';
    logger.error({ jobId, timeoutMs, ended, reason: failure.reason }, 'Update candidate did not become ready');
    const purged = await this.purgeCandidateWithRetry(jobId);
    return err({
      code: RUNTIME_ERROR_CODES.LAUNCH_FAILED,
      message: ended
        ? `Update candidate ${jobId} ended before it was ready: ${failure.reason}`
        : `Update candidate ${jobId} was not ready within ${timeoutMs}ms: ${failure.reason}`,
      // The ref is only set when the job may still exist, so the caller discards exactly what could be left behind.
      context: { jobId, timeoutMs, ...(purged ? {} : { runtimeRef: jobId }) },
    });
  }

  /**
   * One retry, because a purge that fails right after a timeout is often a transient API error. The retry waits one
   * readiness poll interval, so it does not hit the same moment of the same outage. True once the job is gone.
   */
  private async purgeCandidateWithRetry(jobId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= CANDIDATE_PURGE_ATTEMPTS; attempt++) {
      if (attempt > 1) await sleep(this.config.candidateReadyPollIntervalMs);
      const purged = await this.purgeJob(jobId);
      if (purged.ok) {
        // Waited once, outside the loop: a purge that worked is not retried because the allocation is slow to exit.
        return (await this.awaitAllocationsExited(jobId)).ok;
      }
      logger.error({ jobId, attempt, code: purged.error.code }, 'Failed to purge update candidate that was not ready');
    }
    return false;
  }

  /**
   * Ready when the candidate has one running allocation that accepts exec. Otherwise the reason, and whether the
   * allocation has ended for good. A running allocation may refuse exec for a moment, so the probe shares the
   * readiness deadline and never outlives it.
   */
  private async checkCandidateReadiness(jobId: string, deadline: number): Promise<CandidateReadiness> {
    try {
      const allocations = await this.fetchJobAllocations(jobId);
      // Nomad may reschedule a failed allocation later, but a candidate that fails to start is a launch fault.
      if (allocations.length > 0 && allocations.every((alloc) => TERMINAL_ALLOCATION_STATUSES.has(alloc.ClientStatus))) {
        const statuses = [...new Set(allocations.map((alloc) => alloc.ClientStatus))].join(',');
        return { kind: 'terminal', reason: `allocation ${statuses}` };
      }
      const running = allocations.filter((alloc) => alloc.ClientStatus === 'running');
      if (running.length !== 1) {
        return { kind: 'waiting', reason: `expected exactly one running allocation for ${jobId}, found ${running.length}` };
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return { kind: 'waiting', reason: 'readiness deadline reached before the exec probe' };
      await this.probeExec(running[0]!.ID, Math.min(this.requestTimeoutMs, remainingMs));
      return { kind: 'ready' };
    } catch (error) {
      return { kind: 'waiting', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Runs a no-op through the same exec transport the workspace transfer uses. */
  private async probeExec(allocId: string, timeoutMs: number): Promise<void> {
    const session = await this.execInAllocation({
      ...this.execBase(allocId),
      command: ['sh', '-c', 'exit 0'],
      timeoutMs,
    });
    try {
      const exitCode = await session.exitCode;
      if (exitCode !== 0) throw new Error(`exec probe exited with ${exitCode}`);
    } finally {
      session.close();
    }
  }

  /**
   * Stream `/workspace` out of the source allocation into the candidate allocation.
   * T2: `tar` runs inside the source and its stdout is piped into `tar -x` in the candidate,
   * with backpressure end to end. Nothing is buffered as a whole. The caller compares manifests
   * afterwards, so a truncated stream fails the update.
   */
  async transferWorkspace(
    sourceRuntimeRef: string,
    candidateRuntimeRef: string,
  ): Promise<Result<WorkspaceTransferResult, RuntimeError>> {
    const sourceJob = toJobId(sourceRuntimeRef);
    const candidateJob = toJobId(candidateRuntimeRef);
    const capBytes = workspaceTransferCapBytes();
    let source: NomadExecSession | null = null;
    let target: NomadExecSession | null = null;

    try {
      const sourceAlloc = await this.findRunningAllocation(sourceJob);
      const candidateAlloc = await this.findRunningAllocation(candidateJob);
      source = await this.execInAllocation({
        ...this.execBase(sourceAlloc.ID),
        command: [...SOURCE_TAR_COMMAND],
      });
      // Extract into /workspace with the leading `workspace/` component stripped. Extracting the
      // archive root with `-C /` replaces the top-level directory and ends the exec session.
      // tar stops at the end-of-archive marker and leaves trailing padding unread, so the shell
      // drains stdin after tar. Otherwise the session can close before the last writes land.
      // The exit status is still tar's, so a truncated stream fails here.
      target = await this.execInAllocation({
        ...this.execBase(candidateAlloc.ID),
        command: ['sh', '-c', 'cd /workspace && tar -xf - --strip-components=1; rc=$?; cat >/dev/null; exit $rc'],
      });

      // The source does not exit until its stdin closes, so its stdout has no end marker of its own. The tar
      // parser reads the archive up to its end-of-archive marker, and each chunk goes to the candidate on the way.
      const sourceSession = source;
      const targetSession = target;
      let bytes = 0;
      const forwarded = async function* (): AsyncGenerator<Uint8Array> {
        for await (const chunk of capByteStream(sourceSession.stdout, capBytes)) {
          bytes += chunk.length;
          await targetSession.write(chunk);
          yield chunk;
        }
      };
      await computeTarWorkspaceManifest(forwarded());
      source.discardStdout();
      // A failed source tar has already exited, so its close can fail; its exit code below tells what happened.
      // The candidate still drains stdin after tar, so its close must succeed.
      await Promise.all([source.closeStdin().catch(() => undefined), target.closeStdin()]);

      const [sourceExit, targetExit] = await Promise.all([source.exitCode, target.exitCode]);
      // Checked first: a source that changed mid-read also leaves the candidate with a short archive.
      if (sourceExit === SOURCE_CHANGED_EXIT_CODE) throw new SourceChangedError();
      if (sourceExit !== 0 || targetExit !== 0) {
        throw new Error(`tar exited with source=${sourceExit} candidate=${targetExit}`);
      }

      logger.info({ sourceJob, candidateJob, bytes }, 'Workspace transferred to update candidate');
      return ok({ bytes });
    } catch (error) {
      // A source that changed mid-read ends tar early, so the parser sees a short archive: the exit code tells.
      const changed = error instanceof SourceChangedError
        || (!(error instanceof ByteCapExceededError) && source !== null && (await readExitCodeAfterFailure(source)) === SOURCE_CHANGED_EXIT_CODE);
      source?.close();
      target?.close();
      await this.discardCandidate(candidateRuntimeRef).catch(() => undefined);
      if (changed) {
        return err(sourceChangedError(sourceJob));
      }
      if (error instanceof ByteCapExceededError) {
        logger.error({ sourceJob, capBytes }, 'Workspace exceeds transfer cap');
        return err({
          code: RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE,
          message: `Workspace exceeds the ${capBytes} byte transfer cap`,
          context: { capBytes },
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ sourceJob, candidateJob }, 'Workspace transfer failed');
      return err({
        code: RUNTIME_ERROR_CODES.WORKSPACE_TRANSFER_FAILED,
        message: `Workspace transfer failed: ${message}`,
      });
    }
  }

  /**
   * Manifest of `/workspace` in a running allocation. It reads the same `tar` stream the
   * transfer uses, so source and candidate are hashed identically. Any tar failure or
   * truncated archive is an error and never an empty manifest.
   */
  async computeWorkspaceManifest(
    runtimeRef: string,
  ): Promise<Result<WorkspaceManifestEntry[], RuntimeError>> {
    const jobId = toJobId(runtimeRef);
    const capBytes = workspaceTransferCapBytes();
    let session: NomadExecSession | null = null;

    try {
      const alloc = await this.findRunningAllocation(jobId);
      session = await this.execInAllocation({
        ...this.execBase(alloc.ID),
        command: [...SOURCE_TAR_COMMAND],
      });
      const entries = await computeTarWorkspaceManifest(capByteStream(session.stdout, capBytes));
      // The parser stops at end-of-archive. Drop the padding, then tell the script it may exit: it waits for
      // stdin to close so no stdout is lost to the exit frame.
      session.discardStdout();
      // A failed tar has already exited and its socket may be closed, so the close can fail. The exit code
      // below is the real outcome; a failed close must not replace it in the error message.
      await session.closeStdin().catch(() => undefined);
      const exitCode = await session.exitCode;
      if (exitCode === SOURCE_CHANGED_EXIT_CODE) throw new SourceChangedError();
      if (exitCode !== 0) throw new Error(`tar exited with ${exitCode}`);
      return ok(entries);
    } catch (error) {
      // busybox tar aborts mid-archive when a file shrinks, so the parser can fail before the exit code is read.
      const changed = error instanceof SourceChangedError
        || (!(error instanceof ByteCapExceededError) && session !== null && (await readExitCodeAfterFailure(session)) === SOURCE_CHANGED_EXIT_CODE);
      if (changed) return err(sourceChangedError(jobId));
      if (error instanceof ByteCapExceededError) {
        return err({
          code: RUNTIME_ERROR_CODES.WORKSPACE_TOO_LARGE,
          message: `Workspace exceeds the ${capBytes} byte transfer cap`,
          context: { capBytes },
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      return err({
        code: RUNTIME_ERROR_CODES.WORKSPACE_MANIFEST_FAILED,
        message: `workspace manifest failed for ${jobId}: ${message}`,
      });
    } finally {
      session?.close();
    }
  }

  /**
   * Nomad keeps no retired job: the replaced job is purged, and this returns only once its allocations have
   * exited, so the old runtime cannot run its shutdown after the agent is resumed. Rollback copies the workspace back from the
   * promoted job into a fresh candidate on the previous digest, so the old job is not needed.
   */
  async retire(runtimeRef: string): Promise<Result<void, RuntimeError>> {
    const stopped = await this.stop(runtimeRef);
    // A failed purge says nothing about the allocation, so an empty list is only trusted after a successful one.
    if (!stopped.ok) return stopped;
    return this.awaitAllocationsExited(toJobId(runtimeRef));
  }

  /**
   * Nomad jobs cannot be renamed, so the promoted candidate keeps its ID, which is the ref the row stores.
   * Tracking it here makes list, reconcile and crash detection treat it as the agent's live job.
   */
  async rename(runtimeRef: string): Promise<Result<string, RuntimeError>> {
    const jobId = toJobId(runtimeRef);
    const agentId = agentIdFromCandidateJobId(jobId);
    if (agentId) {
      this.knownAllocations.set(jobId, {
        agentId,
        sessionId: await this.readJobSessionId(jobId),
        status: 'running',
      });
    }
    return ok(runtimeRef);
  }

  /**
   * Re-seeds the promoted-candidate tracking that only `rename` learns in memory. The caller knows from the
   * database that this session is the agent's current one, which the job itself cannot say: standby and
   * promoted candidates look the same in Nomad. Refs that are not well-formed candidates for this agent are ignored.
   */
  trackRecoveredRuntime(agentId: string, sessionId: string, runtimeRef: string): void {
    const jobId = toJobId(runtimeRef);
    if (agentIdFromCandidateJobId(jobId) !== agentId) return;
    this.knownAllocations.set(jobId, { agentId, sessionId, status: 'running' });
  }

  /**
   * Agent ID for a job reported as the agent's live one: the canonical job, or a candidate that was promoted
   * (tracked by `rename` or `trackRecoveredRuntime`). A candidate that is not tracked is still standby, so it
   * maps to null and a standby candidate dying cannot mark the agent crashed.
   */
  private agentIdForJob(jobId: string): string | null {
    const canonical = agentIdFromJobId(jobId);
    if (canonical) return canonical;
    return this.knownAllocations.has(jobId) ? agentIdFromCandidateJobId(jobId) : null;
  }

  /** `herobids.sessionId` from the job's Meta. Empty when the job or key is unavailable, so tracking never fails on it. */
  private async readJobSessionId(jobId: string): Promise<string> {
    try {
      return (await this.fetchJob(jobId))?.Meta?.['herobids.sessionId'] ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Purge a candidate job and wait for its allocations to exit. Refuses any non-candidate ID, so a stale or
   * mistaken ref can never purge the live agent. A missing job counts as already discarded. A timeout is an error:
   * the candidate may still be shutting down, so the caller must not treat it as gone.
   */
  async discardCandidate(runtimeRef: string): Promise<Result<void, RuntimeError>> {
    const jobId = toJobId(runtimeRef);
    if (!isCandidateJobId(jobId)) {
      return err({
        code: RUNTIME_ERROR_CODES.STOP_FAILED,
        message: `Refusing to discard non-candidate job ${jobId}`,
      });
    }
    const purged = await this.purgeJob(jobId);
    if (!purged.ok) return purged;
    const exited = await this.awaitAllocationsExited(jobId);
    if (exited.ok) logger.info({ jobId }, 'Update candidate discarded');
    return exited;
  }

  private async purgeJob(jobId: string): Promise<Result<void, RuntimeError>> {
    try {
      const response = await this.nomadRequest(this._jobPath(jobId, { purge: 'true' }), {
        method: 'DELETE',
      });
      if (!response.ok && response.status !== 404) {
        const body = await response.text();
        throw new NomadApiError(
          `Nomad DELETE /v1/job/${jobId} failed (${response.status}): ${body}`,
          response.status,
        );
      }
      return ok(undefined);
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.STOP_FAILED,
        message: error instanceof Error ? error.message : 'Candidate discard failed',
      });
    }
  }

  /**
   * Polls a purged job until none of its allocations can still run. Nomad keeps the allocations of a purged job
   * queryable until garbage collection and answers an empty list (or 404) once they are gone, so both an empty
   * list and all-terminal statuses count as exited. Lookup errors are retried until the deadline. On timeout the
   * message carries IDs only, never Nomad's response text.
   */
  private async awaitAllocationsExited(
    jobId: string,
    deadline: number = Date.now() + ALLOCATION_EXIT_TIMEOUT_MS,
  ): Promise<Result<void, RuntimeError>> {
    const intervalMs = this.config.candidateReadyPollIntervalMs;
    let lastReason: string;
    for (;;) {
      try {
        const alive = (await this.fetchJobAllocations(jobId)).filter(
          (alloc) => !TERMINAL_ALLOCATION_STATUSES.has(alloc.ClientStatus),
        );
        if (alive.length === 0) return ok(undefined);
        lastReason = `${alive.length} allocation(s) not terminal`;
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() + intervalMs > deadline) break;
      await sleep(intervalMs);
    }
    logger.error({ jobId, timeoutMs: ALLOCATION_EXIT_TIMEOUT_MS, reason: lastReason }, 'Purged Nomad job did not exit in time');
    return err({
      code: RUNTIME_ERROR_CODES.STOP_TIMEOUT,
      message: `Allocations of Nomad job ${jobId} did not exit within ${ALLOCATION_EXIT_TIMEOUT_MS}ms`,
      context: { jobId, timeoutMs: ALLOCATION_EXIT_TIMEOUT_MS },
    });
  }

  /**
   * Candidate-format jobs (`agent-<agentId>-<8 hex>`) in Nomad, with their submit time and the agent their Meta
   * names, for the recovery sweep. The job list stub carries no Meta, so each candidate job is read once, and
   * that read also supplies the age when the list entry has none. A job with no known age is returned with
   * `submittedAt: null`, one whose Meta is absent or unreadable with `metaAgentId: null`, and one with no session
   * in its Meta with `metaSessionId: null`. The sweep purges none of these.
   */
  async listCandidateJobs(): Promise<Result<NomadCandidateJob[], RuntimeError>> {
    try {
      const jobs = await this.fetchAgentJobs();
      const candidates: NomadCandidateJob[] = [];
      for (const job of jobs) {
        const agentId = agentIdFromCandidateJobId(job.ID);
        if (!agentId) continue;
        candidates.push({ runtimeRef: job.ID, agentId, ...(await this.readCandidateJobDetails(job)) });
      }
      return ok(candidates);
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.LIST_FAILED,
        message: error instanceof Error ? error.message : 'Nomad candidate list failed',
      });
    }
  }

  /** One job read for both age and Meta. A failed read leaves the list entry's age and no Meta, so nothing is purged. */
  private async readCandidateJobDetails(
    job: NomadJobListEntry,
  ): Promise<Pick<NomadCandidateJob, 'submittedAt' | 'metaAgentId' | 'metaSessionId'>> {
    const listedAt = nanosToDate(job.SubmitTime);
    try {
      const full = await this.fetchJob(job.ID);
      return {
        submittedAt: listedAt ?? nanosToDate(full?.SubmitTime),
        metaAgentId: full?.Meta?.['herobids.agentId'] ?? null,
        metaSessionId: full?.Meta?.['herobids.sessionId'] ?? null,
      };
    } catch {
      return { submittedAt: listedAt, metaAgentId: null, metaSessionId: null };
    }
  }

  /**
   * Purge every job of a deleted agent: `agent-<agentId>` and `agent-<agentId>-<8 hex>` (a promoted or
   * standby candidate). The agent's sessions are gone, so jobs are found by listing, and no session check
   * applies. One failing purge is logged and does not stop the others.
   */
  async removeAgentRuntimes(
    agentId: string,
  ): Promise<Result<RemoveAgentRuntimesResult, RuntimeError>> {
    if (!agentId) return ok({ removed: 0 });

    let jobs: NomadJobListEntry[];
    try {
      jobs = await this.fetchAgentJobs();
    } catch (error) {
      return err({
        code: RUNTIME_ERROR_CODES.LIST_FAILED,
        message: error instanceof Error ? error.message : 'Nomad list failed',
        context: { agentId },
      });
    }

    let removed = 0;
    const exitWaitIds = new Set(this.jobsAwaitingExit.get(agentId));
    const failedRuntimeIds: string[] = [];
    for (const { ID: jobId } of jobs) {
      if (!isJobOfAgent(jobId, agentId)) continue;
      const outcome = await this.purgeJobOfAgent(jobId, agentId);
      if (outcome === 'failed') failedRuntimeIds.push(jobId);
      else if (outcome === 'purged' || outcome === 'vanished') exitWaitIds.add(jobId);
      if (outcome === 'purged') removed += 1;
    }
    // The canonical job is awaited by ID even when it is not listed. An earlier attempt may have purged it, and its
    // allocations stay queryable until garbage collection. Its ID comes from the agent ID, so a restart does not lose it.
    const canonicalJobId = agentJobId(agentId);
    if (!jobs.some(({ ID }) => ID === canonicalJobId)) exitWaitIds.add(canonicalJobId);

    // A purge only asks Nomad to stop a job. Each purged job must have its allocations exit, and the waits share one deadline.
    const deadline = Date.now() + ALLOCATION_EXIT_TIMEOUT_MS;
    const exits = await Promise.all(
      [...exitWaitIds].map(async (jobId) => ({ jobId, exited: await this.awaitAllocationsExited(jobId, deadline) })),
    );
    const stillRunning = exits.filter(({ exited }) => !exited.ok).map(({ jobId }) => jobId);
    if (stillRunning.length > 0) this.jobsAwaitingExit.set(agentId, new Set(stillRunning));
    else this.jobsAwaitingExit.delete(agentId);
    failedRuntimeIds.push(...stillRunning);

    if (failedRuntimeIds.length > 0) {
      return err({
        code: RUNTIME_ERROR_CODES.STOP_FAILED,
        message: `Failed to remove ${failedRuntimeIds.length} Nomad job(s) of agent ${agentId}`,
        context: { agentId, failedRuntimeIds, removed },
      });
    }
    logger.info({ agentId, removed }, 'Nomad jobs of deleted agent removed');
    return ok({ removed });
  }

  /**
   * Purges one job after a second check on its Meta: a job that names another agent is left alone, and a
   * candidate-format job with no Meta is left alone too.
   * A job that vanished since the listing is 'vanished'. An earlier attempt may have purged it, so its exit is still awaited.
   */
  private async purgeJobOfAgent(jobId: string, agentId: string): Promise<'purged' | 'vanished' | 'skipped' | 'failed'> {
    try {
      const job = await this.fetchJob(jobId);
      if (!job) return 'vanished';
      // Only the exact `agent-<id>` name may go without Meta. A suffixed job must name this agent, so a name match alone never purges it.
      const metaAgentId = job.Meta?.['herobids.agentId'];
      const nameIsCanonical = jobId === agentJobId(agentId);
      if (metaAgentId === undefined ? !nameIsCanonical : metaAgentId !== agentId) {
        logger.warn({ agentId, jobId, hasMeta: metaAgentId !== undefined }, 'Skipped Nomad job whose Meta does not name this agent');
        return 'skipped';
      }
    } catch (error) {
      logger.warn({ agentId, jobId, errorClass: error instanceof Error ? error.name : typeof error }, 'Failed to read Nomad job before purge');
      return 'failed';
    }

    // No sessionId option: the session-mismatch guard does not apply to a deleted agent.
    const stopped = await this.stop(jobId);
    if (!stopped.ok) {
      logger.warn({ agentId, jobId, code: stopped.error.code }, 'Failed to purge Nomad job of deleted agent');
      return 'failed';
    }
    return 'purged';
  }


  onTermination(handler: RuntimeTerminationHandler): () => void {
    this.terminationHandlers.add(handler);
    this.ensureTerminationPolling();
    return () => {
      this.terminationHandlers.delete(handler);
      // Stop polling when no more listeners
      if (this.terminationHandlers.size === 0 && this.terminationTimer) {
        clearInterval(this.terminationTimer);
        this.terminationTimer = null;
      }
    };
  }

  /** Shut down the adapter — stops termination polling. */
  async shutdown(): Promise<void> {
    if (this.terminationTimer) {
      clearInterval(this.terminationTimer);
      this.terminationTimer = null;
    }
    logger.info('NomadRuntimeAdapter shut down');
  }

  // ── Private: Nomad HTTP API ──────────────────────────────────────────────

  /** Build the path for a per-job endpoint, attaching the namespace query param
   * and any extra query parameters via URLSearchParams for correct encoding. */
  private _jobPath(jobId: string, extraParams?: Record<string, string>): string {
    const params = new URLSearchParams();
    if (this.config.namespace) params.set('namespace', this.config.namespace);
    if (extraParams) {
      for (const [k, v] of Object.entries(extraParams)) params.set(k, v);
    }
    const qs = params.toString();
    const encoded = encodeURIComponent(jobId);
    return `/v1/job/${encoded}${qs ? '?' + qs : ''}`;
  }

  private async nomadRequest(
    path: string,
    options: { method: string; body?: string },
  ): Promise<Response> {
    return this.client.request(path, options);
  }

  private async fetchJob(jobId: string): Promise<NomadJob | null> {
    const response = await this.nomadRequest(this._jobPath(jobId), {
      method: 'GET',
    });

    if (response.status === 404) return null;
    if (!response.ok) {
      throw new NomadApiError(
        `Nomad GET /v1/job/${jobId} failed (${response.status})`,
        response.status,
      );
    }

    return (await response.json()) as NomadJob;
  }

  private async fetchJobAllocations(jobId: string): Promise<NomadAllocation[]> {
    // Build the allocations path manually since _jobPath doesn't support path suffixes.
    const params = new URLSearchParams();
    if (this.config.namespace) params.set('namespace', this.config.namespace);
    const qs = params.toString();
    const path = `/v1/job/${encodeURIComponent(jobId)}/allocations${qs ? '?' + qs : ''}`;

    const response = await this.nomadRequest(path, { method: 'GET' });

    if (response.status === 404) return [];
    if (!response.ok) {
      throw new NomadApiError(
        `Nomad GET /v1/job/${jobId}/allocations failed (${response.status})`,
        response.status,
      );
    }

    return (await response.json()) as NomadAllocation[];
  }

  /** The single running allocation of a job. Zero or several is an error, never a guess. */
  private async findRunningAllocation(jobId: string): Promise<NomadAllocation> {
    const running = (await this.fetchJobAllocations(jobId)).filter(
      (alloc) => alloc.ClientStatus === 'running',
    );
    if (running.length !== 1) {
      throw new Error(`expected exactly one running allocation for ${jobId}, found ${running.length}`);
    }
    return running[0]!;
  }

  private execBase(allocId: string): Omit<NomadExecOptions, 'command'> {
    return {
      baseUrl: this.nomadAddr,
      token: this.config.token,
      namespace: this.config.namespace,
      allocId,
      task: AGENT_TASK_NAME,
      timeoutMs: WORKSPACE_EXEC_TIMEOUT_MS,
    };
  }

  private async fetchAgentJobs(): Promise<NomadJobListEntry[]> {
    // List all jobs, then filter by prefix client-side.
    // Nomad's prefix filtering happens via ?prefix= but returns all job stubs.
    const queryParams = new URLSearchParams();
    if (this.config.namespace) {
      queryParams.set('namespace', this.config.namespace);
    }
    const qs = queryParams.toString();
    const path = `/v1/jobs${qs ? `?${qs}` : ''}`;

    const response = await this.nomadRequest(path, { method: 'GET' });
    if (!response.ok) {
      throw new NomadApiError(
        `Nomad GET /v1/jobs failed (${response.status})`,
        response.status,
      );
    }

    const allJobs = (await response.json()) as NomadJobListEntry[];
    return allJobs.filter((j) => j.ID.startsWith(AGENT_JOB_PREFIX));
  }

  // ── Private: Termination Polling ─────────────────────────────────────────

  private ensureTerminationPolling(): void {
    if (this.terminationTimer) return;

    this.terminationTimer = setInterval(() => {
      void this.pollTerminations();
    }, this.pollIntervalMs);

    // Allow the timer to not keep the process alive
    if (this.terminationTimer && 'unref' in this.terminationTimer) {
      this.terminationTimer.unref();
    }

    logger.info({ intervalMs: this.pollIntervalMs }, 'Nomad termination polling started');
  }

  private async pollTerminations(): Promise<void> {
    if (this.terminationHandlers.size === 0) return;

    try {
      const jobs = await this.fetchAgentJobs();
      const seenJobIds = new Set<string>();

      for (const job of jobs) {
        seenJobIds.add(job.ID);
        const agentId = this.agentIdForJob(job.ID);
        if (!agentId) continue;

        const summary = job.JobSummary?.Children;
        if (!summary) continue;

        // Detect dead/failed jobs that were previously running
        const isDead = summary.Running === 0 && summary.Dead > 0 && summary.Pending === 0;
        if (!isDead) {
          // Still running or pending — update status, no termination event
          this.knownAllocations.set(job.ID, {
            agentId,
            sessionId: this.knownAllocations.get(job.ID)?.sessionId ?? '',
            status: 'running',
          });
          continue;
        }

        // Job is dead — determine crash vs voluntary stop
        const tracked = this.knownAllocations.get(job.ID);
        if (tracked?.status === 'stopped' || tracked?.status === 'crashed') {
          // Already handled
          continue;
        }

        // Look at allocation details for exit code
        let reason: RuntimeTerminationEvent['reason'] = 'scheduler_event';
        try {
          const allocations = await this.fetchJobAllocations(job.ID);
          const alloc = allocations[0];
          if (alloc) {
            const taskState = alloc.TaskStates ? Object.values(alloc.TaskStates)[0] : undefined;
            if (taskState?.Failed || alloc.ClientStatus === 'failed' || alloc.ClientStatus === 'lost') {
              reason = 'scheduler_event';
            } else if (alloc.ClientStatus === 'complete') {
              reason = 'container_exit';
            }
          }
        } catch {
          // Fall through with default reason
        }

        // A tracked job learned after a restart has no session. The job's Meta names it, so the crash is not misattributed.
        const sessionId = tracked?.sessionId || await this.readJobSessionId(job.ID);
        this.knownAllocations.set(job.ID, {
          agentId,
          sessionId,
          status: reason === 'container_exit' ? 'stopped' : 'crashed',
        });

        const event: RuntimeTerminationEvent = {
          runtimeId: job.ID,
          agentId,
          sessionId: sessionId || undefined,
          reason,
        };

        logger.info({ event }, 'Nomad termination detected');
        for (const handler of this.terminationHandlers) {
          void Promise.resolve(handler(event)).catch((err) => {
            logger.warn({ err, agentId }, 'Termination handler error');
          });
        }
      }

      // Remove stale tracking entries for jobs that no longer exist in Nomad
      // (e.g. manually purged outside of OpenAIdom).
      for (const trackedId of this.knownAllocations.keys()) {
        if (!seenJobIds.has(trackedId)) {
          this.knownAllocations.delete(trackedId);
          logger.info({ jobId: trackedId }, 'Removed stale tracking entry (job gone from Nomad)');
        }
      }
    } catch (error) {
      logger.warn({ error }, 'Nomad termination poll failed, will retry');
    }
  }
}
