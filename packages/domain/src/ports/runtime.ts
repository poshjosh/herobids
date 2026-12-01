// ── Resource Profile ────────────────────────────────────────────────────────

/**
 * Per-tier configurable resource profile for agent runtimes.
 *
 * Every field must be explicit — no adapter is allowed to silently apply
 * a different value for the same profile. The operator config drives these
 * values; the adapter translates them to the scheduler's native format
 * (Docker HostConfig, Nomad resources stanza, ECS task definition, etc.).
 */
export interface RuntimeResourceProfile {
  /** Hard memory limit in MB (OOM kill boundary). */
  memoryLimitMb: number;
  /** Memory reservation in MB (soft, used for scheduling decisions). TODO(Phase 4): wire into scheduler-specific config. */
  memoryReservationMb?: number;
  /** CPU shares (relative weight; e.g. 256 ≈ 0.25 vCPU on a 1024-scale). */
  cpuShares: number;
  /** Max number of PIDs / processes inside the runtime. */
  maxProcesses: number;
  /** Temp storage limit in MB (e.g. /tmp tmpfs size). */
  tempStorageMb: number;
  /** Soft workspace quota in MB, enforced inside the container by the file tools (not a disk limit). */
  workspaceDiskMb?: number;
  /** Wall-clock timeout in ms (0 = no limit, runtime is killed after this). */
  maxWallClockMs?: number;
}

// ── Launch Config ───────────────────────────────────────────────────────────

/** Scheduler-neutral launch configuration for an agent runtime. */
export interface RuntimeLaunchConfig {
  agentId: string;
  sessionId: string;
  /** Container / task image. */
  image: string;
  /** Environment variables as key-value pairs. Each adapter transforms to its target format. */
  env: Record<string, string>;
  /** Metadata labels for the runtime (agentId, sessionId, role). */
  labels: Record<string, string>;
  /** Resource profile — per-tier configurable. */
  resources: RuntimeResourceProfile;
  /** Network to join (adapter-specific interpretation; Docker network name, Nomad network stanza, etc.). */
  network?: string;
  /** `standby` starts the runtime with its restore gate closed (no ticks, messages or tools). Default `active`. */
  mode?: RuntimeMode;
}

/** Runtime launch mode. A standby runtime stays gated until its restore gate is opened. */
export type RuntimeMode = 'standby' | 'active';

/** Launch config for a candidate runtime used by an agent update. Always starts in standby. */
export interface RuntimeCandidateLaunchConfig extends RuntimeLaunchConfig {
  /** Short update identifier used to derive the candidate's runtime name. */
  updateShortId: string;
  /** Agent config and tool policy recorded in the candidate's spec. The env remains the transport the container reads. */
  agentConfig?: Record<string, unknown>;
  toolPolicy?: Record<string, unknown>;
}

/** Outcome of a workspace copy between two runtimes. */
export interface WorkspaceTransferResult {
  /** Bytes streamed from the source archive. */
  bytes: number;
}

/** One regular file in a workspace manifest. Paths are relative to /workspace. */
export interface WorkspaceManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

// ── Handle & Status ─────────────────────────────────────────────────────────

/** Opaque handle returned after a successful launch. */
export interface RuntimeHandle {
  /** Scheduler-assigned unique runtime identifier. */
  runtimeId: string;
  agentId: string;
  sessionId: string;
  startedAt: string;
  /** Image reference the runtime was launched from. Optional for adapters that cannot report it. */
  imageRef?: string;
  /**
   * Image digest (`sha256:...`). Docker reports the local image ID. Nomad reports the digest only when the
   * image ref carries one (`@sha256:`), and null for a tag pin, where `imageRef` is the version identity.
   */
  imageDigest?: string | null;
  /** Scheduler-side name for the runtime (Docker container name or Nomad job ID). */
  runtimeRef?: string;
}

/** Observable runtime status. */
export type RuntimeStatus = 'running' | 'stopped' | 'crashed' | 'unknown';

/** Result of inspecting a single runtime. */
export interface RuntimeInspectResult {
  runtimeId: string;
  agentId: string;
  status: RuntimeStatus;
  exitCode?: number;
  startedAt?: string;
  finishedAt?: string;
}

// ── Reconciliation ──────────────────────────────────────────────────────────

/** Result of a reconciliation scan comparing desired vs actual runtimes. */
export interface RuntimeReconcileResult {
  /** Runtime IDs that exist but shouldn't (orphans). */
  orphans: string[];
  /** Agent IDs that should be running but have no runtime. */
  missing: string[];
  /** Total running runtimes counted. */
  runningCount: number;
}

