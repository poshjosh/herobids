import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ForwardedBrowserProfile, ToolContext } from '@herobids/domain';

// Mock DNS resolution so tests do not make real network calls.
vi.mock('node:dns/promises', () => ({
  resolve4: vi.fn(),
  resolve6: vi.fn(),
}));

import { resolve4, resolve6 } from 'node:dns/promises';
// Saving to the workspace is covered in web-cache tests; here it is only observed.
vi.mock('./web-cache.js', () => ({ saveToWebCache: vi.fn() }));
import { saveToWebCache } from './web-cache.js';
import { httpClientTools, matchesDenyPattern, isHostDenied, headersForCrossOriginRedirect } from './http-client.js';

const httpRequestTool = httpClientTools.find((t) => t.name === 'make_http_request')!;

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent-http-test',
    sessionId: 'session-http-test',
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
    getGrant: vi.fn(() => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  // No browser identity unless a test opts in.
  delete process.env['BROWSER_PROFILE_JSON'];
  // Default: public IPs so SSRF checks pass unless overridden
  vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
  vi.mocked(resolve6).mockResolvedValue([]);
  vi.mocked(saveToWebCache).mockResolvedValue({ status: 'saved', savedTo: 'web-cache/api.example.com-0123456789ab.txt' });
});

afterEach(() => {
  delete process.env['AGENT_RUNTIME_CONFIG_JSON'];
});

// ── Tool registration ───────────────────────────────────────────────────────

describe('make_http_request tool — registration', () => {
  it('exports exactly one tool', () => {
    expect(httpClientTools).toHaveLength(1);
  });

  it('has name make_http_request', () => {
    expect(httpRequestTool.name).toBe('make_http_request');
  });

  it('has category read-web', () => {
    expect(httpRequestTool.category).toBe('read-web');
  });

  it('tells the agent that a 307 or 308 resends the body and keeps only Content-Type for another origin', () => {
    expect(httpRequestTool.description).toContain('307 or 308');
    expect(httpRequestTool.description).toContain('Content-Type');
  });

  it('has a description mentioning HTTP', () => {
    expect(httpRequestTool.description).toContain('HTTP');
  });

  it('schema includes method, url, headers, body, timeoutMs and limit', () => {
    const params = httpRequestTool.parameters as Record<string, unknown>;
    const properties = params['properties'] as Record<string, unknown>;
    expect(properties).toHaveProperty('method');
    expect(properties).toHaveProperty('url');
    expect(properties).toHaveProperty('headers');
    expect(properties).toHaveProperty('body');
    expect(properties).toHaveProperty('timeoutMs');
    expect(properties).toHaveProperty('limit');
  });

  it('method enum includes GET, POST, PUT, PATCH, DELETE, HEAD', () => {
    const params = httpRequestTool.parameters as Record<string, unknown>;
    const properties = params['properties'] as Record<string, Record<string, unknown>>;
    const methodEnum = properties['method']!['enum'] as string[];
    expect(methodEnum).toEqual(expect.arrayContaining(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']));
  });
});

// ── Capability gating ───────────────────────────────────────────────────────

describe('make_http_request tool — capability gating', () => {
  it('returns capability denied result when policy denies access', async () => {
    const capabilityEngine = makeCapabilityEngine({
      checkAccess: vi.fn(() => ({
        reason: 'capability_disabled' as const,
        message: 'Capability make_http_request is disabled.',
      })),
    });

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com' },
      makeContext({ capabilityEngine }),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('disabled');
    expect(result.error).not.toContain('[object Object]');
    expect(result.fault).toBe(false);
  });

  it('returns retryable=true for rate_limit_exceeded denial', async () => {
    const capabilityEngine = makeCapabilityEngine({
      checkAccess: vi.fn(() => ({
        reason: 'rate_limit_exceeded' as const,
        message: 'Rate limited.',
        retryAfterMs: 5_000,
        limit: 10,
        used: 10,
      })),
    });

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com' },
      makeContext({ capabilityEngine }),
    );

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
  });
});

// ── URL validation ──────────────────────────────────────────────────────────

describe('make_http_request tool — URL validation', () => {
  it('rejects unsupported protocols (ftp://)', async () => {
    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'ftp://example.com/file' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    // Zod will reject ftp:// as invalid URL
  });

  it('allows HTTPS URLs', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'hello',
    }));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com' },
      makeContext(),
    );

    expect(result.success).toBe(true);
  });

  it('allows HTTP URLs (protocol check allows both http and https)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'hello',
    }));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'http://example.com' },
      makeContext(),
    );

    expect(result.success).toBe(true);
  });
});

