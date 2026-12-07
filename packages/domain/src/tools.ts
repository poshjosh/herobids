// Platform-facing tool surface. The trading-clean tool contract (ToolResult,
// record types, ToolCategory, ToolDefinition, category helpers, the generic
// AgentTool, and the trading TradingToolContext) lives in
// ./trading/tool-contract.ts. This module defines the platform superset
// `ToolContext` (trading context + agent/platform fields) and the mixed
// platform-facing tool-name registry.

import type { TradingToolContext, ToolCategory, AgentTool as TradingContractAgentTool } from './trading/tool-contract.js';
import type { ThreadReader } from './conversations/thread-reader.js';
import type { SkillClass } from './skills.js';
import type { ResolvedFocus } from './skill-focus.js';

/** A skill the agent holds, as the skill tools see it (plan 003). */
export interface AssignedSkillView {
  id: string;
  /** The system or user skill's slug, such as `system/programming`. */
  slug?: string;
  /** An external skill's skills.sh ref, such as `owner/repo/skill`. */
  sourceRef?: string;
  name: string;
  description: string;
  skillClass: SkillClass;
  /** The definition's instructions. An external skill's body is read from its installed `SKILL.md` instead. */
  instructions: string;
}

/**
 * Full platform tool execution context. Extends the trading-clean
 * {@link TradingToolContext} with the agent/platform-only fields (reasoning
 * phase, permission level, capability engine, skills, unified-agent config,
 * external skill provider, usage billing). Structurally identical to the
 * pre-split `ToolContext`.
 */
export interface ToolContext extends TradingToolContext {
  hasTradingCapability?: boolean;
  generatedWalletProviders?: string[];
  /** Which decision phase is executing this tool call */
  phase: 'scout' | 'judge';
  /** Agent permission level — controls tool visibility and sandbox behavior. */
  permissionLevel: import('./config/schema.js').PermissionLevel;
  /** Capability policy enforcement */
  capabilityEngine?: {
    checkAccess: (capability: string, agentId: string, sessionId: string) => {
      reason: 'kill_switch_active' | 'unknown_capability' | 'capability_disabled'
        | 'capability_never_allowed' | 'rate_limit_exceeded' | 'max_concurrent_exceeded';
      retryAfterMs?: number;
      limit?: number;
      used?: number;
      message: string;
    } | undefined;
    recordStart: (capability: string, sessionId: string) => void;
    recordEnd: (capability: string, sessionId: string, telemetry: { capability: string; agentId: string; sessionId: string; timestamp: string; durationMs: number; inputSummary: string; outputSummary: string; success: boolean; errorCode?: string }) => void;
    getGrant: (capability: string) => { limits?: { maxInvocations?: number; maxPerMinute?: number; maxConcurrent?: number; timeoutMs?: number; maxResponseBytes?: number; maxTotalDownloadBytes?: number } } | undefined;
  };
  /** Agent config operations for reading and updating the agent's unified config at runtime. */
  agentConfigOps?: {
    getCurrentConfig(): Promise<import('./config/schema.js').UnifiedAgentConfig | null>;
    persistConfig(newConfig: import('./config/schema.js').UnifiedAgentConfig | null, executionMode?: string): Promise<void>;
    appendJournal(type: string, payload: Record<string, unknown>): Promise<void>;
    notifyActorConfigUpdate(newConfig: import('./config/schema.js').UnifiedAgentConfig | null): Promise<void>;
    getLlmTickCount(): number;
  };
  /** Read-only view of the agent's own user thread for get_thread and get_message (absent when no conversation store is configured). */
  threadReader?: ThreadReader;
  /** External skill provider for search/browse (optional — absent when external skills are disabled) */
  externalSkillProvider?: import('./ports/external-skill-provider.js').ExternalSkillProvider;
  /** External skill installer used by add_skills (optional — absent means the `npx skills` CLI). */
  externalSkillInstaller?: import('./ports/external-skill-installer.js').ExternalSkillInstaller;
  /** Skill catalog operations for list_skills and search_skills. */
  skillOps?: {
    listAssigned(): Promise<Array<{ id: string; slug: string; name: string; description: string; dependsOn: string[] }>>;
    listAvailable(): Promise<Array<{ id: string; slug: string; name: string; description: string; dependsOn: string[] }>>;
    search(query: string, limit?: number): Promise<Array<{
      id: string;
      slug: string;
      name: string;
      description: string;
      isAssigned: boolean;
      dependsOn: string[];
    }>>;
  };
  /**
   * Called by add_skills/remove_skills after the broker confirms the DB write.
   * Re-resolves the runtime descriptor from DB and applies it to the live
   * runtime state, refreshing tool visibility and the system prompt.
   * Returns the updated list of assigned skill IDs (excluding base).
   */
  onSkillsChanged?: () => Promise<string[]>;
  /** Usage billing service for recording metered events (browser sessions, etc.). */
  usageBilling?: {
    recordBrowserSession(input: { durationMs: number; browserSessionId: string }): void;
  };
  /**
   * Per-session external-skill state for `read_skill` (Phase 4 T7). The worker
   * wires this to the live runtime state so a skill loaded via `read_skill` stays
   * in the prompt for the rest of the session. Absent in contexts with no
   * external-skill support (tests, onboarding chat).
   */
  /**
   * Platform API client for create_child_agent and the creator tools. Absent when the container
   * has no per-runtime API key or API base URL, in which case those tools are never visible.
   */
  agentPlatform?: import('./ports/agent-platform.js').AgentPlatformPort;
  /**
   * The agent's skills and focus skill for `read_skill`, `load_skill` and `set_focus_skill` (plan 003). Absent in
   * contexts with no skills (tests, onboarding chat). The runtime wires it to the live runtime state.
   */
  skillSession?: {
    /** Every skill the agent holds, `base` and harness skills included, in prompt order. */
    assignedSkills(): AssignedSkillView[];
    /** The focus the next run will use, or null. */
    focus(): ResolvedFocus | null;
    /** Replace the focus the runtime holds, after the broker changed or confirmed it. The prompt is not rebuilt mid-run. */
    applyFocus(focus: ResolvedFocus): void;
    /** Whether this skill's instructions were already returned in the current run. */
    hasRead(skillId: string): boolean;
    markRead(skillId: string): void;
  };
  externalSkillSession?: {
    /** Canonical refs of the agent's assigned external skills. */
    assignedRefs(): string[];
    /** Install availability recorded at agent start for a ref, if known. */
    availabilityFor(sourceRef: string): { available: boolean; name: string; description: string; unavailableReason?: string } | undefined;
    /** Backend tools visible for a ref after the latest discovery, if known. */
    toolReportFor?(sourceRef: string): { outcome: string; toolNames: string[]; droppedTools: Array<{ name: string; reason: string }> } | undefined;
    /** Connection readiness by family in the live runtime descriptor (for the "no linked mailbox yet" note). */
    familyReadiness?(): Record<string, { state: string; effectiveReady: boolean } | undefined>;
    /** Replace the requirement lines the prompt shows under an external skill (skill requirements plan 001). */
    setRequirementLines?(sourceRef: string, lines: string[]): void;
  };
}

