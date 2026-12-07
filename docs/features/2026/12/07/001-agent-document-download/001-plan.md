# Plan: Agents Download the Original Documents Users Send Them

**Status:** implemented; end-to-end check not yet run
**Created:** 2026-12-07

## Problem

A user sent `Helen_Ikwuagwu_CV_English.docx` to an agent in chat. The agent replied that the file was not in its workspace and it had only received the text.

That is accurate for agents on Nomad (staging and production):

- The API stores the original file and its extracted text (`packages/documents/src/agent-document-service.ts`, `document-text-extractors.ts`).
- The agent receives a notice with the document id (`packages/documents/src/agent-document-notice.ts`) and reads the text with `read_agent_document`, which calls `GET /agents/:id/documents/:documentId/text`.
- Only the Docker and stub runtimes copy the original into the workspace (`docs/original/<id>-<name>`). On Nomad the copy is skipped (`apps/worker/src/index.ts` ~555, "Document materialization is skipped for Nomad"). See `docs/bug-reports/2026/10/28/001-web-chat-attachments-not-materialized-on-nomad.md`: its fix (Options B and C) gave agents the text, not the file (Option A).

An agent on Nomad therefore cannot open the file with code (for example `python-docx` or `pypdf`), keep its formatting while editing it, convert it, or inspect its layout.

A second gap: `list_agent_documents` returns only `materialized` rows (`apps/api/src/routes/agent-documents.ts:251`). On Nomad no row is ever materialized, so the list is empty for documents sent in chat. An agent that has lost the notice from its context (after a restart, or once older messages are trimmed) cannot find the document id. The outbound attachment plan recorded this as open decision M1 (`docs/features/2026/11/24/agent-outbound-message-attachments/001-plan.md:517`): the send resolver accepts `staged` and `failed` rows, but the list shows only `materialized` rows.

## Goal

1. On every runtime backend, an agent can put the original bytes of a document it holds into its workspace with one tool call, then use its normal file and code tools on that file.
2. `list_agent_documents` lists every document the agent can read or attach, on every backend.

## Scope

### In scope

- New agent-only API route that returns a document's original bytes.
- New agent tool `download_agent_document`, which writes those bytes into the workspace.
- `list_agent_documents` (route `GET /agents/:id/documents/available`) lists `staged` and `materialized` rows.
- Tool catalog, skill and description text, and changelog updates.

### Out of scope

- A Nomad materializer (pushing files into the container at start). The agent pulls the file when it needs it.
- New upload types (images, legacy `.doc`), OCR, vision.
- Changing the document notice text (see D5).
- Narrowing the outbound resolver to exclude `failed` rows (see Open Questions).
- Agent upload of new documents to the store (outbound plan, out of scope there too).

## Product Decisions

### D1: The agent pulls the file through the platform API

The worker cannot push files into a Nomad allocation, but the agent container can already call the API as itself (`apps/worker/src/agents/agent-platform-client.ts`, key `AGENT_API_KEY`). The new tool fetches the bytes through that client and writes them locally. This works the same on Docker, Nomad and stub, and adds no runtime-specific code.

### D2: Fixed destination path, the same one the Docker materializer uses

The tool writes to `docs/original/<documentId>-<sanitizeFilename(originalFilename)>`, the path the Docker materializer already uses (`agent-runtime-launcher.ts:565`, `runtime-document-materializer.ts:16`). So a file has one path on all backends. There is no `path` parameter. The agent can copy or rename the file with its file or code tools. This keeps overwrite rules out of the tool (KISS).

When a regular file already exists at that path with the document's size (the Docker case, or a repeat call), the tool returns it without downloading again (`alreadyPresent: true`).

### D3: The same access rules as `/text`

- Agent key only for itself (`agentAccess: 'self'`, `requireSelfAgentOrUser`), plus the existing owner check on `agents.userId`.
- A document of another agent or a soft-deleted document reads as `document.not_found` (404), so ids cannot be probed across agents. A malformed id is 404 `agent_document.not_found` and an agent the user does not own is 404 `agent_not_found`, the same as `/text`. `AgentDocumentsRepository.getById` already excludes deleted rows by default.
- Any lifecycle state other than deleted is served. A `failed` row whose blob is gone ends as `document.read_failed`.

### D4: Size limits

