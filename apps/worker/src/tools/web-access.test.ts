import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ForwardedBrowserProfile, ToolContext } from '@herobids/domain';

// Mock DNS resolution so tests do not make real network calls.
vi.mock('node:dns/promises', () => ({
  resolve4: vi.fn(),
  resolve6: vi.fn(),
}));

import { resolve4, resolve6 } from 'node:dns/promises';
import { webAccessTools } from './web-access.js';

const webSearchTool = webAccessTools.find((t) => t.name === 'search_web')!;
const browseUrlTool = webAccessTools.find((t) => t.name === 'browse_url')!;
const readDocumentTool = webAccessTools.find((t) => t.name === 'read_document')!;

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent-web-test',
    sessionId: 'session-web-test',
    redis: {
      hset: vi.fn(async () => 1),
      hget: vi.fn(async () => null),
      hgetall: vi.fn(async () => null),
      hdel: vi.fn(async () => 0),
      publish: vi.fn(async () => 1),
    },
    publishToInbound: vi.fn(async () => undefined),
    ...overrides,
  } as ToolContext;
}

function makeCapabilityEngine(overrides: Partial<ToolContext['capabilityEngine']> = {}): ToolContext['capabilityEngine'] {
  return {
    checkAccess: vi.fn(() => undefined),
    recordStart: vi.fn(),
    recordEnd: vi.fn(),
    getGrant: vi.fn(() => ({ limits: { maxResponseBytes: 256 * 1024, timeoutMs: 15_000 } })),
    ...overrides,
  };
}

const SAMPLE_TAVILY_RESPONSE = {
  results: [
    { title: 'Result One', url: 'https://example.com/1', content: 'Snippet one.', score: 0.9 },
    { title: 'Result Two', url: 'https://example.com/2', content: 'Snippet two.', score: 0.8 },
  ],
};

const SAMPLE_HTML = `<!DOCTYPE html>
<html>
<head><title>Sample Article</title></head>
<body>
  <article>
    <h1>Sample Article Heading</h1>
    <p>This is the first paragraph of the article with enough text.</p>
    <p>This is the second paragraph with more content for readability parsing.</p>
  </article>
</body>
</html>`;

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  // Default: public IPs for all DNS lookups so browse_url tests pass unless overridden
  vi.mocked(resolve4).mockResolvedValue(['1.2.3.4']);
  vi.mocked(resolve6).mockResolvedValue([]);
});

afterEach(() => {
  delete process.env['TAVILY_API_KEY'];
  delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
});

// ────────────────────────────────────────────────────────────
// search_web tests
// ────────────────────────────────────────────────────────────