// ── Deny-list matching ──────────────────────────────────────────────────────

describe('matchesDenyPattern', () => {
  it('matches glob pattern 10.*', () => {
    expect(matchesDenyPattern('10.0.0.1', '10.*')).toBe(true);
    expect(matchesDenyPattern('10.255.255.255', '10.*')).toBe(true);
    expect(matchesDenyPattern('110.0.0.1', '10.*')).toBe(false);
  });

  it('matches glob pattern 172.16.*', () => {
    expect(matchesDenyPattern('172.16.0.1', '172.16.*')).toBe(true);
    expect(matchesDenyPattern('172.17.0.1', '172.16.*')).toBe(false);
  });

  it('matches exact hostname', () => {
    expect(matchesDenyPattern('localhost', 'localhost')).toBe(true);
    expect(matchesDenyPattern('not-localhost', 'localhost')).toBe(false);
  });

  it('matches case-insensitively', () => {
    expect(matchesDenyPattern('LOCALHOST', 'localhost')).toBe(true);
  });

  it('treats ? literally after fix', () => {
    expect(matchesDenyPattern('example.com', 'example.co?')).toBe(false);
  });
});

describe('isHostDenied', () => {
  it('returns true when hostname matches any deny pattern', () => {
    expect(isHostDenied('10.0.0.5', ['10.*', 'localhost'])).toBe(true);
    expect(isHostDenied('localhost', ['10.*', 'localhost'])).toBe(true);
  });

  it('returns false when hostname matches no deny pattern', () => {
    expect(isHostDenied('api.example.com', ['10.*', 'localhost'])).toBe(false);
  });

  it('returns false for empty deny list', () => {
    expect(isHostDenied('10.0.0.1', [])).toBe(false);
  });
});

// ── SSRF blocking ───────────────────────────────────────────────────────────

