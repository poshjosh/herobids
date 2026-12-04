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

> **Status:** the prompt tiers, the focus skill, the skill index and `read_skill` for every skill, by lines, files and headings, are implemented ([plan 003](../../features/2026/12/04/001-skill-harness/003-focus-skill-and-index.md), [plan 004](../../features/2026/12/04/001-skill-harness/004-read-skill-by-lines-and-files.md)), and the skills we publish (`openaidom-skills`, `traderton-skills`) follow the authoring rules below ([plan 005](../../features/2026/12/04/001-skill-harness/005-skill-content-restructure.md)). The restructured skills were pushed by the owner on 2026-12-04 (`openaidom-skills` `0fc06d5`, `traderton-skills` `2cdb637`), so an agent that installs from GitHub gets them (plan 005 is DONE, roadmap section 6). **The `job-search` wording fixes (`openaidom-skills` `760505d`) are pushed too (`origin/main`), and are not re-evaluated.** Moving tool usage into tool descriptions is done for the system skills in one revertable change ([plan 006](../../features/2026/12/04/001-skill-harness/006-tool-usage-in-tool-descriptions.md), checklist in [006-tool-usage-checklist.md](../../features/2026/12/04/001-skill-harness/006-tool-usage-checklist.md)); **it is pending the owner's approval of the result** and is not in a commit yet. ADR 020 stays "Accepted" until the roadmap's last step.

| Tier | Which skills | What the agent sees in its system prompt |
|------|--------------|------------------------------------------|
| **Harness** | System skills classed as harness: `base`, `long-running-task`, `agent-communication` | The full body, every run, while assigned |
| **Focus** | Exactly one capability skill, chosen by the creator (user or parent agent), or the platform default | The full body next to `## Your Job`, whatever its size |
| **Indexed** | Every other assigned skill | One line: slug, name, description, status, and the requirement words a system skill provides |

