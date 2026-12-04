// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { Agent } from '../../lib/api-client.js';

const updateAgent = vi.fn();

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  const { makeSkill: makeListedSkill } = await import('./focus-skill.fixtures.js');
  return {
    ...actual,
    agents: {
      ...actual.agents,
      update: (_id: string, body: unknown) => updateAgent(body),
      riskDefaults: vi.fn().mockResolvedValue({}),
      capabilityReadiness: vi.fn().mockResolvedValue(null),
      tradingConnections: vi.fn().mockResolvedValue({ connections: [] }),
      getConnections: vi.fn().mockResolvedValue({ connections: [] }),
      listDocuments: vi.fn().mockResolvedValue({ documents: [] }),
    },
    skills: {
      ...actual.skills,
      list: vi.fn().mockResolvedValue({
        skills: [
          makeListedSkill({ id: 'cap-a', name: 'Alpha capability' }),
          makeListedSkill({ id: 'cap-b', name: 'Beta capability' }),
          makeListedSkill({ id: 'cap-c', name: 'Gamma capability' }),
          makeListedSkill({ id: 'harness-1', name: 'Harness skill', skillClass: 'harness' }),
        ],
      }),
    },
    auth: { ...actual.auth, me: vi.fn().mockResolvedValue({ id: 'user-1', isAdmin: false, email: 'a@example.com', chatAddresses: [] }) },
    ai: {
      ...actual.ai,
      settings: vi.fn().mockResolvedValue({ aiModelConfig: null }),
      availableModels: vi.fn().mockResolvedValue({ providers: [] }),
    },
    capabilities: { ...actual.capabilities, tradingConnections: vi.fn().mockResolvedValue({ connections: [] }) },
    connections: { ...actual.connections, list: vi.fn().mockResolvedValue({ connections: [] }) },
    providerCatalog: { ...actual.providerCatalog, get: vi.fn().mockResolvedValue({ providers: [] }) },
  };
});

// Stand-in picker: toggles skills by id. It is disabled until the skills query resolved.
vi.mock('./SkillPicker.js', () => ({
  SkillPicker: ({ selectedSkillIds, onChange, initialSkills }: { selectedSkillIds: string[]; onChange: (ids: string[]) => void; initialSkills?: unknown[] }) => (
    <>
      {['cap-a', 'cap-b', 'cap-c', 'harness-1'].map((id) => (
        <button
          key={id}
          type="button"
          disabled={(initialSkills ?? []).length === 0}
          onClick={() => onChange(selectedSkillIds.includes(id) ? selectedSkillIds.filter((selected) => selected !== id) : [...selectedSkillIds, id])}
        >
          toggle {id}
        </button>
      ))}
    </>
  ),
}));
vi.mock('../notifications/NotificationsBlock.js', () => ({ NotificationsBlock: () => null }));

import { EditAgentModal } from './EditAgentModal.js';

function text(id: string): string {
  const value = messages[id];
  if (value === undefined) throw new Error(`Missing test message: ${id}`);
  return value;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-123',
    userId: 'user-1',
    name: 'Research agent',
    prompt: 'Summarise the news every day.',
    skillIds: [],
    focusSkillId: null,
    focusSource: null,
    status: 'stopped',
    pauseState: null,
    toolPolicy: null,
    modelPolicy: null,
    provider: null,
    lightModel: null,
    heavyModel: null,
    costPreset: 'standard',
    dailySpendBudgetUsd: null,
    dailyLlmTokenBudget: null,
    chatAddresses: [],
    executionMode: 'paper',
    maxBots: null,
    tickIntervalMs: null,
    technical: null,
    strategyPreset: null,
    strategyPresetName: null,
    style: 'balanced',
    runtimePolicyOverrides: null,
    resolvedRuntimePolicy: null,
    openPositionEscalationToJudgePolicy: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as unknown as Agent;
}

async function renderModal(agent: Agent) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <EditAgentModal agentId="agent-123" onClose={vi.fn()} initialData={agent} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  // The skills query has resolved once the stand-in picker is enabled.
  const probe = screen.getByRole('button', { name: 'toggle cap-a' }) as HTMLButtonElement;
  await waitFor(() => expect(probe.disabled).toBe(false));
}

