# ADR 020: Skill prompt tiers, one focus skill per agent

**Date:** 2026-12-04
**Status:** Implemented (2026-12-04; plans 001 to 006 of the [skill harness roadmap](../../../../../features/2026/12/04/001-skill-harness/000-roadmap.md) are DONE). Accepted by the owner on 2026-12-04. Revised the same day: no prompt size bound, no outline of oversized skills, no creator warning, no stable-prefix work, and tool-usage moves last with the owner's permission.
**Amends:** [ADR 017](../10/017-uniform-skills-sh-skills-and-mcp-tool-discovery.md) §2:
- "Built-in `system/*` skills remain injected in full" no longer holds. Only harness skills and the focus skill are inlined.
- "A loaded skill stays in the prompt for the rest of the session" no longer holds. Reading a skill puts it into the run's history, not into the system prompt.

**Related:** [skill harness roadmap](../../../../../features/2026/12/04/001-skill-harness/000-roadmap.md) (the plans that implement this ADR), [skill requirements plan](../../../../../features/2026/12/04/001-skill-harness/001-skill-requirements.md) (how platform skills get assigned; this ADR decides how assigned skills reach the prompt), [skill authoring guide](../../../../agents/skill-authoring.md).

## Context

The judge system prompt of job-searcher agent `da94c8e1` (2026-12-04 08:00 tick, `.ignore/product/prompts/job-searcher/judge-system-prompt-1.md`) is 60.7k characters, about 15k tokens. About 51k characters of it, roughly 84%, are skill blocks:

| Skill | Characters |
|---|---|
| job-search (external, loaded) | 21.8k |
| base | 8.7k |
| long-running-task | 7.2k |
| child-agent-management | 4.0k |
| browser | 3.6k |
| agent-communication | 2.1k |
| file-management | 1.7k |
| email | 0.8k |
| web-access | 0.8k |

Facts from the code (`apps/worker/src/runtime-composition.ts` `renderSkillPromptBlock` and `buildSystemPrompt`, `apps/worker/src/tools/read-skill.ts`):

1. **System and user skills are inlined in full on every LLM call.** External skills are listed by name and description until `read_skill` loads them. A loaded body then stays in the system prompt for the session, but only in memory, so a restart drops it.
2. **Much of the inlined text repeats the tool schemas.** The file-management, browser and web-access skills, and part of base, restate tool names and parameters that are already sent as native tool definitions.
3. **The agent did not follow the governing skill.**
   - The job text says "YOU MUST READ ALL CONTENT OF AND STRICTLY FOLLOW" the job-search skill.
   - The agent ran one ad-hoc web search per tick for about 11 hours.
   - It then told the user it had not read the skill's `references/` files.
   - At the snapshot, the governing procedure was one skill block among nine.
4. **Every skill an agent adds** with `add_skills` is inlined on every later call (system skills) or after loading (external skills).
5. **Matching skill names in the goal is unreliable.** The same job text names `openaidom/skills/job-application` only so the agent grants it to child agents.

## Decision

### 1. Two classes of system skill

Every system skill in `SYSTEM_SKILLS` is classed as one of two kinds:

- **Harness:** how the agent operates, needed in every run while assigned. The members are `base`, `long-running-task` and `agent-communication`.
  - Always inlined in full while assigned.
  - Never focus.
- **Capability:** expertise or an area of tools. These are all other system skills, plus every user and external skill.
  - Inlined only as the focus skill.
  - Otherwise listed in the skill index.

The class is a field on `SkillDefinition` set in code, not data. New system skills default to capability.

### 2. One focus skill per agent

- **At most one focus skill** at a time. Its full body is inlined next to `## Your Job`, whatever its size.
- **The creator chooses it** from the agent's assigned capability skills. The creator is the user, or the parent agent for a child agent (`create_child_agent` gains a focus skill parameter, which must be one of the granted skills).
  - The UI pre-selects the first assigned capability skill that the user picked. Submitting the form counts as the creator's choice.
  - Blueprints can carry a focus skill.
- **When the creator did not choose one,** the platform default is the first assigned capability skill by `order_index`. That excludes skills assigned automatically (`assignment_source = 'dependency'`, from the skill requirements plan) and those the agent added itself. If no such skill exists, the agent has no focus.
- **The agent changes focus with `set_focus_skill`:**
  - **Creator-set focus:** the change lasts only for the current run (tick). The next run starts with the creator's focus again. A lasting change goes through the existing creator-approved job change (`update_my_prompt`), which can also set the focus.
  - **Default or agent-set focus:** the change is persistent.
  - The tool result says which scope applied. It also returns the body as a durable tool result, so the switch takes effect in the current run without rewriting the system message. A persistent switch appears in the system prompt from the next run.
- **Storage:** the focus is stored with the skill assignment, at most one per agent, so removing the skill removes the focus. The current run's override is not stored, so a restart returns to the stored focus.
- **No goal-text matching.** Skill names in the goal never decide focus.
- **Focus does not change tools.** Tool visibility still comes from every assigned skill's `requiredTools`. Switching focus never adds or removes a tool.

