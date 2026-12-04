# 002: System skill classes

**Stub.** Goal, scope and exit check only; written in full before work starts (roadmap section 5.1). Status is in [000-roadmap.md](./000-roadmap.md).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §1, and the requirement words of §3.

## Goal

Every system skill carries its class (harness or capability) and, for capability skills, the requirement words it provides. Nothing in the prompt changes yet; plan 003 uses these fields.

## Scope

- **In:**
  - A harness/capability class on `SkillDefinition` (`packages/domain/src/skills.ts`). Harness: `base`, `long-running-task`, `agent-communication`. Capability: the rest. New skills default to capability.
  - For each capability system skill, the requirement words it provides, consistent with plan 001's vocabulary (`packages/domain/src/skill-requirements.ts`, created by plan 001).
- **Out:**
  - rendering changes (003)
  - moving tool usage into tool descriptions (006)
  - external and user skills

## Exit check

- Unit tests:
  - every `SYSTEM_SKILLS` entry has a class
  - the three harness skills are classed harness
  - every requirement word listed exists in plan 001's vocabulary
- `pnpm lint` and `pnpm test` pass.
- The judge system prompt of an agent is unchanged: compare a saved prompt before and after, on the job-search test agent (roadmap section 8.1).

## To investigate before writing the full plan

- Whether the requirement words a skill provides should be stored on `SkillDefinition` or derived from plan 001's `satisfiedBy` (roadmap invariant 8: one copy of each fact).
- Every place that constructs or copies `SkillDefinition` (DB revision inference in `packages/db/src/agent-runtime-descriptor.ts`, system skill sync), so the new field is not lost.