describe('search_web tool', () => {
  it('returns structured results from a successful Tavily response', async () => {
    process.env['TAVILY_API_KEY'] = 'test-key';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => SAMPLE_TAVILY_RESPONSE,
    }));

    const result = await webSearchTool.execute({ query: 'bitcoin price', maxResults: 2 }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      ok: true,
      query: 'bitcoin price',
      results: [
        expect.objectContaining({ title: 'Result One', url: 'https://example.com/1', snippet: 'Snippet one.' }),
        expect.objectContaining({ title: 'Result Two', url: 'https://example.com/2', snippet: 'Snippet two.' }),
      ],
    });
  });

  it('is denied when capability policy returns a denial object', async () => {
    process.env['TAVILY_API_KEY'] = 'test-key';

    const capabilityEngine = makeCapabilityEngine({
      checkAccess: vi.fn(() => ({
        reason: 'rate_limit_exceeded' as const,
        message: 'Rate limited: search_web used 5/5 times this minute. Try again in 30s.',
        retryAfterMs: 30_000,
        limit: 5,
        used: 5,
      })),
    });

    const result = await webSearchTool.execute({ query: 'test' }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('Rate limited');
    expect(result.error).not.toContain('[object Object]');
    expect(result.retryable).toBe(true);
    expect(result.fault).toBe(false);
  });

  it('returns a clean non-retryable error when TAVILY_API_KEY is absent', async () => {
    delete process.env['TAVILY_API_KEY'];

    const result = await webSearchTool.execute({ query: 'test' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toBe('search_web requires TAVILY_API_KEY');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('truncates response when combined payload exceeds maxResponseBytes', async () => {
    process.env['TAVILY_API_KEY'] = 'test-key';

    const bigSnippet = 'x'.repeat(50_000);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'T', url: 'https://example.com', content: bigSnippet, score: 1 }],
      }),
    }));

    // Grant with tiny maxResponseBytes to force truncation
    const capabilityEngine = makeCapabilityEngine({
      getGrant: vi.fn(() => ({ limits: { maxResponseBytes: 100, timeoutMs: 15_000 } })),
    });

    const result = await webSearchTool.execute({ query: 'test' }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(true);
    const data = result.data as { truncated?: boolean; results: Array<{ snippet: string }> };
    expect(data.truncated).toBe(true);
    // Final serialised payload must fit within maxResponseBytes
    expect(Buffer.byteLength(JSON.stringify(result.data), 'utf8')).toBeLessThanOrEqual(100);
  });

  it('fits a long-query fallback response within maxResponseBytes', async () => {
    process.env['TAVILY_API_KEY'] = 'test-key';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'T', url: 'https://example.com', content: 'x'.repeat(50_000), score: 1 }],
      }),
    }));

    const capabilityEngine = makeCapabilityEngine({
      getGrant: vi.fn(() => ({ limits: { maxResponseBytes: 128, timeoutMs: 15_000 } })),
    });

    const result = await webSearchTool.execute({ query: 'q'.repeat(400) }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.data), 'utf8')).toBeLessThanOrEqual(128);
    expect(result.data).toMatchObject({ ok: true, truncated: true });
    expect(result.data).not.toHaveProperty('error');
  });
});

// ────────────────────────────────────────────────────────────
// browse_url tests
// ────────────────────────────────────────────────────────────

