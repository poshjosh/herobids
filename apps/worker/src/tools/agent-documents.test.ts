import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { ok, err } from '@herobids/domain';
import type { AgentPlatformError, AgentPlatformPort, ToolContext } from '@herobids/domain';
import { agentDocumentTools } from './agent-documents.js';

const readTool = agentDocumentTools.find((t) => t.name === 'read_agent_document')!;
const DOC_ID = '11111111-1111-4111-8111-111111111111';

function platformError(code: string, retryable: boolean): AgentPlatformError {
  return { code, message: `${code} message`, retryable };
}

function contextWith(readAgentDocument: AgentPlatformPort['readAgentDocument'] | undefined): ToolContext {
  if (!readAgentDocument) return {} as ToolContext;
  return { agentPlatform: { readAgentDocument } as Partial<AgentPlatformPort> } as ToolContext;
}

describe('read_agent_document', () => {
  it('reports the platform as unavailable when no platform client is configured', async () => {
    const result = await readTool.execute({ documentId: DOC_ID }, contextWith(undefined));

    expect(result).toEqual({
      success: false,
      error: 'document reading unavailable: platform not configured',
      errorCode: 'precondition.not_ready',
      fault: false,
    });
  });

  it('returns the page from the platform, including nextOffset for continuation', async () => {
    const page = { documentId: DOC_ID, filename: 'report.pdf', text: 'Jesus is Lord', offset: 0, nextOffset: 100000, totalChars: 250000 };
    const readAgentDocument = vi.fn(async () => ok(page));

    const result = await readTool.execute({ documentId: DOC_ID }, contextWith(readAgentDocument));

    expect(readAgentDocument).toHaveBeenCalledWith(DOC_ID, 0);
    expect(result).toEqual({ success: true, data: { ok: true, ...page } });
  });

  it('passes the offset through to the platform', async () => {
    const readAgentDocument = vi.fn(async () => ok({ documentId: DOC_ID, filename: 'a.txt', text: '', offset: 500, nextOffset: null, totalChars: 500 }));

    await readTool.execute({ documentId: DOC_ID, offset: 500 }, contextWith(readAgentDocument));

    expect(readAgentDocument).toHaveBeenCalledWith(DOC_ID, 500);
  });

  it('forwards a not-found from the platform as a non-retryable error', async () => {
    const readAgentDocument = vi.fn(async () => err(platformError('agent.platform.not_found', false)));

    const result = await readTool.execute({ documentId: DOC_ID }, contextWith(readAgentDocument));

    expect(result).toEqual({
      success: false,
      error: 'agent.platform.not_found message',
      errorCode: 'agent.platform.not_found',
      fault: false,
    });
  });

  it('marks a retryable platform failure as a fault', async () => {
    const readAgentDocument = vi.fn(async () => err(platformError('agent.platform.unavailable', true)));

    const result = await readTool.execute({ documentId: DOC_ID }, contextWith(readAgentDocument));

    expect(result).toMatchObject({ success: false, fault: true });
  });
});

describe('list_agent_documents', () => {
  const listTool = agentDocumentTools.find((t) => t.name === 'list_agent_documents')!;

  function contextWithPlatform(platform: Partial<AgentPlatformPort>): ToolContext {
    return { agentPlatform: platform as AgentPlatformPort } as ToolContext;
  }

  it('reports the platform as unavailable when no platform client is configured', async () => {
    const result = await listTool.execute({}, {} as ToolContext);

    expect(result).toEqual({
      success: false,
      error: 'document listing unavailable: platform not configured',
      errorCode: 'precondition.not_ready',
      fault: false,
    });
  });

  it('returns the documents the platform lists', async () => {
    const documents = [{
      documentId: DOC_ID,
      filename: 'cv.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 123,
      lifecycleState: 'materialized',
      sourceDocumentId: null,
      source: 'control_plane',
      extractionStatus: 'ready',
    }];
    const listAgentDocuments = vi.fn(async () => ok(documents));

    const result = await listTool.execute({}, contextWithPlatform({ listAgentDocuments }));

    expect(result).toEqual({ success: true, data: { ok: true, documents } });
  });

  it('forwards a platform failure as a fault when retryable', async () => {
    const listAgentDocuments = vi.fn(async () => err(platformError('agent.platform.unavailable', true)));

    const result = await listTool.execute({}, contextWithPlatform({ listAgentDocuments }));

    expect(result).toEqual({
      success: false,
      error: 'agent.platform.unavailable message',
      errorCode: 'agent.platform.unavailable',
      fault: true,
    });
  });

  it('returns documentIds that read_agent_document accepts', async () => {
    const listAgentDocuments = vi.fn(async () => ok([{
      documentId: DOC_ID,
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 9,
      lifecycleState: 'materialized',
      sourceDocumentId: null,
      source: 'control_plane',
      extractionStatus: 'ready',
    }]));
    const readAgentDocument = vi.fn(async () => ok({ documentId: DOC_ID, filename: 'report.pdf', text: 'hi', offset: 0, nextOffset: null, totalChars: 2 }));
    const ctx = contextWithPlatform({ listAgentDocuments, readAgentDocument });

    const listed = await listTool.execute({}, ctx);
    expect(listed.success).toBe(true);
    const listedId = (listed.data as { documents: Array<{ documentId: string }> }).documents[0]!.documentId;

    expect(readTool.parametersSchema.safeParse({ documentId: listedId }).success).toBe(true);
    await readTool.execute({ documentId: listedId }, ctx);
    expect(readAgentDocument).toHaveBeenCalledWith(DOC_ID, 0);
  });
});