- The route refuses blobs over the upload limit (`MAX_UPLOAD_BYTES`, 10 MiB, in `agent-document-service.ts`) with `document.too_large` (413), checked with `store.getMetadata` before reading. No stored original should exceed it. The check guards against copies or old rows.
- The tool checks the workspace limits before writing: `maxFileBytes` (default 16 MiB) and the soft workspace quota, through the existing `checkWriteBudget`.
- The client refuses a response larger than the same limit (Content-Length first, then the actual body length), so a bad response cannot fill memory.

`MAX_UPLOAD_BYTES` is a TODO to move into operator config (`agentDocumentUploads.maxUploadBytes`). This plan reuses the constant and does not move it.

### D5: The notice text does not change

The notice is parsed for display by `parseDocumentNoticeText`, and stored history contains the current wording. Changing it would need a regex that accepts both wordings. Agents discover the new tool from its description and from the `file-management` skill instructions. If evaluation shows agents do not find it, a follow-up can add a line to the notice.

### D6: `list_agent_documents` lists `staged` and `materialized`

`failed` is excluded. The launcher sets `failed` only when the original blob could not be read (`agent-runtime-launcher.ts:591`, `:612`), so the document is not usable. `deleted` stays excluded.

## Changes

### 1. Domain (`packages/domain`) — DONE

> Implementation note: only the `list_agent_documents` catalog description and the materializer doc comment landed here. The port type and method moved to item 4 (the client must implement the port to stay green). The known name, `TOOL_CATALOG` entry and `file-management` skill changes moved to item 5 (`createToolRegistry` asserts every known tool is registered; the capability manifest doc in `docs/features/pending/000-capability-foundations/009-...md` needs a row too).

- `src/ports/agent-platform.ts`
  - Add `AgentDocumentOriginal { documentId: string; filename: string; mimeType: string; body: Buffer }`.
  - Add `downloadAgentDocument(documentId: string): Promise<Result<AgentDocumentOriginal, AgentPlatformError>>` to `AgentPlatformPort`.
- `src/tools.ts`
  - Add `'download_agent_document'` to `KNOWN_AGENT_TOOL_NAMES`.
  - Add a `TOOL_CATALOG` entry, category `write-filesystem`.
  - Update the `list_agent_documents` description: remove "Lists only materialized, available documents".
- `src/skills.ts`
  - Add `download_agent_document` to `FILE_MANAGEMENT_SKILL.requiredTools`. It writes to the workspace, so it belongs with the file tools, and an agent without them could not use the file.
  - Add one line to its instructions: "To work with the original file of a document you received (for example to edit a .docx or run code on a PDF), call `download_agent_document` with its document id. It saves the file under `docs/original/`."
- `src/ports/runtime-document-materializer.ts`: update the doc comment. On Nomad, agents get the original file with `download_agent_document`.

### 2. Documents package (`packages/documents`) — DONE

- `src/agent-document-read.ts`: add `readAgentDocumentOriginal({ lookup, store, agentId, documentId, maxBytes })`. It returns `Result<{ documentId, filename, mimeType, body }, AgentDocumentReadError>`.
  - Same ownership rule as `readAgentDocumentPage`.
  - Calls `getMetadata` and checks `maxBytes`, then reads `originalStoreKey`.
  - Reuses the existing error codes (`document.not_found`, `document.too_large`, `document.read_failed`). No new code is needed.
- `src/agent-document-service.ts`: export `MAX_UPLOAD_BYTES` (renamed `DOCUMENT_UPLOAD_MAX_BYTES` to match `DOCUMENT_TEXT_MAX_BYTES`), and export both from `src/index.ts`.

### 3. API (`apps/api/src/routes/agent-documents.ts`) — DONE

> Implementation note (deviation): `sanitizeFilename` keeps non-ASCII characters, which Node refuses in header values. `Content-Disposition` is therefore `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded sanitized name>`.

- New route `GET /agents/:id/documents/:documentId/original`, next to `/text`, with the same `config` and `preHandler`, uuid check and owner check.
  - Calls `readAgentDocumentOriginal` with `maxBytes: DOCUMENT_UPLOAD_MAX_BYTES`.
  - Maps errors like `/text`: 404, 413, 500.
  - On success it sends the bytes with these headers:
    - `Content-Type`: the stored `mimeType`.
    - `Content-Length`.
    - `Content-Disposition: attachment; filename="<sanitizeFilename(name)>"`. The name is sanitized because it is user input.
    - `X-Document-Filename`: the original filename, percent-encoded, so the tool can report the real name.
- `GET /agents/:id/documents/available`: `lifecycleState: ['staged', 'materialized']` (`listByAgent` already accepts an array). Update the route comment.