describe('browse_url tool', () => {
  it('rejects http:// URLs with a non-retryable error', async () => {
    const result = await browseUrlTool.execute({ url: 'http://example.com' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('only allows https://');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('rejects a URL whose hostname resolves to a private IPv4 address (192.168.x.x)', async () => {
    vi.mocked(resolve4).mockResolvedValue(['192.168.1.1']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await browseUrlTool.execute({ url: 'https://internal.example.com' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('private or reserved IP');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('rejects a URL whose hostname resolves to loopback (127.0.0.1)', async () => {
    vi.mocked(resolve4).mockResolvedValue(['127.0.0.1']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await browseUrlTool.execute({ url: 'https://localhost.example.com' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('private or reserved IP');
    expect(result.fault).toBe(false);
  });

  it('extracts readable title and text content from valid HTML', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const encoder = new TextEncoder();
    const bodyBytes = encoder.encode(SAMPLE_HTML);
    let readIndex = 0;

    const mockReader = {
      read: vi.fn(async () => {
        if (readIndex < bodyBytes.length) {
          const chunk = bodyBytes.slice(readIndex, readIndex + 1024);
          readIndex += chunk.length;
          return { done: false, value: chunk };
        }
        return { done: true, value: undefined };
      }),
      cancel: vi.fn(async () => undefined),
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => mockReader },
    }));

    const result = await browseUrlTool.execute({ url: 'https://example.com/article' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(true);
    const data = result.data as { url: string; title: string; content: string; truncated: boolean };
    expect(data.url).toBe('https://example.com/article');
    expect(data.content).toBeTruthy();
    // Readability or body text extraction should have some content
    expect(data.content.length).toBeGreaterThan(0);
  });

  it('sets sourceTruncated=true (and truncated=false) when the fetch cap cuts a short page', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const bigBody = '<html><head><title>Big</title></head><body>' + 'p'.repeat(1000) + '</body></html>';
    const bodyBytes = new TextEncoder().encode(bigBody);
    let readIndex = 0;

    const mockReader = {
      read: vi.fn(async () => {
        if (readIndex < bodyBytes.length) {
          const chunk = bodyBytes.slice(readIndex, readIndex + 1024);
          readIndex += chunk.length;
          return { done: false, value: chunk };
        }
        return { done: true, value: undefined };
      }),
      cancel: vi.fn(async () => undefined),
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => mockReader },
    }));

    // Tiny maxResponseBytes to force truncation
    const capabilityEngine = makeCapabilityEngine({
      getGrant: vi.fn(() => ({ limits: { maxResponseBytes: 256, timeoutMs: 15_000 } })),
    });

    const result = await browseUrlTool.execute({ url: 'https://example.com/big' }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(true);
    const data = result.data as { truncated: boolean; sourceTruncated: boolean; content: string };
    expect(data.sourceTruncated).toBe(true);
    expect(data.truncated).toBe(false);
    expect(Buffer.byteLength(data.content, 'utf8')).toBeLessThanOrEqual(256);
  });

  it('aborts before streaming when Content-Length header exceeds maxResponseBytes', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (name: string) => name === 'content-length' ? '999999' : null },
      body: { getReader: () => ({ read: vi.fn(), cancel: vi.fn(async () => undefined) }) },
    }));

    const capabilityEngine = makeCapabilityEngine({
      getGrant: vi.fn(() => ({ limits: { maxResponseBytes: 512 * 1024, timeoutMs: 15_000 } })),
    });

    const result = await browseUrlTool.execute({ url: 'https://example.com/huge' }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('Content-Length');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('blocks redirect to private IP (SSRF protection)', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 302,
      headers: { get: (name: string) => name === 'location' ? 'https://127.0.0.1/private' : null },
      body: null,
    }));

    const result = await browseUrlTool.execute({ url: 'https://example.com/redirect' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('blocked redirect');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('follows a safe HTTPS redirect up to maxRedirects hops', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const encoder = new TextEncoder();
    const bodyBytes = encoder.encode(SAMPLE_HTML);
    let readIndex = 0;
    const mockReader = {
      read: vi.fn(async () => {
        if (readIndex < bodyBytes.length) {
          const chunk = bodyBytes.slice(readIndex, readIndex + 1024);
          readIndex += chunk.length;
          return { done: false, value: chunk };
        }
        return { done: true, value: undefined };
      }),
      cancel: vi.fn(async () => undefined),
    };

    const fetchMock = vi.fn()
      // First call: redirect to safe destination
      .mockResolvedValueOnce({
        ok: false,
        status: 301,
        headers: { get: (name: string) => name === 'location' ? 'https://www.example.com/final' : null },
        body: null,
      })
      // Second call: success
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: { getReader: () => mockReader },
      });
    vi.stubGlobal('fetch', fetchMock);

    const result = await browseUrlTool.execute({ url: 'https://example.com/moved' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1] as unknown[])[0]).toBe('https://www.example.com/final');
    expect((result.data as { url: string }).url).toBe('https://www.example.com/final');
  });

  it('returns too-many-redirects error when hop limit is reached', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 302,
      headers: { get: (name: string) => name === 'location' ? 'https://example.com/loop' : null },
      body: null,
    }));

    const result = await browseUrlTool.execute({ url: 'https://example.com/loop' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('too many redirects');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('rejects unsupported non-HTML content types', async () => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => {
          if (name === 'content-type') return 'application/pdf';
          return null;
        },
      },
      body: { getReader: () => ({ read: vi.fn(), cancel: vi.fn(async () => undefined) }) },
    }));

    const result = await browseUrlTool.execute({ url: 'https://example.com/report.pdf' }, makeContext({ capabilityEngine: makeCapabilityEngine() }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('unsupported content type');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('is denied when capability policy returns a denial object', async () => {
    const capabilityEngine = makeCapabilityEngine({
      checkAccess: vi.fn(() => ({
        reason: 'capability_disabled' as const,
        message: 'Capability browse_url is disabled for this agent.',
      })),
    });

    const result = await browseUrlTool.execute({ url: 'https://example.com' }, makeContext({ capabilityEngine }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('disabled');
    expect(result.error).not.toContain('[object Object]');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });
});

// --- read_document tests ---

describe('read_document', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);
    fetchSpy = vi.spyOn(global, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects non-https URLs', async () => {
    const result = await readDocumentTool.execute({ url: 'http://example.com/doc.pdf' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('https://');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('rejects unsupported content types', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('not a pdf', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );

    const result = await readDocumentTool.execute({ url: 'https://example.com/doc.txt' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('unsupported content type');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('rejects HTML content type', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('<html/>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    const result = await readDocumentTool.execute({ url: 'https://example.com/page.html' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('unsupported content type');
    expect(result.fault).toBe(false);
  });

  it('blocks private IP addresses', async () => {
    vi.mocked(resolve4).mockResolvedValue(['192.168.1.1']);

    const result = await readDocumentTool.execute({ url: 'https://internal.company.local/doc.pdf' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('private');
    expect(result.fault).toBe(false);
  });

  it('enforces Content-Length byte budget', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': String(3 * 1024 * 1024), // 3 MiB > 2 MiB default
        },
      }),
    );

    const result = await readDocumentTool.execute({ url: 'https://example.com/large.pdf' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('maxResponseBytes');
    expect(result.fault).toBe(false);
  });

  it('treats redirects as non-fault failures', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://example.com/redirected.pdf' },
      }),
    );

    const result = await readDocumentTool.execute({ url: 'https://example.com/doc.pdf' }, makeContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('blocked redirect');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });

  it('returns success with empty text when PDF cannot be parsed', async () => {
    // A minimal PDF fragment that pdf-parse (real library) cannot parse.
    // The tool should still report success — document was fetched — just with
    // empty extracted text.
    const minimalPdf = Buffer.from(
      '%PDF-1.4\n' +
      'BT\n(Hello World) Tj\nET\n',
      'binary',
    );

    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(minimalPdf));
        controller.close();
      },
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );

    const result = await readDocumentTool.execute({ url: 'https://example.com/doc.pdf' }, makeContext());
    expect(result.success).toBe(true);
    const data = result.data as { text: string; contentType: string };
    expect(data.contentType).toBe('application/pdf');
    // The fake PDF is not parseable by pdf-parse, so text is empty.
    // The tool still succeeds — the agent can inspect the raw bytes if needed.
    expect(data.text).toBe('');
  });

  it('is denied when capability policy returns a denial object', async () => {
    const capabilityEngine = makeCapabilityEngine({
      checkAccess: vi.fn(() => ({
        reason: 'kill_switch_active' as const,
        message: 'All tool invocations are temporarily suspended.',
      })),
    });

    const result = await readDocumentTool.execute(
      { url: 'https://example.com/doc.pdf' },
      makeContext({ capabilityEngine }),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('suspended');
    expect(result.error).not.toContain('[object Object]');
    expect(result.retryable).toBe(false);
    expect(result.fault).toBe(false);
  });
});

