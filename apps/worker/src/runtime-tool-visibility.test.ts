import { describe, it, expect } from 'vitest';
import type { RuntimeDescriptor } from '@herobids/domain';
import {
  AGENT_STYLE_RUNTIME_DEFAULTS,
  BASE_SKILL,
  EMAIL_SKILL,
  PROGRAMMING_SKILL,
  WEB_ACCESS_SKILL,
} from '@herobids/domain';
import {
  createRuntimeToolVisibilityController,
  DATABASE_DEPENDENT_TOOLS,
  MARKET_DATA_TOOLS,
} from './runtime-tool-visibility.js';

function makeDescriptor(skills: Array<{ id: string; tools: string[] }>): RuntimeDescriptor {
  return {
    schemaVersion: 'v1',
    agentId: 'test-agent',
    goal: 'test',
    executionMode: 'paper',
    resolvedSkills: skills.map(({ id, tools }) => ({
      id,
      name: id,
      description: '',
      requiredTools: tools,
      isOptional: false,
      prompt: '',
    })),
    grantedConnectionsByFamily: {},
    defaultConnectionByFamily: {},
    readinessByFamily: {},
    toolPolicy: {},
    guardrails: {},
    budgets: {
      maxHistoryMessages: 20,
      maxRecentToolMessages: 6,
      maxToolResultChars: 4_000,
      maxVisibleToolSchemas: 100,
      maxContextBlockChars: 4_000,
    },
  };
}

