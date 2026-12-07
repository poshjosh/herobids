import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { AgentTool, ToolResult, ToolContext } from '@herobids/domain';
import { sanitizeFilename } from '@herobids/documents';
import { createLogger } from '../logger.js';
import * as messages from './file-messages.js';
import { checkWriteBudget, resolveWritableTarget, writeFileAtomic } from './file-write.js';
import { convertZodToJsonSchema } from './registry.js';

const logger = createLogger('tools:agent-documents');

// --- list_agent_documents ---

// Lists the documents the platform reports as available (staged or materialized). Capped at 100, no paging.
const ListAgentDocumentsParamsSchema = z.object({});

const listAgentDocumentsTool: AgentTool = {
  name: 'list_agent_documents',
  description: 'List the documents you hold, up to 100 (no paging). Call it before a send that uses documentIds. Returns documentId values for the send tools and for read_agent_document.',
  parametersSchema: ListAgentDocumentsParamsSchema,
  parameters: convertZodToJsonSchema(ListAgentDocumentsParamsSchema),
  category: 'read-database',
  async execute(_params: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.agentPlatform) {
      return { success: false, error: 'document listing unavailable: platform not configured', errorCode: 'precondition.not_ready', fault: false };
    }

    const result = await ctx.agentPlatform.listAgentDocuments();
    if (!result.ok) {
      return { success: false, error: result.error.message, errorCode: result.error.code, fault: result.error.retryable };
    }
    return { success: true, data: { ok: true, documents: result.data } };
  },
};

// --- read_agent_document ---

// The text is fetched from the platform API. The agent container has no access to the document store.
const ReadAgentDocumentParamsSchema = z.object({
  documentId: z.string().uuid().describe('Document id from the "User sent document" message'),
  offset: z.number().int().min(0).optional().describe('Character offset to continue from. Use the nextOffset of the previous result. Defaults to 0.'),
});

const readAgentDocumentTool: AgentTool = {
  name: 'read_agent_document',
  description: 'Read the text of a document the user sent in chat, by the document id from the "User sent document" message. Returns up to 100,000 characters per call and nextOffset (null when nothing remains). Returns an error for files with no readable text (for example a PDF whose text could not be extracted).',
  parametersSchema: ReadAgentDocumentParamsSchema,
  parameters: convertZodToJsonSchema(ReadAgentDocumentParamsSchema),
  category: 'read-database',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { documentId, offset = 0 } = params as z.infer<typeof ReadAgentDocumentParamsSchema>;
    if (!ctx.agentPlatform) {
      return { success: false, error: 'document reading unavailable: platform not configured', errorCode: 'precondition.not_ready', fault: false };
    }

    const result = await ctx.agentPlatform.readAgentDocument(documentId, offset);
    if (!result.ok) {
      return { success: false, error: result.error.message, errorCode: result.error.code, fault: result.error.retryable };
    }
    return { success: true, data: { ok: true, ...result.data } };
  },
};

// --- download_agent_document ---

// Same path the Docker materializer uses (agent-runtime-launcher), so a document has one path on every backend.
const DOWNLOAD_DIR = 'docs/original';

const DownloadAgentDocumentParamsSchema = z.object({
  documentId: z.string().uuid().describe('Document id from the "User sent document" message or list_agent_documents'),
});

const downloadAgentDocumentTool: AgentTool = {
  name: 'download_agent_document',
  description: 'Save the original file of a document you hold (from a "User sent document" notice or list_agent_documents) into your workspace under docs/original/, so you can open it with file or code tools, for example to edit a .docx or parse a PDF. Use read_agent_document instead when you only need the text. Returns the workspace path. Edit a copy, not the saved original.',
  parametersSchema: DownloadAgentDocumentParamsSchema,
  parameters: convertZodToJsonSchema(DownloadAgentDocumentParamsSchema),
  category: 'write-filesystem',
  async execute(params: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { documentId } = params as z.infer<typeof DownloadAgentDocumentParamsSchema>;
    if (!ctx.agentPlatform) {
      return { success: false, error: 'document download unavailable: platform not configured', errorCode: 'precondition.not_ready', fault: false };
    }

    const result = await ctx.agentPlatform.downloadAgentDocument(documentId);
    if (!result.ok) {
      return { success: false, error: result.error.message, errorCode: result.error.code, fault: result.error.retryable };
    }
    const { filename, mimeType, body } = result.data;

    // The filename is user input: sanitizeFilename removes separators and "..", so the path stays in docs/original.
    const relativePath = `${DOWNLOAD_DIR}/${documentId}-${sanitizeFilename(filename)}`;
    const target = await resolveWritableTarget(ctx.agentId, relativePath);
    if (!target.ok) return target.result;

    const sizeBytes = body.length;
    if (target.existing?.sizeBytes === sizeBytes) {
      return { success: true, data: { ok: true, path: relativePath, filename, mimeType, sizeBytes, alreadyPresent: true } };
    }

    try {
      const rejected = await checkWriteBudget(target.root, relativePath, sizeBytes, sizeBytes - (target.existing?.sizeBytes ?? 0));
      if (rejected) return rejected;

      await mkdir(dirname(target.absolutePath), { recursive: true });
      await writeFileAtomic(target.absolutePath, body, target.existing);
      logger.debug({ agentId: ctx.agentId, documentId, path: relativePath, bytes: sizeBytes }, 'download_agent_document success');
      return { success: true, data: { ok: true, path: relativePath, filename, mimeType, sizeBytes, alreadyPresent: false } };
    } catch (error) {
      logger.warn({ agentId: ctx.agentId, documentId, path: relativePath, err: error instanceof Error ? error.message : String(error) }, 'download_agent_document error');
      return messages.fromFsError(error, { action: 'writing', path: relativePath });
    }
  },
};

export const agentDocumentTools: AgentTool[] = [listAgentDocumentsTool, readAgentDocumentTool, downloadAgentDocumentTool];