function toggle(id: string) {
  fireEvent.click(screen.getByRole('button', { name: `toggle ${id}` }));
}

function focusSelect(): HTMLSelectElement | null {
  return screen.queryByLabelText(text('agents.focusSkill.label')) as HTMLSelectElement | null;
}

function optionLabels(select: HTMLSelectElement): string[] {
  return within(select).getAllByRole('option').map((option) => option.textContent ?? '');
}

async function save(): Promise<Record<string, unknown>> {
  fireEvent.submit(document.getElementById('edit-agent-form')!);
  await waitFor(() => expect(updateAgent).toHaveBeenCalledTimes(1));
  return updateAgent.mock.calls[0]![0] as Record<string, unknown>;
}

beforeEach(() => {
  updateAgent.mockResolvedValue({ id: 'agent-123' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EditAgentModal focus skill', () => {
  it('initialises the selector from the agent focus skill and names it from the loaded skills', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-b', focusSource: 'creator' }));
    expect(focusSelect()!.value).toBe('cap-b');
    expect(optionLabels(focusSelect()!)).toEqual(['Alpha capability', 'Beta capability']);
  });

  it('does not offer a harness skill that is assigned to the agent', async () => {
    await renderModal(makeAgent({ skillIds: ['harness-1', 'cap-a'], focusSkillId: 'cap-a', focusSource: 'default' }));
    expect(optionLabels(focusSelect()!)).toEqual(['Alpha capability']);
  });

  it('shows no selector when the agent has no capability skill', async () => {
    await renderModal(makeAgent({ skillIds: ['harness-1'] }));
    expect(focusSelect()).toBeNull();
  });

  it('omits focusSkillId when unrelated edits are saved, so an agent-chosen focus stays agent-chosen', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-b', focusSource: 'agent' }));
    fireEvent.change(screen.getByDisplayValue('Research agent'), { target: { value: 'Renamed agent' } });
    const body = await save();
    expect(body.name).toBe('Renamed agent');
    expect(body).not.toHaveProperty('focusSkillId');
  });

  it('omits focusSkillId for a platform-default focus when only another skill is added', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a'], focusSkillId: 'cap-a', focusSource: 'default' }));
    toggle('cap-b');
    const body = await save();
    expect(body.skillIds).toEqual(['cap-a', 'cap-b']);
    expect(body).not.toHaveProperty('focusSkillId');
  });

  it('omits focusSkillId for an agent with no focus when its first capability skill is added', async () => {
    await renderModal(makeAgent({ skillIds: [], focusSkillId: null, focusSource: null }));
    toggle('cap-a');
    expect(focusSelect()!.value).toBe('cap-a');
    const body = await save();
    expect(body).not.toHaveProperty('focusSkillId');
  });

  it('sends focusSkillId once the creator changed the selector', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-a', focusSource: 'default' }));
    fireEvent.change(focusSelect()!, { target: { value: 'cap-b' } });
    const body = await save();
    expect(body.focusSkillId).toBe('cap-b');
  });

  it('omits focusSkillId when the creator changed the selector and then back to its initial value', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-a', focusSource: 'creator' }));
    fireEvent.change(focusSelect()!, { target: { value: 'cap-b' } });
    fireEvent.change(focusSelect()!, { target: { value: 'cap-a' } });
    const body = await save();
    expect(body).not.toHaveProperty('focusSkillId');
  });

  it('sends the first remaining capability skill, not the stale id, when the focus skill is unselected', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'cap-b', 'cap-c'], focusSkillId: 'cap-a', focusSource: 'creator' }));
    toggle('cap-a');
    expect(focusSelect()!.value).toBe('cap-b');
    const body = await save();
    expect(body.skillIds).toEqual(['cap-b', 'cap-c']);
    expect(body.focusSkillId).toBe('cap-b');
  });

  it('sends no focusSkillId when the focus skill is unselected and no capability skill remains', async () => {
    await renderModal(makeAgent({ skillIds: ['cap-a', 'harness-1'], focusSkillId: 'cap-a', focusSource: 'creator' }));
    toggle('cap-a');
    expect(focusSelect()).toBeNull();
    const body = await save();
    expect(body).not.toHaveProperty('focusSkillId');
  });
});
