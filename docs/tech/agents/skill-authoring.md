# Skill Authoring Guide

A skill describes *expertise* for an agent and the *tools* the agent can use within the context of the expertise.

- Keep skills narrowly scoped.

- Do not use such assertive language that may compel the agent to always do what the skill makes it capable of doing.

## Three kinds of skills

| Kind | Where it lives | How it's created | When to use |
|------|---------------|-----------------|-------------|
| **System skill** | `packages/domain/src/skills.ts` (`SYSTEM_SKILLS`) | Code, upserted on API startup | Platform capabilities that every deployment needs (web-access, file-management, long-running-task, etc.) |
| **Markdown (user) skill** | `docs/agents/skills/*.md` | Drop a file; the setup scripts POST it via the API | User-facing skills, integrations, workflows |
| **External skill** | A skills.sh repository, referenced as `owner/repo/skill` | Assigned by ref; the worker runs `npx skills add <ref>` at every agent start ([ADR 017](../architecture/adrs/2026/10/017-uniform-skills-sh-skills-and-mcp-tool-discovery.md)) | Skills published for any agent platform, for example `openaidom/skills/job-search` |

The kind is derived from the `skills` row: `source_ref` set means external; otherwise a null `authorId` means system and a set `authorId` means user.

## How skills reach the prompt

[ADR 020](../architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) sets the rules below.

> **Status:** ADR 020 is accepted but not implemented; progress is tracked in the [skill harness roadmap](../../features/2026/12/04/001-skill-harness/000-roadmap.md). Until it lands, system and markdown skills are still inlined in full, and an external skill stays in the prompt once `read_skill` has loaded it.

| Tier | Which skills | What the agent sees in its system prompt |
|------|--------------|------------------------------------------|
| **Harness** | System skills classed as harness: `base`, `long-running-task`, `agent-communication` | The full body, every run, while assigned |
| **Focus** | Exactly one capability skill, chosen by the creator (user or parent agent), or the platform default | The full body next to `## Your Job`, whatever its size |
| **Indexed** | Every other assigned skill | One line: slug, name, description, status, and the requirement words a system skill provides |

How the focus is chosen and changed:
- The creator picks it at creation (agent form, API, blueprint, or `create_child_agent`).
- If the creator did not pick one, the default is the first assigned capability skill by order. Skills the platform assigned automatically (`dependency`) and skills the agent added itself are excluded.
- The agent can call `set_focus_skill`. If the creator set the focus, the change lasts for the current run only. Otherwise it is persistent.
- Goal text never decides the focus.
- Focus never changes which tools are visible.

The agent reads everything else on demand with `read_skill({ ref, file?, startLine?, limit? })`:
- It covers any assigned skill, and any file in the skill folder such as `references/*.md`.
- It returns whole lines, with `nextLine` while lines remain, plus the file's headings with their line numbers.
- A section is the lines from a heading (one to six `#` and a space, outside code fences) up to the next heading of the same or a higher level. The agent reads it by passing the heading's line number as `startLine`.
- A read lasts for the run; it is not added to the system prompt.

### What this means for authors

- **The description is what most agents see.** For most agents your skill is one index line, so the description must say what the skill does and when to read it. Keep it to one or two sentences.
- **Write the focus skill as a hub.** It should say which other skills or capabilities it relies on, and at which step to read them. The agent has one focus; everything else is reached from it.
- **Put the procedure first.** Start with a short, numbered procedure. Each step names the reference file or section it needs. Put detailed rules in `references/` or in later sections, not in the opening section.
- **Use clear headings.** `read_skill` lists headings with their line numbers. They are how the agent finds the section it needs.
- **A long skill costs reads.** The focus skill is inlined whatever its size, and other skills are read in pages. A long skill means more reading the agent may skip.
- **Name needs, not platform skills (external skills).** An external skill must run on any platform, so it cannot name `system/*` skills. Describe the capability in prose, and also declare it in `metadata.requires` with the words in [skill-requirements.md](./skill-requirements.md). The platform assigns the skills that provide them.

## Markdown skills

Any `.md` file in `docs/agents/skills/` with YAML frontmatter is automatically posted to the platform by the setup scripts (`quick-setup.sh`, `quick-setup-remote.sh`). No code changes required.

### Adding a new skill

1. Create a markdown file in `docs/agents/skills/`. Use a descriptive kebab-case name (e.g. `weather-monitoring.md`).

2. Add YAML frontmatter with the required fields:

```markdown
---
name: Weather Monitoring
description: >-
  Monitor weather conditions for configured locations and alert the user
  when severe weather is detected. Read when the user asks for weather alerts.
tags:
  - weather
  - monitoring
requiredTools:
  - search_web
  - browse_url
  - set_memory
  - get_memory
  - schedule_reminder
  - send_message
---

You can monitor weather and alert the user about it.

## Procedure

1. Read the saved locations with `get_memory` ...
```