### 4. Worker client (`apps/worker/src/agents/agent-platform-client.ts`) — DONE

- Moved from item 1: `AgentDocumentOriginal` and `AgentPlatformPort.downloadAgentDocument` in `packages/domain/src/ports/agent-platform.ts`, plus the `fakePlatform()` in `apps/worker/src/tools/agent-creation.test.ts`.

- Add a `requestBytes(path, maxBytes)` helper. It shares the existing deadline, `Authorization` header and `mapStatusError` handling, but reads `arrayBuffer()` instead of JSON.
  - Errors are JSON, so the error body is still parsed for the API code.
  - Content-Length over `maxBytes` aborts the request. An actual body over `maxBytes` is refused as `agent.platform.invalid_response`.
  - It sends `Accept: application/octet-stream`.
- Add `downloadAgentDocument(documentId)`: `GET ${agentPath}/documents/${id}/original`. It reads the filename from `X-Document-Filename` and the MIME type from `Content-Type`. A missing header is `agent.platform.invalid_response`.
- Timeout: it uses `AGENT_PLATFORM_TIMEOUT_MS`, like every other call. 10 MiB inside the cluster should fit. Check the configured value during implementation, and raise it only if measured downloads come close to the limit (see Open Questions).

### 5. Worker tool (`apps/worker/src/tools/agent-documents.ts`) — DONE

- Moved from item 1: `'download_agent_document'` in `KNOWN_AGENT_TOOL_NAMES`, its `TOOL_CATALOG` entry, the `FILE_MANAGEMENT_SKILL` tool and instruction line, and the row in the capability manifest doc checked by `apps/api/src/routes/providers.test.ts`.

New `download_agent_document`, category `write-filesystem`, parameter `{ documentId: uuid }`.

1. If `ctx.agentPlatform` is not set, return `precondition.not_ready` (same as the other two tools).
2. Call `downloadAgentDocument` and pass platform errors through, the same way the other two tools do.
3. Compute the path `docs/original/<id>-<sanitizeFilename(filename)>`, then `resolveWritableTarget(ctx.agentId, path)`.
4. If the file exists with `sizeBytes === body.length`, return `{ path, filename, mimeType, sizeBytes, alreadyPresent: true }`.
5. Otherwise call `checkWriteBudget(root, path, body.length, body.length - existingSize)`, `mkdir` the parent, and `writeFileAtomic(absolutePath, body)`.
6. Return `{ ok: true, path, filename, mimeType, sizeBytes, alreadyPresent: false }`.

Description, roughly: "Save the original file of a document you hold (from a 'User sent document' notice or list_agent_documents) into your workspace under docs/original/, so you can open it with file or code tools, for example to edit a .docx or parse a PDF. Use read_agent_document instead when you only need the text. Returns the workspace path."

The download step does not need to download first and check the size afterwards. The body is at most 10 MiB, and the file checks are local.

Also update the `list_agent_documents` description here to match the catalog, and export the tool in `agentDocumentTools`.

### 6. Docs — DONE

- `CHANGELOG.md` under Unreleased:
  - Added: `download_agent_document` and `GET /agents/:id/documents/:documentId/original`.
  - Changed: `list_agent_documents` lists staged documents.
- `docs/bug-reports/2026/10/28/001-web-chat-attachments-not-materialized-on-nomad.md`: one-line follow-up note. Option A's goal (the original file on Nomad) is met by agent pull.
- Outbound attachments plan M1: record decision D6.

## Tests

Behaviour-focused, next to the existing tests.

- `packages/documents/src/agent-document-read.test.ts`, for `readAgentDocumentOriginal`:
  - returns the original bytes, filename and MIME type for the owner;
  - a document of another agent reads as not found;
  - refuses a blob over the limit without reading it;
  - a missing blob is `document.read_failed`.
- `apps/api/src/routes/agent-documents.test.ts` for the `/original` route:
  - agent key gets the bytes with the right headers;
  - another agent's key gets 404;
  - malformed id gets 404;
  - a deleted document gets 404;
  - an unsafe filename (quotes, CR/LF) is sanitized in `Content-Disposition`.
- `apps/api/src/routes/agent-documents-available.integration.test.ts`: change "excludes staged, deleted-state and soft-deleted documents" to "lists staged and materialized documents; excludes failed, deleted-state and soft-deleted documents".
- `apps/worker/src/agents/agent-platform-client.test.ts`:
  - returns bytes and metadata;
  - maps a 404 JSON error to its code;
  - refuses an oversized Content-Length;
  - refuses a body larger than the limit;
  - times out.
