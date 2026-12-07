# Plan: Agent Outbound Message Attachments

> **Status (2026-11-24):** In progress. Not part of [two-way agent chat](../../../10/15/002-two-way-agent-chat/001-plan.md). Attachments attach to outbound message rows, not conversation message rows.

**Status:** in progress  
**Created:** 2026-07-13  

## Problem

Agents can send only text. No agent can send a document (PDF, DOCX, or text) to its user, to an external email address, or to another agent.

Current state:
- `send_message` accepts `subject`, `body`, `messageClass`, `emailDelivery`, `contextRef`. Telegram delivery uses `sendMessage` only.
- `send_email` accepts `to`, `cc`, `bcc`, `subject`, `body`, `fromConnectionId`. It sends through the Gmail adapter (`apps/worker/src/gmail-adapter.ts`), which builds a raw RFC 2822 message with no attachments. SES sends only platform alerts and billing mail, so it is not part of this plan.
- `message_child_agent` accepts `agentId` and `message`. `message_peer_agent` accepts `agent` and `message`. Both are text only.
- Agents can read a stored document (`read_agent_document`) but cannot send one.

## Goal

An agent can attach documents it holds to any message it sends, to the same recipients it can already message. There is one mechanism: `documentIds`.

Example: an agent applying for a job sends the owner's CV (PDF) to the employer with `send_email`, and sends the owner a copy of the cover letter with `send_message`.

## Scope

### In scope

- `documentIds` on `send_message`, `send_email`, `message_child_agent`, and `message_peer_agent`
- Documents sent to a human arrive as attachments (Telegram `sendDocument`, email MIME)
- Documents sent to an agent are copied into that agent's store
- `list_agent_documents`, so an agent can find the documents it holds
- Audit of what was sent, to whom, and with what outcome

### Out of scope

- Agent-generated binary attachments from raw bytes
- Published artifacts as attachments
- New recipient rules. Each tool keeps its current rules for who it can reach.
- Web chat attachment delivery (not verified in code; see Open Questions)
- Multi-part upload from the agent runtime

## Product Decisions

### D1: One mechanism: `documentIds` on every tool that sends a message

Each tool that sends a message to someone also accepts `documentIds?: string[]` (max 3). The tool's recipient rules do not change.

| Tool | Recipient (unchanged) | What `documentIds` does |
|---|---|---|
| `send_message` | the user, or your creator while you run as a child | Telegram attachment to the user; a copy to a creator agent |
| `send_email` | any address `send_email` accepts today | MIME attachment in the email |
| `message_child_agent` | a direct child | a copy for the child |
| `message_peer_agent` | a peer agent of the same user | a copy for the peer |

The sender may attach only documents it holds: an `agent_documents` row with `agentId` equal to the sending agent, not deleted.

### D2: Humans receive bytes; agents receive a copy

- **Human recipient (Telegram, email):** the platform reads the bytes from the store and sends them. No agent keeps a copy.
- **Agent recipient:** the broker copies each blob into the recipient's store and inserts a new `agent_documents` row owned by the recipient, with `sourceDocumentId` pointing to the original. The copy is independent. Deleting the sender's document does not affect it. The delivered message lists the new document ids and filenames, so the recipient can call `read_agent_document` or `list_agent_documents`.

### D3: The platform controls delivery

The agent asks for attachments. The platform decides:
- each document exists, belongs to the sender, and is not deleted
- counts and sizes are within limits
- the channel is configured

Each attachment's outcome is returned to the sender and recorded in the audit trail. A failed attachment does not stop the text from being delivered.

### D4: Send the original file

Documents go out in their stored form: `.pdf` stays `.pdf` and `.docx` stays `.docx`. Extracted text companions are not sent.

### D5: Limits

- max 3 documents per message (existing store limit: 10 MiB per upload)
- max 5 MiB total per message before encoding, for every tool. Gmail accepts up to 25 MB per message after encoding for personal accounts (Google support, checked 2026-11-24). Base64 adds about 33%, so 5 MiB of attachments fits with headroom. Telegram's document limit is far higher.

## Current Implementation Constraints

### 1. Outbound tool inputs are text-only

- `SendMessagePayloadSchema` in `packages/domain/src/agent-protocol.ts` has `subject`, `body`, `contextRef`, `messageClass`, `emailDelivery`. No attachment field.
- `SendEmailParamsSchema` in `apps/worker/src/tools/email.ts` has no attachment field.
- `MessageChildParamsSchema` in `apps/worker/src/tools/agent-creation.ts` has no attachment field.
- `MessagePeerAgentParamsSchema` in `apps/worker/src/tools/peer-messaging.ts` has no attachment field. Its `PeerSendPayloadSchema` and `PeerMessagePayloadSchema` in `packages/domain/src/agent-protocol.ts` have none either.