// ── Termination Events ──────────────────────────────────────────────────────

/** Event emitted when a runtime terminates (crashes or exits). */
export interface RuntimeTerminationEvent {
  runtimeId: string;
  agentId: string;
  sessionId?: string;
  /** Source classifier — caller decides crash taxonomy from this. */
  reason: 'container_exit' | 'scheduler_event' | 'reconcile_no_container';
  exitCode?: number;
}

/** Handler for runtime termination events. */
export type RuntimeTerminationHandler = (
  event: RuntimeTerminationEvent,
) => void | Promise<void>;

// ── Runtime Error ───────────────────────────────────────────────────────────

/** A runtime operation error with a namespaced code. */
export interface RuntimeError {
  /** Dot-namespaced code from {@link RUNTIME_ERROR_CODES}. */
  code: string;
  /** Human-readable description. */
  message: string;
  /** Optional structured metadata for diagnostics. */
  context?: Record<string, unknown>;
}

/** Well-known error codes for runtime operations. */
export const RUNTIME_ERROR_CODES = {
  LAUNCH_FAILED: 'runtime.launch_failed',
  STOP_FAILED: 'runtime.stop_failed',
  KILL_FAILED: 'runtime.kill_failed',
  INSPECT_FAILED: 'runtime.inspect_failed',
  LIST_FAILED: 'runtime.list_failed',
  RECONCILE_FAILED: 'runtime.reconcile_failed',
  TIMEOUT: 'runtime.timeout',
  NOT_FOUND: 'runtime.not_found',
  ALREADY_EXISTS: 'runtime.already_exists',
  SESSION_MISMATCH: 'runtime.session_mismatch',
  WORKSPACE_TRANSFER_FAILED: 'runtime.workspace_transfer_failed',
  WORKSPACE_MANIFEST_FAILED: 'runtime.workspace_manifest_failed',
  /** The source `tar` reported that a file changed while it was read, so the agent was writing. */
  WORKSPACE_CHANGED: 'runtime.workspace_changed',
  /** Workspace exceeds the transfer size cap. Refused before the candidate receives it. */
  WORKSPACE_TOO_LARGE: 'runtime.workspace_too_large',
  RENAME_FAILED: 'runtime.rename_failed',
  /** Operation is part of the update seam but this adapter has not implemented it yet. */
  NOT_IMPLEMENTED: 'runtime.not_implemented',
} as const;

/** Helper to construct a {@link RuntimeError} with a known error code. */
export function runtimeError(
  code: string,
  message: string,
  context?: Record<string, unknown>,
): RuntimeError {
  return { code, message, context };
}

/** Error for an update-seam operation an adapter does not support yet. */
export function notImplementedRuntimeError(operation: string): RuntimeError {
  return runtimeError(RUNTIME_ERROR_CODES.NOT_IMPLEMENTED, `${operation} is not implemented by this runtime adapter`, { operation });
}

// ── Startup Observation ─────────────────────────────────────────────────────

/**
 * What the scheduler reports about a runtime's startup for one session.
 * `queued`: registered but not yet placed on a node. `placed`: an allocation
 * for the current registration has been assigned to a node.
 */
export type RuntimeStartupObservation =
  | { kind: 'queued'; registeredAt?: Date }
  | { kind: 'placed'; placedAt: Date; allocationId: string; nodeId?: string };

export interface RuntimeStopOptions {
  sessionId?: string;
}

/** Outcome of removing every runtime of one agent. */
export interface RemoveAgentRuntimesResult {
  /** Runtimes removed (a runtime that was already gone is not counted). */
  removed: number;
}

// ── The Port ────────────────────────────────────────────────────────────────

import type { Result } from '../result.js';

/**
 * RuntimePort — scheduler-neutral contract for agent runtime placement.
 *
 * Each adapter (Docker, Nomad, stub) implements this interface to provide
 * transport-level operations. OpenAIdom lifecycle logic (env var injection,
 * crash classification, reconciliation semantics) lives in shared code
 * that consumes this port.
 *
 * All methods return {@link Result}`<T, RuntimeError>` — adapters must
 * never throw. Errors carry a code from {@link RUNTIME_ERROR_CODES}.
 */
export interface RuntimePort {
  /** Launch a new agent runtime. Returns a handle for tracking. */
  launch(config: RuntimeLaunchConfig): Promise<Result<RuntimeHandle, RuntimeError>>;