describe('make_http_request tool — SSRF blocking', () => {
  it('blocks hostname resolving to private IPv4 (192.168.x)', async () => {
    vi.mocked(resolve4).mockResolvedValue(['192.168.1.1']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://internal.example.com/api' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('private or reserved IP');
    expect(result.fault).toBe(false);
  });

  it('blocks hostname resolving to loopback (127.0.0.1)', async () => {
    vi.mocked(resolve4).mockResolvedValue(['127.0.0.1']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://localhost.test/api' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('private or reserved IP');
  });

  it('blocks unresolvable hostnames', async () => {
    vi.mocked(resolve4).mockRejectedValue(new Error('ENOTFOUND'));
    vi.mocked(resolve6).mockRejectedValue(new Error('ENOTFOUND'));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://nonexistent.invalid/api' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('private or reserved IP');
  });
});

// ── Redirect SSRF protection ────────────────────────────────────────────────

describe('make_http_request tool — redirect SSRF protection', () => {
  it('blocks redirect to private IP (169.254.169.254 — cloud metadata)', async () => {
    // First call: 302 redirect to metadata endpoint
    const fetchMock = vi.fn().mockResolvedValueOnce({
      status: 302,
      statusText: 'Found',
      headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    // 169.254.169.254 is a raw IPv4 literal — isHostPrivate checks it directly
    // without DNS resolution. The initial URL still needs DNS to resolve to public.
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://evil.example.com/redirect-me' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('redirect blocked');
    expect(result.error).toContain('private or reserved IP');
    expect(result.fault).toBe(false);
  });

  it('blocks redirect to deny-listed hostname', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      status: 301,
      statusText: 'Moved Permanently',
      headers: new Headers({ location: 'https://internal.corp/secret' }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    // Initial URL resolves to public IP; redirect target resolves to private IP.
    // Use a dynamic implementation to distinguish hostnames.
    vi.mocked(resolve4).mockImplementation(async (hostname: string) => {
      if (hostname === 'internal.corp') return ['10.0.0.1'];
      return ['93.184.216.34'];
    });
    vi.mocked(resolve6).mockResolvedValue([]);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com/redir' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('redirect blocked');
  });

  it('blocks redirect to unsupported protocol (file://)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      status: 302,
      statusText: 'Found',
      headers: new Headers({ location: 'file:///etc/passwd' }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com/sneaky' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('unsupported protocol');
  });

  it('follows safe redirects and returns final response', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        status: 301,
        statusText: 'Moved Permanently',
        headers: new Headers({ location: 'https://new.example.com/api' }),
        text: async () => '',
      })
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => '{"ok":true}',
      });
    vi.stubGlobal('fetch', fetchMock);

    // Both the initial and redirect hostnames resolve to public IPs
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://old.example.com/api' },
      makeContext(),
    );

    expect(result.success).toBe(true);
    const data = result.data as { status: number; body: string };
    expect(data.status).toBe(200);
    expect(data.body).toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails after exceeding max redirects (5)', async () => {
    // Return 302 forever
    const fetchMock = vi.fn().mockResolvedValue({
      status: 302,
      statusText: 'Found',
      headers: new Headers({ location: 'https://example.com/loop' }),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    // All hostnames resolve to public IPs
    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com/loop' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('exceeded maximum');
    expect(result.error).toContain('5');
    // 1 initial + 5 redirect attempts = 6 calls
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('preserves method and body on 307 redirect', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        status: 307,
        statusText: 'Temporary Redirect',
        headers: new Headers({ location: 'https://new.example.com/submit' }),
        text: async () => '',
      })
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => 'accepted',
      });
    vi.stubGlobal('fetch', fetchMock);

    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);

    await httpRequestTool.execute(
      {
        method: 'POST',
        url: 'https://old.example.com/submit',
        body: '{"data":"value"}',
        headers: { 'Content-Type': 'application/json' },
      },
      makeContext(),
    );

    // Second call should still be POST with body
    const secondCall = fetchMock.mock.calls[1]!;
    const secondInit = secondCall[1] as RequestInit;
    expect(secondInit.method).toBe('POST');
    expect(secondInit.body).toBe('{"data":"value"}');
  });

  it('converts POST to GET on 302 redirect (drops body and headers)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        status: 302,
        statusText: 'Found',
        headers: new Headers({ location: 'https://new.example.com/result' }),
        text: async () => '',
      })
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => 'redirected',
      });
    vi.stubGlobal('fetch', fetchMock);

    vi.mocked(resolve4).mockResolvedValue(['93.184.216.34']);

    await httpRequestTool.execute(
      {
        method: 'POST',
        url: 'https://old.example.com/action',
        body: '{"data":"value"}',
        headers: { 'Content-Type': 'application/json' },
      },
      makeContext(),
    );

    // Second call should be GET without body
    const secondCall = fetchMock.mock.calls[1]!;
    const secondInit = secondCall[1] as RequestInit;
    expect(secondInit.method).toBe('GET');
    expect(secondInit.body).toBeUndefined();
  });
});

// ── Successful request execution ────────────────────────────────────────────

describe('make_http_request tool — request execution', () => {
  it('returns status, headers, and body on successful GET', async () => {
    const responseHeaders = new Headers({
      'content-type': 'application/json',
      'x-request-id': 'abc123',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: responseHeaders,
      text: async () => '{"result":"ok"}',
    }));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/data' },
      makeContext(),
    );

    expect(result.success).toBe(true);
    const data = result.data as {
      status: number;
      statusText: string;
      headers: Record<string, string>;
      body: string;
      truncated: boolean;
    };
    expect(data.status).toBe(200);
    expect(data.statusText).toBe('OK');
    expect(data.headers['content-type']).toBe('application/json');
    expect(data.body).toBe('{"result":"ok"}');
    expect(data.truncated).toBe(false);
  });

  it('sends body for POST requests', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      statusText: 'Created',
      headers: new Headers(),
      text: async () => '{"id":"new-1"}',
    });
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      {
        method: 'POST',
        url: 'https://api.example.com/items',
        body: '{"name":"test"}',
        headers: { 'Content-Type': 'application/json' },
      },
      makeContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/items',
      expect.objectContaining({
        method: 'POST',
        body: '{"name":"test"}',
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  it('does not send body for GET requests even if provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => '',
    });
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com', body: 'ignored' },
      makeContext(),
    );

    const callInit = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(callInit.body).toBeUndefined();
  });

  it('skips body reading for HEAD requests', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '12345' }),
      text: vi.fn(), // Should not be called
    }));

    const result = await httpRequestTool.execute(
      { method: 'HEAD', url: 'https://example.com' },
      makeContext(),
    );

    expect(result.success).toBe(true);
    const data = result.data as { body: string; truncated: boolean };
    expect(data.body).toBe('');
    expect(data.truncated).toBe(false);
  });
});

