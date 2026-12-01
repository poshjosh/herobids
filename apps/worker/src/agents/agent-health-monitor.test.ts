import { describe, it, expect, vi, beforeEach } from 'vitest';
import { lt } from 'drizzle-orm';
import { agentRuntimeSessions } from '@herobids/db';
import { AgentHealthMonitor } from './agent-health-monitor.js';

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, lt: vi.fn(actual.lt) };
});

/**
 * Evaluates the drizzle conditions the monitor passes to where() against seeded rows.
 * Relies on drizzle's SQL chunk shape (column objects, ' = ' / ' in ' / ' not in ' / ' < ' text chunks).
 * The stopped-session positive control in the standby test fails if that shape changes.
 */
function rowMatches(node: unknown, row: Record<string, unknown>, table: Record<string, unknown>): boolean {
  const chunks = (node as { queryChunks?: unknown[] } | undefined)?.queryChunks;
  if (!Array.isArray(chunks)) return true;
  const column = chunks.find((c) => c && typeof c === 'object' && 'columnType' in c);
  const operator = chunks
    .map((c) => (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)
      ? (c as { value: string[] }).value.join('')
      : undefined))
    .find((t) => t !== undefined && [' = ', ' in ', ' not in ', ' < '].includes(t));
  if (column && operator) {
    const key = Object.keys(table).find((k) => table[k] === column);
    const cell = key === undefined ? undefined : row[key];
    const unwrap = (v: unknown): unknown => (v && typeof v === 'object' && 'encoder' in v ? (v as { value: unknown }).value : v);
    const list = (chunks.find((c) => Array.isArray(c)) as unknown[] | undefined)?.map(unwrap) ?? [];
    const param = unwrap(chunks.find((c) => c && typeof c === 'object' && 'encoder' in c));
    switch (operator) {
      case ' in ': return list.includes(cell);
      case ' not in ': return !list.includes(cell);
      case ' = ': return cell === param;
      case ' < ': return (cell as Date).getTime() < (param as Date).getTime();
    }
  }
  return chunks
    .filter((c) => c && typeof c === 'object' && Array.isArray((c as { queryChunks?: unknown }).queryChunks))
    .every((c) => rowMatches(c, row, table));
}

function seededDb(rows: Array<Record<string, unknown>>) {
  return {
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockImplementation((table: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation((cond: unknown) =>
          Promise.resolve(rows.filter((row) => rowMatches(cond, row, table))),
        ),
      })),
    })),
  };
}

