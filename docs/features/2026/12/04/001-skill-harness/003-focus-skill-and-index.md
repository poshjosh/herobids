# 003: Focus skill and skill index

**Stub.** Goal, scope and exit check only; written in full before work starts (roadmap section 5.1). Status is in [000-roadmap.md](./000-roadmap.md).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §2, §3, §5, and §4 for whole-skill reads.
**Depends on:** 001 (the `dependency` assignment source and requirement state), 002 (skill classes and requirement words).

## Goal

The system prompt carries the harness skills, a one-line index of every assigned skill that is not inlined, and one focus skill in full. The agent reads any other skill with `read_skill`.

## Scope

- **In:**
  - **Storage:** focus on the assignment row, at most one per agent (`agent_skills`, `blueprint_revision_skills`); migration. It must survive the full-replace PATCH (`syncAgentSkillAssignmentsInTx` in `packages/db/src/skill-assignment.ts`).
  - **Choosing focus:**
    - creator choice in the agent API, agent form, blueprints and `create_child_agent` (focus must be among the granted skills)
    - the default rule: first assigned capability skill by order, excluding `dependency` and `agent_self`
  - **`set_focus_skill`:**
    - scope `run` under a creator-set focus, `persistent` otherwise
    - returns the body as a durable result
    - `update_my_prompt` can set the focus on a creator-approved job change
  - **Rendering:**
    - `renderSkillPromptBlock` / `buildSystemPrompt` (`apps/worker/src/runtime-composition.ts`) render, in ADR 020 §5 order: harness, then the `## Skills` index (with plan 001's requirement state), then the focus, then `## Your Job`.
    - The current run's override is shown to the agent.
  - **`read_skill` for every assigned skill:** remove the `skill.not_external` refusal (`apps/worker/src/tools/read-skill.ts`). `loadedBodies` no longer feeds rendering.
  - **Documents and checks:**
    - rewrite the base skill text for the new model
    - add focus checks to `.github/skills/evaluate-job-search-agent/SKILL.md`
    - update [skill-authoring.md](../../../../../tech/agents/skill-authoring.md)
  - **Children-check duty:** decide where `child-agent-management`'s "check your children every run" duty lives (harness text, or a context block shown when children exist). This is the open item in ADR 020's Consequences, and this plan is its home.
- **Out:**
  - reads by lines and files (004)
  - skill content in other repositories (005)
  - moving tool usage into tool descriptions (006)

## Exit check

- Roadmap H3.
- H4 for whole skills: system, user and external skills are readable with `read_skill`.

## To investigate before writing the full plan

- Every reader of `loadedBodies` and `ExternalSkillSessionState`.
- How the agent API and web form send skills today (skill ids only), and the blueprint instantiate path.
- Whether a run-scoped focus needs anything beyond the durable tool result and one line shown to the agent.
- What happens when the focus skill is removed at runtime (`onSkillsChanged` hot reload in `apps/worker/src/agent.ts`).
