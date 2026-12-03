# Bug Report: Agent update fails on Nomad with `agent.update_source_unreadable` because exec drops the tail of the workspace stream
- **Status:** FIXED in code (not committed). Verified on a disposable local Nomad and by read-only reads against the staging agent. Not yet deployed to staging.
- **Severity:** High. Every agent update on Nomad was affected. The failure is safe (nothing changes, the agent is resumed), but the update cannot succeed and retrying does not help.
- **Date:** 2026-12-03
- **Environment:** staging, agent `job-searcher` (`da94c8e1-3b79-42ef-96e3-6a1a5d2ec9d2`), update `2de0016d-58c1-4b51-a3bc-e03a3253990b`, Nomad 1.9.7, docker driver, workspace 3.6 MB.
- **Related:** `docs/features/2026/11/29/001-agent-update/001-plan.md`, `docs/tech/agents/agent-updates-operator-guide.md`

## Symptom

The update row ended `failed` with `agent.update_source_unreadable` about 0.4 s after it was claimed, before any candidate was started. The worker log had only the inner code `runtime.workspace_manifest_failed`, because the runtime error message was not logged. The agent was left active and running.

## Investigation (read-only)

- `computeWorkspaceManifest` reads `/workspace` as a tar stream over the Nomad exec websocket. Reading it with the adapter's own code failed 2 of 3 times with `workspace archive truncated`. The stream stopped at 2.9 to 3.0 MB of the real 3,686,912 bytes, and the session reported exit 0.
- The plain `nomad alloc exec ... tar -cf - -C / workspace | wc -c` command, which shares no code with herobids, was short in 7 of 8 runs.
- The same `tar` run inside the container (`tar ... | wc -c`) was complete.
- Keeping the process alive for 3 seconds after `tar` finished (`sh -c 'tar ...; sleep 3'`) gave a complete stream in 6 of 6 runs.

## Root Cause

Nomad 1.9.7 exec can deliver the process exit frame before all stdout frames, so when the process exits right after its last write the tail of stdout is lost while the exit code is still 0. The source read script exited as soon as `tar` finished. The parser detected the short archive (it never accepted it as complete), so the update failed safely, but a read of a few MB failed most of the time.

This was already seen on Docker Desktop for streams of about 32 MiB and was handled as "fails safe, retry" in the integration tests. It was not known to affect a 3.6 MB workspace, and the manifest read (M1) is not retried.

## Fix

1. `SOURCE_TAR_SCRIPT` (nomad-runtime-adapter.ts): after a clean `tar`, the script waits for stdin to close before it exits, so the exit frame cannot overtake stdout. A failed `tar` exits at once, because its archive is cut anyway and only the exit code matters. fd 3 keeps the real stdin, because a background job gets `/dev/null` as stdin in a non-interactive shell.
2. `computeWorkspaceManifest` closes stdin once the parser has read the end-of-archive marker. `readExitCodeAfterFailure` closes stdin too, and gives up after 15 s. A failed source tar has already exited, so that stdin close may fail; it is ignored and the error reports tar's exit code (for example `tar exited with 2`) instead of `exec connection is not open`. The same applies to the source side of `transferWorkspace`.
3. `transferWorkspace` no longer reads the source until the stream ends (it no longer ends on its own). The tar parser reads up to the end-of-archive marker, each chunk is forwarded to the candidate on the way, then stdin is closed on both sides. A changed source (busybox "short read", exit 75) is still detected from the exit code, now also when the parser sees the short archive.
4. The orchestrator now logs the runtime error message (and the handover stage and code) when an update ends before promotion. The row still holds only the bounded reason.

## Files Changed

- `apps/worker/src/agents/nomad-runtime-adapter.ts`
- `apps/worker/src/agents/agent-update-orchestrator.ts`
- `apps/worker/src/agents/nomad-runtime-adapter-workspace.test.ts` (a source that exited before the stdin close reports tar's exit code, for the manifest and the transfer)
- `apps/worker/src/agents/nomad-source-tar.test.ts` (wrapper holds until stdin closes; exits at once on tar failure; signal while waiting)
- `apps/worker/src/agents/nomad-runtime-adapter.update.integration.test.ts` (new multi-MiB regression test; `dropTail` now stops reading at the cut)

## Verification

- Unit: `nomad-source-tar.test.ts` 34/34. `apps/worker` 206 files passed, 4642 tests passed, 87 skipped. `pnpm build` passes.
- Script on dash (`node:22-slim`) and busybox ash (`node:22-alpine`): holds until stdin closes, exits at once when stdin is already closed.
- Disposable local Nomad 1.9.7 (`scripts/shell/tests/run-nomad-it.sh`): 17/17. The new test (about 29 MiB, 300 small files plus two large ones, 12 reads and a copy) fails on the old code with `workspace archive truncated` and passes with the fix.
- Staging, read-only (SSH tunnel with the read-only Nomad token, manifest reads only, nothing written): 201 of 202 reads of the real agent workspace succeeded with the fix, against about 1 in 3 or worse before. The one failure ended after 147 ms with a short archive. I did not capture its exit code, so I do not know whether it was a file changing under `tar` or a rare loss. It would end an update safely.

## Not done / follow-ups

- Not deployed. Staging still runs the old code, so the update on `da94c8e1` will fail the same way until the worker is redeployed.
- A 50 MB+ workspace on a real Linux Nomad node (not Docker Desktop) is still untested.
- The "agent.update_source_unreadable" message says "try again in a few minutes". That is right for a transient change, wrong for a persistent fault such as this one.
- The agent's session has no recorded image (`image_ref` empty, because it started before the feature), and its job already ran the pinned image, yet an update was offered. The availability check was not read; it may offer an update to pre-feature agents that are already current.