### 2. Telegram adapter is `sendMessage`-only

File: `apps/worker/src/alerting/telegram-client.ts`

`TelegramClient` currently exposes:
- `sendAlert()`
- `sendText()`
- `setWebhook()`

It does not implement `sendDocument`.

### 3. Email adapter is `Simple`-content only

File: `apps/worker/src/alerting/ses-email-client.ts`

`SesEmailClient` currently uses `SendEmailCommand` with `Content.Simple`, which does not model file attachments.
A proper attachment flow will require raw MIME content.

### 4. Nothing resolves documents for outbound sends

`handleSendMessage()` in `apps/worker/src/agents/agent-message-broker.ts`:
- persists the outbound message row
- sends Telegram text if configured
- runs email fanout if allowed

It does not consult `AgentDocumentsRepository` or `DocumentStore`. The child and peer paths (`PEER_SEND` and `messageChildAgent`) have not been traced yet. They must resolve documents the same way, through the same resolver.

### 5. Outbound audit trail does not store attachment metadata

Existing outbound message persistence tracks delivery metadata, but not attachment references or copies.
A v1 needs a companion table.

### 6. Reading is text-only

`read_agent_document` reads the extracted text blob (`packages/documents/src/agent-document-read.ts`), with a 5 MiB text cap. A recipient agent receives the raw bytes in its store, and can send them on with `send_email` or `send_message`, but it reads a PDF as extracted text.

## Proposed Architecture

```mermaid
flowchart TD
    A[send_message / send_email / message_child_agent / message_peer_agent with documentIds] --> B[AgentMessageBroker]
    B --> C[OutboundAttachmentResolver]
    C --> D[AgentDocumentsRepository]
    C --> E[DocumentStore]

    B -->|human recipient| F[TelegramClient.sendDocument / Gmail raw MIME]
    B -->|agent recipient| G[copy blob into recipient store and insert agent_documents row]

    B --> H[(agent_messages: send envelope)]
    B --> I[(agent_outbound_message_attachments)]
```

## Data Model

### Companion attachment table

`agent_outbound_message_attachments`:

```ts
agent_outbound_message_attachments {
  id: text pk,
  outboundMessageId: text not null,        // conversation message id returned to the sender (email: generated id)
  sourceDocumentId: text not null,         // sender's agent_documents.id
  recipientKind: 'telegram' | 'email' | 'agent' not null,
  recipientAgentId: text null,             // set when recipientKind = 'agent'
  copiedDocumentId: text null,             // recipient's new agent_documents.id
  filename: text not null,
  mimeType: text not null,
  sizeBytes: integer not null,
  deliveryStatus: 'pending' | 'sent' | 'failed' | 'skipped',
  deliveryRef: text | null,
  deliveryError: text | null,
  createdAt: timestamptz not null
}
```

Why a companion table:
- avoids overloading the `agent_messages` envelope row
- records each attachment's outcome separately
- records copies, so an agent can later trace where a document went

### `agent_documents` gains one column

`sourceDocumentId: text null`, set on a copy to the original document. It is null for uploads.

## Domain / Tool Contract

### Each sending tool gets one optional field

```ts
documentIds: z.array(z.string().min(1)).max(3).optional(),
```

| Tool | Schema to extend |
|---|---|
| `send_message` | `SendMessagePayloadSchema` (`packages/domain/src/agent-protocol.ts`), tool in `apps/worker/src/tools/messaging.ts` |
| `send_email` | `SendEmailParamsSchema` (`apps/worker/src/tools/email.ts`) |
| `message_child_agent` | `MessageChildParamsSchema` (`apps/worker/src/tools/agent-creation.ts`) |
| `message_peer_agent` | `MessagePeerAgentParamsSchema` (`apps/worker/src/tools/peer-messaging.ts`), `PeerSendPayloadSchema` and `PeerMessagePayloadSchema` (`packages/domain/src/agent-protocol.ts`) |

V1 behavior:
- omitted or empty: current behavior, unchanged
- present: the broker resolves the documents and delivers or copies them

Each tool description adds one sentence: `documentIds` takes up to 3 documents you hold (see `list_agent_documents`). A person receives them as attachments. An agent receives a copy.

### New tool: `list_agent_documents`

File: `apps/worker/src/tools/agent-documents.ts`, next to `read_agent_document`. No parameters. The worker has no database handle, so the tool calls a new platform endpoint, `GET /agents/:id/documents/available` (in `apps/api/src/routes/agent-documents.ts`). The endpoint is self-only: an agent key may read only its own agent, and the owner session may read the agent's documents. It does not open the existing `GET /agents/:id/documents` to agent keys.

Returns up to 100 documents, no paging, with only these fields: `documentId`, `filename`, `mimeType`, `sizeBytes`, `lifecycleState`, `sourceDocumentId` (set for copies), `source`, `extractionStatus`. No storage keys. Staged and deleted documents are excluded, so only materialized documents are listed. (Superseded 2026-12-07: staged documents are listed too; see M1.)

