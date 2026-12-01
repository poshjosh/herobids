// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { AgentUpdateRecord, AgentUpdateState, AgentUpdateStatus } from '../../lib/api-client.js';
import { UPDATE_POLL_CEILING_MS, UPDATE_POLL_SLOW_INTERVAL_MS } from './agent-update.js';
import { AgentUpdateDialog } from './AgentUpdateDialog.js';
import { useAgentUpdate } from './useAgentUpdate.js';

const api = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  startUpdate: vi.fn(),
  getUpdate: vi.fn(),
}));

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  return { ...actual, agents: { ...actual.agents, ...api } };
});

const { ApiError } = await import('../../lib/api-client.js');

const AGENT_ID = 'agent-1';
const MB = 1024 * 1024;

function updateStatus(overrides: Partial<AgentUpdateStatus> = {}): AgentUpdateStatus {
  return {
    currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-1a2b3c4',
    currentImageDigest: null,
    latestImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-9f8e7d6',
    latestImageDigest: null,
    updateAvailable: true,
    updateAllowed: true,
    updateBlockedReason: null,
    update: null,
    ...overrides,
  };
}

function record(state: AgentUpdateState, failureReason: string | null = null, extra: Partial<AgentUpdateRecord> = {}): AgentUpdateRecord {
  const now = new Date().toISOString();
  return { id: 'update-1', agentId: AGENT_ID, state, failureReason, createdAt: now, updatedAt: now, finishedAt: null, ...extra };
}

/** True when a live region (alert or status) sits inside another one, which assistive technology may read twice or not at all. */
function hasNestedLiveRegions(root: Element): boolean {
  return root.querySelectorAll('[role="status"] [role="alert"], [role="alert"] [role="status"], [role="status"] [role="status"], [role="alert"] [role="alert"], [aria-live] [aria-live]').length > 0;
}

/** Owns the hook the way the detail page and the quick actions do, and opens the dialog. */
function Harness({ checkOnMount = true, onClosed, agentStatus = 'active' }: { checkOnMount?: boolean; onClosed?: () => void; agentStatus?: string }) {
  const controller = useAgentUpdate(AGENT_ID, { agentStatus, checkOnMount });
  const [open, setOpen] = useState(true);
  return open
    ? <AgentUpdateDialog controller={controller} onClose={() => { setOpen(false); onClosed?.(); }} />
    : <div>closed</div>;
}

function renderDialogWithAgentStatus(agentStatus: string) {
  return renderDialog({ agentStatus });
}

function renderDialog(props: { checkOnMount?: boolean; onClosed?: () => void; agentStatus?: string } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <Harness {...props} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const text = (id: string) => messages[id]!;

beforeEach(() => {
  api.updateStatus.mockReset().mockResolvedValue(updateStatus());
  api.startUpdate.mockReset().mockResolvedValue({ update: record('requested') });
  api.getUpdate.mockReset().mockResolvedValue({ update: record('transferring') });
});

afterEach(() => cleanup());

describe('AgentUpdateDialog confirmation', () => {
  it('shows the versions, what is carried over, the downtime, what does not change and the idle note', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog', { name: text('agents.update.title') });
    await within(dialog).findByText(text('agents.update.idleNote'));

    expect(within(dialog).getByText('sha-1a2b3c4')).toBeTruthy();
    expect(within(dialog).getByText('sha-9f8e7d6')).toBeTruthy();
    expect(within(dialog).getByText(text('agents.update.workspaceKept'))).toBeTruthy();
    expect(within(dialog).getByText(text('agents.update.downtime'))).toBeTruthy();
    expect(within(dialog).getByText(text('agents.update.unchanged'))).toBeTruthy();
    expect(within(dialog).getByText(
      'If your agent is working on a task, wait until it finishes before updating. An update while it is busy may fail and need to be repeated.',
    )).toBeTruthy();
  });

  it('names the dialog and describes it for assistive technology', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog', { name: text('agents.update.title') });

    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe(text('agents.update.description'));
  });

  it('does not state a workspace size limit before confirmation: it is shown only when the update is refused', async () => {
    renderDialog();
    await screen.findByText(text('agents.update.idleNote'));

    expect(screen.queryByText(/Workspaces up to/)).toBeNull();
    expect(screen.queryByText(/\bMB\b/)).toBeNull();
    expect(messages['agents.update.workspaceLimit']).toBeUndefined();
  });

  it('shows version unknown for an agent with no recorded image and still offers the update', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ currentImageRef: null, updateAvailable: null }));
    renderDialog();

    expect(await screen.findByText(text('agents.update.versionUnknown'))).toBeTruthy();
    expect(screen.getByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
  });

  it('puts the confirmation in a dialog that uses the shared full-width mobile layout', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog');

    expect(dialog.classList.contains('modal-dialog')).toBe(true);
    expect(dialog.parentElement?.classList.contains('modal-backdrop')).toBe(true);
  });
});