### 3. The skill index

Every assigned skill that is not inlined gets one line in a `## Skills` index:
- slug, name and description
- status: unavailable, no linked mailbox, and similar
- for system capability skills, the requirement words they provide (from the skill requirements vocabulary, for example `web-research`), so an external skill that asks for "task continuity" or "web research" can be matched to a platform skill

The skill requirements plan's per-skill requirement state (its §6.6) goes on the requiring skill's index line.

### 4. Reading skills on demand, by lines

- `read_skill` reads **any** assigned skill, including system skills. The "Do not call `read_skill` for system skills" rule and the `skill.not_external` refusal go.
- **What a read returns.** `read_skill({ ref, file?, startLine?, limit? })` returns whole lines, like the existing `read_file_lines` tool:
  - `file` is a path inside the skill folder, such as `references/discovering-sources.md`. When it is omitted, the skill body is read.
  - `startLine` is 1-based. `limit` is a number of lines, capped by a page size in operator config.
  - The result includes `nextLine` while lines remain.
- **How a section is located.** Every read also returns the file's headings with their line numbers. A heading is a line starting with one to six `#` followed by a space, outside fenced code blocks. A section is the lines from its heading up to the next heading of the same or a higher level. The agent reads a section by passing its heading's line number as `startLine`.
- Results stay durable (`DURABLE_TOOL_NAMES`).
- A read skill lives in that run's history only. It is not added to the system prompt, and `loadedBodies` no longer feeds prompt rendering.

### 5. Prompt order

The skill-related part of the system prompt is, in order:
1. identity
2. harness skills
3. skill index
4. focus skill
5. `## Your Job`

The rest of the system prompt is unchanged.

### 6. Tool usage in tool descriptions: last, with the owner's permission

Tool names, parameters, limits and call examples could move out of skill bodies into the tool definitions (`toolRegistry.getDefinitions`).
- It is done last, in its own plan, after everything else was implemented and tested, and only with the owner's permission (given 2026-12-04).
- It is reversible: one revertable change, with a record of every moved rule and its old and new location ([plan 006](../../../../../features/2026/12/04/001-skill-harness/006-tool-usage-in-tool-descriptions.md) and its checklist). It applies to the system skills; the external skills keep their own tool usage text.
- A capability skill that is not the focus is still readable in full with `read_skill`.

### 7. Limits are operator config

The `read_skill` page size is a runtime policy budget in operator config (`config/default.yaml` `defaultBudgets` and the runtime profiles in `packages/domain/src/config/schema.ts`), with a ceiling like the existing budgets. No literals in code.

**Amendment (2026-12-04, plan 004 S3):** the `read_skill` page size reuses `agentRuntime.tools.files.readDefaultChars` (capped at `readMaxChars`), the page size of `read_file_lines`, instead of a new `defaultBudgets` entry. That is operator config with a ceiling and no literal in code, so it meets this section's requirement. The heading list of a read has its own bounded keys, `agentRuntime.skillRead` (`maxHeadings`, `headingMaxChars`). The decision is unchanged.

## Alternatives considered

| Alternative | Why not chosen |
|---|---|
| Keep inlining every system and user skill in full | Duplicates tool schemas and grows with every added skill. The job-searcher snapshot shows the governing skill among eight others |
| Choose focus skills by matching the goal text | Goals name skills for other reasons, such as granting them to children |
| Choose relevant skills per tick by LLM or embeddings | Nondeterministic and hard to explain to the creator |
| Several focus skills, or every loaded skill stays inlined (ADR 017 §2 as written) | Ten loaded skills is the same problem as inlining everything. One focus forces the hub structure: the focus skill references the rest |
| The agent may permanently replace a creator-set focus | Lets the agent silently override the creator's choice |
| A prompt size bound with outlines of oversized skills and a creator warning | Rejected by the owner for the MVP (2026-12-04): it adds complexity |
| Sections addressed by heading path | Ambiguous with duplicate or reworded headings. Line numbers with a heading list are deterministic |
| Rewrite the system message when focus changes mid-run | Changes the system message mid-loop. A durable tool result has the same effect for the current run |

## Consequences

- The system prompt holds harness skills, an index line per other skill, one focus skill and the job. Its size depends on the focus skill, and there is no bound.
- Capability skills other than the focus are read when needed. An agent can act without reading one, which ADR 017 already accepts for external skills. The focus skill is the hub that tells the agent when to read the others.
- External skills cannot name platform skills. The index's requirement words bridge that gap, together with `metadata.requires` from the skill requirements plan.
- Base skill text is rewritten for the new model: skill index, `set_focus_skill`, and `read_skill` for every skill by lines.
- Assignment storage, the agent API, blueprints, `create_child_agent` and the agent form each gain a focus skill.
- A restart no longer loses the governing skill, because the focus is stored.
- `child-agent-management` becomes a capability skill. Its "check your children every run" duty must still reach agents that have children. Where that duty lives (harness text or a context block shown when children exist) is decided in the implementation plan.