describe('AgentHealthMonitor', () => {
  function buildMonitor(queryResults: Array<Array<Record<string, unknown>>>) {
    const sessionManager = {
      markUnhealthy: vi.fn().mockResolvedValue(undefined),
      handleStartTimeout: vi.fn().mockResolvedValue(undefined),
    };

    const db = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => Promise.resolve(queryResults.shift() ?? [])),
        }),
      })),
    };

    const monitor = new AgentHealthMonitor(db as any, sessionManager as any, {
      checkIntervalMs: 1000,
      heartbeatTimeoutMs: 30000,
    });

    return { monitor, sessionManager };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes stale starting sessions to handleStartTimeout', async () => {
    const { monitor, sessionManager } = buildMonitor([
      [],
      [{ id: 'sess-starting', agentId: 'agent-1', startedAt: new Date('2026-06-02T00:00:00.000Z') }],
    ]);

    await (monitor as any).checkHealth();

    expect(sessionManager.handleStartTimeout).toHaveBeenCalledWith('sess-starting');
    expect(sessionManager.markUnhealthy).not.toHaveBeenCalled();
  });

  describe('start timeout for a session promoted from standby', () => {
    const MINUTE_MS = 60_000;

    function buildSeededMonitor(rows: Array<Record<string, unknown>>) {
      const sessionManager = {
        markUnhealthy: vi.fn().mockResolvedValue(undefined),
        handleStartTimeout: vi.fn().mockResolvedValue(undefined),
      };
      const monitor = new AgentHealthMonitor(seededDb(rows) as any, sessionManager as any, {
        checkIntervalMs: 1000,
        heartbeatTimeoutMs: 30_000,
        startTimeoutMs: MINUTE_MS,
      });
      return { monitor, sessionManager };
    }

    it('does not time out a candidate promoted just now, even though it was created minutes earlier', async () => {
      // promoteStandbySession stamps startedAt at promotion and clears lastHeartbeatAt, so the
      // standby row's creation time (10 minutes ago) no longer shows on the promoted row.
      const promotedAt = new Date(Date.now() - 2_000);
      const { monitor, sessionManager } = buildSeededMonitor([
        { id: 'sess-promoted', agentId: 'agent-1', status: 'starting', startedAt: promotedAt, lastHeartbeatAt: null },
      ]);

      await (monitor as any).checkHealth();

      expect(sessionManager.handleStartTimeout).not.toHaveBeenCalled();
      expect(sessionManager.markUnhealthy).not.toHaveBeenCalled();
    });

    it('still times out a starting session whose start is older than the budget', async () => {
      const { monitor, sessionManager } = buildSeededMonitor([
        { id: 'sess-stale', agentId: 'agent-1', status: 'starting', startedAt: new Date(Date.now() - 10 * MINUTE_MS), lastHeartbeatAt: null },
        { id: 'sess-fresh', agentId: 'agent-2', status: 'starting', startedAt: new Date(Date.now() - 2_000), lastHeartbeatAt: null },
      ]);

      await (monitor as any).checkHealth();

      expect(sessionManager.handleStartTimeout).toHaveBeenCalledTimes(1);
      expect(sessionManager.handleStartTimeout).toHaveBeenCalledWith('sess-stale');
    });

    it('does not time out a promoted candidate under the capacity-aware gate either', async () => {
      const sessionManager = { markUnhealthy: vi.fn(), handleStartTimeout: vi.fn().mockResolvedValue(undefined) };
      const launcher = {
        supportsStartupObservation: () => true,
        getActiveRuntimes: () => [],
        observeStartup: vi.fn(),
      };
      const rows = [
        { id: 'sess-promoted', agentId: 'agent-1', status: 'starting', startedAt: new Date(Date.now() - 2_000), lastHeartbeatAt: null },
      ];
      const monitor = new AgentHealthMonitor(
        seededDb(rows) as any,
        sessionManager as any,
        {
          checkIntervalMs: 1000,
          heartbeatTimeoutMs: 30_000,
          startTimeoutMs: MINUTE_MS,
          capacityAwareStart: { enabled: true, capacityWaitTimeoutMs: 600_000, placedStartTimeoutMs: 120_000 },
        },
        launcher as any,
      );

      await (monitor as any).checkHealth();

      expect(sessionManager.handleStartTimeout).not.toHaveBeenCalled();
      // Only 'launching' sessions are observed; a promoted session is 'starting'.
      expect(launcher.observeStartup).not.toHaveBeenCalled();
    });
  });

  it('routes stale running sessions to markUnhealthy', async () => {
    const { monitor, sessionManager } = buildMonitor([
      [{ id: 'sess-running', agentId: 'agent-1', lastHeartbeatAt: new Date('2026-06-02T00:00:00.000Z') }],
      [],
    ]);

    await (monitor as any).checkHealth();

    expect(sessionManager.markUnhealthy).toHaveBeenCalledWith('sess-running');
    expect(sessionManager.handleStartTimeout).not.toHaveBeenCalled();
  });

  it('ignores recently started or recently heartbeating sessions', async () => {
    const { monitor, sessionManager } = buildMonitor([[], []]);

    await (monitor as any).checkHealth();

    expect(sessionManager.handleStartTimeout).not.toHaveBeenCalled();
    expect(sessionManager.markUnhealthy).not.toHaveBeenCalled();
  });

  it('uses startTimeoutMs (default 60 s) for the starting cutoff and heartbeatTimeoutMs (30 s) for running sessions', async () => {
    const { monitor } = buildMonitor([[], []]);
    vi.mocked(lt).mockClear();

    await (monitor as any).checkHealth();

    const cutoffFor = (column: unknown) =>
      vi.mocked(lt).mock.calls.find(([col]) => col === column)?.[1] as Date;
    const now = Date.now();
    expect(cutoffFor(agentRuntimeSessions.lastHeartbeatAt)!.getTime()).toBeCloseTo(now - 30_000, -3);
    expect(cutoffFor(agentRuntimeSessions.startedAt)!.getTime()).toBeCloseTo(now - 60_000, -3);
  });

  describe('checkIntervalMs config', () => {
    it('uses configured checkIntervalMs instead of the internal 10000 ms default', () => {
      // Plan §3a: user-stop coverage must be driven by the operator-configured
      // checkIntervalMs (default 2_000 ms in config/default.yaml), not the
      // class-level DEFAULT_CONFIG of 10_000 ms.
      const monitor = new AgentHealthMonitor(
        {} as any,
        {} as any,
        { checkIntervalMs: 2_000, heartbeatTimeoutMs: 30_000 },
      );

      const stored = (monitor as any).config.checkIntervalMs;
      expect(stored).toBe(2_000);
      expect(stored).not.toBe(10_000);
    });

    it('falls back to the 10000 ms class default when no checkIntervalMs is provided', () => {
      const monitor = new AgentHealthMonitor(
        {} as any,
        {} as any,
        { heartbeatTimeoutMs: 30_000 },
      );

      expect((monitor as any).config.checkIntervalMs).toBe(10_000);
    });

    it('uses configured value even when all config fields are provided', () => {
      const monitor = new AgentHealthMonitor(
        {} as any,
        {} as any,
        { checkIntervalMs: 5_000, heartbeatTimeoutMs: 60_000 },
      );

      const config = (monitor as any).config;
      expect(config.checkIntervalMs).toBe(5_000);
      expect(config.heartbeatTimeoutMs).toBe(60_000);
    });
  });

  describe('onTerminalSessionCleanup callback', () => {
    it('calls onTerminalSessionCleanup before runtimeLauncher.stop for a stopped session', async () => {
      const callOrder: string[] = [];
      const onTerminalSessionCleanup = vi.fn().mockImplementation(() => {
        callOrder.push('cleanup');
        return Promise.resolve();
      });
      const runtimeStop = vi.fn().mockImplementation(() => {
        callOrder.push('stop');
        return Promise.resolve();
      });

      const runtimeLauncher = {
        getActiveRuntimes: vi.fn().mockReturnValue([
          { sessionId: 'sess-stopped', agentId: 'agent-1' },
        ]),
        stop: runtimeStop,
        cleanupSessionDocuments: vi.fn().mockImplementation(() => {
          callOrder.push('doc-cleanup');
          return Promise.resolve();
        }),
      };

      const sessionManager = {
        markUnhealthy: vi.fn().mockResolvedValue(undefined),
        handleStartTimeout: vi.fn().mockResolvedValue(undefined),
      };

      const queryResults = [
        [],   // stale running: none
        [],   // stale starting: none
        [     // terminal sessions: one stopped
          { id: 'sess-stopped', agentId: 'agent-1', status: 'stopped' },
        ],
      ];
      const db = {
        select: vi.fn().mockImplementation(() => ({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(() =>
              Promise.resolve(queryResults.shift() ?? []),
            ),
          }),
        })),
      };

      const monitor = new AgentHealthMonitor(
        db as any,
        sessionManager as any,
        { checkIntervalMs: 1000, heartbeatTimeoutMs: 30000, onTerminalSessionCleanup },
        runtimeLauncher as any,
      );

      await (monitor as any).checkHealth();

      expect(onTerminalSessionCleanup).toHaveBeenCalledWith('agent-1', 'sess-stopped', 'stopped');
      expect(runtimeStop).toHaveBeenCalledWith('sess-stopped');
      // Cleanup must fire before stop, and doc cleanup after callback
      expect(callOrder[0]).toBe('cleanup');
      expect(callOrder[1]).toBe('doc-cleanup');
      expect(callOrder[2]).toBe('stop');
    });

    it('continues to stop the runtime even when the cleanup callback throws', async () => {
      const onTerminalSessionCleanup = vi.fn().mockRejectedValue(new Error('cleanup failed'));
      const runtimeStop = vi.fn().mockResolvedValue(undefined);

      const runtimeLauncher = {
        getActiveRuntimes: vi.fn().mockReturnValue([
          { sessionId: 'sess-fail', agentId: 'agent-2' },
        ]),
        stop: runtimeStop,
        cleanupSessionDocuments: vi.fn().mockResolvedValue(undefined),
      };

      const sessionManager = {
        markUnhealthy: vi.fn().mockResolvedValue(undefined),
        handleStartTimeout: vi.fn().mockResolvedValue(undefined),
      };

      const queryResults = [
        [],   // stale running: none
        [],   // stale starting: none
        [     // terminal sessions: one crashed
          { id: 'sess-fail', agentId: 'agent-2', status: 'crashed' },
        ],
      ];
      const db = {
        select: vi.fn().mockImplementation(() => ({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(() =>
              Promise.resolve(queryResults.shift() ?? []),
            ),
          }),
        })),
      };

      const monitor = new AgentHealthMonitor(
        db as any,
        sessionManager as any,
        { checkIntervalMs: 1000, heartbeatTimeoutMs: 30000, onTerminalSessionCleanup },
        runtimeLauncher as any,
      );

      // Must not throw
      await expect((monitor as any).checkHealth()).resolves.not.toThrow();

      expect(onTerminalSessionCleanup).toHaveBeenCalledWith('agent-2', 'sess-fail', 'crashed');
      // runtimeLauncher.stop must still be called even though cleanup threw
      expect(runtimeStop).toHaveBeenCalledWith('sess-fail');
      // Document cleanup should also proceed even though callback threw
      expect(runtimeLauncher.cleanupSessionDocuments).toHaveBeenCalledWith('agent-2', 'sess-fail');
    });

    it('leaves a standby session handle alone while still cleaning up a stopped one', async () => {
      const onTerminalSessionCleanup = vi.fn().mockResolvedValue(undefined);
      const runtimeStop = vi.fn().mockResolvedValue(undefined);

      const runtimeLauncher = {
        getActiveRuntimes: vi.fn().mockReturnValue([
          { sessionId: 'sess-standby', agentId: 'agent-3' },
          { sessionId: 'sess-stopped', agentId: 'agent-3' },
        ]),
        stop: runtimeStop,
        cleanupSessionDocuments: vi.fn().mockResolvedValue(undefined),
      };

      const sessionManager = {
        markUnhealthy: vi.fn().mockResolvedValue(undefined),
        handleStartTimeout: vi.fn().mockResolvedValue(undefined),
      };

      const longAgo = new Date('2026-01-01T00:00:00.000Z');
      const seededRows = [
        { id: 'sess-standby', agentId: 'agent-3', status: 'standby', startedAt: longAgo, lastHeartbeatAt: longAgo },
        { id: 'sess-stopped', agentId: 'agent-3', status: 'stopped', startedAt: longAgo, lastHeartbeatAt: longAgo },
      ];
      const db = seededDb(seededRows);

      const monitor = new AgentHealthMonitor(
        db as any,
        sessionManager as any,
        { checkIntervalMs: 1000, heartbeatTimeoutMs: 30000, onTerminalSessionCleanup },
        runtimeLauncher as any,
      );

      await (monitor as any).checkHealth();

      // Positive control: the stopped session goes through the terminal path.
      expect(onTerminalSessionCleanup).toHaveBeenCalledTimes(1);
      expect(onTerminalSessionCleanup).toHaveBeenCalledWith('agent-3', 'sess-stopped', 'stopped');
      expect(runtimeStop).toHaveBeenCalledTimes(1);
      expect(runtimeStop).toHaveBeenCalledWith('sess-stopped');

      expect(onTerminalSessionCleanup).not.toHaveBeenCalledWith('agent-3', 'sess-standby', expect.anything());
      expect(runtimeLauncher.cleanupSessionDocuments).not.toHaveBeenCalledWith('agent-3', 'sess-standby');
      expect(runtimeStop).not.toHaveBeenCalledWith('sess-standby');
    });
  });
});