describe('AgentUpdateDialog keyboard and focus', () => {
  it('moves focus into the dialog when it opens', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog');

    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it('closes on Escape', async () => {
    const onClosed = vi.fn();
    renderDialog({ onClosed });
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Escape' });

    await waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes from the Cancel and Close buttons, which are plain buttons reachable by keyboard', async () => {
    const onClosed = vi.fn();
    renderDialog({ onClosed });
    await screen.findByText(text('agents.update.idleNote'));

    const cancel = screen.getByRole('button', { name: text('common.cancel') });
    expect(cancel.tagName).toBe('BUTTON');
    expect(cancel.getAttribute('tabindex')).not.toBe('-1');
    fireEvent.click(cancel);

    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('labels the corner close button', async () => {
    renderDialog();
    await screen.findByRole('dialog');

    expect(screen.getAllByRole('button', { name: text('agents.update.close') }).length).toBeGreaterThan(0);
  });
});

describe('AgentUpdateDialog check for updates', () => {
  it('checks on open when the status is not known, and reports an agent that is up to date', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAvailable: false }));
    renderDialog({ checkOnMount: false });

    expect(await screen.findByText(text('agents.update.upToDate'))).toBeTruthy();
    expect(api.updateStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: text('agents.update.confirm') })).toBeNull();
  });

  it('shows the confirmation when the check finds a newer version', async () => {
    renderDialog({ checkOnMount: false });

    expect(await screen.findByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
  });

  it('announces progress through a live region that is always present', async () => {
    renderDialog({ checkOnMount: false });
    const dialog = await screen.findByRole('dialog');

    const live = within(dialog).getAllByRole('status')[0]!;

    expect(live.getAttribute('aria-live')).toBe('polite');
  });

  it('says why when the agent is not running, with no way to start the update', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }));
    renderDialog();

    expect(await screen.findByText(text('agents.update.notRunning'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: text('agents.update.confirm') })).toBeNull();
  });

  it('shows the fixed message, not the server text, when the check fails', async () => {
    api.updateStatus.mockRejectedValue(new ApiError(500, 'agent.internal_error', 'pg: relation "agent_updates" does not exist'));
    renderDialog({ checkOnMount: false });

    expect(await screen.findByText(text('common.errorTitle'))).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/pg:|relation/);
    expect(hasNestedLiveRegions(screen.getByRole('dialog'))).toBe(false);
  });

  it('shows the catalog message when the check fails for a known reason', async () => {
    api.updateStatus.mockRejectedValue(new ApiError(0, 'network_unavailable', 'Network unavailable'));
    renderDialog({ checkOnMount: false });

    expect(await screen.findByText(text('network_unavailable'))).toBeTruthy();
  });

  it('says the agent is still starting, not to start it, when a starting agent cannot be updated yet', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAllowed: false, updateBlockedReason: 'agent.update_not_running' }));
    renderDialogWithAgentStatus('starting');

    expect(await screen.findByText(text('agents.update.notReadyYet'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.notRunning'))).toBeNull();
  });

  it('offers a retry when the check fails', async () => {
    api.updateStatus.mockRejectedValueOnce(new ApiError(500, 'internal_error', 'boom'));
    renderDialog({ checkOnMount: false });

    fireEvent.click(await screen.findByRole('button', { name: text('common.retry') }));

    expect(await screen.findByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
  });
});

