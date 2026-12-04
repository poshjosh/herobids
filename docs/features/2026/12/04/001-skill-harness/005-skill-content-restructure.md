# 005: Skill content restructure

**Stub.** Goal, scope and exit check only; written in full before work starts (roadmap section 5.1). Status is in [000-roadmap.md](./000-roadmap.md).
**Implements:** the authoring rules in [skill-authoring.md](../../../../../tech/agents/skill-authoring.md#what-this-means-for-authors) for the skills we publish.
**Depends on:** 003, 004. Plan 001 Phase 4 has already added `metadata.requires` to these skills; this plan changes their bodies only.

## Goal

Our published skills work as focus hubs: a short procedure first, each step naming the lines, section or reference file it needs, with detail in `references/`.

## Scope

- **In:**
  - `openaidom-skills`: `job-search` first, then `job-application`, `flight-deal-monitoring`, `lost-or-stolen-item-finder`, `raw-text-to-bitwarden-csv-converter`.
  - `traderton-skills`: the same review. Changes are authored in that repository, following its own rules.
  - Descriptions rewritten to work as index lines.
  - CHANGELOG entries in each repository.
  - Evaluator markers (`evaluate-job-search-agent` check P2) updated if text they look for moves.
- **Out:** herobids runtime changes; new skill behaviour.

## Exit check

- Roadmap H7, on the job-search test agent (roadmap section 8.1).

## To investigate before writing the full plan

- Which `job-search` text the evaluator matches exactly (P2 markers, the D and CO checks), so moving text does not break the evaluation.
- Running agents install external skills from the default branch on GitHub (roadmap section 2.4).