// --- browser identity headers (browse_url, read_document) ---

describe('browser identity headers', () => {
  const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  const PDF_ACCEPT = 'application/pdf,*/*;q=0.8';
  const originalProfileEnv = process.env['BROWSER_PROFILE_JSON'];

  const CHROMIUM_PROFILE: ForwardedBrowserProfile = {
    id: 'test-chromium',
    userAgent: 'Mozilla/5.0 (TestOS) TestKit/1.0 (KHTML, like Gecko) Chrome/1.0.0.0 Safari/537.36',
    platform: 'TestPlatform',
    acceptLanguage: 'en-GB,en;q=0.8',
    sendsFetchMetadata: true,
    sendsFetchUser: true,
    clientHints: {
      brands: [
        { brand: 'Chromium', version: '1' },
        { brand: 'Not/A)Brand', version: '8' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: '1.0.0.0' },
        { brand: 'Not/A)Brand', version: '8.0.0.0' },
      ],
      platform: 'TestOS',
      platformVersion: '1.0.0',
      architecture: 'x86',
      bitness: '64',
      mobile: false,
      model: '',
      wow64: false,
    },
  };

  const { clientHints: _clientHints, ...GECKO_PROFILE_BASE } = CHROMIUM_PROFILE;
  const GECKO_PROFILE: ForwardedBrowserProfile = {
    ...GECKO_PROFILE_BASE,
    id: 'test-gecko',
    userAgent: 'Mozilla/5.0 (TestOS; rv:1.0) Gecko/20100101 Firefox/1.0',
  };

  function useProfile(profile: ForwardedBrowserProfile | undefined): void {
    if (profile) process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(profile);
    else delete process.env['BROWSER_PROFILE_JSON'];
  }

  function redirectResponse(location: string) {
    return {
      ok: false,
      status: 302,
      headers: { get: (name: string) => (name === 'location' ? location : null) },
      body: null,
    };
  }

  function htmlResponse() {
    const bytes = new TextEncoder().encode(SAMPLE_HTML);
    let sent = false;
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name === 'content-type' ? 'text/html' : null) },
      body: {
        getReader: () => ({
          read: vi.fn(async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          }),
          cancel: vi.fn(async () => undefined),
        }),
      },
    };
  }

  /** Runs browse_url against the given fetch responses and returns the request headers per call. */
  async function browseWith(responses: unknown[], url: string): Promise<Record<string, string>[]> {
    const fetchMock = vi.fn();
    for (const response of responses) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);
    const result = await browseUrlTool.execute({ url }, makeContext({ capabilityEngine: makeCapabilityEngine() }));
    expect(result.success).toBe(true);
    return fetchMock.mock.calls.map((call) => (call[1] as { headers: Record<string, string> }).headers);
  }

  async function readDocumentHeaders(): Promise<Record<string, string>> {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response('x', { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await readDocumentTool.execute({ url: 'https://example.com/doc.pdf' }, makeContext());
    return (fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
  }

  beforeEach(() => {
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);
    useProfile(CHROMIUM_PROFILE);
  });

  afterEach(() => {
    if (originalProfileEnv === undefined) delete process.env['BROWSER_PROFILE_JSON'];
    else process.env['BROWSER_PROFILE_JSON'] = originalProfileEnv;
  });

  describe('browse_url', () => {
    it('sends the profile identity in the request headers', async () => {
      const [headers] = await browseWith([htmlResponse()], 'https://example.com/page');

      expect(headers).toMatchObject({
        'User-Agent': CHROMIUM_PROFILE.userAgent,
        'Accept-Language': CHROMIUM_PROFILE.acceptLanguage,
        Accept: HTML_ACCEPT,
        'Sec-CH-UA': '"Chromium";v="1", "Not/A)Brand";v="8"',
        'Sec-CH-UA-Mobile': '?0',
        'Sec-CH-UA-Platform': '"TestOS"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      });
      // Whole header set: a leftover legacy value in any header would show up here.
      expect(Object.values(headers ?? {}).join(' ')).not.toContain('OpenAIdom');
    });

    it('sends Sec-Fetch-Site none on the first request', async () => {
      const [headers] = await browseWith([htmlResponse()], 'https://example.com/page');

      expect(headers?.['Sec-Fetch-Site']).toBe('none');
    });

    it('sends same-origin after a same-origin redirect when no cross-site hop happened', async () => {
      const calls = await browseWith(
        [redirectResponse('https://example.com/final'), htmlResponse()],
        'https://example.com/moved',
      );

      expect(calls.map((h) => h['Sec-Fetch-Site'])).toEqual(['none', 'same-origin']);
    });

    it('sends cross-site after a redirect to another host and keeps it on a later same-host hop', async () => {
      const calls = await browseWith(
        [
          redirectResponse('https://other.example.net/landing'),
          redirectResponse('https://other.example.net/final'),
          htmlResponse(),
        ],
        'https://example.com/moved',
      );

      expect(calls.map((h) => h['Sec-Fetch-Site'])).toEqual(['none', 'cross-site', 'cross-site']);
    });

    it('sends no Sec-Fetch-* and no Upgrade-Insecure-Requests when the profile does not send fetch metadata', async () => {
      useProfile({ ...CHROMIUM_PROFILE, sendsFetchMetadata: false });

      const [headers] = await browseWith([htmlResponse()], 'https://example.com/page');

      const names = Object.keys(headers!);
      expect(names.filter((name) => name.startsWith('Sec-Fetch-'))).toEqual([]);
      expect(names).not.toContain('Upgrade-Insecure-Requests');
      expect(headers?.['User-Agent']).toBe(CHROMIUM_PROFILE.userAgent);
    });

    it('omits only Sec-Fetch-User when the profile does not send it', async () => {
      useProfile({ ...CHROMIUM_PROFILE, sendsFetchUser: false });

      const [headers] = await browseWith([htmlResponse()], 'https://example.com/page');

      expect(headers).not.toHaveProperty('Sec-Fetch-User');
      expect(headers).toHaveProperty('Sec-Fetch-Site', 'none');
      expect(headers).toHaveProperty('Sec-Fetch-Mode', 'navigate');
      expect(headers).toHaveProperty('Upgrade-Insecure-Requests', '1');
    });

    it('sends no Sec-CH-UA headers for a profile without client hints', async () => {
      useProfile(GECKO_PROFILE);

      const [headers] = await browseWith([htmlResponse()], 'https://example.com/page');

      expect(Object.keys(headers!).filter((name) => name.startsWith('Sec-CH-UA'))).toEqual([]);
      expect(headers?.['User-Agent']).toBe(GECKO_PROFILE.userAgent);
    });

    it('sends only Accept when no browser profile is configured', async () => {
      useProfile(undefined);

      const calls = await browseWith(
        [redirectResponse('https://other.example.net/final'), htmlResponse()],
        'https://example.com/moved',
      );

      expect(calls).toEqual([{ Accept: HTML_ACCEPT }, { Accept: HTML_ACCEPT }]);
    });
  });

  describe('read_document', () => {
    it('sends the profile identity as a direct navigation', async () => {
      const headers = await readDocumentHeaders();

      expect(headers).toMatchObject({
        'User-Agent': CHROMIUM_PROFILE.userAgent,
        'Accept-Language': CHROMIUM_PROFILE.acceptLanguage,
        Accept: PDF_ACCEPT,
        'Sec-CH-UA-Platform': '"TestOS"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Upgrade-Insecure-Requests': '1',
      });
      // Whole header set: a leftover legacy value in any header would show up here.
      expect(Object.values(headers).join(' ')).not.toContain('OpenAIdom');
    });

    it('sends no Sec-Fetch-* when the profile does not send fetch metadata', async () => {
      useProfile({ ...CHROMIUM_PROFILE, sendsFetchMetadata: false });

      const headers = await readDocumentHeaders();

      expect(Object.keys(headers).filter((name) => name.startsWith('Sec-Fetch-'))).toEqual([]);
      expect(headers).not.toHaveProperty('Upgrade-Insecure-Requests');
    });

    it('sends no Sec-CH-UA headers for a profile without client hints', async () => {
      useProfile(GECKO_PROFILE);

      const headers = await readDocumentHeaders();

      expect(Object.keys(headers).filter((name) => name.startsWith('Sec-CH-UA'))).toEqual([]);
    });

    it('sends only Accept when no browser profile is configured', async () => {
      useProfile(undefined);

      expect(await readDocumentHeaders()).toEqual({ Accept: PDF_ACCEPT });
    });
  });
});
