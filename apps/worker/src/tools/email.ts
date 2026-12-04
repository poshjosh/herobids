import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DocumentIdsParam, type AgentTool, type OutboundAttachmentPort, type OutboundFileFailure, type ToolResult, type ToolContext } from '@herobids/domain';
import type { Database } from '@herobids/db';
import { convertZodToJsonSchema } from './registry.js';
import { resolveGmailTokens } from '../gmail-credential-resolver.js';
import { createGmailAdapter, type EmailAttachment, type GmailApiError } from '../gmail-adapter.js';

const PLATFORM_GMAIL_ERROR_CODES = new Set(['gmail.decrypt_failed', 'gmail.no_encryption_key', 'gmail.not_configured']);

/** Document errors the sender can fix by changing the documentIds or the file. Other document errors are platform faults. */
const USER_ATTACHMENT_ERROR_CODES = new Set([
  'outbound_attachment.not_found',
  'outbound_attachment.too_many',
  'outbound_attachment.too_large',
  'outbound_attachment.duplicate',
]);

/** Platform setup faults are for the operator; a missing or stale connection is for the user. */
function gmailTokenErrorOwner(code: string): 'platform' | 'user' | undefined {
  if (PLATFORM_GMAIL_ERROR_CODES.has(code)) return 'platform';
  if (code === 'connection.missing' || code === 'connection.not_found' || code === 'gmail.token_refresh_failed') return 'user';
  return undefined;
}

async function settleAttachmentAudit(
  port: OutboundAttachmentPort,
  auditIds: string[],
  status: 'sent' | 'failed',
  detail: { deliveryRef?: string; deliveryError?: string },
): Promise<void> {
  await Promise.allSettled(auditIds.map((auditId) => port.markDelivery(auditId, status, detail)));
}

// ---------------------------------------------------------------------------
// Dependency injection (set before first tool execution)
// ---------------------------------------------------------------------------

let _db: Database | null = null;
let _gmailConfig: { clientId: string; clientSecret: string; redirectUri: string; dailySendLimit?: number } | null = null;
let _outboundAttachments: OutboundAttachmentPort | null = null;
let _initialized = false;

/** Must be called after DB and config are available, before any tool execution. */
export function initEmailTools(
  db: Database,
  gmailConfig: { clientId: string; clientSecret: string; redirectUri: string; dailySendLimit?: number },
  outboundAttachments?: OutboundAttachmentPort,
): void {
  if (_initialized) return;
  _db = db;
  _gmailConfig = gmailConfig;
  _outboundAttachments = outboundAttachments ?? null;
  _initialized = true;
}

// ---------------------------------------------------------------------------
// send_email
// ---------------------------------------------------------------------------

const SendEmailParamsSchema = z.object({
  to: z.union([z.string().email(), z.array(z.string().email()).min(1).max(10)]),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(10000),
  cc: z.union([z.string().email(), z.array(z.string().email()).max(10)]).optional(),
  bcc: z.union([z.string().email(), z.array(z.string().email()).max(10)]).optional(),
  /** Optional connection ID to select which connected email account to send from. */
  fromConnectionId: z.string().min(1).optional(),
  documentIds: DocumentIdsParam,
});