## Delivery Adapters

### Telegram

File: `apps/worker/src/alerting/telegram-client.ts`

Add:

```ts
sendDocument(params: {
  chatId: string;
  filename: string;
  mimeType: string;
  body: Buffer;
  caption?: string;
  replyMarkup?: TelegramReplyMarkup;
}): Promise<Result<TelegramSendResult, { code: string; message: string }>>
```

Implementation notes:
- use Bot API `sendDocument`
- send multipart/form-data
- body becomes file payload
- caption should use the outbound text body or a shortened summary
- likely send text first, then each attachment, or use first attachment caption + follow-up text

Recommended v1 Telegram behavior:
- if attachments present, send the text body as the caption on the first document when possible
- if multiple attachments or caption length constraints apply, send the text body separately and attach documents after

### Email

Files:
- `apps/worker/src/alerting/email-client.ts`
- `apps/worker/src/alerting/ses-email-client.ts`

Extend the provider-neutral port:

```ts
interface EmailAttachment {
  filename: string;
  contentType: string;
  body: Buffer;
}

interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
}
```

Gmail implementation notes:
- `send_email` recipients (`to`, `cc`, `bcc`) are unchanged. Attachments follow the same recipients, with no extra rule.
- `gmail-adapter.ts` already builds a raw RFC 2822 message. Add attachments to that builder, not a second MIME path.
- preserve the current message for no-attachment emails
- generate `multipart/mixed` with the text body and the attachment parts
- messages with attachments go through the media upload endpoint (`/upload/gmail/v1/users/me/messages/send?uploadType=media`, `Content-Type: message/rfc822`, raw MIME bytes). Messages without attachments keep the JSON `raw` path (decision from the user, 2026-11-24). Google's docs do not state a JSON `raw` size limit, and the upload endpoint's maximum size is not stated on the reference page (see Item 6 Outstanding Issues).
- fix the pre-existing header injection in the same builder: reject CR or LF in `to`, `cc`, `bcc`, and encode `subject` (decision from the user, 2026-11-24)

### Agent copy (new)

Used when the recipient is an agent: `message_child_agent`, `message_peer_agent`, or `send_message` routed to a creator.