3. The body (everything after the closing `---`) becomes the skill's `instructions` field. The agent sees it in full when the skill is its focus, or reads it with `read_skill` (see [How skills reach the prompt](#how-skills-reach-the-prompt)).

4. Run `quick-setup.sh` (or `quick-setup-remote.sh` for production). The script reads every `*.md` in the folder, parses the frontmatter, and calls `POST /skills` for each one. Skills that already exist (matched by `name`) are skipped.

### Frontmatter fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `name` | Yes | string | Display name. Must be unique; the setup script uses this to detect duplicates. |
| `description` | Yes | string | What the skill does and when to read it. Shown in the skill catalog and as the agent's skill index line. Use `>-` for multi-line. |
| `tags` | Yes | string[] | Searchable tags. One per line, prefixed with `- `. |
| `requiredTools` | Yes | string[] | Tools the agent needs when this skill is assigned. Must be names from `KNOWN_AGENT_TOOL_NAMES`. |
| `promptTemplate` | No | string | Pre-populated starter text for the agent goal field. Use `\|` for multi-line blocks. |

> **Task and reminder tools come with the base skill.** `create_task`, `list_tasks`, `resolve_task`, `complete_task`, `schedule_reminder`, `list_reminders`, and `cancel_reminder` are auto-injected into every agent via `BASE_SKILL`, so a skill does not need to request them. Listing them in `requiredTools` is harmless (they resolve to the base skill's tools) but not necessary.

### What not to put here

- **Agent prompts** (goal text for a specific agent instance) go in `docs/agents/prompts/`, not `docs/agents/skills/`. Prompts are not skills; they're injected directly into an agent's goal field, not posted to the skill catalog.
- **System skills** that every deployment needs should be defined in `packages/domain/src/skills.ts` and synced via `syncSystemSkills`. Markdown skills are for optional, user-facing capabilities.

## System skills

### Harness or capability

Every system skill is classed in code as **harness** or **capability** (ADR 020 §1).

- **Harness** skills describe how the agent operates in every run: `base`, `long-running-task` and `agent-communication`.
  - They are always inlined while assigned and are never the focus.
  - Add a harness skill only when the agent needs its rules in every run, whatever its job.
- **Capability** skills are everything else.
  - They are the default for a new system skill.
  - They appear in the index, or in full as the focus.
  - The index shows the requirement words a capability skill provides, so it can be matched to external skills' needs. You do not list them on the skill: they come from the registry (`satisfiedBy` in `packages/domain/src/skill-requirements.ts`), through `getProvidedRequirementWords(skillId)`. To make a new skill provide a word, add it to that word's `satisfiedBy`, as [skill-requirements.md](./skill-requirements.md) describes.

The class is the optional `skillClass` field of `SkillDefinition`, set in code and never stored. Set it explicitly on every system skill (a unit test fails if you do not). A skill without it reads as capability, so read it with `getSkillClass(skill)` or `isHarnessSkill(skill)`, never as `skill.skillClass` directly.

### System Skill Sync

`SYSTEM_SKILLS` in `packages/domain/src/skills.ts` is upserted into the database on every API startup, so changes to instructions, tools, guardrails, or related fields take effect on the next restart without a manual reseed.

**Single sync owner:** `syncSystemSkills(db)` is called exactly once, in `apps/api/src/index.ts` before route registration. Do not call it from within route modules or middleware; doing so makes route registration a hidden write path and makes the sync order hard to reason about. Test and bootstrap code that does not go through `index.ts` must call `syncSystemSkills(db)` explicitly before mounting routes.

## External skills

- Content lives in the skill's repository. Herobids stores only the assignment, name and description (ADR 017 §1).
- The full folder is installed at every agent start. `references/`, `scripts/` and `assets/` are readable with `read_skill({ ref, file })` or the file tools.
- For skills we publish (`openaidom-skills`, `traderton-skills`), follow [What this means for authors](#what-this-means-for-authors).
- A skill declares what it needs from the platform in `metadata.requires`. The vocabulary, how a requirement is resolved and the `agentRuntime.skillRequirements` keys are in [skill-requirements.md](./skill-requirements.md).

## Writing style

When defining a skill (system, markdown or external):

- **BAD**: "Trade crypto to grow my portfolio conservatively." Reason: the word conservatively implies this may be better suited to a conservative-trading skill.

- **BAD**: "Trade using the following tools: search_tokens, submit_decision". Reason: it is better to say: "You can trade using the following..."

- **GOOD**: "You have access to trading related/enabling tools. - Use `search_tokens(query) -> Token[]` to search for tokens. - Use `price_history(symbol, from, to) -> PriceSeries` to get price history. - Use ..."

> Whether tool usage (signatures, parameters, limits) moves out of skill bodies into tool descriptions is decided last, with the owner's permission (ADR 020 §6). Until then, the GOOD example above stands.

## Template

System skills: see `packages/domain/src/skills.ts`

Markdown skills: see existing files in `docs/agents/skills/`

External skills: see `openaidom-skills` and `traderton-skills`