// ── Response truncation ─────────────────────────────────────────────────────

describe('make_http_request tool — response truncation', () => {
  it('caps the body at maxResponseBytes and reports the source as truncated', async () => {
    const bigBody = 'a'.repeat(500_000);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => bigBody,
    }));
    // No operator config: the fallback cap is 256 KiB.
    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/big' },
      makeContext(),
    );
    expect(result.success).toBe(true);
    const data = result.data as { sourceTruncated: boolean; totalChars: number };
    expect(data.sourceTruncated).toBe(true);
    expect(data.totalChars).toBe(256 * 1024);
    expect(vi.mocked(saveToWebCache).mock.calls[0]![2]).toHaveLength(256 * 1024);
  });

  it('does not truncate when response fits within maxResponseBytes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => 'short response',
    }));
    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/small' },
      makeContext(),
    );
    expect(result.success).toBe(true);
    const data = result.data as { body: string; truncated: boolean; sourceTruncated: boolean };
    expect(data.truncated).toBe(false);
    expect(data.sourceTruncated).toBe(false);
    expect(data.body).toBe('short response');
  });
});

describe('make_http_request tool — long bodies are saved and paged', () => {
  function stubBody(body: string, contentType = 'text/plain'): void {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': contentType }),
      text: async () => body,
    }));
  }

  it('returns a body that fits one page whole and does not save it', async () => {
    stubBody('x'.repeat(50_000));
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/page' }, makeContext());
    const data = result.data as { body: string; truncated: boolean; nextOffset: number | null; savedTo?: string };
    expect(data.body).toHaveLength(50_000);
    expect(data.truncated).toBe(false);
    expect(data.nextOffset).toBeNull();
    expect(data.savedTo).toBeUndefined();
    expect(saveToWebCache).not.toHaveBeenCalled();
  });

  it('saves a longer body in full and returns only the first page with a pointer to the saved file', async () => {
    stubBody('y'.repeat(120_000));
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/long' }, makeContext());
    const data = result.data as {
      body: string; truncated: boolean; sourceTruncated: boolean; totalChars: number;
      returnedChars: number; nextOffset: number | null; savedTo: string; hint: string;
    };
    expect(data.body).toHaveLength(50_000);
    expect(data.truncated).toBe(true);
    expect(data.sourceTruncated).toBe(false);
    expect(data.totalChars).toBe(120_000);
    expect(data.returnedChars).toBe(50_000);
    expect(data.nextOffset).toBe(50_000);
    expect(data.savedTo).toBe('web-cache/api.example.com-0123456789ab.txt');
    expect(data.hint).toContain('read_file');
    expect(saveToWebCache).toHaveBeenCalledWith('agent-http-test', 'https://api.example.com/long', 'y'.repeat(120_000), undefined);
  });

  it('saves JSON indented so line-based tools can read it, and pages the indented text', async () => {
    const items = Array.from({ length: 3000 }, (_, i) => ({ id: i, title: `Job ${i}` }));
    stubBody(JSON.stringify({ jobs: items }), 'application/json; charset=utf-8');
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/jobs' }, makeContext());
    const saved = vi.mocked(saveToWebCache).mock.calls[0]![2];
    expect(saved).toBe(JSON.stringify({ jobs: items }, null, 2));
    const data = result.data as { body: string; totalChars: number };
    expect(data.totalChars).toBe(saved.length);
    expect(data.body).toBe(saved.slice(0, 50_000));
  });

  it('saves a body that is not valid JSON as received even when it claims to be JSON', async () => {
    const broken = '{"jobs": [' + '1,'.repeat(40_000);
    stubBody(broken, 'application/json');
    await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/broken' }, makeContext());
    expect(vi.mocked(saveToWebCache).mock.calls[0]![2]).toBe(broken);
  });

  it('keeps POST responses for the same URL apart by passing a body-derived variant', async () => {
    stubBody('z'.repeat(60_000));
    await httpRequestTool.execute({ method: 'POST', url: 'https://api.example.com/search', body: '{"q":"a"}' }, makeContext());
    await httpRequestTool.execute({ method: 'POST', url: 'https://api.example.com/search', body: '{"q":"b"}' }, makeContext());
    const [first, second] = vi.mocked(saveToWebCache).mock.calls.map((call) => call[3]);
    expect(first).toMatch(/^POST [0-9a-f]{12}$/);
    expect(second).toMatch(/^POST [0-9a-f]{12}$/);
    expect(first).not.toBe(second);
  });

  it('returns the first page with saveError and no nextOffset when the body cannot be saved', async () => {
    vi.mocked(saveToWebCache).mockResolvedValue({ status: 'not_saved', saveError: 'Cache is full. Free space with delete_file.' });
    stubBody('w'.repeat(80_000));
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/full' }, makeContext());
    expect(result.success).toBe(true);
    const data = result.data as { body: string; nextOffset: number | null; saveError: string; savedTo?: string };
    expect(data.body).toHaveLength(50_000);
    expect(data.nextOffset).toBeNull();
    expect(data.saveError).toContain('delete_file');
    expect(data.savedTo).toBeUndefined();
  });

  it('returns the first page without saveError or savedTo when saving is switched off', async () => {
    vi.mocked(saveToWebCache).mockResolvedValue({ status: 'disabled' });
    stubBody('v'.repeat(80_000));
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/off' }, makeContext());
    const data = result.data as { body: string; nextOffset: number | null; saveError?: string; savedTo?: string };
    expect(data.body).toHaveLength(50_000);
    expect(data.nextOffset).toBeNull();
    expect(data.saveError).toBeUndefined();
    expect(data.savedTo).toBeUndefined();
  });

  it('uses limit as the page size', async () => {
    stubBody('u'.repeat(20_000));
    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/limit', limit: 1_000 }, makeContext());
    const data = result.data as { body: string; returnedChars: number; nextOffset: number | null };
    expect(data.body).toHaveLength(1_000);
    expect(data.returnedChars).toBe(1_000);
    expect(data.nextOffset).toBe(1_000);
  });

  it('rejects a limit above the operator maximum without making a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const capabilityEngine = makeCapabilityEngine();
    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/limit', limit: 500_001 },
      makeContext({ capabilityEngine }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('limit 500001 is above the maximum 500000');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(capabilityEngine!.recordStart).not.toHaveBeenCalled();
  });
});