For each resolved document:
1. read the blob from `DocumentStore` (sender's store key)
2. write it to `DocumentStore` under a new key for the recipient
3. insert an `agent_documents` row with `agentId` = recipient, same `userId`, `sourceDocumentId` = sender's document id, and the copy's own store keys

The recipient gets its own copy of the original bytes. The sender's later deletion does not affect it. Whether to reuse `AgentDocumentService` for the write, rather than duplicating its checks, is an implementation decision.

## Broker Flow

### `handleSendMessage()` and the other sending paths

Files: `apps/worker/src/agents/agent-message-broker.ts`, plus the peer and child paths once traced.

New flow:
1. load the sending agent and its active session, as today
2. persist the send's envelope row in `agent_messages` (keyed by `message_id`), as today. The sent text is stored in the conversation store (`ConversationService.recordAgentMessage`) under the payload `messageId`, and the broker reuses that id as `outboundMessageId`. Attachment rows reference the conversation message id returned to the sender, not the `agent_messages` row.
3. if `documentIds` is present:
   - a document that is missing, belongs to another agent, is deleted, or cannot be read is reported as failed. It does not stop the text: the text and the readable documents are still sent (decision D3). Set-level rules are unchanged and still reject the request before anything is recorded or sent
   - enforce count (3) and total size (5 MiB) across the set
   - read the blobs from `DocumentStore`
   - persist one pending attachment row per document, with its `recipientKind`
4. deliver by recipient:
   - human via Telegram: `sendDocument` per file
   - human via `send_email`: MIME `multipart/mixed` with the attachments
   - agent: create copies (see Agent copy) and list the new ids in the delivered message
5. update each attachment row to `sent` or `failed`. A failure on one attachment does not drop the text or the other attachments.

`send_email` writes no `agent_messages` or conversation row. Its attachment audit id is generated (`randomUUID()`), and the Gmail message id is stored as `deliveryRef`. This is intended, not a gap.

### Ownership rule

Recommended rule, for every tool:
- the sender may attach only documents with `agent_documents.agentId` equal to its own id, and not deleted
- documents the sender holds as copies count as its own

This matches the existing per-agent document scope, so no new recipient or sharing rule is added.

## Suggested Supporting Services

### `OutboundAttachmentResolver`

Recommended new worker service:

```ts
class OutboundAttachmentResolver {
  constructor(
    private readonly documentsRepo: AgentDocumentsRepository,
    private readonly documentStore: DocumentStore,
  ) {}

  async resolveForAgent(agentId: string, documentIds: string[]): Promise<Result<ResolvedAttachment[], AttachmentResolveError>>
  async copyToAgent(resolved: ResolvedAttachment, recipientAgentId: string): Promise<Result<CopiedDocument, AttachmentResolveError>>
}
```

Responsibilities:
- `resolveForAgent`: fetch metadata, enforce ownership and deletion, enforce limits, read blobs, normalize into `filename`, `mimeType`, `sizeBytes`, `body`, `documentId`, `storeKey`
- `copyToAgent`: write the blob for the recipient and insert its `agent_documents` row

This keeps `AgentMessageBroker` from becoming a monolith.

## Rollout Order

Status is tracked per item: `PENDING`, `DONE`, or `BLOCKED`.

1. [DONE] Add the `agent_outbound_message_attachments` table and the `agent_documents.sourceDocumentId` column
2. [DONE] Add `documentIds` to the four payload and parameter schemas
3. [DONE] Add `OutboundAttachmentResolver` (resolve and copy)
4. [DONE] Add `list_agent_documents`
5. [DONE] Extend `TelegramClient` with `sendDocument`
6. [DONE] Add attachments to the Gmail adapter's raw MIME builder for `send_email`, and fix the pre-existing header injection in it
7. [DONE] Update the broker, and the peer and child paths, to resolve and deliver or copy
8. [DONE] Update the tool descriptions
9. [DONE] Add tests, then observability and limits

## Outstanding Issues

_Recorded by the coordinator after each item's review. Grouped by rollout item._

### Item 1: schema and migration

- MEDIUM: `agent_outbound_message_attachments` has no sender or user column, so rows cannot be found or purged by agent or user. Retention and purge rules are not decided in this plan.
- Resolved (final gap review, H1): the send text lives in `conversation_messages`, and attachment rows reference the conversation message id, not the envelope row. `outboundMessageId` keeps its name and is documented in the Data Model.
- MEDIUM: the user-visible send text and delivery status live in `conversation_messages`, not the envelope row. State in the plan that attachments link to the envelope by design.
- MEDIUM: no index on `copied_document_id` or `source_document_id` (both tables), which the "trace where a document went" use needs. `agent_documents.source_document_id` is unindexed.
- LOW: the `{ enum }` column style is not the repo's dominant convention (`$type<T>()` and plain text are more common). Behaviour is unaffected.
- LOW: index name `idx_agent_outbound_message_attachments_message_id` abbreviates the column name.
- LOW: the plan's Data Model block has no referent comment for `outboundMessageId`.
- Verification gap: migration 0093 has not been applied to a Postgres database. The Postgres integration suite was skipped because no local Postgres was running.

### Item 2: `documentIds` on send schemas

- MEDIUM: `PeerMessagePayloadSchema` (recipient side) reuses the name `documentIds`, but per D2 the delivered message carries the recipient's copy ids. Rename it (e.g. `copiedDocumentIds`) or document the meaning before item 7.
- MEDIUM: the same `z.array(z.string().min(1)).max(3).optional()` is repeated at 7 sites. Export one shared schema from `agent-protocol.ts` before item 7 to prevent drift.
- MEDIUM: ids have no length cap. Sibling fields use `max(200)`. The plan's literal spec has no cap, so confirm before adding one.
- MEDIUM: no test shows that execution is unchanged when `documentIds` is present. Item 7 should add per-tool assertions on the publish and call arguments.
- LOW: the field is accepted but silently dropped until item 7. `send_message` still returns `ok: true`. Item 8 must update the descriptions, and a "pending rollout item 7" note may help in the meantime.
- LOW: the field has no `.describe()` in `messaging.ts` and `email.ts`, but sibling fields in the other two files have one. Fix in item 8.
- LOW: no test covers an empty array `[]`, which the plan requires to behave as omitted.
- LOW: the four 4-case test blocks are duplicated across worker test files, and the domain `it.each` overlaps with them.
- LOW: `packages/domain/dist` is stale until rebuilt. Rebuild before item 7.

### Item 3: `OutboundAttachmentResolver`

- REQUIRED FOR ITEM 7: when `copyToAgent` returns `copy_failed` with `context.orphanedDocumentId`, a staged row with bytes remains and is listed to the recipient (`agent-runtime-launcher.ts` lists staged documents). The caller must hard-delete that id, or retry, before reporting failure to the sender.
- MEDIUM: the copy's `sizeBytes` is copied from the source's recorded metadata, not from the bytes actually written. Set it from the read length and re-check the cap.
- MEDIUM: `discard` ignores the `Result` of `store.delete`, so failed unlinks are silent. Check it and log the failing store keys.
- MEDIUM: `copyToAgent` does not check that the recipient agent belongs to the sender's user. Item 4 or item 7 must verify this, or the precondition must be documented.
- MEDIUM: a caller can hand-build a `ResolvedAttachment`, and `copyToAgent` then copies any `extractedTextStoreKey`. Track objects issued by `resolveForAgent` (module-private `WeakSet`) and check membership.
- MEDIUM (pre-existing): `LocalDocumentStore.put` writes the body, then the meta file. If the meta write fails, the body is orphaned and the resolver cannot clean it up. Unlink in the catch.
- MEDIUM: `UploadDocumentParams.source` accepts `'agent'` without a `sourceDocumentId`. Type it as `Exclude<DocumentSource, 'agent'>`.
- MEDIUM: no integration test for `sourceDocumentId` round-trip through `create()` (needs Postgres).
- MEDIUM: unit coverage gaps: `duplicate`, `lookup_failed`, `read_failed`, put and read failures inside `copyToAgent`, `[own, foreign]` batch with no reads, boundaries (3 documents, exactly 5 MiB, 5 MiB + 1), copy with no extracted text.
- MEDIUM: partial failure across several copies is not rolled back. Earlier successful copies stay. Item 7 must handle this.
- LOW: raw `error.message` text flows into Result messages that may reach agent-facing output. Use fixed messages and log the raw error.
- LOW: a copy with text is forced to `ready` even when the source extraction `failed`, which contradicts the comment.
- LOW: the `toExtractionStatus` comment conflicts with its mapping.
- LOW: `MAX_OUTBOUND_DOCUMENTS` and `MAX_OUTBOUND_TOTAL_BYTES` are hardcoded. Confirm whether they belong in operator config.
- LOW: no compile-time check that `AgentDocumentsRepository` satisfies `OutboundDocumentRepository`. Add a type-only check at the composition site.
- LOW: a weak assertion message at the read-back test, and `seedDocument` uses `failed` where `not_needed` fits.
- LOW: `apps/web/src/lib/api-client.ts` `AgentDocument.source` union lacks `'agent'`.
- LOW: plan alignment: the resolver lives in `packages/documents` while the plan recommends a worker service. `ResolvedAttachment` has extra fields. Update the plan text.
- LOW: `Promise.all` over `store.delete` could reject instead of returning a Result. Use `allSettled`.
- LOW: when `hardDelete` fails because the DB is down and `create` never committed, `orphanedDocumentId` names a row that does not exist, and blobs leak.

### Item 4: `list_agent_documents`

- Decided by the user: a new self-only endpoint (`GET /agents/:id/documents/available`), projected fields, staged and deleted rows excluded, cap 100 with no paging. (Superseded 2026-12-07: staged rows are listed too; see M1.)
- MEDIUM: a copy delivered to a running agent is staged until the next launch, so `list_agent_documents` will not show it during that session. The delivered message still lists the copy ids, so `read_agent_document` works. Item 7 must rely on the message, not the list, for the current session.
- Corrected: a stale-result hint for `list_agent_documents` exists in `HINTS_BY_TOOL` (`apps/worker/src/stale-result-hints.ts`, ~line 34). The earlier entry was wrong. Whether the tool belongs in `DURABLE_TOOL_NAMES` (`structured-tool-loop.ts`) is still open; see Item 4.
- MEDIUM (open): confirm the judge cannot call `list_agent_documents`. If it can, its result is cut to 16,000 characters in carried history and IDs past that point are lost. Exclude the tool from the judge surface, or accept the loss in writing.
- LOW: `agent-platform-client.ts` validates `documentId` as `z.string().min(1)`. Use `z.string().uuid()` to match `read_agent_document`.
- LOW: `agent-creation.test.ts` fake platform lacks `listAgentDocuments`. Add a stub.
- LOW: `KNOWN_AGENT_TOOL_NAMES` and `TOOL_CATALOG` entries in `packages/domain/src/tools.ts` are out of alphabetical order.
- LOW: the literal `100` repeats in the route, the repository default, the tool description and tests. Extract one named constant.
- LOW: `lifecycleState`, `source` and `extractionStatus` are typed `string` in `AgentDocumentSummary`. Use the existing union types.
- LOW: integration test gaps: no `failed` lifecycle exclusion case; the 403 test's `not.toContain('secret-original/')` is nearly vacuous; an unused `Redis` connection.
- LOW: the plan's "New tool" section removed "Requires no new recipient rules". Confirm the removal was intended.
- Note: the manifest row for `list_agent_documents` was added to `docs/features/pending/000-capability-foundations/009-initial-capability-registry-and-tool-ownership-manifest.md`, which is outside the plan. Required by `providers.test.ts`.

### Item 5: Telegram `sendDocument`

- MEDIUM (must settle before item 7): `sendDocument` sends the overflow text on every call. A caller that attaches several documents with one long caption would send the text once per document. Item 7 must send the overflow text once, then the documents uncaptioned.
- MEDIUM: if chunk N of an overflow send fails, earlier chunks are already delivered and the error carries no progress. A retry would duplicate text. Return progress or a distinct code for item 7.
- MEDIUM: `splitIntoEscapedChunks` returns raw, unescaped chunks. The name suggests escaped output. Rename it to say it splits raw text by escaped length.
- MEDIUM: no test covers an entity or surrogate pair straddling the 4096 boundary, such as `'a'.repeat(4095) + '&'` or `'a'.repeat(4095) + '😀'`. The current code is correct, but a naive slice-after-escape would pass the tests.
- MEDIUM: `apps/worker/tsconfig.json` excludes test files, so `telegram-client.test.ts` is not type-checked by `tsc`. Confirm a test typecheck covers it.
- LOW: the response-parsing block is duplicated across `sendText` and `sendDocument`. Extract a shared helper, which also removes the non-null `data.result!` assertion.
- LOW: the class comment says "sendMessage endpoint only." Update it to cover `sendDocument`.
- LOW: the 1024 and 4096 limits are counted on escaped UTF-16 length. This is conservative. The JSDoc says so.

### Item 6: Gmail attachments

- MEDIUM (item 7 must settle): `tools/email.ts` maps errors with `fault = !status || status >= 500`, so status-less `email.*` validation errors are reported as platform faults with `retryable: false`. Item 7 must set `fault: false` for `email.*` validation codes, without giving them a fake HTTP status.
- MEDIUM: the 5 MiB cap counts attachment bytes only, not the text body. Decide whether the body counts toward the cap.
- MEDIUM: the upload endpoint's maximum size is not stated on the reference page. The uploads guide gives "5 MB or less" as the simple-upload example. Base64 inflates a near-cap message by about a third, so confirm with a sandbox Gmail account at about 3 MB and 5 MiB before item 9 sets the limits.
- MEDIUM: no live Gmail test yet. Unit tests check the request shape only. Send one attachment to a sandbox account to confirm the `8bit` body and long header lines are accepted.
- MEDIUM: a `contentType` failure uses `email.invalid_attachment`. Add `email.invalid_content_type`.
- MEDIUM: the `Content-Disposition` line is not folded. A 255-byte filename can exceed the RFC 5322 998-octet line limit. Fold the header or cap the encoded length.
- MEDIUM: no test covers a non-OK response on either send path. Assert `gmail.send_failed` with the status on the upload path.
- MEDIUM: the subject test covers a single encoded word only. Add a non-ASCII subject longer than one encoded word, and assert each word is at most 75 characters and decodes to the original.
- MEDIUM: the test named "byte-for-byte unchanged" holds only for ASCII subjects. Rename it, or add a non-ASCII case that documents the change.
- LOW: zero-byte attachments are accepted. Decide whether to reject them.
- LOW: a tab in an ASCII subject is now RFC 2047-encoded, which differs from HEAD. Allow `\t` in the printable pattern to restore byte parity.
- LOW: an undefined `to` emits an empty `To:` header. Reject an empty `to`.
- LOW: the multipart boundary is not checked against the body. A 96-bit random boundary makes collision negligible.
- LOW: a lone CR in the multipart text is not normalised. Use `/\r\n|\r|\n/g`.
- LOW: sparse arrays are dropped silently by `.map`. Use `Array.from` or `for...of`.
- LOW: the `42` attachment test passes without the `typeof` check, because the filename check throws the same code. Add a test that isolates the non-object check.
- LOW: the plain-text part is `8bit` with no line-length limit on the body. Consider quoted-printable.

### Item 8: tool descriptions

- MEDIUM: the `list_agent_documents` stale-result hint (`stale-result-hints.ts`) is runtime behaviour, not a description. It is a partial fix for the item 4 hint gap. `list_agent_documents` is still missing from `DURABLE_TOOL_NAMES` (`structured-tool-loop.ts`). Decide whether to add it.
- MEDIUM: no test checks per-tool description parity between the worker and `TOOL_CATALOG` (`packages/domain/src/tools.ts`). Add an equality check in `tool-registry.test.ts`, after the domain dist rebuild.
- LOW: the `send_message` description is about 577 characters. Plan D1 asks for one sentence per tool. Shorten it and keep the two copies in sync.
- LOW: the `tool-registry.test.ts` description assertions use `expect.any(String)`. Assert the wording or a substring so a regression to a generic description is caught.
- LOW: the "Brokered outbound user message" JSDoc sits above `DocumentIdsParam` in `agent-protocol.ts`, and `SendMessagePayloadSchema` lost its doc comment. Move it back.
- LOW: `apps/api/src/routes/agent-interactivity.ts` still has a raw `documentIds` schema. It could use `DocumentIdsParam`.
- LOW: `tool-registry.test.ts` has no trailing newline.

### Item 7: broker, peer, child, and `send_email` wiring

- MEDIUM (open question): async `send_message` attachment outcomes are only logged (`agent-message-broker.ts`, `handleSendMessage`). The audit row is the recorded outcome (D3 is met). Decide whether the sender also needs a user-visible result, since the tool returns "queued" first.
- MEDIUM: the publish-failure policy differs by path. The API route (`agent-interactivity.ts`) discards staged copies when the stream publish fails. The peer and child paths keep them, because the XADD may already have been accepted. Choose one policy, then add an integration test with a stubbed XADD that throws after the write.
- MEDIUM: `copyAllToAgent` and `discardCopies` (`outbound-attachment-resolver.ts`) ignore the result of `removeCopyRecord`. If the second hard-delete fails, the orphan row stays `staged` and visible to the recipient. Return the leftover ids and surface them for reconciliation.
- MEDIUM: `deliverHumanDocuments` (`agent-message-broker.ts`) has no per-document try/catch. `chat.sendDocument` is documented as never throwing, but a throw would leave later rows `pending`. Settle each row as `failed` and continue.
- MEDIUM: two concurrent requests with the same `messageId` and `documentIds` can both pass the 409 guard and both stage copies. Claim the message row atomically before staging. `recordPending` also creates new audit rows on every call.
- Resolved (final gap review, H2): the text is the plain-text caption of the first document when it fits the Telegram caption limit (1024 UTF-16 units after escaping). Otherwise the text is sent first as a separate message, then each document uncaptioned. The caption has no bold header.
  - Accepted risk (owner decision D3, final gap review HIGH 1): if the captioned first document fails for any reason other than `chat.caption_too_long`, its row is marked failed and the text is sent, then the other documents uncaptioned. The text must reach the recipient. An ambiguous network timeout can mean the captioned send already landed, so the recipient may get the text twice. This duplicate is accepted.
- LOW: the ownership precondition is not stated on `copyAllToAgent` or `resolveForAgent`. All three callers enforce it (`canPeerSend`, `reachableParent`, and the route's `userId` check). Document it.
- LOW: `markThreadDelivery` sits before the human document path. Confirm it does not throw, so documents do not stay `pending`.
- LOW: `email.ts` sets `delivered = true` before the rate-limit `hset`. This is pre-existing. An `hset` failure after a successful send reports a failure for a delivered email.
- LOW: the resolver logs with `console.warn` rather than the module logger. The test named "reclaims" should now say `removeCopyRecord`.
- LOW: the "User sent document" notice wording is reused for agent copies, so it reads slightly wrong for agents.
- LOW: `send_message` replies to the sender do not say whether a document copy failed (see the first MEDIUM).

### Item 9: tests, observability, and limits

- OPEN (item 6 MEDIUM, still a decision): the Gmail upload maximum is unverified. Confirm it with a sandbox account before the final limit is set. The 5 MiB cap counts attachment bytes only.
- OPEN (item 7 MEDIUM): `removeCopyRecord` results are ignored in `copyAllToAgent` and `discardCopies`. Needs a reconciliation design.
- OPEN (item 7 MEDIUM): `deliverHumanDocuments` has no per-document try/catch. Needs a try/catch and a test.
- MEDIUM: no test sends `documentIds` through the client body to a child (present path). Add one to `agent-platform-client.test.ts`.
- MEDIUM: the new broker logs (`settleOutboundAudit`, the two pre-send warns) have no assertions. Follow `agent-message-broker-denial-log.test.ts`.
- MEDIUM (follow-up): `gmail-adapter.ts` duplicates the 5 MiB literal, and `agent-protocol.ts` hardcodes `.max(3)` rather than sharing `MAX_OUTBOUND_DOCUMENTS`. Share them, or record why they stay separate.
- MEDIUM (follow-up): the worker tsconfig excludes test files, so the test code is not type-checked by `pnpm lint`. Add a test typecheck, and fix the existing errors in `agent-platform-client.test.ts`, `agent-creation.test.ts`, and `messaging.test.ts` separately.
- LOW: `peer-messaging.test.ts` uses `toEqual` where `not.toHaveProperty` is needed for the absent-case check, and has double casts.
- LOW: the `agent-creation.test.ts` title "sends no documents to the platform when documentIds is absent" overstates what is asserted.
- LOW: the `auditIds.length === 0` early return in `agent-message-broker.ts` is behaviour-neutral but suppresses the info log for empty lists. Call it out in the PR.
- LOW: `skipped` logs at warn, the same as `failed`. Decide whether `skipped` should be info.
- LOW: the broker "Never throws" docstring assumes the logger does not throw.

## Testing Plan

### Tools and broker

- sending without `documentIds` preserves current behavior for all four tools
- a document id the sender does not hold is rejected with a clear error
- a deleted document is rejected
- more than 3 documents, or more than 5 MiB total, is rejected before any send
- a copy has its own store keys; deleting the sender's document leaves the copy readable

### Recipients

- `send_message` with a document sends it to the user via Telegram `sendDocument`
- `send_email` with one PDF produces valid `multipart/mixed` MIME
- `message_peer_agent` with a document creates a copy owned by the peer, and the delivered message lists the new id
- `message_child_agent` does the same for the child
- a Telegram or Gmail failure marks that attachment `failed` and still delivers the text

### Integration

- an agent receives a PDF from its owner, then sends it by email, and the employer receives it
- a parent sends a document to a child, and the child reads it with `read_agent_document`


## Risks

1. **Email MIME generation is the hardest part.** The Gmail adapter sends text only today; raw MIME correctness matters.
2. **Telegram UX can be clumsy for multiple files.** Caption and ordering behavior should be explicit.
3. **Copies use storage on the recipient side.** An agent that sends documents to peers repeatedly, or to a loop of peers, fills their stores. The existing peer and child rate limits should apply to copies too.
4. **Large files can blow delivery limits.** Limits must be enforced before attempting send.
5. **Recipients read text, not PDF bytes.** `read_agent_document` returns extracted text. A recipient that needs to forward a PDF must send the stored file, not its text.

### Final gap review (2026-11-24)

- Decision D3 (binding, user): a document that cannot be read does not stop the text. For `send_message` (Telegram), the text and readable documents are sent, the broker logs a warning, and each failed document id and code is recorded on its attachment row (`deliveryError`). For `send_email`, the email is sent without the unreadable files and the tool result reports them as `attachmentsFailed`. Only per-document failures (`not_found`, `lookup_failed`, `read_failed`) are non-fatal. The 3-document and 5 MiB set rules are unchanged, and a set that breaks them is still rejected before anything is recorded or sent. `prepareForHuman` returns `{ files, failures }`.
- H2 (resolves Open Question 1): Telegram caption on the first document when it fits, otherwise text first, then uncaptioned documents. The text is sent once in either case.
- Audit settle paths cover thrown errors (final gap review HIGH 2 and 3). If `prepareForHuman` throws after recording rows, every inserted row is settled `failed` with `audit_failed`, and the call returns an error Result. If `recordAgentMessage` throws, the readable rows (`send_message`) or copy rows (child report) are settled `failed` with `not_recorded`, and the error then propagates. On the child-report path the staged copies are also rolled back, so no orphan copy remains in the parent's store.
- Telegram caption fallback (final gap review HIGH 1): if the captioned send fails for any reason, the text is sent separately and the rest uncaptioned. A network timeout can still deliver the caption, so the text may appear twice. Accepted: the owner chose text delivery over a rare duplicate (D3).
- M1 (open decision, no code change): the resolver accepts `staged` and `failed` rows, while `list_agent_documents` shows only materialized rows. A document a sender can attach may not appear in that sender's list. This needs a decision: list the statuses the resolver accepts, or narrow the resolver. Decision (2026-12-07): the list now shows `staged` and `materialized` rows (D6 of `docs/features/2026/12/07/001-agent-document-download/001-plan.md`). Narrowing the resolver to exclude `failed` rows remains open (Open Question 3 of that plan).

## Open Questions

Resolved for implementation (2026-11-24):

1. Telegram (resolved, final gap review H2): the text body is the caption of the first document when it fits the 1024 UTF-16 caption limit after escaping. Otherwise the text is sent as a separate message first, then the documents uncaptioned.
2. Web chat: out of scope for this plan. The web UI attaches files only in the message composer (inbound). It does not display attachments on agent replies.
3. Email size: the total cap is 5 MiB before encoding (D5). Email goes through Gmail, not SES (decided 2026-11-24). Attachments use the Gmail media upload endpoint. Its maximum size is not stated on the reference page, so confirm it with a sandbox account before item 9 sets the final limits. The "25 MB per message" figure is a Google support statement and is not verified against the API reference.
4. Copies and storage quota: out of scope. Grep found no quota on `agent_documents`. The workspace quota (`workspace-quota.ts`) covers workspace files only. Copies are limited by the existing peer and child rate limits (Risk 3). Recorded as an outstanding issue.

## Recommendation

Implement one mechanism: `documentIds` on `send_message`, `send_email`, `message_child_agent`, and `message_peer_agent`, plus `list_agent_documents`.

- Humans receive the bytes as attachments.
- Agents receive a copy in their own store.
- Each tool keeps its current recipient rules. Nothing about who can be reached changes.

That gives us:
- one API surface for every outbound message
- reuse of the existing document store and ownership scope
- independent copies, so deleting a sender's document does not break a recipient
- no binary payloads on the runtime bus
- full backward compatibility for existing text-only messages