describe('createRuntimeToolVisibilityController', () => {
  it('exposes all skill tools when no exclusions are set', () => {
    const descriptor = makeDescriptor([{ id: 'trade', tools: ['list_bots', 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    expect(controller.allowedTools()).toContain('list_bots');
    expect(controller.allowedTools()).toContain('send_message');
  });

  it('excludes permanently excluded tools from the start', () => {
    const descriptor = makeDescriptor([{ id: 'trade', tools: ['list_bots', 'send_message'] }]);
    const permanent = new Set(['list_bots']);
    const controller = createRuntimeToolVisibilityController(() => descriptor, permanent);

    expect(descriptor.resolvedSkills[0]!.requiredTools).not.toContain('list_bots');
    expect(descriptor.resolvedSkills[0]!.requiredTools).toContain('send_message');
  });

  it('removes database-dependent tools when database becomes unavailable', () => {
    const dbTools = [...DATABASE_DEPENDENT_TOOLS];
    const descriptor = makeDescriptor([{ id: 'trade', tools: [...dbTools, 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('database', false);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    for (const tool of dbTools) {
      expect(visibleTools).not.toContain(tool);
    }
    expect(visibleTools).toContain('send_message');
  });

  it('restores database-dependent tools when database comes back online', () => {
    const dbTools = [...DATABASE_DEPENDENT_TOOLS];
    const descriptor = makeDescriptor([{ id: 'trade', tools: [...dbTools, 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('database', false);
    controller.setDependencyAvailability('database', true);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    for (const tool of dbTools) {
      expect(visibleTools).toContain(tool);
    }
  });

  it('removes market-data tools when market-data becomes unavailable', () => {
    const mdTools = [...MARKET_DATA_TOOLS];
    const descriptor = makeDescriptor([{ id: 'web-access', tools: [...mdTools, 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('market-data', false);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    for (const tool of mdTools) {
      expect(visibleTools).not.toContain(tool);
    }
    expect(visibleTools).toContain('send_message');
  });

  it('exposes send_email tool for the email skill', () => {
    const descriptor = makeDescriptor([{ id: 'email', tools: ['send_email'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    expect(controller.allowedTools()).toContain('send_email');
  });

  it('tracks degraded dependencies and excluded tools', () => {
    const descriptor = makeDescriptor([
      { id: 'trade', tools: ['list_bots', 'search_tokens', 'send_message'] },
    ]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('database', false);

    expect(controller.getDependencyDegradations()).toContain('database');
    expect(controller.getDegradedExcludedTools()).toContain('list_bots');
    expect(controller.getDependencyDegradations()).not.toContain('market-data');
  });

  it('can degrade and restore an individual tool', () => {
    const descriptor = makeDescriptor([{ id: 'code', tools: ['execute_code', 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setToolAvailability('execute_code', false);
    expect(descriptor.resolvedSkills[0]!.requiredTools).not.toContain('execute_code');
    expect(controller.getDegradedExcludedTools()).toContain('execute_code');

    controller.setToolAvailability('execute_code', true);
    expect(descriptor.resolvedSkills[0]!.requiredTools).toContain('execute_code');
    expect(controller.getDegradedExcludedTools()).not.toContain('execute_code');
  });

  it('preserves tool-level degradations across snapshotToolBaselines on the same descriptor', () => {
    const descriptor = makeDescriptor([{ id: 'code', tools: ['execute_code', 'send_message'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setToolAvailability('execute_code', false);
    controller.snapshotToolBaselines();
    controller.setToolAvailability('execute_code', true);

    expect(descriptor.resolvedSkills[0]!.requiredTools).toContain('execute_code');
  });

  it('clears dependency from degraded set when restored', () => {
    const descriptor = makeDescriptor([{ id: 'trade', tools: ['list_bots'] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('database', false);
    expect(controller.getDependencyDegradations()).toContain('database');

    controller.setDependencyAvailability('database', true);
    expect(controller.getDependencyDegradations()).not.toContain('database');
    expect(controller.getDegradedExcludedTools()).not.toContain('list_bots');
  });

  it('excludes circuit-blocked tools when applyToolVisibility is called with them', () => {
    const descriptor = makeDescriptor([
      { id: 'trade', tools: ['list_bots', 'send_message', 'get_bot_status'] },
    ]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    const circuitBlocked = new Set(['get_bot_status']);
    controller.applyToolVisibility(circuitBlocked);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    expect(visibleTools).not.toContain('get_bot_status');
    expect(visibleTools).toContain('list_bots');
    expect(visibleTools).toContain('send_message');
  });

  it('snapshotToolBaselines preserves original tool list for reapplication', () => {
    const descriptor = makeDescriptor([
      { id: 'trade', tools: ['list_bots', 'send_message'] },
    ]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    // Degrade once to alter skill.requiredTools
    controller.setDependencyAvailability('database', false);
    expect(descriptor.resolvedSkills[0]!.requiredTools).not.toContain('list_bots');

    // Restore — snapshot should bring back the full list
    controller.setDependencyAvailability('database', true);
    expect(descriptor.resolvedSkills[0]!.requiredTools).toContain('list_bots');
  });

  it('combined permanent + degraded exclusions both apply simultaneously', () => {
    const descriptor = makeDescriptor([
      {
        id: 'trade',
        tools: ['list_bots', 'search_tokens', 'send_message'],
      },
    ]);
    const permanent = new Set(['search_tokens']);
    const controller = createRuntimeToolVisibilityController(() => descriptor, permanent);

    controller.setDependencyAvailability('database', false);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    expect(visibleTools).not.toContain('list_bots');     // degraded
    expect(visibleTools).not.toContain('search_tokens'); // permanent
    expect(visibleTools).toContain('send_message');      // untouched
  });

  // Regression: after agent.runtime.config_update replaces state.runtimeDescriptor,
  // the controller must continue applying degradations and exclusions to the new
  // descriptor rather than silently reverting to the stale one.
  it('continues applying degradations to the replacement descriptor after snapshotToolBaselines is called', () => {
    const descriptorV1 = makeDescriptor([{ id: 'trade', tools: ['list_bots', 'send_message'] }]);
    let currentDescriptor = descriptorV1;
    const controller = createRuntimeToolVisibilityController(() => currentDescriptor, new Set());

    // Degrade the database dependency on v1.
    controller.setDependencyAvailability('database', false);
    expect(descriptorV1.resolvedSkills[0]!.requiredTools).not.toContain('list_bots');

    // Simulate a config_update: swap in a new descriptor with the same tools and re-snapshot.
    const descriptorV2 = makeDescriptor([{ id: 'trade', tools: ['list_bots', 'send_message'] }]);
    currentDescriptor = descriptorV2;
    controller.snapshotToolBaselines();
    controller.applyToolVisibility();

    // The existing degradation must carry over — list_bots should still be hidden on v2.
    expect(descriptorV2.resolvedSkills[0]!.requiredTools).not.toContain('list_bots');
    expect(descriptorV2.resolvedSkills[0]!.requiredTools).toContain('send_message');

    // v1 must not be mutated by subsequent operations.
    controller.setDependencyAvailability('database', true);
    expect(descriptorV2.resolvedSkills[0]!.requiredTools).toContain('list_bots');
    // v1 should not have been re-touched.
    expect(descriptorV1.resolvedSkills[0]!.requiredTools).not.toContain('list_bots');
  });

  // Regression (startup backend discovery): main() reassigns resolvedSkills on the
  // SAME descriptor after MCP tools/list. The external skill's DB baseline has no
  // tools, so a stale baseline wiped the discovered tools on the first tick.
  it('keeps backend-discovered tools across ticks when resolvedSkills is replaced on the same descriptor', () => {
    const descriptor = makeDescriptor([{ id: 'ext_trading', tools: [] }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    descriptor.resolvedSkills = makeDescriptor([
      { id: 'ext_trading', tools: ['get_account_summary', 'get_risk_limits', 'submit_decision'] },
    ]).resolvedSkills;
    controller.snapshotToolBaselines();
    controller.applyToolVisibility(); // what every tick does first

    expect(controller.allowedTools()).toContain('get_account_summary');
    expect(controller.allowedTools()).toContain('get_risk_limits');
    expect(controller.allowedTools()).toContain('submit_decision');
  });

  it('restores a tool hidden before a re-snapshot when its skill object is reused (startup discovery)', () => {
    const descriptor = makeDescriptor([
      { id: 'child-agent-management', tools: ['create_child_agent', 'list_child_agents'] },
    ]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setToolAvailability('create_child_agent', false);
    // Startup discovery reassigns resolvedSkills but reuses the system skill object.
    descriptor.resolvedSkills = [...descriptor.resolvedSkills];
    controller.snapshotToolBaselines();
    expect(controller.allowedTools()).not.toContain('create_child_agent');

    controller.setToolAvailability('create_child_agent', true);

    expect(controller.allowedTools()).toContain('create_child_agent');
    expect(controller.allowedTools()).toContain('list_child_agents');
  });

  it('hides allowance-gated tools without reporting them as degraded', () => {
    const descriptor = makeDescriptor([
      { id: 'child-agent-management', tools: ['create_child_agent', 'list_child_agents'] },
    ]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setAllowanceAvailability('create_child_agent', false);

    expect(controller.allowedTools()).not.toContain('create_child_agent');
    expect(controller.getAllowanceExcludedTools()).toContain('create_child_agent');
    expect(controller.getDegradedExcludedTools()).not.toContain('create_child_agent');

    controller.setAllowanceAvailability('create_child_agent', true);

    expect(controller.allowedTools()).toContain('create_child_agent');
  });

  it('hides watch_token and check_watches but keeps list_watches and remove_watch when market-data is unavailable', () => {
    const watchTools = ['watch_token', 'list_watches', 'remove_watch', 'check_watches', 'send_message'];
    const descriptor = makeDescriptor([{ id: 'monitoring', tools: watchTools }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());

    controller.setDependencyAvailability('market-data', false);

    const visibleTools = descriptor.resolvedSkills[0]!.requiredTools;
    expect(visibleTools).not.toContain('watch_token');
    expect(visibleTools).not.toContain('check_watches');
    // list_watches and remove_watch only need Redis — still available during market-data outage
    expect(visibleTools).toContain('list_watches');
    expect(visibleTools).toContain('remove_watch');
    expect(visibleTools).toContain('send_message');
  });
});

// WP7 (D8): BASE_SKILL grew from 12 to 19 required tools (task + reminder tools
// folded in). Confirm the careful style's tool-schema budget still fits a
// representative non-trading agent's full tool set so no tools are silently
// dropped by getVisibleToolNames.
describe('tool-visibility budget for base + web-access + email + programming (WP7 D8)', () => {
  const careful = AGENT_STYLE_RUNTIME_DEFAULTS.careful;
  const resolvedSkills = [BASE_SKILL, WEB_ACCESS_SKILL, EMAIL_SKILL, PROGRAMMING_SKILL];

  it('base is first in resolvedSkills order', () => {
    expect(resolvedSkills[0]!.id).toBe('base');
  });

  it("the unique tool set fits within careful's maxVisibleToolSchemas", () => {
    const uniqueTools = new Set(resolvedSkills.flatMap((skill) => skill.requiredTools));
    // base(29: 23 + message_peer_agent + read_agent_document + list_agent_documents + get_thread + get_message + set_focus_skill; the child tools moved to child-agent-management) + web-access(+4 unique) + email(+1) + programming(+2) = 36.
    expect(uniqueTools.size).toBe(36);
    expect(uniqueTools.size).toBeLessThanOrEqual(careful.maxVisibleToolSchemas);
  });

  it('a careful agent sees every tool of base + web-access + email + programming', () => {
    const descriptor: RuntimeDescriptor = {
      ...makeDescriptor(resolvedSkills.map((skill) => ({ id: skill.id, tools: skill.requiredTools }))),
      budgets: {
        maxHistoryMessages: careful.maxHistoryMessages,
        maxRecentToolMessages: careful.maxRecentToolMessages,
        maxToolResultChars: careful.maxToolResultChars,
        maxVisibleToolSchemas: careful.maxVisibleToolSchemas,
        maxContextBlockChars: careful.maxContextBlockChars,
      },
    };
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());
    const visible = controller.allowedTools();

    for (const skill of resolvedSkills) {
      for (const tool of skill.requiredTools) {
        expect(visible).toContain(tool);
      }
    }
  });

  it('get_thread and get_message stay visible under the lowest preset cap with the largest skill set', () => {
    const lowestCap = Math.min(...Object.values(AGENT_STYLE_RUNTIME_DEFAULTS).map((style) => style.maxVisibleToolSchemas));
    const descriptor: RuntimeDescriptor = {
      ...makeDescriptor(resolvedSkills.map((skill) => ({ id: skill.id, tools: skill.requiredTools }))),
      budgets: { ...makeDescriptor([]).budgets, maxVisibleToolSchemas: lowestCap },
    };
    const visible = createRuntimeToolVisibilityController(() => descriptor, new Set()).allowedTools();

    expect(visible).toContain('get_thread');
    expect(visible).toContain('get_message');
  });

  it('get_thread and get_message are hidden when the database is down', () => {
    expect(DATABASE_DEPENDENT_TOOLS.has('get_thread')).toBe(true);
    expect(DATABASE_DEPENDENT_TOOLS.has('get_message')).toBe(true);
    const descriptor = makeDescriptor([{ id: 'base', tools: BASE_SKILL.requiredTools }]);
    const controller = createRuntimeToolVisibilityController(() => descriptor, new Set());
    controller.setDependencyAvailability('database', false);

    expect(controller.allowedTools()).not.toContain('get_thread');
    expect(controller.allowedTools()).not.toContain('get_message');
  });
});