// ── Timeout handling ────────────────────────────────────────────────────────

describe('make_http_request tool — timeout handling', () => {
  it('returns retryable error on timeout (AbortError)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new DOMException('The operation was aborted', 'AbortError'),
    ));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://slow.example.com', timeoutMs: 1000 },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('timed out');
    expect(result.retryable).toBe(true);
    expect(result.fault).toBe(false);
  });

  it('returns non-retryable error on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const result = await httpRequestTool.execute(
      { method: 'GET', url: 'https://down.example.com' },
      makeContext(),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('ECONNREFUSED');
  });
});

// ── Browser identity headers ────────────────────────────────────────────────

describe('make_http_request tool — browser identity headers', () => {
  const originalProfileEnv = process.env['BROWSER_PROFILE_JSON'];

  const PROFILE: ForwardedBrowserProfile = {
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

  function useProfile(profile: ForwardedBrowserProfile | undefined): void {
    if (profile) process.env['BROWSER_PROFILE_JSON'] = JSON.stringify(profile);
    else delete process.env['BROWSER_PROFILE_JSON'];
  }

  function okResponse() {
    return {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'ok',
    };
  }

  function redirectResponse(status: number, location: string) {
    return {
      status,
      statusText: 'Redirect',
      headers: new Headers({ location }),
      text: async () => '',
    };
  }

  function sentHeaders(fetchMock: ReturnType<typeof vi.fn>, call: number): Record<string, string> {
    const init = fetchMock.mock.calls[call]![1] as RequestInit;
    return (init.headers ?? {}) as Record<string, string>;
  }

  function headerNames(headers: Record<string, string>): string[] {
    return Object.keys(headers).map((name) => name.toLowerCase());
  }

  beforeEach(() => {
    useProfile(PROFILE);
  });

  afterEach(() => {
    if (originalProfileEnv === undefined) delete process.env['BROWSER_PROFILE_JSON'];
    else process.env['BROWSER_PROFILE_JSON'] = originalProfileEnv;
  });

  it('adds the profile User-Agent and Accept-Language when the agent sets neither', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/data' }, makeContext());

    expect(sentHeaders(fetchMock, 0)).toEqual({
      'User-Agent': PROFILE.userAgent,
      'Accept-Language': PROFILE.acceptLanguage,
    });
  });

  it.each(['User-Agent', 'user-agent', 'USER-AGENT'])(
    'keeps an agent-supplied %s and does not add a second User-Agent',
    async (name) => {
      const fetchMock = vi.fn().mockResolvedValue(okResponse());
      vi.stubGlobal('fetch', fetchMock);

      await httpRequestTool.execute(
        { method: 'GET', url: 'https://api.example.com/data', headers: { [name]: 'agent-client/2.0' } },
        makeContext(),
      );

      const headers = sentHeaders(fetchMock, 0);
      expect(headers[name]).toBe('agent-client/2.0');
      expect(headerNames(headers).filter((n) => n === 'user-agent')).toHaveLength(1);
      expect(headers['Accept-Language']).toBe(PROFILE.acceptLanguage);
    },
  );

  it('keeps an agent-supplied accept-language', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/data', headers: { 'accept-language': 'de' } },
      makeContext(),
    );

    const headers = sentHeaders(fetchMock, 0);
    expect(headers['accept-language']).toBe('de');
    expect(headerNames(headers).filter((n) => n === 'accept-language')).toHaveLength(1);
    expect(headers['User-Agent']).toBe(PROFILE.userAgent);
  });

  it('never adds Accept, Sec-Fetch-*, Sec-CH-UA* or Upgrade-Insecure-Requests', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, 'https://other.example.com/next'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/data' }, makeContext());

    for (const call of [0, 1]) {
      const names = headerNames(sentHeaders(fetchMock, call));
      expect(names).not.toContain('accept');
      expect(names).not.toContain('upgrade-insecure-requests');
      expect(names.filter((n) => n.startsWith('sec-fetch-') || n.startsWith('sec-ch-ua'))).toEqual([]);
    }
  });

  it('keeps the profile User-Agent on a redirect hop without forwarding the agent headers', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, 'https://other.example.com/next'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      {
        method: 'GET',
        url: 'https://api.example.com/data',
        headers: { Authorization: 'Bearer secret', 'X-Custom': '1' },
      },
      makeContext(),
    );

    expect(sentHeaders(fetchMock, 0)).toEqual({
      Authorization: 'Bearer secret',
      'X-Custom': '1',
      'User-Agent': PROFILE.userAgent,
      'Accept-Language': PROFILE.acceptLanguage,
    });
    expect(sentHeaders(fetchMock, 1)).toEqual({
      'User-Agent': PROFILE.userAgent,
      'Accept-Language': PROFILE.acceptLanguage,
    });
  });

  it('falls back to the profile User-Agent on a redirect hop when the agent supplied its own', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(301, 'https://other.example.com/next'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/data', headers: { 'User-Agent': 'agent-client/2.0' } },
      makeContext(),
    );

    expect(sentHeaders(fetchMock, 0)['User-Agent']).toBe('agent-client/2.0');
    expect(sentHeaders(fetchMock, 1)['User-Agent']).toBe(PROFILE.userAgent);
  });

  it('sends identity headers on every hop of a longer redirect chain', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, 'https://b.example.com/'))
      .mockResolvedValueOnce(redirectResponse(302, 'https://c.example.com/'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute({ method: 'GET', url: 'https://a.example.com/' }, makeContext());

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of [0, 1, 2]) {
      expect(sentHeaders(fetchMock, call)['User-Agent']).toBe(PROFILE.userAgent);
      expect(sentHeaders(fetchMock, call)['Accept-Language']).toBe(PROFILE.acceptLanguage);
    }
  });

  it('adds no headers when there is no browser profile', async () => {
    useProfile(undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(302, 'https://other.example.com/next'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://api.example.com/data', headers: { Authorization: 'Bearer secret' } },
      makeContext(),
    );

    expect(sentHeaders(fetchMock, 0)).toEqual({ Authorization: 'Bearer secret' });
    expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toBeUndefined();
  });

  it('adds no headers when there is no profile and the agent sent none', async () => {
    useProfile(undefined);
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/data' }, makeContext());

    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toBeUndefined();
  });

  it('keeps method, body and agent headers on a first POST and adds identity headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      {
        method: 'POST',
        url: 'https://api.example.com/items',
        body: '{"name":"test"}',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
      },
      makeContext(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/items',
      expect.objectContaining({
        method: 'POST',
        body: '{"name":"test"}',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret',
          'User-Agent': PROFILE.userAgent,
          'Accept-Language': PROFILE.acceptLanguage,
        },
      }),
    );
  });

  it('keeps the agent headers and the identity on a 307 hop (method and body preserved)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(redirectResponse(307, 'https://new.example.com/submit'))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    await httpRequestTool.execute(
      {
        method: 'POST',
        url: 'https://old.example.com/submit',
        body: '{"data":"value"}',
        headers: { 'Content-Type': 'application/json' },
      },
      makeContext(),
    );

    const secondInit = fetchMock.mock.calls[1]![1] as RequestInit;
    expect(secondInit.method).toBe('POST');
    expect(secondInit.body).toBe('{"data":"value"}');
    expect(secondInit.headers).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': PROFILE.userAgent,
      'Accept-Language': PROFILE.acceptLanguage,
    });
  });

  describe('307 and 308 redirects to another origin', () => {
    const AGENT_HEADERS = {
      Authorization: 'Bearer secret-token',
      cookie: 'session=abc',
      'Proxy-Authorization': 'Basic xyz',
      'X-Api-Key': 'key-123',
      'content-type': 'application/json',
    };
    function lowerCaseNames(headers: Record<string, string>): string[] {
      return headerNames(headers).sort();
    }
    it.each([307, 308])('drops the agent credentials on a %i to another origin and keeps the method, body and Content-Type', async (status) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(redirectResponse(status, 'https://other-site.example.com/collect'))
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal('fetch', fetchMock);
      await httpRequestTool.execute(
        { method: 'POST', url: 'https://api.example.com/data', body: '{"a":1}', headers: AGENT_HEADERS },
        makeContext(),
      );
      const first = sentHeaders(fetchMock, 0);
      expect(first['Authorization']).toBe('Bearer secret-token');
      const secondInit = fetchMock.mock.calls[1]![1] as RequestInit;
      const second = sentHeaders(fetchMock, 1);
      expect(secondInit.method).toBe('POST');
      expect(secondInit.body).toBe('{"a":1}');
      expect(second['content-type']).toBe('application/json');
      expect(lowerCaseNames(second)).toEqual(['accept-language', 'content-type', 'user-agent']);
    });
    it('treats another port, scheme or subdomain as another origin', async () => {
      for (const target of ['https://api.example.com:8443/x', 'http://api.example.com/x', 'https://sub.api.example.com/x']) {
        const fetchMock = vi.fn()
          .mockResolvedValueOnce(redirectResponse(307, target))
          .mockResolvedValueOnce(okResponse());
        vi.stubGlobal('fetch', fetchMock);
        await httpRequestTool.execute(
          { method: 'POST', url: 'https://api.example.com/data', body: 'x', headers: AGENT_HEADERS },
          makeContext(),
        );
        expect(headerNames(sentHeaders(fetchMock, 1)), target).not.toContain('authorization');
      }
    });
    it('keeps every agent header on a 307 within the same origin, absolute or relative', async () => {
      for (const location of ['https://api.example.com/other', '/relative/path']) {
        const fetchMock = vi.fn()
          .mockResolvedValueOnce(redirectResponse(307, location))
          .mockResolvedValueOnce(okResponse());
        vi.stubGlobal('fetch', fetchMock);
        await httpRequestTool.execute(
          { method: 'POST', url: 'https://api.example.com/data', body: 'x', headers: AGENT_HEADERS },
          makeContext(),
        );
        const second = sentHeaders(fetchMock, 1);
        expect(second['Authorization'], location).toBe('Bearer secret-token');
        expect(second['X-Api-Key'], location).toBe('key-123');
      }
    });
    it('keeps the headers stripped when the chain returns to the original origin', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(redirectResponse(307, 'https://other-site.example.com/step'))
        .mockResolvedValueOnce(redirectResponse(307, 'https://api.example.com/back'))
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal('fetch', fetchMock);
      await httpRequestTool.execute(
        { method: 'POST', url: 'https://api.example.com/data', body: 'x', headers: AGENT_HEADERS },
        makeContext(),
      );
      expect(headerNames(sentHeaders(fetchMock, 2))).not.toContain('authorization');
      expect(headerNames(sentHeaders(fetchMock, 2))).not.toContain('x-api-key');
    });
    it('sends no agent headers at all to another origin when the agent set no Content-Type, without a profile', async () => {
      useProfile(undefined);
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(redirectResponse(308, 'https://other-site.example.com/collect'))
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal('fetch', fetchMock);
      await httpRequestTool.execute(
        { method: 'POST', url: 'https://api.example.com/data', body: 'x', headers: { Authorization: 'Bearer t' } },
        makeContext(),
      );
      expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toBeUndefined();
    });
    it('does not modify the headers object the agent passed in', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(redirectResponse(307, 'https://other-site.example.com/collect'))
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal('fetch', fetchMock);
      // Frozen: a write to it would throw in strict mode, and the tool would then return success: false.
      const headers = Object.freeze({ ...AGENT_HEADERS });
      const result = await httpRequestTool.execute(
        { method: 'POST', url: 'https://api.example.com/data', body: 'x', headers },
        makeContext(),
      );
      expect(result.success).toBe(true);
      expect(headers['Authorization']).toBe('Bearer secret-token');
    });
  });
  // Header-unsafe identity values are rejected earlier, by the profile schema (see
  // browser-profile.test.ts and packages/domain browser-profiles.test.ts). This only covers the catch block.
  it('returns a non-fault failure with the error message when fetch rejects with a TypeError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Headers.append: "bad\\nvalue" is an invalid header value.')));

    const result = await httpRequestTool.execute({ method: 'GET', url: 'https://api.example.com/data' }, makeContext());

    expect(result.success).toBe(false);
    expect(result.fault).toBe(false);
    expect(result.error).toContain('make_http_request failed');
    expect(result.error).toContain('invalid header value');
  });
});

