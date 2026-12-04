# 004: Read skills by lines and files

**Stub.** Goal, scope and exit check only; written in full before work starts (roadmap section 5.1). Status is in [000-roadmap.md](./000-roadmap.md).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §4 (lines, files, headings) and §7.
**Depends on:** 003.

## Goal

The agent can read any part of any assigned skill, including its reference files, in pages of whole lines. It finds sections through a heading list with line numbers.

## Scope

- **In:**
  - `read_skill({ ref, file?, startLine?, limit? })`, matching the existing `read_file_lines` tool's shape (`startLine`, `limit`, `nextLine`).
  - `file` resolves inside the skill folder only: path checked, no traversal outside it. System and user skills have no folder, only a body.
  - Every result includes the file's headings with line numbers. A heading is a line of one to six `#` and a space, outside fenced code blocks (ADR 020 §4).
  - The page size is a runtime policy budget with a ceiling (`packages/domain/src/config/schema.ts`, `config/default.yaml` `defaultBudgets`).
  - Results stay in `DURABLE_TOOL_NAMES`.
  - Update the base skill text and [skill-authoring.md](../../../../../tech/agents/skill-authoring.md) if the final shape differs.
- **Out:**
  - outlines, size limits, creator warnings (removed by the owner, 2026-12-04)
  - heading-path addressing (rejected in ADR 020)

## Exit check

- Roadmap H4: whole skill, one section (by heading line number), and a `references/*.md` file, each in pages that reach the end.

## To investigate before writing the full plan

- How `read_file_lines` pages whole lines: `apps/worker/src/tools/read-file-lines.ts` and `LinePage` in `apps/worker/src/tools/file-text.ts`, with limits `readDefaultChars` / `readMaxChars`. Reuse its line paging rather than writing a second one.
- Whether reusing those existing file-tool limits meets ADR 020 §7, rather than adding a new budget. Record the answer under "Decisions".
- Fenced code block detection: backtick and tilde fences.
- How large the durable results get across a long run. Report the numbers; no limit is required.