export const sendEmailTool: AgentTool = {
  name: 'send_email',
  description:
    'Send an email via a connected email account. Supports cc, bcc, and optional fromConnectionId: your granted email connections are listed in your context under "Email Connections"; with several, pass fromConnectionId to choose the sender, or omit it to use the default (marked [DEFAULT]). Set documentIds (up to 3, from list_agent_documents or a document notice you received) to attach documents you hold; recipients receive them as attachments.',
  parametersSchema: SendEmailParamsSchema,
  parameters: convertZodToJsonSchema(SendEmailParamsSchema),
  category: 'write-messaging',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (!_db || !_gmailConfig) {
      return { success: false, error: 'Email tools not initialized — missing database or Gmail config.', fault: false };
    }

    const parsed = SendEmailParamsSchema.safeParse(params);
    if (!parsed.success) {
      return { success: false, error: `Invalid send_email parameters: ${parsed.error.message}`, fault: false };
    }

    const { to, subject, body, cc, bcc, fromConnectionId, documentIds } = parsed.data;

    // Per-agent daily send rate limit
    const dailyLimit = _gmailConfig.dailySendLimit ?? 50;
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const rateLimitHashKey = 'gmail:daily_sends';
    const rateLimitField = `${ctx.agentId}:${today}`;
    const currentCount = await ctx.redis.hget(rateLimitHashKey, rateLimitField);
    const count = currentCount ? parseInt(currentCount, 10) : 0;
    if (count >= dailyLimit) {
      return {
        success: false,
        error: `Daily email limit reached (${count}/${dailyLimit}). Try again tomorrow.`,
        errorCode: 'gmail.rate_limited',
        retryable: false,
        fault: false,
      };
    }

    // Resolve Gmail credentials (with lazy token refresh)
    const tokenResult = await resolveGmailTokens(
      _db,
      ctx.agentId,
      {
        ..._gmailConfig,
        dailySendLimit: _gmailConfig.dailySendLimit ?? 50,
      },
      fromConnectionId,
    );
    if (!tokenResult.ok) {
      const nonRetryableCodes = new Set([
        'connection.missing',
        'connection.not_found',
        'gmail.decrypt_failed',
        'gmail.no_encryption_key',
        'gmail.not_configured',
        'gmail.token_refresh_failed',
      ]);
      return {
        success: false,
        error: tokenResult.error.message,
        errorCode: tokenResult.error.code,
        errorOwner: gmailTokenErrorOwner(tokenResult.error.code),
        retryable: !nonRetryableCodes.has(tokenResult.error.code),
        fault: false,
      };
    }

    // Documents are resolved after the connection check, so a send that cannot go out writes no audit rows.
    let attachments: EmailAttachment[] | undefined;
    let attachmentPort: OutboundAttachmentPort | null = null;
    let attachmentAuditIds: string[] = [];
    let attachmentsFailed: OutboundFileFailure[] = [];
    if (documentIds?.length) {
      const port = _outboundAttachments;
      if (!port) {
        return { success: false, error: 'Outbound attachments are not configured.', errorCode: 'outbound_attachment.not_configured', fault: true };
      }
      const prepared = await port.prepareForHuman({
        outboundMessageId: randomUUID(),
        senderAgentId: ctx.agentId,
        recipientKind: 'email',
        documentIds,
      });
      if (!prepared.ok) {
        return {
          success: false,
          error: prepared.error.message,
          errorCode: prepared.error.code,
          retryable: false,
          fault: !USER_ATTACHMENT_ERROR_CODES.has(prepared.error.code),
        };
      }
      attachmentPort = port;
      attachmentAuditIds = prepared.data.files.map((file) => file.auditId);
      attachments = prepared.data.files.map((file) => ({ filename: file.filename, contentType: file.mimeType, body: file.body }));
      attachmentsFailed = prepared.data.failures;
      if (attachments.length === 0) attachments = undefined;
    }

    // Send via Gmail adapter
    const adapter = createGmailAdapter({ accessToken: tokenResult.data.accessToken });
    let delivered = false;
    try {
      const result = await adapter.sendEmail({ to, subject, body, cc, bcc, ...(attachments ? { attachments } : {}) });
      delivered = true;
      if (attachmentPort) await settleAttachmentAudit(attachmentPort, attachmentAuditIds, 'sent', { deliveryRef: result.messageId });
      // Increment daily counter after successful send
      await ctx.redis.hset(rateLimitHashKey, rateLimitField, String(count + 1));
      await ctx.redis.expire(rateLimitHashKey, 86400 * 2);
      return {
        success: true,
        data: {
          ok: true,
          messageId: result.messageId,
          threadId: result.threadId,
          from: tokenResult.data.email,
          connectionId: tokenResult.data.connectionId,
          to: Array.isArray(to) ? to : [to],
          ...(attachmentsFailed.length > 0 ? { attachmentsFailed } : {}),
        },
      };
    } catch (err) {
      const gmailErr = err as GmailApiError;
      const errorCode = gmailErr.code ?? 'gmail.send_failed';
      if (attachmentPort && !delivered) {
        await settleAttachmentAudit(attachmentPort, attachmentAuditIds, 'failed', { deliveryError: errorCode });
      }
      // Adapter validation errors (email.*) carry no HTTP status and reflect the caller's input, not a platform fault.
      const isValidationError = errorCode.startsWith('email.') && !gmailErr.status;
      return {
        success: false,
        error: gmailErr.message ?? 'Failed to send email.',
        errorCode,
        retryable: gmailErr.status != null && (gmailErr.status >= 500 || gmailErr.status === 429),
        fault: isValidationError ? false : !gmailErr.status || gmailErr.status >= 500,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// search_emails
//
// PARKED — not registered in emailTools below. gmail.readonly was removed
// from the OAuth scope to avoid the Google review burden, so this tool has
// no credential to run against. Re-enable only once inbox-read scope
// verification is approved (see docs/features/2026/07/17/006-remove-unused-provider-table-and-gmail-readonly-scope/001-plan.md).
// ---------------------------------------------------------------------------

const SearchEmailsParamsSchema = z.object({
  query: z.string().min(1).max(500).describe('Gmail search query syntax (e.g. "from:alice@example.com", "subject:invoice", "newer_than:7d")'),
  // coerce: LLMs may send numbers as strings
  maxResults: z.coerce.number().int().min(1).max(50).default(20),
});

export const searchEmailsTool: AgentTool = {
  name: 'search_emails',
  description:
    'Search your connected Gmail inbox using Gmail search syntax. Returns matching email summaries (id, threadId, from, to, subject, snippet, date, labels). ' +
    'Use specific queries to narrow results — broad queries may return many emails.',
  parametersSchema: SearchEmailsParamsSchema,
  parameters: convertZodToJsonSchema(SearchEmailsParamsSchema),
  category: 'read-web',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (!_db || !_gmailConfig) {
      return { success: false, error: 'Email tools not initialized — missing database or Gmail config.', fault: false };
    }

    const parsed = SearchEmailsParamsSchema.safeParse(params);
    if (!parsed.success) {
      return { success: false, error: `Invalid search_emails parameters: ${parsed.error.message}`, fault: false };
    }

    const { query, maxResults } = parsed.data;

    // Resolve Gmail credentials (with lazy token refresh)
    const tokenResult = await resolveGmailTokens(
      _db,
      ctx.agentId,
      {
        ..._gmailConfig,
        dailySendLimit: _gmailConfig.dailySendLimit ?? 50,
      },
      // search_emails doesn't support fromConnectionId yet — use default
      undefined,
    );
    if (!tokenResult.ok) {
      const nonRetryableCodes = new Set([
        'connection.missing',
        'connection.not_found',
        'gmail.decrypt_failed',
        'gmail.no_encryption_key',
        'gmail.not_configured',
        'gmail.token_refresh_failed',
      ]);
      return {
        success: false,
        error: tokenResult.error.message,
        errorCode: tokenResult.error.code,
        errorOwner: gmailTokenErrorOwner(tokenResult.error.code),
        retryable: !nonRetryableCodes.has(tokenResult.error.code),
        fault: false,
      };
    }

    // Search via Gmail adapter
    const adapter = createGmailAdapter({ accessToken: tokenResult.data.accessToken });
    try {
      const emails = await adapter.searchEmails({ query, maxResults });
      return {
        success: true,
        data: {
          ok: true,
          query,
          resultCount: emails.length,
          emails,
        },
      };
    } catch (err) {
      const gmailErr = err as GmailApiError;
      return {
        success: false,
        error: gmailErr.message ?? 'Failed to search emails.',
        errorCode: gmailErr.code ?? 'gmail.search_failed',
        retryable: gmailErr.status != null && (gmailErr.status >= 500 || gmailErr.status === 429),
        fault: !gmailErr.status || gmailErr.status >= 500,
      };
    }
  },
};

export const emailTools: AgentTool[] = [sendEmailTool];