How the focus is chosen and changed:
- The creator picks it at creation: the agent form (the first capability skill picked is pre-selected, and submitting the form is the creator's choice), the API (`focusSkillId` on `POST` and `PATCH /agents`), a blueprint (`focus` on one skill ref) or `create_child_agent` (`focusSkillId`). It must be one of the agent's skills and never a harness skill.
- If the creator did not pick one, the default is the first assigned capability skill by order. Skills the platform assigned automatically (`dependency`) and skills the agent added itself (`agent_self`) are excluded. The default is computed, never stored.
- The focus is stored on the skill's assignment (`agent_skills.focus_source`, `creator` or `agent`), at most one per agent. A save of the skill list that does not mention it keeps it. Removing the focus skill removes the stored focus, and the default rule applies again.
- The agent can call `set_focus_skill`. If the creator set the focus, the change lasts for the current run only: nothing is stored and the next run starts with the creator's choice again. Otherwise the change is stored and the prompt shows it from the next run. The result is a durable tool result that carries the new skill's instructions and the scope.
- A creator-approved job change (`update_my_prompt` with `focusSkill`) stores a new creator focus together with the new goal, in one transaction. The agent cannot remove the skill that holds a creator-set focus: the broker refuses `remove_skills` for it (`focus.creator_protected`) and the agent has to ask its creator. A user's removal (API or form) is not affected and removes the focus with the skill. **Accepted limit:** the broker cannot check that the user asked for an `update_my_prompt` with `focusSkill`, so an agent can replace the creator's focus that way; the tool description says to use it only when the user asks. See plan 003 section 10.
- Goal text never decides the focus.
- Focus never changes which tools are visible.
- An agent that has children, and holds `system/child-agent-management` without it being the focus, gets a `## Child Agents` block in its runtime context that tells it to check on them at the start of each run, because the skill's own text is not in its prompt.

The skill part of the prompt, in order: the harness skills, a `## Skills` index, `## Focus Skill: <name>`, then `## Your Job`. An index line is `` - `<ref>`: <name>. <description> `` with, in brackets, a status (`unavailable: ...`, `no ready <family> connection yet`) and the requirement words a system skill provides. For an external skill, plan 001's requirement lines follow on indented lines. The description is cut at `agentRuntime.skillIndex.descriptionMaxChars` (default 300, ceiling 1000) and a cut ends with an ellipsis, so write the point of the skill first.

The agent reads everything else on demand with `read_skill({ ref, file?, startLine?, limit?, refresh? })`:
- **Any skill the agent holds** (system, user or external, harness included). A read lasts for the run and is not added to the system prompt.
- **Pages of whole lines.** The result has `content`, `startLine`, `endLine`, `totalLines` and `nextLine`. The agent passes `nextLine` back as `startLine` until it is null, so a skill is read to its end. A page is at most `agentRuntime.tools.files.readDefaultChars` characters (50,000 by default), the same limit as `read_file_lines`. The line numbers are those of the text the prompt shows: for an external skill, `SKILL.md` without its frontmatter.
- **A file in the skill folder.** An external skill's folder is installed with it, so `file: "references/<name>.md"` reads a reference file the same way. `file` stays inside the folder: a path with `..`, an absolute path and a symlink that leaves the folder are refused, and only text files up to `tools.files.maxFileBytes` are read. System and user skills have only their text, no files.
- **One section.** Every result lists the file's headings: `{ line, level, text, endLine }`. A heading is a line of one to six `#` and a space, at the start of the line and outside a fenced code block (backtick or tilde fence). `endLine` is the last line of its section, which runs up to the next heading of the same or a higher level. The agent reads the section with `startLine: line` and `limit: endLine - line + 1`. Setext headings (an underline of `=` or `-`) and indented `#` are not headings. The list holds at most `agentRuntime.skillRead.maxHeadings` entries (200 by default) and each text at most `headingMaxChars` (120): a longer list or text is cut and marked.
- **A repeat is a pointer.** The same request twice in a run (same skill, file, `startLine` and `limit`) returns `alreadyRead: true` instead of a second copy, unless `refresh: true`. Another page or section is a new read.
- **A name is not a ref.** A ref the agent does not hold gets `skill.not_assigned` with the list of refs it does hold.

### What this means for authors

- **The description is what most agents see.** For most agents your skill is one index line, so the description must say what the skill does and when to read it. Keep it to one or two sentences.
- **Write the focus skill as a hub.** It should say which other skills or capabilities it relies on, and at which step to read them. The agent has one focus; everything else is reached from it.
- **Put the procedure first.** Start with a short, numbered procedure. Each step names the reference file or section it needs. Put detailed rules in `references/` or in later sections, not in the opening section.
- **Use clear headings.** `read_skill` lists the headings of what it reads with their line numbers and the end of each section, and they are how the agent finds the section it needs. Use `#` headings (not underlines), keep a heading on one short line, and do not put a `#` heading inside an indented block that is not fenced. A `# comment` inside a fenced code block is safe.
- **Make steps checkable and ordered.** A step says what to read, what to save and in which order ("read `references/x.md` in full before you look for sources; save the entry as `planned` before the request and update it after"), and names the case that tends to be skipped (a source the model already knows, a request that looks minor). A rule inside a long paragraph was skipped in the evaluations of the job-search test agent that reached that step, so put a rule that must hold in every run at the top of the procedure, in short sentences, and say once in full where it applies.
- **Say what to read at the start of every run.** List the saved records a run reads before it acts, and say to read them from storage even when the prompt shows a copy: the prompt's copy can be cut off. Say that what is due comes from those records, not from the clock.
- **Write numbers with their unit and floor, with an example.** "Half of the interval, at least 1 minute" was read as 30 seconds for a 1-minute interval, and every run ended early. Write "never less than 1 minute (1 minute for an interval of 1 minute)".
- **Name a reference file as a file of the skill, with its workspace path** (`references/x.md`; in an agent workspace `.agents/skills/<name>/references/x.md`). A model once passed the path as the skill ref of `read_skill`.
- **A long skill costs reads.** The focus skill is inlined whatever its size, and other skills are read with `read_skill`. A long skill means more reading the agent may skip. Every page of a read repeats the file's heading list (about 70 characters per heading), so many headings and many small pages cost more than one page; keep a skill's headings to the ones that locate a section (the largest published skill has 22).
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
- The full folder is installed at every agent start. Text files in `references/`, `scripts/` and `assets/` are readable with `read_skill({ ref, file })` (by lines, with their headings) or the file tools. Name the file with a path relative to the skill folder, for example `references/discovering-sources.md`, and say in the skill text which section of which file a step needs.
- For skills we publish (`openaidom-skills`, `traderton-skills`), follow [What this means for authors](#what-this-means-for-authors).
- A skill declares what it needs from the platform in `metadata.requires`. The vocabulary, how a requirement is resolved and the `agentRuntime.skillRequirements` keys are in [skill-requirements.md](./skill-requirements.md).

## Writing style

When defining a skill (system, markdown or external):

- **BAD**: "Trade crypto to grow my portfolio conservatively." Reason: the word conservatively implies this may be better suited to a conservative-trading skill.

- **BAD**: "Trade using the following tools: search_tokens, submit_decision". Reason: it is better to say: "You can trade using the following..."

- **GOOD (external skills only; a system skill leaves signatures to the tool descriptions, see "Tool usage" below)**: "You have access to trading related/enabling tools. - Use `search_tokens(query) -> Token[]` to search for tokens. - Use `price_history(symbol, from, to) -> PriceSeries` to get price history. - Use ..."

### Tool usage: in the tool description, not the skill body (system skills; plan 006, pending the owner's approval of the result)

ADR 020 §6, done for the system skills in `packages/domain/src/skills.ts` (the external skills we publish are not changed). What was done, and the rule it leaves:

- **A tool's name, parameters, limits, results and call examples live in its description** (`apps/worker/src/tools/*`), which the model receives with every call that can use the tool. A system skill body does not repeat them. Most of what the bodies listed was already in a description; the few facts that were not (for example how `fromConnectionId` is chosen, what each `browse_interactive` action takes, `messageClass` and `contextRef` of `send_message`) were added to the description of the tool.
- **A skill body keeps when and why to use a tool, and its rules:** a policy ("never submit a form unless the user has confirmed the answers"), a safety rule ("upload only files the user approved"), a workflow step or key convention, a limit that changes what the agent decides ("workspace files do not survive a restart"), and a choice between tools. A sentence that mixes a rule and its usage is split.
- **So the GOOD example above (a list of signatures in the skill) is for external skills only.** An external skill must run on any platform and cannot rely on this platform's tool descriptions; a system skill says when to use a tool and leaves the signature to the tool.
- **The record:** every moved, kept or dropped rule has a row in [006-tool-usage-checklist.md](../../features/2026/12/04/001-skill-harness/006-tool-usage-checklist.md), and `apps/worker/src/tools/tool-usage-checklist.test.ts` finds each one where the model receives it. Add a row when you move another rule.
- **Prompt size.** Tool definitions are sent on every call for every visible tool; a skill body only when it is a harness skill or the focus. Deleting text from a skill that a description already carries costs nothing. Adding to a description makes every call larger for every agent that holds the tool, so add only what the model needs to call the tool correctly, and write it once.

Facts about the tool definitions that an author needs (found in plan 006, section 4):
- A parameter `.describe()` written **after** `.optional()` never reaches the model (`zod-to-json-schema` drops it for an optional field); written before `.optional()` it does, but it is then sent twice. Put a fact the model needs in the tool `description`.
- `promptGuidance` on a tool is **not sent** to the model. Do not rely on it.
- There is no length cap on a description in the code; the longest is `browse_interactive` at about 2,200 characters (the next is 910).

## Template

System skills: see `packages/domain/src/skills.ts`

Markdown skills: see existing files in `docs/agents/skills/`

External skills: see `openaidom-skills` and `traderton-skills`
