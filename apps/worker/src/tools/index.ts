import { BASE_SKILL, KNOWN_AGENT_TOOL_NAMES, SYSTEM_SKILLS, TOOL_CATALOG, findUnknownSkillTools } from '@herobids/domain';
import { ToolRegistry } from './registry.js';
import { messagingTools } from './messaging.js';
import { finishRunTool } from './finish-run.js';
import { conversationReadTools } from './conversation-read.js';
import { memoryTools } from './memory.js';
import { tradingTools } from './trading.js';
import { botManagementTools } from './bots.js';
import { agentCreationTools } from './agent-creation.js';
import { analyticsTools } from './analytics.js';
import { codeTools } from './code.js';
import { filesystemTools } from './filesystem.js';
import { marketDataTools } from './market-data.js';
import { priceTools } from './price.js';
import { watchTools } from './watch.js';
import { webAccessTools } from './web-access.js';
import { createTaskTools } from './tasks.js';
import { riskLimitsTools } from './risk-limits.js';
import { strategyPresetTools } from './strategy-presets.js';
import { schemaTools } from './schema.js';
import { accountTools } from './account.js';
import { instrumentTools } from './find-instrument.js';
import { resolverTools } from './resolvers.js';
import { emailTools } from './email.js';
import { platformDocsTools } from './platform-docs.js';
import { skillTools } from './skills.js';
import { listProvidersTool, requestConnectionTool } from './connections.js';
import { updateMyPromptTool } from './update-prompt.js';
import { setFocusSkillTool } from './set-focus-skill.js';
import { messagePeerAgentTool } from './peer-messaging.js';
import { readSkillTool } from './read-skill.js';
import { loadSkillTool } from './load-skill.js';
import { createBrowserTools } from './browser.js';
import { httpClientTools } from './http-client.js';
import { shellTools } from './shell.js';
import { agentDocumentTools } from './agent-documents.js';
import { RemindersConfigSchema, type BrowserPoolPort, type ReminderConfig } from '@herobids/domain';

// Operator reminder defaults, derived from the schema so there are no magic
// numbers here. Used when a caller (e.g. a test) builds the registry without
// passing operator config.
const DEFAULT_REMINDER_CONFIG: ReminderConfig = RemindersConfigSchema.parse({});

function assertToolCatalogMatchesRegistry(registry: ToolRegistry): void {
  const registeredTools = registry.list();
  const registeredToolNames = registeredTools.map((tool) => tool.name).sort();
  const knownToolNames = ([...KNOWN_AGENT_TOOL_NAMES] as string[]).sort();

  // Name-level check: KNOWN_AGENT_TOOL_NAMES ↔ registry
  const missingFromRegistry = knownToolNames.filter((toolName) => !registeredToolNames.includes(toolName));
  const missingFromKnownNames = registeredToolNames.filter((toolName) => !knownToolNames.includes(toolName));

  // Name-level check: TOOL_CATALOG ↔ registry
  const catalogToolNames = Object.keys(TOOL_CATALOG).sort();
  const missingFromCatalog = catalogToolNames.filter((toolName) => !registeredToolNames.includes(toolName));
  const missingFromCatalogCoverage = registeredToolNames.filter((toolName) => !(toolName in TOOL_CATALOG));

  // Category consistency: every registered tool must match its catalog entry's category
  const categoryMismatches: string[] = [];
  for (const tool of registeredTools) {
    const catalogEntry = TOOL_CATALOG[tool.name];
    if (catalogEntry && catalogEntry.category !== tool.category) {
      categoryMismatches.push(`${tool.name} (catalog=${catalogEntry.category}, registry=${tool.category})`);
    }
  }

  const errors: string[] = [];
  if (missingFromRegistry.length > 0) {
    errors.push(`missingFromRegistry=[${missingFromRegistry.join(', ')}]`);
  }
  if (missingFromKnownNames.length > 0) {
    errors.push(`missingFromKnownNames=[${missingFromKnownNames.join(', ')}]`);
  }
  if (missingFromCatalog.length > 0) {
    errors.push(`missingFromCatalog=[${missingFromCatalog.join(', ')}]`);
  }
  if (missingFromCatalogCoverage.length > 0) {
    errors.push(`missingFromCatalogCoverage=[${missingFromCatalogCoverage.join(', ')}]`);
  }
  if (categoryMismatches.length > 0) {
    errors.push(`categoryMismatches=[${categoryMismatches.join(', ')}]`);
  }

  if (errors.length > 0) {
    throw new Error(`Agent tool catalog mismatch: ${errors.join('; ')}`);
  }
}

function assertBuiltInSkillToolsAreKnown(): void {
  for (const skill of [BASE_SKILL, ...SYSTEM_SKILLS]) {
    const unknownTools = findUnknownSkillTools(skill.requiredTools);
    if (unknownTools.length > 0) {
      throw new Error(`Built-in skill ${skill.id} references unknown requiredTools: ${unknownTools.join(', ')}`);
    }
  }
}

export interface ToolRegistryDeps {
  browserPool?: BrowserPoolPort;
  reminders?: ReminderConfig;
}

/** Create a registry with all agent tools pre-registered. */
export function createToolRegistry(deps?: ToolRegistryDeps): ToolRegistry {
  assertBuiltInSkillToolsAreKnown();
  const registry = new ToolRegistry();

  const allTools = [
    ...messagingTools,
    finishRunTool,
    ...conversationReadTools,
    ...memoryTools,
    ...tradingTools,
    ...botManagementTools,
    ...agentCreationTools,
    ...analyticsTools,
    ...codeTools,
    ...shellTools,
    ...filesystemTools,
    ...marketDataTools,
    ...priceTools,
    ...watchTools,
    ...webAccessTools,
    ...createBrowserTools(deps?.browserPool),
    ...httpClientTools,
    ...createTaskTools({ reminders: deps?.reminders ?? DEFAULT_REMINDER_CONFIG }),
    ...riskLimitsTools,
    ...strategyPresetTools,
    ...schemaTools,
    ...accountTools,
    ...instrumentTools,
    ...resolverTools,
    ...emailTools,
    ...platformDocsTools,
    ...agentDocumentTools,
    listProvidersTool,
    requestConnectionTool,
    updateMyPromptTool,
    setFocusSkillTool,
    messagePeerAgentTool,
    ...skillTools,
    readSkillTool,
    loadSkillTool,
  ];

  for (const tool of allTools) {
    registry.register(tool);
  }

  assertToolCatalogMatchesRegistry(registry);

  return registry;
}

export { ToolRegistry } from './registry.js';
export type { AgentTool, ToolDefinition, ToolResult, ToolContext, ToolCategory } from '@herobids/domain';