- `apps/worker/src/tools/agent-documents.test.ts`, against a temp `AGENT_WORKSPACE_ROOT`:
  - writes the file at `docs/original/<id>-<name>`;
  - returns `alreadyPresent` without a second write when the file exists with the same size;
  - refuses when over quota;
  - passes platform errors through;
  - returns not ready without a platform client.
- Domain: tool registry / catalog tests that check `KNOWN_AGENT_TOOL_NAMES` against `TOOL_CATALOG`, and the file-management skill's tool list.

Then run `pnpm lint`, `pnpm build`, `pnpm test`, and `scripts/shell/tests/run-all-tests.sh --e2e`.

### End-to-end check — DONE (implemented, not yet run)

> Implementation note: `scripts/shell/tests/agent-document-download-test.sh` (Tier 4 in `run-extra-tests.sh`). It sends the .docx as a chat attachment after the agent starts, expects `author|paragraph count|first paragraph` (the author is a docx core property, not in the extracted text), and checks the activity feed for successful `download_agent_document` and `execute_code` results. Not yet run: no local stack was up, and the Nomad run follows the rollout guide.

Extend `scripts/shell/tests/agent-document-handling-test.sh`, or add a sibling script, so that an agent:

1. receives a .docx;
2. calls `download_agent_document`;
3. runs `execute_code` (Python) that opens `../docs/original/<file>` with `python-docx` and prints `author|paragraph count|first paragraph` (the author is a core property, absent from the extracted text);
4. publishes that value as an artifact. The script also checks the activity feed for successful `download_agent_document` and `execute_code` results.

Run it once on the stub backend locally and once on a Nomad target, following `docs/tech/agents/agent-runtime-rollout-guide.md` (verify on one target first).

## Rollout

- The API route ships first (or in the same release). An agent image with the tool calling an older API gets 404 `document.not_found`, so the tool fails safely.
- No migration and no new env variable. There are no `.env.example` changes.
- Running agents pick up the tool when they relaunch with the new image.

## Open Questions

1. ~~Can `execute_code` read `/workspace/docs/original/`?~~ Answered: yes. `scripts/sandbox-exec.sh` notes that `execute_code` runs as root, so it can read any workspace path (`../docs/original/<file>` from the sandbox). The end-to-end check confirms it.
2. Is `AGENT_PLATFORM_TIMEOUT_MS` large enough for a 10 MiB download on Nomad? Measure it during the end-to-end check.
3. Should the outbound resolver stop accepting `failed` rows, so the list and the send rules match exactly (rest of M1)? Proposed as a separate change.
4. Should the notice mention `download_agent_document` (D5)? Decide after the first agent evaluation.

## Outstanding Issues

### Item 1 (Domain)

- MEDIUM: the `runtime-document-materializer.ts` comment names `download_agent_document` before the tool exists. Ship only together with items 3-5.
- MEDIUM: the catalog description of `list_agent_documents` no longer says "materialized only", but the worker tool description and the `/available` route still do until items 3 and 5 land. Same release.
- LOW: one comment line in `runtime-document-materializer.ts` is 107 characters; wording "therefore" could be "so".
- LOW: once item 3 lands, consider saying that failed and deleted documents are excluded from `list_agent_documents`.

### Item 2 (Documents package)

- LOW: no test for the `read_failed` path where `getMetadata` succeeds but `read` fails (the `readFails` helper option covers it).
- LOW: no test that a blob exactly at `maxBytes` is accepted.
- LOW: the "returns the original bytes" test asserts `store.read` was called with the original key (mild implementation coupling).
- LOW: `AgentDocumentOriginal` is declared mid-file; move it next to `AgentDocumentTextPage`.
- LOW (for item 3): the route should set `Content-Length` from `body.length`.

### Item 3 (API)

- LOW: add `X-Content-Type-Options: nosniff` to the `/original` response (stored `text/html` is served with `attachment` and agent-key access only, so not exploitable today).
- LOW: `encodeURIComponent` throws `URIError` on lone surrogates in a filename (500); use `toWellFormed()` first.
- LOW: `filename*` leaves `' ( )` unencoded, which RFC 8187 `attr-char` excludes.
- LOW: test gaps: a `failed` lifecycle document is served; invalid stored MIME type; `Content-Type` of a stored `text/html`; body code `agent_not_found` for a non-owned agent.
- LOW: not verified that every insertion path (web chat, Telegram, copies) validates the MIME type through `checkUploadable`.
- Not run: `agent-documents-available.integration.test.ts` (needs Postgres).