/**
 * Platform-facing tool contract. Re-declares the trading-owned generic
 * {@link TradingContractAgentTool} with the default context bound to the full
 * platform {@link ToolContext}, so platform tool files that annotate `: AgentTool`
 * (importing this name from the domain barrel) keep the full platform context on
 * their `execute` ctx. This is the single `AgentTool` exported from the barrel;
 * trading tools bind the context explicitly via `AgentTool<TradingToolContext>`
 * (or the `TradingAgentTool` alias). Structurally identical to the trading
 * contract's generic — no field or behaviour change.
 */
export interface AgentTool<Ctx extends TradingToolContext = ToolContext>
  extends TradingContractAgentTool<Ctx> {}

export const FINISH_RUN_STATUSES = ['complete', 'waiting', 'blocked'] as const;
export type FinishRunStatus = typeof FINISH_RUN_STATUSES[number];
/** Maximum length of the stored finish_run reason. */
export const FINISH_RUN_REASON_MAX_LENGTH = 300;
/** Status used when finish_run is called without one. */
export const FINISH_RUN_DEFAULT_STATUS: FinishRunStatus = 'complete';
/** Reason used when finish_run is called without one (or with a blank one). */
export const FINISH_RUN_DEFAULT_REASON = 'Done';

export const KNOWN_AGENT_TOOL_NAMES = [
  'add_skills',
  'adjust_bot_config',
  'adjust_risk_limits',
  'append_file',
  'assess_strategy_preset',
  'cancel_reminder',
  'browse_interactive',
  'browse_url',
  'change_strategy_preset',
  'check_regime',
  'check_watches',
  'complete_task',
  'create_bot',
  'create_child_agent',
  'create_task',
  'delete_file',
  'delete_memory',
  'discover_tokens',
  'download_agent_document',
  'edit_file',
  'execute_code',
  'execute_shell',
  'find_instrument',
  'finish_run',
  'get_account_summary',
  'delete_child_agent',
  'get_child_agent_status',
  'get_analytics',
  'get_bot_status',
  'get_funding_info',
  'get_funding_rates',
  'get_market_overview',
  'get_memory',
  'get_message',
  'get_thread',
  'get_price',
  'get_risk_limits',
  'get_schema',
  'list_app_docs',
  'list_bots',
  'list_child_agents',
  'list_owner_connections',
  'list_agent_documents',
  'list_files',
  'list_memory_keys',
  'list_positions',
  'list_providers',
  'list_reminders',
  'list_skills',
  'list_strategy_presets',
  'list_tasks',
  'list_watches',
  'message_child_agent',
  'message_peer_agent',
  'load_skill',
  'make_http_request',
  'publish_artifact',
  'read_agent_document',
  'read_app_docs',
  'read_document',
  'read_file',
  'read_file_lines',
  'pause_child_agent',
  'read_skill',
  'remove_skills',
  'remove_watch',
  'request_connection',
  'update_my_prompt',
  'set_focus_skill',
  'resolve_bot',
  'resolve_task',
  'resolve_watch',
  'schedule_reminder',
  'search_app_docs',
  'search_files',
  'search_skills',
  'search_tokens',
  'search_web',
  'send_email',
  'send_message',
  'set_memory',
  'start_bot',
  'stat_file',
  'stop_bot',
  'stop_child_agent',
  'submit_decision',
  'watch_token',
  'write_file',
] as const;