describe('download_agent_document', () => {
  const downloadTool = agentDocumentTools.find((t) => t.name === 'download_agent_document')!;
  const MIB = 1024 * 1024;
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80]);
  const saved = {
    root: process.env['AGENT_WORKSPACE_ROOT'],
    config: process.env['AGENT_RUNTIME_CONFIG_JSON'],
    quota: process.env['AGENT_WORKSPACE_QUOTA_MB'],
  };
  let root: string;

  function original(filename: string, body: Buffer = bytes) {
    return { documentId: DOC_ID, filename, mimeType: 'application/octet-stream', body };
  }

  function ctxWith(downloadAgentDocument: AgentPlatformPort['downloadAgentDocument']): ToolContext {
    return { agentId: 'download-agent', agentPlatform: { downloadAgentDocument } as Partial<AgentPlatformPort> } as ToolContext;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(os.tmpdir(), 'herobids-download-doc-'));
    process.env['AGENT_WORKSPACE_ROOT'] = root;
    delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
    delete process.env['AGENT_WORKSPACE_QUOTA_MB'];
  });

  afterEach(async () => {
    for (const [name, value] of [
      ['AGENT_WORKSPACE_ROOT', saved.root],
      ['AGENT_RUNTIME_CONFIG_JSON', saved.config],
      ['AGENT_WORKSPACE_QUOTA_MB', saved.quota],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  it('is a write-filesystem tool that takes a uuid document id', () => {
    expect(downloadTool.category).toBe('write-filesystem');
    expect(downloadTool.parametersSchema.safeParse({ documentId: 'not-a-uuid' }).success).toBe(false);
    expect(downloadTool.parametersSchema.safeParse({ documentId: DOC_ID }).success).toBe(true);
  });

  it('reports the platform as unavailable when no platform client is configured', async () => {
    const result = await downloadTool.execute({ documentId: DOC_ID }, { agentId: 'download-agent' } as ToolContext);

    expect(result).toEqual({
      success: false,
      error: 'document download unavailable: platform not configured',
      errorCode: 'precondition.not_ready',
      fault: false,
    });
  });

  it('writes the exact bytes to docs/original/<id>-<filename>', async () => {
    const downloadAgentDocument = vi.fn(async () => ok(original('cv.docx')));

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(downloadAgentDocument));

    const path = `docs/original/${DOC_ID}-cv.docx`;
    expect(downloadAgentDocument).toHaveBeenCalledWith(DOC_ID);
    expect(result).toEqual({
      success: true,
      data: { ok: true, path, filename: 'cv.docx', mimeType: 'application/octet-stream', sizeBytes: bytes.length, alreadyPresent: false },
    });
    expect(await readFile(join(root, path))).toEqual(bytes);
    expect(await readdir(join(root, 'docs/original'))).toEqual([`${DOC_ID}-cv.docx`]);
  });

  it('returns alreadyPresent without rewriting when the file exists with the same size', async () => {
    const path = join(root, `docs/original/${DOC_ID}-cv.docx`);
    await mkdir(join(root, 'docs/original'), { recursive: true });
    const existing = Buffer.alloc(bytes.length, 7);
    await writeFile(path, existing);

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(vi.fn(async () => ok(original('cv.docx')))));

    expect(result).toMatchObject({ success: true, data: { alreadyPresent: true, sizeBytes: bytes.length } });
    expect(await readFile(path)).toEqual(existing);
  });

  it('overwrites a file that has a different size', async () => {
    const path = join(root, `docs/original/${DOC_ID}-cv.docx`);
    await mkdir(join(root, 'docs/original'), { recursive: true });
    await writeFile(path, Buffer.from('stale'));

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(vi.fn(async () => ok(original('cv.docx')))));

    expect(result).toMatchObject({ success: true, data: { alreadyPresent: false } });
    expect(await readFile(path)).toEqual(bytes);
  });

  it('refuses to write when the workspace quota would be passed', async () => {
    process.env['AGENT_WORKSPACE_QUOTA_MB'] = '1';
    await writeFile(join(root, 'pad.bin'), Buffer.alloc(MIB - 4, 1));

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(vi.fn(async () => ok(original('cv.docx')))));

    expect(result).toMatchObject({ success: false, errorCode: 'file.quota_exceeded', fault: false });
    await expect(readFile(join(root, `docs/original/${DOC_ID}-cv.docx`))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a hostile filename inside docs/original', async () => {
    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(vi.fn(async () => ok(original('../../etc/x')))));

    expect(result.success).toBe(true);
    const path = (result.data as { path: string }).path;
    expect(path.startsWith(`docs/original/${DOC_ID}-`)).toBe(true);
    expect(path.slice('docs/original/'.length)).not.toMatch(/[/\\]/);
    expect(path).not.toContain('..');
    expect(await readFile(join(root, path))).toEqual(bytes);
    expect(await readdir(join(root, 'docs'))).toEqual(['original']);
    expect((await readdir(root)).sort()).not.toContain('etc');
  });

  it('passes a non-retryable platform error through', async () => {
    const downloadAgentDocument = vi.fn(async () => err(platformError('agent.platform.not_found', false)));

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(downloadAgentDocument));

    expect(result).toEqual({
      success: false,
      error: 'agent.platform.not_found message',
      errorCode: 'agent.platform.not_found',
      fault: false,
    });
  });

  it('marks a retryable platform error as a fault', async () => {
    const downloadAgentDocument = vi.fn(async () => err(platformError('agent.platform.unavailable', true)));

    const result = await downloadTool.execute({ documentId: DOC_ID }, ctxWith(downloadAgentDocument));

    expect(result).toMatchObject({ success: false, errorCode: 'agent.platform.unavailable', fault: true });
  });
});
