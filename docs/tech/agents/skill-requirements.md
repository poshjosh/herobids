# Skill Requirements

An external skill states what it needs from its host in its frontmatter. When the skill is installed on an agent, the platform assigns the platform skills that provide those needs and tells the agent what it did. Design, decisions and phases: [plan 001](../../features/2026/12/04/001-skill-harness/001-skill-requirements.md). Authoring rules for skills in general: [skill-authoring.md](./skill-authoring.md).

## For skill authors

```yaml
---
name: job-search
description: ...
metadata:
  requires: task-continuity, filesystem, web-research, messaging, durable-storage
---
```

- Use the nested `metadata:` block. Values are strings, so write several words comma-separated. A top-level `requires:` and the inline `{ ... }` form are not read.
- Words are hyphenated, 2 to 41 characters, and are written lowercase (case is folded, so `Email` is read as `email`). Duplicates collapse. A malformed token is dropped and logged.
- Declare only what the skill's own text needs, and keep the prose: the prose is the fallback on platforms that do not know the words.
- A word the platform does not know adds nothing and is logged (`skill_requirement_unrecognised`). A typo asks for nothing.
- A skill's `allowed-tools` is never read to decide skills. A skill that needs a shell declares `code-execution`.

## Vocabulary (the registry)

The registry is the `SKILL_REQUIREMENTS` constant in `packages/domain/src/skill-requirements.ts`. The author-facing list lives once, in the [`openaidom-skills` README](https://github.com/openaidom/skills#declaring-requirements-metadatarequires); `traderton-skills` links to it.

| Word | Satisfied by (any one is enough) | Assigned when none is present | Notes |
|------|----------------------------------|-------------------------------|-------|
| `task-continuity` | `long-running-task` | `long-running-task` (brings `file-management`) | |
| `filesystem` | `file-management` | `file-management` | |
| `durable-storage` | `base` | none | Always met: the memory tools are in `base`. |
| `messaging` | `base`, `email` | none | Always met: `send_message` is in `base`. Not mapped to `email`. |
| `email` | `email` | `email` | Assigning does not link a mailbox. The agent is told `no linked mailbox yet` while the family is not ready. |
| `web-research` | `web-access` | `web-access` | Stateless web tools. |
| `web-automation` | `browser` | `browser` | Browser pool capacity is a runtime concern, not checked here. |
| `code-execution` | `programming` | `programming` | Grants a shell. Declare only when needed. |
| `trading` | none | none | Recognised, never assigned: trading skills are operator-approved external refs. |

Rules the registry follows:

- **A word names an ability, never an internal skill or tool.** An external skill must run on any platform.
- **`assign` is a bundle.** Every skill listed is added together. If any is refused, none is added and the word is `unmet`.
- **Transitive skills need no entry.** Providers are followed by what they depend on, so `long-running-task` brings `file-management`.
- **User-only skills and `base` are never assigned** through a requirement.
- Words reuse the capability program's ids where one exists (`messaging`, `email`).

## How it behaves

- **When:** at agent start, after the external skills are installed and before tool visibility is baselined; and in `add_skills`, after an external skill is activated. Not at API create or PATCH, because the `SKILL.md` is only available inside the agent runtime. A skill added by PATCH takes effect at the next start, and its requirements resolve then.
- **Provenance:** providers added this way have `agent_skills.assignment_source = 'dependency'`. The requiring skill's row carries `requirements_resolved_for`, a hash of its sorted words.
- **Sticky removal:** after a clean resolution (no word unmet or unrecognised) the hash is stored. While it matches, nothing is added again, so a provider the user or agent removed stays removed. It is resolved again when the skill's words change. A skill with an unmet or unrecognised word has no marker and is retried at every start.
- **Failure is not fatal:** a missing `SKILL.md`, an unreachable broker or a refused provider never stops the agent starting. After the first broker timeout or broken channel in a run no further request is sent, and the rest are retried at the next start.
- **Visibility:** the agent's prompt gets one line per word with its state: met, added, unmet, removed, no linked mailbox yet, or "recognised; the platform does not assign it automatically" (a word such as `trading`). The lines sit under "What this skill needs from the platform:" on the skill's entry in the `## Skills` index, or under its `## Focus Skill` block when it is the focus ([skill-authoring.md](./skill-authoring.md#how-skills-reach-the-prompt)). For a system skill the index entry also lists the words it provides (`provides: web-research`), taken from the registry's `satisfiedBy`. Words the platform does not recognise appear only as a count. `add_skills` returns `autoResolved` entries.
- **Logs** (worker or agent container): `skill_requirement_resolved` (one line per word, for `met` words as well as `added` ones; field `requirement` holds the word), `skill_requirement_unmet`, `skill_requirement_unrecognised`, `skill_requirement_recognised_not_assignable`. The broker logs `skill_requirement_resolved: added skills for requirements` when it writes the rows.

## Configuration

Operator config under `agentRuntime.skillRequirements` in `config/default.yaml` (schema: `SkillRequirementsConfigSchema`). There is no on/off flag and no environment variable.

| Key | Default | Ceiling | Meaning |
|-----|---------|---------|---------|
| `maxAutoAssigned` | 5 | 8 | Most providers one resolution may add; the skills they depend on are not counted. `0` reports requirements and adds nothing. A bundle that would exceed it is `unmet (cap)`. |
| `maxWordsPerSkill` | 10 | 20 | Most words read from one skill's `requires`; the rest are ignored and logged. |
| `brokerTimeoutSeconds` | 15 | 60 | How long start-up or `add_skills` waits for the broker to confirm one assignment. |

## Adding a word

1. Add an entry to `SKILL_REQUIREMENTS` in `packages/domain/src/skill-requirements.ts`: `id`, one-line `description`, `satisfiedBy`, `assign`, and `promisedTools` (the tools the word promises). Add `readiness` only when the provider needs a ready connection.
2. Run `packages/domain/src/skill-requirements.test.ts`. The consistency test fails when a provider id is missing from `SYSTEM_SKILLS`, is user-only, or no longer owns the promised tools, or when a word names an internal skill.
3. Add the word and its meaning to the `openaidom-skills` README vocabulary table and its CHANGELOG. Do not copy the table elsewhere.
4. Add the word to the table above.
5. A word that assigns a skill needs the owner's approval, because it widens what an external repository can cause to be installed on an agent.