describe('AgentUpdateDialog progress', () => {
  it('starts the update on confirm and shows the stage the update is in', async () => {
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agents.update.stage.transferring'))).toBeTruthy();
    expect(api.startUpdate).toHaveBeenCalledWith(AGENT_ID);
    expect(screen.getByText(text('agents.update.keepsRunning'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: text('agents.update.confirm') })).toBeNull();
  });

  it('shows the success message when the update is done', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agents.update.succeeded'))).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('announces a failure in the one live region, with no alert nested inside it', async () => {
    api.getUpdate.mockResolvedValue({ update: record('failed', 'agent.update_agent_busy') });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    const message = await screen.findByText(text('agent.update_agent_busy'));

    const dialog = screen.getByRole('dialog');
    expect(message.closest('[role="status"]')).not.toBeNull();
    expect(hasNestedLiveRegions(dialog)).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['agent.update_workspace_too_large'],
    ['agent.update_agent_busy'],
    ['agent.update_workspace_transfer_failed'],
    ['agent.update_not_running'],
  ])('shows the fixed message for %s when the update fails', async (code) => {
    api.getUpdate.mockResolvedValue({ update: record('failed', code) });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect((await screen.findByText(text(code))).closest('[role="status"]')).not.toBeNull();
    expect(hasNestedLiveRegions(screen.getByRole('dialog'))).toBe(false);
  });

  it('never shows raw runtime error text', async () => {
    api.getUpdate.mockResolvedValue({ update: record('failed', 'docker: connection refused 10.0.0.4:2375') });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agent.update_handover_failed'))).toBeTruthy();
    expect(document.body.textContent).not.toContain('10.0.0.4');
  });

  it('lets the user try again after a failure', async () => {
    api.getUpdate.mockResolvedValue({ update: record('failed', 'agent.update_agent_busy') });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    await screen.findByText(text('agent.update_agent_busy'));

    fireEvent.click(screen.getByRole('button', { name: text('agents.update.tryAgain') }));

    expect(await screen.findByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
    expect(screen.queryByText(text('agent.update_agent_busy'))).toBeNull();
  });

  it('asks the user to contact support, with no retry, when the update needs the team', async () => {
    api.getUpdate.mockResolvedValue({ update: record('update_failed', 'promote_unknown') });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agents.update.failed.attention'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: text('agents.update.tryAgain') })).toBeNull();
  });

  it('shows the message for a refused start and keeps the confirmation open', async () => {
    api.startUpdate.mockRejectedValue(new ApiError(409, 'agent.update_not_running', 'refused'));
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(text('agent.update_not_running'));
    expect(screen.getByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
    expect(hasNestedLiveRegions(screen.getByRole('dialog'))).toBe(false);
  });

  it.each([
    ['an internal error with server text', new ApiError(500, 'agent.internal_error', 'pg: relation "agent_updates" does not exist')],
    ['a plain internal_error', new ApiError(500, 'internal_error', 'pg: relation "agent_updates" does not exist')],
    ['a code with no catalog message', new ApiError(409, 'agent.update_not_cancellable', 'pg: relation "agent_updates" does not exist')],
    ['an error that is not an ApiError', new Error('pg: relation "agent_updates" does not exist')],
  ])('shows only the fixed start-failure message for %s, never the server text', async (_name, error) => {
    api.startUpdate.mockRejectedValue(error);
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(text('agent.update_handover_failed'));
    expect(document.body.textContent).not.toMatch(/pg:|relation/);
  });

  it.each([
    'agent.update_in_progress', 'agent.update_no_target', 'agent.update_not_available',
  ])('shows the catalog message for the known refusal %s', async (code) => {
    api.startUpdate.mockRejectedValue(new ApiError(409, code, 'server text'));
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect((await screen.findByRole('alert')).textContent).toBe(text(code));
  });

  it('shows the size and the limit when the update was refused for its size', async () => {
    api.getUpdate.mockResolvedValue({
      update: record('failed', 'agent.update_workspace_too_large', { workspaceBytes: 150 * MB, workspaceLimitBytes: 100 * MB }),
    });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText('Your workspace is 150 MB. Updates support up to 100 MB. Remove some files and try again.')).toBeTruthy();
  });

  it('shows the message without numbers when the size was not recorded', async () => {
    api.getUpdate.mockResolvedValue({ update: record('failed', 'agent.update_workspace_too_large') });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agent.update_workspace_too_large'))).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d+ MB/);
  });

  it('says the update was not found, and lets the user start over', async () => {
    api.getUpdate.mockRejectedValue(new ApiError(404, 'not_found', 'not found'));
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));

    expect(await screen.findByText(text('agents.update.notFound'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.stage.transferring'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.tryAgain') }));
    expect(await screen.findByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
  });
});

describe('AgentUpdateDialog when the update takes a long time', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  it('stops asking at the ceiling and says to check back later, with a way to close', async () => {
    api.getUpdate.mockResolvedValue({ update: record('transferring') });
    renderDialog();
    await flush(50);
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.confirm') }));
    await flush(50);
    expect(screen.getByText(text('agents.update.stage.transferring'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.takingLonger'))).toBeNull();

    await flush(UPDATE_POLL_CEILING_MS + UPDATE_POLL_SLOW_INTERVAL_MS);

    expect(screen.getByText(text('agents.update.takingLonger'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.stage.transferring'))).toBeNull();
    expect(screen.getAllByRole('button', { name: text('agents.update.close') }).length).toBeGreaterThan(0);
    // The update is still running, so the dialog offers no second start.
    expect(screen.queryByRole('button', { name: text('agents.update.confirm') })).toBeNull();
    expect(screen.queryByRole('button', { name: text('agents.update.tryAgain') })).toBeNull();
    const reads = api.getUpdate.mock.calls.length;
    await flush(UPDATE_POLL_SLOW_INTERVAL_MS * 10);
    expect(api.getUpdate.mock.calls.length).toBe(reads);
    expect(hasNestedLiveRegions(screen.getByRole('dialog'))).toBe(false);
  });

  it('shows the update-not-found message on its own, not the progress or the timeout one', async () => {
    api.getUpdate.mockRejectedValue(new ApiError(404, 'not_found', 'not found'));
    renderDialog();
    await flush(50);
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.confirm') }));
    await flush(50);

    expect(screen.getByText(text('agents.update.notFound'))).toBeTruthy();
    await flush(UPDATE_POLL_CEILING_MS + UPDATE_POLL_SLOW_INTERVAL_MS);
    expect(screen.getByText(text('agents.update.notFound'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.takingLonger'))).toBeNull();
  });
});