  /**
   * Gracefully stop a runtime by its scheduler-assigned ID. When `sessionId` is
   * given, adapters that key runtimes by a stable ID (Nomad job per agent) must
   * refuse with SESSION_MISMATCH if the live runtime belongs to another session.
   */
  stop(runtimeId: string, options?: RuntimeStopOptions): Promise<Result<void, RuntimeError>>;

  /** Forcefully kill a runtime (no grace period). */
  kill(runtimeId: string): Promise<Result<void, RuntimeError>>;

  /** Inspect a runtime's current status. */
  inspect(runtimeId: string): Promise<Result<RuntimeInspectResult, RuntimeError>>;

  /** List all runtimes managed by this scheduler. */
  list(): Promise<Result<RuntimeInspectResult[], RuntimeError>>;

  /**
   * Reconcile desired vs actual runtimes.
   * Returns counts of orphans, missing runtimes, and total running count.
   */
  reconcile(): Promise<Result<RuntimeReconcileResult, RuntimeError>>;

  /**
   * Subscribe to runtime termination events (crashes, exits).
   * Returns an unsubscribe function.
   *
   * The adapter is responsible for detecting terminations via its native
   * mechanism (Docker event stream, Nomad allocation watch, etc.) and
   * invoking the handler for each detected event.
   */
  onTermination(handler: RuntimeTerminationHandler): () => void;

  /**
   * Shut down the adapter — tear down any background polling, timers,
   * or persistent connections that would otherwise leak on process exit.
   * Optional: only adapters that hold long-lived resources need to implement this.
   */
  shutdown?(): Promise<void>;

  /**
   * Observe whether a session's runtime has been placed on a node yet.
   * Optional: schedulers without placement semantics (Docker, stub) omit it.
   * Returns NOT_FOUND when the runtime or its session identity does not exist,
   * and INSPECT_FAILED when the scheduler cannot be queried (never `queued`).
   */
  observeStartup?(
    runtimeId: string,
    sessionId: string,
  ): Promise<Result<RuntimeStartupObservation, RuntimeError>>;

  /**
   * Tell the adapter which runtime is an agent's live one after a worker restart. Optional: only
   * adapters whose runtime refs are not derivable from the agent ID (Nomad promoted candidates) need it.
   * Idempotent, and a no-op for refs the adapter does not treat as a promoted candidate.
   */
  trackRecoveredRuntime?(agentId: string, sessionId: string, runtimeRef: string): void;
  /**
   * Start a candidate runtime for an agent update. The runtime starts in standby
   * with its restore gate closed. `runtimeRef` in the handle is the candidate name.
   */
  startCandidate(
    config: RuntimeCandidateLaunchConfig,
  ): Promise<Result<RuntimeHandle, RuntimeError>>;

  /** Copy `/workspace` from a source runtime into a candidate runtime. Streams; never stages on disk. */
  transferWorkspace(
    sourceRuntimeRef: string,
    candidateRuntimeRef: string,
  ): Promise<Result<WorkspaceTransferResult, RuntimeError>>;

  /** Manifest (relative path, size, sha256) of a runtime's `/workspace` regular files, sorted by path. */
  computeWorkspaceManifest(
    runtimeRef: string,
  ): Promise<Result<WorkspaceManifestEntry[], RuntimeError>>;

  /** Stop a replaced runtime and remove it. Nothing is kept, and the canonical name is free afterwards. */
  retire(runtimeRef: string): Promise<Result<void, RuntimeError>>;

  /**
   * Rename a runtime to the canonical name. Resolves to the ref the runtime answers to afterwards.
   * Backends that cannot rename (Nomad jobs) return `runtimeRef` unchanged.
   */
  rename(runtimeRef: string, newName: string): Promise<Result<string, RuntimeError>>;

  /** Stop and remove a candidate that never got promoted. */
  discardCandidate(runtimeRef: string): Promise<Result<void, RuntimeError>>;

  /**
   * Stop and remove every runtime of an agent that was deleted: the canonical runtime, a promoted or
   * standby update candidate, and any held copy. The adapter discovers them itself, because the
   * agent's sessions (and their stored runtime refs) are already gone. Matching is exact on the agent
   * ID, so another agent's runtimes are never touched. A failure on one runtime does not stop the
   * others. If any removal failed, the result is an error whose context lists the failed runtime IDs.
   */
  removeAgentRuntimes(agentId: string): Promise<Result<RemoveAgentRuntimesResult, RuntimeError>>;
}
