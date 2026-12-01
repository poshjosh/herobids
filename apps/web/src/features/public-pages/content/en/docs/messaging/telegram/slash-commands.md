# Control your AI Agent from your messaging app

OpenAIdom supports a rich set of slash commands that you use from within messaging apps. The commands are useful for agent discovery, status checks, lifecycle control, and configuration.

## Command Reference

Agent names with spaces must be wrapped in single or double quotes (e.g., `"DCA Bot"`). Bot mention suffixes (e.g., `/help@MyBot`) are stripped automatically.

### Help

| Command | Description |
|---|---|
| `/help` | List all available commands grouped by category |
| `/help <command>` | Show detailed help for a specific command (e.g., `/help start`) |

### Discovery & Read-Only

| Command | Description |
|---|---|
| `/agents` | List all your agents with their current status |
| `/info <agent>` | Full agent details: status, mode, configuration, skills, session |
| `/log <agent>` | Last 5 activity entries (decisions, messages, errors) |
| `/connections` | List your active connections |
| `/connections <agent>` | List connections assigned to an agent |

### Lifecycle

| Command | Description |
|---|---|
| `/start <agent>` | Start a stopped agent |
| `/pause <agent>` | Pause a running agent |
| `/resume <agent>` | Resume a paused agent |
| `/stop <agent>` | Stop an agent immediately. Clears its workspace files |
| `/restart <agent>` | Stop then start an agent. Clears its workspace files |

Stop and restart clear the agent's workspace files (the files it wrote while running). Memory, settings, trading state and history are kept. To move a running agent to a new version without losing its files, use **Update** on the agent's page in the web app. There is no Telegram command for it.

### Configuration (agent must be stopped)

| Command | Description |
|---|---|
| `/mode <agent>` | Show current execution mode |
| `/mode <agent> <test\|live>` | Set execution mode (agent must be stopped) |
| `/connect <agent>` | Start the connection flow: choose one of your active connections or create a new one |
| `/connect <agent> <connection id or name>` | Grant a connection to an agent |
| `/disconnect <agent> <connection id or name>` | Revoke a connection from an agent |

### Messaging

| Command | Description |
|---|---|
| `/to <agent> <message>` | Send a message to an agent |

### Approvals

| Command | Description |
|---|---|
| `/yes <code>` | Approve a pending proposal (code required unless exactly 1 pending) |
| `/no <code>` | Reject a pending proposal (code required unless exactly 1 pending) |

## Usage Examples

```text
/help
/help start
/agents
/info Researcher
/log Researcher
/connections
/connections Researcher
/start Researcher
/pause Researcher
/resume Researcher
/stop "Deal Finder"
/restart Researcher
/mode Researcher
/mode Researcher live
/connect Researcher
/connect Researcher conn_abc123
/connect Researcher "Gmail Main"
/disconnect Researcher conn_abc123
/to Researcher what's the status so far?
/yes 26B8D
/no 26B8D
```

## Approval Workflow

When your agent's Authorization is set to **Approval required**, the agent will send you a proposal before executing. Each proposal includes a **6-character short code** (e.g. `26B8D`).

To respond from Telegram:

- **Approve:** `/yes 26B8D`
- **Reject:** `/no 26B8D`

Always use the code. Code-less `/yes` and `/no` are accepted only when you have exactly one unresolved approval. If you have zero or multiple pending approvals, the code is required.

You can also approve or reject from the web app — see the **Approvals** panel on your agent's detail page.

## Default Routing

If you send a plain Telegram message without a slash command:

- When exactly one of your agents is available, OpenAIdom delivers the message to that agent automatically.
- When multiple agents are available, OpenAIdom asks you to use `/to <agent name> <message>`.
- When no agents are available, OpenAIdom tells you that no running agents were found.

## Interaction With Reply Threading

Reply-threading still takes priority. If you reply directly to an OpenAIdom Telegram message, OpenAIdom routes that reply using the original message anchor instead of slash-command parsing.