export type AgentToolName = typeof KNOWN_AGENT_TOOL_NAMES[number];

export function isKnownAgentToolName(toolName: string): toolName is AgentToolName {
  return (KNOWN_AGENT_TOOL_NAMES as readonly string[]).includes(toolName);
}

export function findUnknownSkillTools(requiredTools: string[]): string[] {
  return [...new Set(requiredTools.filter((toolName) => !isKnownAgentToolName(toolName)))].sort();
}

/** Catalog entry: category + description for each known agent tool. */
export interface ToolCatalogEntry {
  category: ToolCategory;
  description: string;
}

/**
 * Static catalog of all agent tools with category and description.
 * Used by the API discovery endpoint and worker drift checks.
 * Must stay in sync with the worker tool registry — enforced at startup
 * by assertToolCatalogMatchesRegistry().
 */
export const TOOL_CATALOG: Record<string, ToolCatalogEntry> = {
  // execute-trade
  submit_decision:     { category: 'execute-trade',       description: 'Submit a trade decision for a specific instrument. In direct mode, accepted decisions execute immediately. In approval_required mode, the decision is recorded and sent to the user for approval — no trade executes until the user responds with /yes <code> or /no <code>.' },
  create_bot:          { category: 'execute-trade',       description: 'Create and start a new trading bot with its own strategy and risk parameters.' },

  // read-database
  get_child_agent_status: { category: 'read-database', description: 'Read the status, runtime state and child allowance of one of your direct child agents. Only works for children you created.' },
  list_owner_connections: { category: 'read-database', description: 'List the user\'s active connections (id, provider, status, label) you may grant to a child. Only when the user allowed you to grant any of their connections.' },
  list_child_agents:   { category: 'read-database',       description: 'List your direct child agents with their ID, name, status and number of children. Returns an empty list when you have none.' },
  get_analytics:       { category: 'read-database',       description: 'Get trading analytics: total trades, win rate, P&L, fees, per-bot/agent-direct breakdown.' },
  list_positions:      { category: 'read-database',       description: 'List open positions owned by this agent (bot-created + direct).' },
  list_bots:           { category: 'read-database',       description: 'List bots created by this agent, optionally filtered by creation date.' },
  get_bot_status:      { category: 'read-database',       description: 'Get detailed status for a specific bot: config, runtime state, timestamps.' },
  get_account_summary: { category: 'read-database',       description: "Agent's trading account summary: capital, equity, open positions, P&L, risk limits." },
  get_funding_info:    { category: 'read-database',       description: "Trading wallet funding address, network, and latest observed balance (fundingStatus: funded | unfunded | unknown)." },
  get_risk_limits:     { category: 'read-database',       description: 'Get effective risk limits: which are mutable vs locked, plus runtime state.' },
  find_instrument:     { category: 'read-database',       description: 'Find a tradable instrument by symbol/name. Returns instrumentId (venue-submittable), id (DB internal), symbol, base, quote, type, venue.' },
  resolve_bot:         { category: 'read-database',       description: 'Resolve a bot name/symbol to its bot ID for stop/start/config operations.' },
  list_skills:         { category: 'read-database',       description: 'List skills assigned to this agent and skills available to add.' },
  get_thread:          { category: 'read-database',       description: 'Read earlier messages of your conversation with your user, oldest first. Pass before (a message id) to read older ones. Returns history: do not re-run an old request unless it is still pending.' },
  get_message:         { category: 'read-database',       description: 'Read one message of your conversation with your user by its id (8 characters or full). Returns the full text of a message that was cut short.' },
  list_providers:      { category: 'read-database',       description: 'List connection providers and show which are owned or granted to this agent.' },
  search_skills:       { category: 'read-database',       description: 'Search for skills by keyword across the system skills/platform catalog and the external skill registry.' },
  read_agent_document: { category: 'read-database',       description: 'Read the text of a document the user sent in chat, by the document id from the "User sent document" message. Returns up to 100,000 characters per call; continue with the returned nextOffset.' },
  // write-database
  create_child_agent: { category: 'write-database',     description: 'Create a child agent with its own name, prompt, and skills or connections you grant from your own. The child starts when created unless you pass start: false. Only available while you have child allowance.' },
  delete_child_agent: { category: 'write-database',     description: 'Permanently delete one of your direct child agents. The child must have no children of its own. A running child is stopped first unless you pass stopFirst: false. Only works for children you created.' },
  pause_child_agent:   { category: 'write-database',     description: 'Pause one of your direct child agents. Only works for children you created.' },
  stop_child_agent:    { category: 'write-database',     description: 'Stop one of your direct child agents. Only works for children you created.' },
  stop_bot:            { category: 'write-database',      description: 'Stop a running bot. Positions remain open unless manually closed.' },
  start_bot:           { category: 'write-database',      description: 'Start a stopped bot. Resumes trading per its configuration.' },
  adjust_bot_config:   { category: 'write-database',      description: 'Update configuration for a specific bot. Changes merged and take effect next tick.' },
  adjust_risk_limits:  { category: 'write-database',      description: 'Adjust mutable risk limits. Only operator-default-derived limits can be changed.' },
  change_strategy_preset: { category: 'write-database',    description: 'Switch your active strategy preset using a fresh assessment artifact and a reason shown on the review screen.' },
  add_skills:          { category: 'write-database',      description: 'Add skills to this agent from the skill catalog. Skills become available immediately.' },
  remove_skills:       { category: 'write-database',      description: 'Remove skills from this agent. Tools from removed skills become unavailable immediately.' },
  request_connection:  { category: 'write-database',      description: 'Request a connection to a provider. Returns a short-lived link to send to the user.' },
  update_my_prompt:    { category: 'write-database',      description: "Replace this agent's standing goal (prompt), only when the user asks, in their own words. Takes effect on the next run. With focusSkill it also sets the focus skill." },
  set_focus_skill:     { category: 'write-database',      description: "Switch which assigned skill is your focus skill, the one whose full instructions are in your prompt, and get its instructions. If your creator chose the focus, the switch lasts for this run only; otherwise it lasts. It changes no tools." },

  // read-market-data
  search_tokens:       { category: 'read-market-data',    description: 'Search for tokens by name/symbol on DEX aggregators. Returns liquidity, price, safety metadata, network.' },
  discover_tokens:     { category: 'read-market-data',    description: 'Discover trending/popular tokens from aggregated market data sources.' },
  check_regime:        { category: 'read-market-data',    description: 'Evaluate market regime using EMA alignment, ADX, VWAP, and structure filters.' },
  get_funding_rates:   { category: 'read-market-data',    description: 'Get current funding rates for perpetual contracts.' },
  get_market_overview: { category: 'read-market-data',    description: 'Aggregated market overview: top movers, volume leaders, market breadth metrics.' },
  get_price:           { category: 'read-market-data',    description: 'Look up current price of a token. Hyperliquid perps use mark price; DEX tokens use oracle price.' },
  assess_strategy_preset: { category: 'read-market-data', description: 'Get computed, data-only evidence and per-preset scorecards and flags for one or more symbols, to decide whether to switch preset. Free.' },

  // read-web
  search_web:          { category: 'read-web',            description: 'Search the internet using Tavily. Returns top results with titles, URLs, text extracts.' },
  browse_url:          { category: 'read-web',            description: 'Fetch and read contents of a web page. HTTPS only; private IPs/loopback blocked.' },
  browse_interactive:  { category: 'read-web',            description: 'Interactive browser automation: open pages, click elements, fill forms, take screenshots, read accessibility trees. Requires a browser pool session.' },
  make_http_request:   { category: 'read-web',            description: 'Make structured HTTP requests (GET/POST/PUT/PATCH/DELETE/HEAD) to external APIs. Returns status, headers, and truncated body.' },
  read_document:       { category: 'read-web',            description: 'Fetch and extract text from a document URL (currently PDF). HTTPS only; SSRF protected.' },

  // read-config
  list_strategy_presets: { category: 'read-config',       description: 'List the strategy presets you can choose from (key, name, description, strategy type, signal bias, behavior version).' },
  get_schema:          { category: 'read-config',         description: "Fetch JSON Schema for named config parameters or tool sub-schemas. Call with name='all' to list all." },
  search_app_docs:     { category: 'read-config',         description: 'Search platform docs, schemas, and mappings. Returns ranked results with excerpts.' },
  list_app_docs:       { category: 'read-config',         description: 'List all available documentation pages, schemas, and reference materials.' },
  read_app_docs:       { category: 'read-config',         description: 'Read a specific documentation page or schema by its path ID.' },

  // read-memory
  get_memory:          { category: 'read-memory',         description: 'Retrieve a stored memory value by key. Returns found/not-found.' },
  list_memory_keys:    { category: 'read-memory',         description: 'List all keys stored in agent memory.' },
  list_tasks:          { category: 'read-memory',         description: 'List tasks; filter by status (pending/completed/all).' },
  list_reminders:      { category: 'read-memory',         description: 'List your scheduled reminders, sorted by next trigger time.' },
  list_watches:        { category: 'read-memory',         description: 'List all active price watches registered by this agent.' },
  resolve_watch:       { category: 'read-memory',         description: 'Resolve a price watch to its ID by searching note text or symbol.' },
  resolve_task:        { category: 'read-memory',         description: "Resolve a task title to its task ID. Use this before calling complete_task when you don't have the exact task UUID." },

  // write-memory
  set_memory:          { category: 'write-memory',        description: 'Store a value in agent memory by key. Persists across ticks and restarts.' },
  delete_memory:       { category: 'write-memory',        description: 'Delete one or more memory keys.' },
  create_task:         { category: 'write-memory',        description: 'Create a durable task with title, optional notes, and optional due datetime.' },
  complete_task:       { category: 'write-memory',        description: 'Mark a task as completed by its ID.' },
  schedule_reminder:   { category: 'write-memory',        description: 'Schedule a reminder at an absolute datetime (ISO 8601 UTC). It can repeat with `repeatEveryMinutes`. Scheduling with an existing `key` replaces that reminder.' },
  cancel_reminder:     { category: 'write-memory',        description: 'Cancel a scheduled reminder by its reminderId or by its key.' },
  watch_token:         { category: 'write-memory',        description: 'Register a price watch. Fires when price crosses a threshold in specified direction.' },
  remove_watch:        { category: 'write-memory',        description: 'Remove a price watch by its ID.' },
  check_watches:       { category: 'write-memory',        description: 'Evaluate all active price watches against current prices. Optionally auto-remove triggered.' },

  // write-messaging
  message_child_agent: { category: 'write-messaging',    description: 'Send your instruction or direction to one of your direct child agents. The child treats it as authority from its creator. Use message_peer_agent for collaboration or a second opinion, which carries no authority. Messages you send are rate limited per parent-child pair. Set documentIds (up to 3, from list_agent_documents or a document notice you received) to attach documents you hold: the recipient agent receives an independent copy.' },
  message_peer_agent:  { category: 'write-messaging',    description: 'Send a message to another agent that belongs to the same user. The recipient wakes and reads it. Messages are rate limited per user, and the user can pause agent-to-agent messaging. If the recipient is not found, the error lists your other agents. Set documentIds (up to 3, from list_agent_documents or a document notice you received) to attach documents you hold: the recipient agent receives an independent copy.' },
  send_message:        { category: 'write-messaging',     description: 'Send a message to the user via the platform messaging system. Use for communicating with the user — important updates, alerts, reminders, or status reports. Body is limited to 2000 characters. For a child agent, this goes to your creator while it is running; if your creator is unreachable, it goes to your user. For sending email to external recipients, use send_email instead. Set documentIds (up to 3, from list_agent_documents or a document notice you received) to attach documents you hold: a person receives them as attachments, and an agent receives an independent copy.' },
  send_email:          { category: 'write-messaging',     description: 'Send an email via a connected email account. Supports cc, bcc, and optional fromConnectionId. Set documentIds (up to 3, from list_agent_documents or a document notice you received) to attach documents you hold; recipients receive them as attachments.' },
  publish_artifact:    { category: 'write-messaging',     description: 'Publish an artifact (analysis result, chart, report) for user review.' },
  finish_run:          { category: 'write-messaging',     description: `End the current run with a status (${FINISH_RUN_STATUSES.join(', ')}) and an optional short reason (up to ${FINISH_RUN_REASON_MAX_LENGTH} characters). With no arguments it records \`${FINISH_RUN_DEFAULT_STATUS}\` and "${FINISH_RUN_DEFAULT_REASON}". Only records why the run ended; it does not wake or schedule anything.` },

  // read-filesystem
  read_file:           { category: 'read-filesystem',     description: 'Read a page of text from a file in the agent workspace (up to 16 MiB files, paged by characters).' },
  read_file_lines:     { category: 'read-filesystem',     description: 'Read whole lines of a file in the agent workspace starting at a line number, with a character cap per call.' },
  search_files:        { category: 'read-filesystem',     description: 'Search text in a workspace file or folder. Returns pointers (file, line, character offset, the matching line), not whole files. Literal by default; regex is opt-in.' },
  list_agent_documents: { category: 'read-database',    description: 'List the documents you hold, up to 100 (no paging). Call it before a send that uses documentIds. Returns documentId values for the send tools and for read_agent_document.' },
  list_files:          { category: 'read-filesystem',     description: 'List files and directories in the agent workspace.' },
  stat_file:           { category: 'read-filesystem',     description: 'Get metadata about a file/directory: exists, type, size, modification time.' },
  read_skill:          { category: 'read-filesystem',     description: "Read a skill you hold, by its ref, or a file in its folder, in pages of whole lines with the headings of what you read. The skill index in your prompt lists the skills that are not shown in full. The result lasts for this run." },
  load_skill:          { category: 'write-database',      description: 'Add a skill and read its full instructions in one call (add_skills then read_skill). Skips the add if the skill is already assigned.' },

  // write-filesystem
  write_file:          { category: 'write-filesystem',    description: 'Create or overwrite a file in the agent workspace (up to 16,000 characters per call).' },
  append_file:         { category: 'write-filesystem',    description: 'Append text to the end of a file in the agent workspace, creating it if missing. Appending twice writes twice.' },
  edit_file:           { category: 'write-filesystem',    description: 'Replace exact text in a file in the agent workspace without rewriting the whole file.' },
  delete_file:         { category: 'write-filesystem',    description: 'Delete a file from the agent workspace, or a folder and its contents with recursive: true.' },
  download_agent_document: { category: 'write-filesystem', description: 'Save the original file of a document you hold into your workspace under docs/original/, so file and code tools can open it. Use read_agent_document when you only need the text.' },

  // execute-filesystem
  execute_code:        { category: 'execute-filesystem',  description: 'Execute JavaScript (Node.js) or Python code in a workspace-backed environment. Supports optional package installation.' },
  execute_shell:       { category: 'execute-filesystem',  description: 'Execute arbitrary shell commands in the agent workspace. Available at standard and full permission levels.' },
};

/** Look up a tool's catalog entry by name. Returns undefined for unknown tools. */
export function getToolCatalogEntry(name: string): ToolCatalogEntry | undefined {
  return TOOL_CATALOG[name];
}

/** Human-readable labels for tool categories. Used by API and UI. */
export const TOOL_CATEGORY_LABELS: Record<string, string> = {
  'execute-trade':       'Trade Execution',
  'read-database':       'Database (Read)',
  'write-database':      'Database (Write)',
  'read-market-data':    'Market Data (Read)',
  'read-web':            'Web Access (Read)',
  'read-config':         'Configuration (Read)',
  'read-memory':         'Memory (Read)',
  'write-memory':        'Memory (Write)',
  'write-messaging':     'Messaging',
  'read-filesystem':     'Filesystem (Read)',
  'write-filesystem':    'Filesystem (Write)',
  'execute-filesystem':  'Code Execution',
};