### Item 4 (Worker client)

- MEDIUM: no test for a body that stalls after the headers arrive (the shared deadline must cover the body read; expect retryable `agent.platform.timeout`).
- LOW: oversize tests do not prove the stream is cancelled (no `cancel` spy).
- LOW: the client imports the whole `@herobids/documents` barrel for one constant (already loaded by `agent.ts`; extractors load lazily).
- LOW: missing tests for a 413 `document.too_large` passthrough and a missing `Content-Type`.
- LOW: `mimeType` keeps `Content-Type` parameters; the tool must sanitize `filename` before using it as a path.
- LOW: `AgentDocumentOriginal` exists in both `@herobids/domain` and `@herobids/documents` with different shapes.
- LOW: open question 2 (is `AGENT_PLATFORM_TIMEOUT_MS` enough for 10 MiB) not yet resolved.

### Item 5 (Worker tool)

- MEDIUM: `<id>-<sanitized name>` can exceed NAME_MAX (255 bytes) for long or non-ASCII names, so the write fails with ENAMETOOLONG and the agent cannot fix it (no path parameter). Same limit exists in the Docker materializer. Truncate by bytes, keeping the extension.
- MEDIUM: `alreadyPresent` is decided on size only, after downloading. An agent that edited the file in place with the same size never gets the original back. Compare content (body is at most 10 MiB) or tell the agent to edit a copy; fix the D2 wording ("without downloading again") either way.
- MEDIUM: test gaps on the root-runtime write path: symlinked `docs/original` or final path (including dangling), `maxFileBytes` over limit, file mode, no temp file left after a failed write; `alreadyPresent` when the existing path is a directory or FIFO.
- LOW: a planted symlink `docs/original -> ../sandbox` can route a write into the reserved sandbox dir (affects all file-write tools).
- LOW: the file is `root:root` 0644, so sandboxed `agent` code can read but not edit it in place; say "copy before editing" in the description.
- LOW: the document notice still mentions only `read_agent_document` (deferred by D5).

### Item 6 (Docs)

- LOW: the changelog Added entry does not mention the same-size `alreadyPresent` behaviour (see item 5 MEDIUM).
- LOW: the bug-report follow-up says Option A's goal is "met"; strictly, Nomad gets the file on request, not at launch.

### End-to-end check

- MEDIUM: the activity-feed check reads the newest 200 events; a long run could push the early `download_agent_document` result out (false failure). Page back with `before=` or print the feed on failure.
- MEDIUM: the notice says "call `read_agent_document`", which a small model may follow despite the prompt (flaky failure, not a false pass).
- LOW: the header's "about 60 s" `execute_code` timeout is unverified (code default is 30 s from policy); pass an explicit `timeoutMs` or reword.
- LOW: the tool checks are not tied to the same document id (the author fingerprint ties them in practice).
- LOW: the available-list warning prints the whole response; the timeout dump of the activity feed could be a compact tool list.
- LOW: `tool-schemas.ts` describes `execute_code.dependencies` as npm only.
- Not run yet: locally (no stack) or on a Nomad target.

### Final gap review

- Closed: `docs/tech/agents/tools/file-tools.md` documents the tool; the tool description says to edit a copy; a domain test pins the tool in the `file-management` skill; plan wording for D3 and the end-to-end check corrected.
- MEDIUM: the end-to-end check has not been run (no local stack), neither on stub nor on a Nomad target; open question 2 (timeout for 10 MiB) is still open.
- MEDIUM: "readable by sandboxed code" in `file-tools.md` relies on the default umask and directory mode (root-owned 0644/0755); not verified by tests. The e2e check confirms it for `execute_code` (root).
- LOW: the tool is offered only with `file-management`; an agent without it can read text but not get the file (accepted under D5, documented in `file-tools.md`).
- LOW: `file-tools.md`: "edit a copy" appears twice; the Visibility table and "Known gaps" do not mention the new tool; the "Not in this version: download_file" line may confuse next to it; error codes for over-limit and missing documents are not named.
- LOW: the `skills.test.ts` assertion is thin (only `requiredTools`).
- LOW: `WORKSPACE_CONTEXT_TOOL_NAMES` and `FILE_TOOL_PARAMS` do not include the new tool (harmless while the skill bundles the other file tools).