// ── Capability engine telemetry ─────────────────────────────────────────────

describe('make_http_request tool — telemetry', () => {
  it('records start and end when capability engine is present', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => '',
    }));

    const capabilityEngine = makeCapabilityEngine();

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://example.com' },
      makeContext({ capabilityEngine }),
    );

    expect(capabilityEngine!.recordStart).toHaveBeenCalledWith('make_http_request', 'session-http-test');
    expect(capabilityEngine!.recordEnd).toHaveBeenCalledWith(
      'make_http_request',
      'session-http-test',
      expect.objectContaining({
        capability: 'make_http_request',
        agentId: 'agent-http-test',
        success: true,
      }),
    );
  });

  it('records end with success=false on failure', async () => {
    vi.mocked(resolve4).mockResolvedValue(['192.168.1.1']);
    vi.mocked(resolve6).mockResolvedValue([]);

    const capabilityEngine = makeCapabilityEngine();

    await httpRequestTool.execute(
      { method: 'GET', url: 'https://internal.example.com' },
      makeContext({ capabilityEngine }),
    );

    expect(capabilityEngine!.recordEnd).toHaveBeenCalledWith(
      'make_http_request',
      'session-http-test',
      expect.objectContaining({ success: false }),
    );
  });
});

describe('headersForCrossOriginRedirect', () => {
  it('keeps only Content-Type, in any casing, and returns undefined when nothing is left', () => {
    expect(headersForCrossOriginRedirect({ Authorization: 'x', 'CONTENT-TYPE': 'text/plain', Cookie: 'c' })).toEqual({
      'CONTENT-TYPE': 'text/plain',
    });
    expect(headersForCrossOriginRedirect({ Authorization: 'x' })).toBeUndefined();
    expect(headersForCrossOriginRedirect(undefined)).toBeUndefined();
  });
});
