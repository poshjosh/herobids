// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IntlProvider } from 'react-intl';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { AgentUpdateRecord, AgentUpdateState, AgentUpdateStatus } from '../../lib/api-client.js';
import { AgentQuickActions } from './AgentQuickActions.js';

const api = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  startUpdate: vi.fn(),
  getUpdate: vi.fn(),
}));

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  return { ...actual, agents: { ...actual.agents, ...api } };
});

const text = (id: string) => messages[id]!;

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

function record(state: AgentUpdateState): AgentUpdateRecord {
  const now = new Date().toISOString();
  return { id: 'update-1', agentId: 'agent-1', state, failureReason: null, createdAt: now, updatedAt: now, finishedAt: null };
}

/** The row the quick actions sit in opens the agent on click, as the agent summary card does. */
function renderActions(status: string, onRowClick = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <MemoryRouter>
          <div onClick={onRowClick}>
            <AgentQuickActions agentId="agent-1" status={status} />
          </div>
        </MemoryRouter>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { onRowClick };
}

beforeEach(() => {
  api.updateStatus.mockReset().mockResolvedValue(updateStatus());
  window.sessionStorage.clear();
  api.startUpdate.mockReset().mockResolvedValue({ update: record('requested') });
  api.getUpdate.mockReset().mockResolvedValue({ update: record('transferring') });
});

afterEach(() => cleanup());

describe('AgentQuickActions update', () => {
  it.each(['stopped', 'crashed'])('has no update button for a %s agent', (status) => {
    renderActions(status);

    expect(screen.queryByRole('button', { name: text('agents.update.check') })).toBeNull();
    expect(screen.queryByRole('button', { name: text('agents.update.action') })).toBeNull();
  });

  it('offers a keyboard-reachable Check for updates button for a running agent, without reading the status yet', () => {
    renderActions('active');

    const button = screen.getByRole('button', { name: text('agents.update.check') });

    expect(button.tagName).toBe('BUTTON');
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.getAttribute('tabindex')).not.toBe('-1');
    expect(api.updateStatus).not.toHaveBeenCalled();
  });

  it('opens the dialog, checks, and offers the update when a newer version exists', async () => {
    renderActions('active');

    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));

    expect(await screen.findByRole('dialog', { name: text('agents.update.title') })).toBeTruthy();
    expect(await screen.findByRole('button', { name: text('agents.update.confirm') })).toBeTruthy();
    expect(api.updateStatus).toHaveBeenCalledTimes(1);
  });

  it('reports an up-to-date agent in the dialog', async () => {
    api.updateStatus.mockResolvedValue(updateStatus({ updateAvailable: false }));
    renderActions('active');

    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));

    expect(await screen.findByText(text('agents.update.upToDate'))).toBeTruthy();
  });

  it('becomes Update once a newer version is known', async () => {
    renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    await screen.findByRole('button', { name: text('agents.update.confirm') });
    fireEvent.click(screen.getByRole('button', { name: text('common.cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(screen.getByRole('button', { name: text('agents.update.action') })).toBeTruthy();
  });

  it('shows the update in progress on the button after the dialog is closed', async () => {
    renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    await screen.findByText(text('agents.update.stage.transferring'));

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(screen.getByRole('button', { name: text('agents.update.inProgress') })).toBeTruthy();
  });

  it('does not open the agent when the user clicks inside the dialog', async () => {
    const { onRowClick } = renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    onRowClick.mockClear();

    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    await screen.findByText(text('agents.update.stage.transferring'));

    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('does not open the agent when the update button is clicked', () => {
    const { onRowClick } = renderActions('active');

    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));

    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('goes back to Check for updates after a successful update, and a reopened dialog checks afresh', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    // The agent is on the latest version once the update has run.
    api.updateStatus.mockResolvedValue(updateStatus({ updateAvailable: false, currentImageRef: 'ghcr.io/poshjosh/herobids-agent:sha-9f8e7d6' }));
    await screen.findByText(text('agents.update.succeeded'));

    const closeButtons = screen.getAllByRole('button', { name: text('agents.update.close') });
    fireEvent.click(closeButtons[closeButtons.length - 1]!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // The row no longer offers the old, stale Update.
    expect(screen.queryByRole('button', { name: text('agents.update.action') })).toBeNull();
    const check = await screen.findByRole('button', { name: text('agents.update.check') });

    fireEvent.click(check);

    expect(await screen.findByText(text('agents.update.upToDate'))).toBeTruthy();
    expect(screen.queryByText(text('agents.update.succeeded'))).toBeNull();
    expect(screen.queryByRole('button', { name: text('agents.update.confirm') })).toBeNull();
  });

  it('reads the status again when the update ends, even though a row does not read it on mount', async () => {
    api.getUpdate.mockResolvedValue({ update: record('done') });
    renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    expect(api.updateStatus).toHaveBeenCalledTimes(1);
    api.updateStatus.mockResolvedValue(updateStatus({ updateAvailable: false }));

    await screen.findByText(text('agents.update.succeeded'));

    await waitFor(() => expect(api.updateStatus).toHaveBeenCalledTimes(2));
  });

  it('keeps an update that is still running when the dialog is closed, so reopening shows its progress', async () => {
    renderActions('active');
    fireEvent.click(screen.getByRole('button', { name: text('agents.update.check') }));
    fireEvent.click(await screen.findByRole('button', { name: text('agents.update.confirm') }));
    await screen.findByText(text('agents.update.stage.transferring'));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: text('agents.update.inProgress') }));

    expect(await screen.findByText(text('agents.update.stage.transferring'))).toBeTruthy();
    expect(api.startUpdate).toHaveBeenCalledTimes(1);
  });
});
