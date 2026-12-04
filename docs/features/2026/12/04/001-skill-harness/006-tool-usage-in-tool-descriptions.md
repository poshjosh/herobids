# 006: Tool usage in tool descriptions

**Stub. Do not start without the owner's explicit permission**, given after plans 0 to 005 are DONE and tested (roadmap section 6). Status is in [000-roadmap.md](./000-roadmap.md).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §6.

## Goal

Tool names, parameters, limits and call examples live in the tool definitions the model receives, not repeated in skill bodies. Skill bodies keep when and why to use a tool, and its rules.

## Scope

- **In:**
  - Move tool usage text from system skill bodies into tool descriptions (`apps/worker/src/tools/*`, `toolRegistry.getDefinitions` in `apps/worker/src/tools/registry.ts`). Candidates: file-management, browser, web-access, and the tool-listing parts of base.
  - **A checklist,** one row per moved rule: skill, old text, new location. This is the evidence for roadmap H6.
  - **Reversible:** the change lands as one revertable change, separate from all other work, so reverting it restores the previous text exactly.
  - Update the writing-style section of [skill-authoring.md](../../../../../tech/agents/skill-authoring.md) once the owner approves the result.
- **Out:** external skills; any change to tool behaviour.

## Exit check

- Roadmap H6: the checklist is complete, and each rule is found at its new location.
- An evaluator run on the job-search test agent (roadmap section 8.1) shows no increase in tool errors (check E4) against the previous row in roadmap section 8.
- The revert is checked: reverting the change restores the previous skill text and tool descriptions, and the tests pass.

## To investigate before writing the full plan

- How tool descriptions are authored and limited today (registry, Zod `describe`, any length caps).
