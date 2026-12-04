// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'react-intl';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages } from '../../app/i18n/locales/en.js';
import type { MeResponse, Skill } from '../../lib/api-client.js';
import { makeSkill } from './focus-skill.fixtures.js';

const createAgent = vi.fn();

vi.mock('../../lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api-client.js')>();
  return {
    ...actual,
    agents: {
      ...actual.agents,
      create: (body: unknown) => createAgent(body),
      start: vi.fn().mockResolvedValue({}),
      riskDefaults: vi.fn().mockResolvedValue({}),
    },
    auth: { ...actual.auth, me: vi.fn() },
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

// A skill found through the picker's search is NOT in the form's `skills` prop; the picker
// reports it through onSkillsKnown. The stand-in picker toggles skills by id.
vi.mock('./SkillPicker.js', async () => {
  const React = await import('react');
  const { makeSkill: makeSearchedSkill } = await import('./focus-skill.fixtures.js');
  const searched = makeSearchedSkill({ id: 'searched-cap', name: 'Searched capability' });
  return {
    SkillPicker: (props: {
      selectedSkillIds: string[];
      onChange: (skillIds: string[]) => void;
      onSkillsKnown?: (skills: Skill[]) => void;
    }) => {
      React.useEffect(() => {
        props.onSkillsKnown?.([searched]);
      }, [props.onSkillsKnown]);
      return (
        <>
          {['cap-a', 'cap-b', 'harness-1', 'searched-cap'].map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => props.onChange(
                props.selectedSkillIds.includes(id)
                  ? props.selectedSkillIds.filter((selected) => selected !== id)
                  : [...props.selectedSkillIds, id],
              )}
            >
              toggle {id}
            </button>
          ))}
        </>
      );
    },
  };
});
vi.mock('../notifications/NotificationsBlock.js', () => ({ NotificationsBlock: () => null }));

import { auth } from '../../lib/api-client.js';
import { CreateAgentFlow } from './CreateAgentFlow.js';

function text(id: string): string {
  const value = messages[id];
  if (value === undefined) throw new Error(`Missing test message: ${id}`);
  return value;
}

const SKILLS: Skill[] = [
  makeSkill({ id: 'cap-a', name: 'Alpha capability' }),
  makeSkill({ id: 'cap-b', name: 'Beta capability' }),
  makeSkill({ id: 'harness-1', name: 'Harness skill', skillClass: 'harness' }),
];

function renderFlow() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <IntlProvider locale="en" messages={messages}>
          <CreateAgentFlow skills={SKILLS} skillsLoading={false} skillsError={null} onClose={vi.fn()} onCreated={vi.fn()} />
        </IntlProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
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

async function createAndGetBody(): Promise<Record<string, unknown>> {
  fireEvent.click(screen.getByRole('button', { name: text('agents.create.review') }));
  fireEvent.click(await screen.findByRole('button', { name: text('agents.createAgent') }));
  await waitFor(() => expect(createAgent).toHaveBeenCalledTimes(1));
  return createAgent.mock.calls[0]![0] as Record<string, unknown>;
}

beforeEach(() => {
  createAgent.mockResolvedValue({ id: 'agent-new' });
  vi.mocked(auth.me).mockResolvedValue({
    id: 'user-1',
    isAdmin: false,
    email: 'a@example.com',
    chatAddresses: [],
    planEntitlements: { limits: { childAgentLimitCeiling: 0 } },
  } as unknown as MeResponse);
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.clearAllMocks();
});

describe('CreateAgentFlow focus skill', () => {
  beforeEach(() => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(text('agents.create.skills.addLabel')) }));
  });

  it('shows no focus selector until a capability skill is selected', () => {
    expect(focusSelect()).toBeNull();
  });

  it('lists only the selected capability skills and never a selected harness skill', () => {
    toggle('cap-b');
    toggle('harness-1');
    toggle('cap-a');
    expect(optionLabels(focusSelect()!)).toEqual(['Beta capability', 'Alpha capability']);
  });

  it('pre-selects the first capability skill the user picked', () => {
    toggle('harness-1');
    toggle('cap-b');
    toggle('cap-a');
    expect(focusSelect()!.value).toBe('cap-b');
  });

  it('moves the focus to the first remaining capability skill when the focus skill is unselected', () => {
    toggle('cap-a');
    toggle('cap-b');
    expect(focusSelect()!.value).toBe('cap-a');
    toggle('cap-a');
    expect(focusSelect()!.value).toBe('cap-b');
    expect(optionLabels(focusSelect()!)).toEqual(['Beta capability']);
  });

  it('removes the selector again when no capability skill remains selected', () => {
    toggle('cap-a');
    toggle('harness-1');
    toggle('cap-a');
    expect(focusSelect()).toBeNull();
  });

  it('names a skill found through search using what the picker reported', () => {
    toggle('searched-cap');
    expect(optionLabels(focusSelect()!)).toEqual(['Searched capability']);
  });

  it('shows the hint that the focus skill instructions are in the prompt and others are read on demand', () => {
    toggle('cap-a');
    const hint = screen.getByText(text('agents.focusSkill.hint'));
    expect(focusSelect()!.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('sends the pre-selected focus skill in the create payload', async () => {
    toggle('cap-a');
    toggle('cap-b');
    const body = await createAndGetBody();
    expect(body).toMatchObject({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-a' });
  });

  it('sends the focus skill the creator chose', async () => {
    toggle('cap-a');
    toggle('cap-b');
    fireEvent.change(focusSelect()!, { target: { value: 'cap-b' } });
    const body = await createAndGetBody();
    expect(body).toMatchObject({ skillIds: ['cap-a', 'cap-b'], focusSkillId: 'cap-b' });
  });

  it('sends the fallback focus skill when the chosen one was unselected before submit', async () => {
    toggle('cap-a');
    toggle('cap-b');
    fireEvent.change(focusSelect()!, { target: { value: 'cap-b' } });
    toggle('cap-b');
    const body = await createAndGetBody();
    expect(body).toMatchObject({ skillIds: ['cap-a'], focusSkillId: 'cap-a' });
  });

  it('sends no focus skill when only a harness skill is selected', async () => {
    toggle('harness-1');
    const body = await createAndGetBody();
    expect(body).toMatchObject({ skillIds: ['harness-1'] });
    expect(body).not.toHaveProperty('focusSkillId');
  });

  it('sends no focus skill when no skill is selected', async () => {
    const body = await createAndGetBody();
    expect(body).not.toHaveProperty('focusSkillId');
  });
});
