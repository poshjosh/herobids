# 004: Read skills by lines and files

**Status:** tracked in [000-roadmap.md](./000-roadmap.md) (plan 004); not recorded here. Written in full on 2026-12-04, before coding (roadmap 5.1 step 3).
**Implements:** [ADR 020](../../../../../tech/architecture/adrs/2026/12/020-skill-prompt-tiers-and-single-focus-skill.md) §4 (lines, files, headings) and §7 (limits are operator config).
**Depends on:** [003](./003-focus-skill-and-index.md) (`read_skill` for every skill, `skillSession`, the read tracker, `DURABLE_TOOL_NAMES`).
**Related:** [skill-authoring.md](../../../../../tech/agents/skill-authoring.md), plan 003 sections 5.6, 9 and 11 (the questions it left for this unit).

## 1. Goal

`read_skill` reads any skill the agent holds, and any file in the skill's folder, in pages of whole lines. Every read returns the file's headings with line numbers and where each section ends, so the agent reads one section by its heading's line number. A page never splits a line, and the agent can always continue to the end with `nextLine`.

## 2. Definition of done (frozen when coding starts)

The roadmap's check for plan 004 (its section 6, H4) and the stub's exit check, unchanged. Done is a behaviour of the running system on local docker compose.

**H4, reading on demand, by lines.** `read_skill` reads, in pages of whole lines that reach the end:
- any assigned skill (system, user, external)
- a file in its folder (`references/*.md`)
- one section, located through the heading list it returns

A heading is a line of one to six `#` and a space, outside code fences. A section runs from its heading to the next heading of the same or a higher level (ADR 020 §4). Checked on tool results.

| # | Behaviour (how H4 is read) |
|---|-----------|
| R1 | **Whole skill, paged to the end.** For a system, a user and an external skill: `read_skill({ ref })`, then `startLine: nextLine` while `nextLine` is not null, returns every line exactly once, in order (the concatenation of the pages is the skill text). |
| R2 | **A file in the folder, paged to the end.** For an external skill with a folder: `read_skill({ ref, file: "references/<name>.md" })` pages the same way. A system or user skill has no folder, and a `file` for it is refused with a message that says so. |
| R3 | **One section, by heading line number.** The `headings` of a read list every heading with its line number, level, text and the last line of its section. `read_skill({ ref, startLine: <heading line>, limit: <endLine - line + 1> })` returns exactly that section (the heading line to the line before the next heading of the same or a higher level, or the last line), paged to its end when it is longer than a page. Works for the skill body and for a file. |
| R4 | **Heading rule.** A heading is one to six `#`, then a space, at the start of a line, outside a fenced code block (backtick or tilde fence). Lines inside a fence, `#` with no space, seven or more `#`, and setext headings (`===`, `---` underlines) are not headings. |
| R5 | **Safe paths.** `file` stays inside the skill folder: traversal, absolute paths and symlinks that leave the folder are refused. External skill text is untrusted data (invariant 6): the heading list and each heading text are bounded by operator config. |

**Plan-specific additions** (they do not replace or weaken the above):

| # | Behaviour |
|---|-----------|
| R6 | A page is bounded by existing operator config (no literal), the result stays durable (`DURABLE_TOOL_NAMES`), and a repeat of the same read in a run returns a pointer, not a second copy (bug 2026/11/15/001 stays fixed). |
| R7 | The base skill text, `skill-authoring.md`, the evaluator and `CHANGELOG.md` describe the new shape (roadmap 5.1 step 6). |

## 3. Non-goals

- Outlines, size limits, creator warnings (removed by the owner, 2026-12-04).
- Addressing a section by heading path (rejected in ADR 020).
- Setext headings and HTML headings (not headings under ADR 020 §4).
- Changing `set_focus_skill` (it returns a whole body once, as plan 003 decided) or `load_skill` beyond what it inherits (it forwards to `read_skill`, so it returns the first page).
- Reading skill files with the file tools: they already work on the workspace path; this plan does not change them.
- Skill content in other repositories (plan 005), tool usage in tool descriptions (plan 006), H7.

## 4. Current state (verified in source on 2026-12-04)

`HEAD` is `dfde5818` (plan 003). Paths first; line numbers drift.

| Fact | Where |
|------|-------|
| `read_skill({ ref, refresh? })` finds the assigned skill (`findAssignedSkill`: source ref, slug or id), reads the whole body (`readSkillBody`) and returns it as `instructions`, with `ref`, `name`, `skillClass` and, for an external skill, the tool report. A skill not held gives `skill.not_assigned` with a message that points at `list_skills`. A repeat read of the same skill in the run returns `alreadyRead: true` (the tracker `hasRead(skill.id)`), unless `refresh: true`. No `file`, no lines. | `apps/worker/src/tools/read-skill.ts` |
| `readSkillBody`: a system or user skill's body is `skill.instructions`; an external skill's body is the installed `SKILL.md` without its frontmatter (`readInstalledSkillBody`: `.agents/skills/<dir>/SKILL.md`, then `stripFrontmatter` and `trimStart`), installed now when missing. A failed install or an unavailable skill is reported, never hidden. | `apps/worker/src/tools/skill-body.ts`, `external-skill-startup.ts` |
| The focus block in the prompt uses the same body (stripped), so line numbers of the body match what the agent sees in its prompt. | `skill-prompt.ts` |
| `read_file_lines` pages whole lines with `readLinePage(absolutePath, { startLine, limit?, maxChars })` and returns `startLine`, `endLine`, `totalLines`, `nextLine`, `truncated`, `lineCut`, `hint`, `content`. It streams the file by `streamLines` (lines split on `\n`, terminator kept) and scans to the end so `totalLines` is exact. A first line longer than `maxChars` is cut. Reading **in-memory text** (a system or user skill) is not supported: `streamLines` takes a path. | `apps/worker/src/tools/file-text.ts`, `read-file-lines.ts` |
| File limits are operator config `agentRuntime.tools.files`: `readDefaultChars` (50,000), `readMaxChars` (500,000, the largest page an agent may ask for), `maxFileBytes` (16 MiB). The agent container reads them from `AGENT_RUNTIME_CONFIG_JSON` (`getFileToolLimits`). The schema refuses a config whose `readDefaultChars` is above `readMaxChars` (a `tools.files` refinement), so the default page can never pass the maximum. | `packages/domain/src/config/schema.ts`, `config/default.yaml`, `file-limits.ts` |
| Path safety for workspace paths: `resolveWorkspacePath(root, relative)` refuses an absolute path, a path that normalises to `..`, and a path whose real path (symlinks resolved, nearest existing ancestor for a missing leaf) is outside the real root. It returns the unresolved candidate, so a read after the check re-follows symlinks. `resolveReadableFile` adds the regular-file and `maxFileBytes` checks, but is relative to the workspace root, not to a skill folder. | `apps/worker/src/tools/workspace.ts`, `file-access.ts` |
| `read_skill`, `load_skill` and `set_focus_skill` are in `DURABLE_TOOL_NAMES`: their results are never truncated within a run. | `apps/worker/src/structured-tool-loop.ts` |
| `agentRuntime.skillIndex.descriptionMaxChars` (plan 003) is the precedent for a bound on third-party text: schema default and ceiling plus `config/default.yaml`. | `schema.ts` `SkillIndexConfigSchema` |
| The base skill text names `read_skill` as "read the full instructions" and tells the agent not to read a skill shown in full in its prompt. | `packages/domain/src/skills.ts` (`BASE_SKILL`) |
| The skill tools' read tracker is a per-conversation set of skill ids (`skill-read-tracker.ts`), cleared at the start of a run's scout and judge. `set_focus_skill` also reads it (`hasRead(skill.id)`). | `apps/worker/src/skill-read-tracker.ts`, `set-focus-skill.ts` |
| `docs/bug-reports/`: **2026/11/15/001** (a repeat read duplicated the body in the history; the pointer keeps it fixed, so any new paging must keep a repeat of the same read a pointer). **2026/11/14/002** (durable results are not truncated) and **2026/11/14/003** (`ext:` refs are normalised) stay valid and are not touched. | searched 2026-12-04 |
| `git log` of `read-skill.ts`, `skill-body.ts`, `file-text.ts` and `read-file-lines.ts`: no fix that interacts beyond plan 003 (`dfde5818`) and the bug 2026/11/15/001 fix (`f627d76e`). | `git log` |

**Differences from the stub.** (1) The stub says to add a page-size budget in `defaultBudgets`; the existing file-read limits already are operator config with the same role, see decision S3. (2) The stub has `read_skill` and `read_file_lines` share "line paging": `readLinePage` reads a path only, so it gains an in-memory line source (section 5.2).

## 5. Design

### 5.1 The tool

`read_skill({ ref, file?, startLine?, limit?, refresh? })`:

| Parameter | Meaning |
|-----------|---------|
| `ref` | As today. |
| `file` | A path inside the skill folder, for example `references/discovering-sources.md`. Omitted (or `SKILL.md`): the skill body. Only an external skill has a folder. |
| `startLine` | First line, counting from 1. Default 1. Pass back `nextLine` to continue. |
| `limit` | Number of lines. Default: as many whole lines as fit in one page. |
| `refresh` | As today: return again a read already made in this run. |

Result (success, skill available):

```
{ ref, name, skillClass, available: true,
  file?,                         // only when a file was read
  startLine, endLine, totalLines, nextLine,   // nextLine null when the page reaches the end
  truncated,                     // nextLine !== null (or a line was cut)
  lineCut?,
  content,                       // the lines exactly as in the text (line endings kept, no numbers)
  headings: [{ line, level, text, endLine }],
  headingsTruncated?: true,      // the list was cut at the operator limit
  hint?,                         // how to continue
  ...tool report                 // external skill, first page of the body only
}
```

Errors: `skill.not_assigned` (the message lists the refs the agent holds), `skill.no_files` (a system or user skill, or an external skill that is unavailable), `skill.file_invalid_path`, `skill.file_not_found`, `skill.file_not_text`, `skill.file_too_large`, `validation.invalid_params`. An unavailable skill stays a success with `available: false` and a message, as today.

A section is read with `startLine: <heading line>` and `limit: <endLine - line + 1>`. If the page is cut by the character cap before the limit is used up, `nextLine` points inside the section, and the hint says which `startLine` and `limit` continue it. A page that ends at the section end has `nextLine` pointing at the heading after it (the file goes on), which the agent can ignore.

### 5.2 Line paging (reuse, not a second pager)

`file-text.ts` gets one change: `readLinePage` is split into `readLinePageFrom(lines, options)`, which takes any (async) iterable of `LineInfo`, and `readLinePage(absolutePath, options)` calls it with `streamLines`. A new `linesOfText(text)` yields the same `LineInfo`s for an in-memory string with the same rules (split on `\n`, terminator kept, empty final segment is not a line). `LinePageOptions` gains an optional `onLine` observer, so the heading scan runs in the same pass as the page read (a file is streamed once). The existing tests of `readLinePage` stay and must pass unchanged.

### 5.3 Heading scan (pure)

New `skill-headings.ts`: `createHeadingScanner({ maxHeadings, headingMaxChars })` with `push(line)` and `finish(totalLines)`.

- **Fence:** a line of up to any leading spaces or tabs, then three or more backticks or tildes opens a fence (a backtick fence whose info string contains a backtick is not a fence: that is inline code). A line of the same character, at least as long as the opener, with only whitespace after it, closes it. A fence that is never closed runs to the end of the text (CommonMark). Lines inside a fence are never headings.
- **Heading:** the line starts with one to six `#` and then a space, at column 0 (no indent). Text is the rest, trimmed, with an optional closing run of `#` removed, cut at `headingMaxChars` code points with an ellipsis. Seven or more `#`, `#` with no space and `#` inside a fence are not headings. Setext underlines are not supported (ADR 020 §4 names ATX headings only).
- **Section end:** a heading's `endLine` is the line before the next heading of the same or a higher level (smaller or equal level number), or `totalLines`. Open headings are kept per level, so memory is bounded by the list limit and six open levels, whatever the file.
- **Bound:** the first `maxHeadings` headings are returned and `headingsTruncated` says so; their `endLine` values are still exact because the scan reads the whole text.

### 5.4 Where the text comes from, and path safety

`skill-body.ts` grows `openSkillText(skill, ctx, file?)`:

- No `file` (or `SKILL.md`): the body, as `readSkillBody` returns it today (a string, with the same install-if-missing and unavailable handling).
- `file` on a system or user skill: refused (`skill.no_files`).
- `file` on an external skill: the skill is made available first (the same install-if-missing path), then `resolveSkillFile(skillDir, file)` in a new `skill-files.ts`:
  1. Reject an empty path, a NUL byte and an absolute path.
  2. `resolveWorkspacePath(skillDir, file)`: rejects a path that normalises to `..` and any real path outside the skill folder's real path (the symlink check).
  3. `realpath` of the result is what is read, so a link swapped after the check is not followed.
  4. `stat`: must be a regular file (not a directory, FIFO or device) of at most `tools.files.maxFileBytes`.
  5. The first 8 KiB must hold no NUL byte (a text file), else `skill.file_not_text`. Text is decoded as UTF-8 by the same streaming decoder as the file tools.

  The skill folder is `dirname(installedSkillMdPath(workspaceRoot, sourceRef))`.

### 5.5 Limits

- **Page size:** one page is at most `tools.files.readDefaultChars` characters, taken from the existing file-tool limits (the schema keeps it at or below `readMaxChars`, the operator's ceiling). The agent cannot raise it (ADR 020 §4: `limit` is a number of lines, capped by a page size in operator config). No new page limit and no literal. See decision S3.
- **Heading list:** new operator config `agentRuntime.skillRead.maxHeadings` (default 200, ceiling 1000) and `agentRuntime.skillRead.headingMaxChars` (default 120, ceiling 500), in the schema and `config/default.yaml`. Third-party heading text is untrusted (invariant 6), so the list and each entry are bounded and a cut is marked. The agent container reads them from `AGENT_RUNTIME_CONFIG_JSON` like `tools.files`. No env var, so no `.example` change.
- **Files:** `maxFileBytes` (existing) bounds a file read.

### 5.6 Repeat reads

The tracker keeps its interface. `read_skill` marks the key `skillId + file + startLine + limit` of every page it returns, and answers the same request again in the same run with the pointer (`alreadyRead: true`), unless `refresh: true`. A different page or section of the same skill is a new read. When a read returns the whole body (no `file`, from line 1, `nextLine` null) it also marks the plain skill id, which `set_focus_skill` checks, so that call behaves as before.

### 5.7 Reading a skill that is already in the prompt, and the name or ref error

Decisions S1 and S2 (section 9): no change in what is returned for a skill that is in the prompt, and a name is not accepted; the error lists the refs the agent holds.

## 6. Phases

Each phase ships on its own and leaves the system working (invariant 7).

### Phase 1: line paging over text, heading scan, config (no behaviour change)

- `readLinePageFrom`, `linesOfText`, `onLine` in `file-text.ts`; `skill-headings.ts`; `SkillReadConfigSchema`, `config/default.yaml`, `getSkillReadLimits()`.
- **Exit:** unit tests for paging over text, the heading scan and the config pass; the existing `file-text` and file tool tests pass unchanged; `read_skill` is untouched.

### Phase 2: files and path safety

- `skill-files.ts`, `openSkillText`.
- **Exit:** tests for a valid file, traversal, absolute path, symlink escape, a directory, a binary file, a missing file and a system skill.

### Phase 3: the tool

- New `read_skill` shape (5.1, 5.6), `load_skill` description, tool metadata description, `not_assigned` message with refs.
- **Exit:** worker tests for R1 to R6 pass.

### Phase 4: documents and checks

- Base skill text, `skill-authoring.md`, the evaluator (P8 and a line), `CHANGELOG.md`, `config` comments.
- **Exit:** links resolve; no document restates a rule it can link to.

### Phase 5: verify

- `pnpm build`, `pnpm lint`, `NODE_ENV=test pnpm test`; `pnpm test:integration` only if DB code changed (it does not, so it is not run unless something changes).
- Live R1 to R5 on the running stack (section 7.2), then the measurement row only if an evaluation was run (roadmap 5.1 step 7).

## 7. Tests

### 7.1 Automated

| Layer | Test |
|-------|------|
| `file-text` | `linesOfText` matches `streamLines` for the same text (terminators kept, no empty final line, `\r\n`, no trailing newline, empty text). `readLinePageFrom` over text: pages reach the end and their concatenation is the text; `limit`; the character cap stops before a line that does not fit; a first line longer than the cap is cut and `nextLine` follows; `startLine` past the end; `onLine` sees every line once. `readLinePage` over a file is unchanged. |
| headings | Plain ATX headings with levels 1 to 6. `#` with no space, seven `#`, and an indented `#` are ignored. A heading inside a backtick fence and inside a tilde fence is ignored; a longer closing fence closes; a shorter or different-character line does not; an unclosed fence hides the rest; an inline run of three backticks on one line is not a fence. Setext underlines are not headings. A closing `#` run is stripped; text is cut at `headingMaxChars` with an ellipsis. Section ends: same level ends the section, a lower level (deeper) does not, a higher level (smaller number) does, the last section ends at `totalLines`, a skipped level (`#` then `###`). `maxHeadings` cuts the list and sets `headingsTruncated`, and `endLine` values stay exact. |
| config | Schema defaults and ceilings of `agentRuntime.skillRead`; `default.yaml` parses; `getSkillReadLimits()` reads the env JSON and falls back to the defaults. |
| `skill-files` | Valid `references/x.md`; `../` traversal; `references/../../x`; an absolute path; a symlink inside the folder that points outside (file and directory); a symlink that stays inside; a directory; a missing file; a NUL byte in the path; a binary file; a file over `maxFileBytes`. |
| `read_skill` | System, user and external body: first page, `nextLine`, paging to the end, concatenation equals the text (R1). External `file` read and paged (R2). A system skill with `file` is refused. A section by heading line and `limit` returns exactly the section (R3), also for a file, and a section longer than a page continues with the hint's `startLine` and `limit`. The heading list is on every page; the pointer on a repeat of the same request; `refresh`; a different page is not a pointer; the whole-body read marks the skill id for `set_focus_skill`. `not_assigned` lists the held refs; an unavailable external skill; an external skill not yet installed is installed then read; the install failure; `startLine` past the end; validation errors. |
| `load_skill` | Still returns the first page of a skill it adds. |
| `set_focus_skill` | Unchanged tests pass. |

### 7.2 Live checks (H4), on the running system

Boundary on 8080, `WEB_PORT=8090 EXTRA_COMPOSE_FILES="-f docker/xstack.override.yml" scripts/shell/run/build-and-run.sh` (it rebuilds the agent image; never `reset-and-run.sh`). The external `job-search` skill with its folder is installed from GitHub (the owner pushed the skills commits on 2026-12-04, later `origin/main` = `0fc06d5` in `openaidom-skills` and `2cdb637` in `traderton-skills`; the stack uses `herobids-agent:latest`, no local-skills image). A fresh `AGENT_NAME` per test agent, `anthropic/claude-haiku-5.5`.

| Route | What |
|-------|------|
| A (no LLM, no agent) | The built tool executed inside the agent image (`docker run --rm`), against a real installed skill folder (`npx skills add openaidom/skills/job-search` with the installer of that image), the real `SYSTEM_SKILLS` and the real text of a user skill from the dev database. Whole skill, one section by heading line number, and a `references/*.md` file, each paged to the end with `limit` small enough to force several pages, for a system, a user and an external skill. Evidence: the tool results (concatenation equals the source text, byte for byte, sections equal the source slice). |
| B (one real agent run) | One test agent with a goal that makes it call `read_skill` once for a section and once for a file in its first tick, then stop. Evidence: the saved tool results of the run. Only if A leaves a question about the real runtime wiring (`skillSession`, durable results, the model-facing schema). |

Cost control (roadmap 8.1, the Unit 002 lesson): after **every** agent stop, `docker ps` shows no `herobids-agent-<id>`, `agent_runtime_sessions.status` is `stopped`, and no new `llm.input_tokens` events appear in `billing_usage_events`, before the next step or any delete.

## 8. Risks

| Risk | Mitigation |
|------|------------|
| A model reads a whole skill by paging and wastes context. | The page is at most the existing read limit (50,000 characters by default) and the heading list says where a section is. Measured numbers are in section 11. |
| A third-party skill has thousands of headings or one huge heading. | `maxHeadings` and `headingMaxChars` (config, ceilings); the scan keeps O(limit) memory. |
| A third-party skill links `references/x.md` to a file outside the folder. | Real-path check, read through the real path, regular files only, text only, size cap. |
| Line numbers of an external skill's body differ from the raw `SKILL.md` (frontmatter removed). | Body line numbers match what the prompt shows for the focus skill and what `read_skill` returns; the result does not claim to be the raw file. `file: SKILL.md` is the same body. |
| A line longer than a page. | Cut and flagged (`lineCut`), as `read_file_lines` does; skill text with such a line is unusual. |
| A heading-looking line inside an indented code block or HTML block is listed. | The scan follows ADR 020 §4 (fenced code only). Accepted. |
| The first read of a long skill costs a heading list on every page. | Bounded by config; about 70 characters per heading measured in §11 (structure included). |

## 9. Decisions (roadmap 5.2)

| # | Decision | Options and reason | Reversible |
|---|----------|--------------------|------------|
| S1 | **No pointer for a skill that is already in the prompt.** `read_skill` returns the lines of a harness or focus skill like any other; the repeat-in-a-run pointer stays. | Plan 003's question. A pointer for in-prompt skills would make H4 ("any assigned skill") untestable for the focus skill and would add a second rule (what counts as "in the prompt" at this moment: the focus can change mid-run). The one observed re-read (about 22k characters, twice) was before the base text said not to; the next evaluation had none. With lines and sections, a re-read of part of a skill is also cheap. Least change that meets H4 and ADR 020 §4. Revisit if an evaluation shows the re-read again. | Yes |
| S2 | **A display name is not accepted; the `not_assigned` error lists the refs the agent holds.** | Plan 003's question. Resolving a name adds a lookup rule (unique, case, collisions with slugs, names of skills with the same name) and is a user-visible behaviour change; the error with the refs lets the model recover in one call, with no new rule. The list is the refs already shown in the prompt's index, one per held skill. | Yes |
| S3 | **Page size reuses `tools.files.readDefaultChars` (the schema keeps it at or below `readMaxChars`). No new page limit.** | ADR 020 §7 asks for a page size in operator config with a ceiling, no literal, and names `defaultBudgets` and the runtime profiles as the place. `defaultBudgets` carries per-run loop budgets that the agent container does not hand to tools; the file-read limits are operator config (`agentRuntime.tools.files`), already read by the container for the same job (a page of whole lines), and `readMaxChars` is their ceiling, enforced by the schema. **Interpretation recorded:** §7's requirement (operator config, ceiling, no literal) is met; its named location is not used. A separate skill-page budget can be added later with no change to the tool. | Yes |
| S4 | **Two new limits, for the heading list only:** `agentRuntime.skillRead.maxHeadings` (200, ceiling 1000) and `headingMaxChars` (120, ceiling 500). | Invariants 4 and 6: third-party text must be bounded, and a limit is operator config. `skillIndex.descriptionMaxChars` is the precedent. | Yes |
| S5 | **Body line numbers are those of the text the prompt shows (frontmatter removed).** `file: SKILL.md` means the body. | One numbering for the prompt, the body and the heading list. Raw `SKILL.md` line numbers would differ by the frontmatter length. | Yes |
| S6 | **Fences:** backtick and tilde fences, any leading whitespace, closing needs the same character, at least the opener's length and nothing after; an unclosed fence runs to the end. Headings only at column 0. | Skills put fenced blocks inside list items (indented), so an indent limit would miss them; the heading rule follows the ADR's "one to six `#` and a space". A tab or an indented `#` is not a heading. | Yes |
| S7 | **Heading entry:** `{ line, level, text, endLine }`. | `endLine` lets the agent compute `limit` for a section, so the ADR's `{ startLine, limit }` interface is enough and no `section` parameter is added. | Yes |
| S8 | **Result key `content`** (as `read_file_lines`), not `instructions`. | One name for the text across the file and skill tools. Tests, the evaluator and the descriptions are updated. | Yes |
| S9 | **A repeat is the same request, not the same skill.** The pointer is keyed by skill, file, `startLine` and `limit`. | A page or a section of a skill already read in part is new content. Keeps bug 2026/11/15/001 fixed (the repeat call it described is the same request). | Yes |
| S10 | **Files must be text and at most `maxFileBytes`.** | A binary asset would put replacement characters in a durable result. | Yes |
| S11 | `load_skill` is unchanged in parameters and returns the first page. | It exists to add and read; paging is `read_skill`. | Yes |
| S12 | The rollout guide's dark-ship rule does not apply, as for plans 001 to 003 (it covers runtime placement and capabilities; the roadmap records no flag). | n/a | n/a |

## 10. Unverified at planning time (resolved items are answered in section 11)

- Whether the installed skill folder `.agents/skills/<dir>` is a real directory or a symlink to another location in the agent image (the check uses real paths either way; live route A reads what is there).
- The size of the durable results across a long run (section 11 reports numbers once measured).
- Whether a model uses the heading list to read one section (behaviour; H7 and plan 005 own the effect).
- Whether `maxHeadings` 200 is right for the longest skill in `openaidom-skills` and `traderton-skills` (measured in section 11).

## 11. Result of the checks

Run on 2026-12-04. Build under test: `herobids` HEAD `dfde5818` plus this unit's uncommitted tree, `herobids-agent:latest` rebuilt at 17:51 CET by `build-and-run.sh` (boundary on 8080 first, `WEB_PORT=8090`, xstack overlay; the worker runs with `AGENT_IMAGE=herobids-agent:latest`). The earlier implementer run was interrupted: its edits were read, tested and reviewed here (the working tree held a complete implementation of phases 1 to 4 with 135 passing tests; nothing was reverted). An independent code review of the tree found one HIGH and several smaller problems, fixed below.

### Phases

| Phase | State |
|-------|-------|
| 1 line paging over text, heading scan, config | Done (`linesOfText`, `readLinePageFrom`, `onLine` in `file-text.ts`; `skill-headings.ts`; `agentRuntime.skillRead` in schema and `config/default.yaml`; `getSkillReadLimits()`). Existing `file-text` and file tool tests unchanged and green. |
| 2 files and path safety | Done (`skill-files.ts`, `readSkillFile` in `skill-body.ts`). |
| 3 the tool | Done (`read_skill` shape of 5.1, repeat pointer of 5.6, `load_skill` description, `not_assigned` lists the refs held). |
| 4 documents and checks | Done: base skill text (`BASE_SKILL`), tool descriptions, `skill-authoring.md`, evaluator P8 and D1, `CHANGELOG.md`. |
| 5 verify | Done, see below. |

### Automated

All run with a clean environment (`env -i`; a shell that had sourced `.env.ops.dev` made 71 config tests fail on a leaked `API_BASE_URL`, not a code problem).

| Command | Result |
|---------|--------|
| `pnpm build` | PASS |
| `pnpm lint` | PASS (note: the root `tsc --noEmit` does not type-check `apps/worker` unused imports; `pnpm build` caught an unused `resolveFocus` import that `pnpm lint` did not) |
| `NODE_ENV=test pnpm test` | PASS: 518 files passed, 57 skipped; 11,027 tests passed, 961 skipped (after the review fixes) |
| `pnpm test:integration` against throwaway Postgres 17 (migrated, 98 migrations) and Redis 7, containers `hb-004-pg` and `hb-004-redis`, removed afterwards | PASS: 20 files, 285 tests. Includes `agent-focus-skill.integration.test.ts` (a user's removal of the focus skill removes the focus: H3 sub-check still passes) and the new broker tests (owner decision, plan 003 C15). |

Focused tests added or extended by this unit: `skill-headings.test.ts` (24: levels, `#` without a space, seven `#`, indented, headings in backtick and tilde fences, longer and shorter closing fences, unclosed fence, inline triple backticks, setext, closing `#` run, cut at `headingMaxChars`, section ends, `maxHeadings`, a million-space heading in linear time, lone `\r` and U+2028), `skill-files.test.ts` (15: traversal, absolute, NUL, symlink out of the folder for a file and a directory, symlink inside, folder that is itself a symlink, directory, missing, unreadable, binary, oversized), `file-text.test.ts` (`linesOfText` equals `streamLines`, `readLinePageFrom`, `onLine`), `read-skill.test.ts` (54), `load-skill.test.ts`, config schema and `default.yaml` tests, `skills.test.ts` (base text).

### Live checks (H4), on the running system

Route used: **A, extended** (no LLM). The built `read_skill` tool was executed **inside the agent image** (`herobids-agent:latest`, node 22, the same `dist/`), with `AGENT_WORKSPACE_ROOT=/workspace`, against: the real `SYSTEM_SKILLS` and `BASE_SKILL` of `@herobids/domain`; a real user skill created through `POST /skills` and read back from the dev database (`skill_revisions.instructions`, 6,166 characters, 173 lines, 12 headings; deleted afterwards); and the real `openaidom/skills/job-search` installed from GitHub (`skills-lock.json`: commit `9eb75aed13369d189894da78cb33a8a6604a2bc9`, `sourceType: github`) with its two `references/*.md` files. Script: a throwaway `/tmp/hb004/live-check.mjs` (not committed), run twice: first inside the running test agent `hb004-github-verify` (plan 001 section 14.1) and again, after the review fixes, on the final image with `docker run --rm` and a fresh install by the image's own installer. Both runs: **55 PASS, 0 FAIL**. Route B (a real agent run that calls `read_skill`) was not run: the one real tick of the agent used `search_files`, `write_file` and others but never `read_skill`, and route A answered the wiring questions (the model-facing JSON schema was printed and is valid).

| Check | Result | Evidence |
|-------|--------|----------|
| R1 whole skill, paged to the end, system, user and external | PASS | For each of the 10 system skills (harness and capability; 506 to 9,969 characters), the user skill and the external `job-search` body (21,664 characters, 170 lines): pages followed by `nextLine` until null, in three modes (default page; `limit` 20 lines; page capped at 1,500 characters). The concatenation equals the source text byte for byte, and the last page has `nextLine: null`. `system/base` took 8 pages at 1,500 characters; `job-search` 9 pages at 20 lines and 17 at 1,500. |
| R2 file in the folder | PASS | `references/discovering-sources.md` (32 lines) and `references/finding-and-validating-listings.md` (53 lines), each paged to the end in the same three modes, equal to the file on disk. `file: SKILL.md` returns the body. A system and a user skill with `file` return `skill.no_files` with a message that says they have no files. |
| R3 one section by heading line number | PASS | For every heading of every text (the 21 headings of the job-search body, 4 and 5 of the two reference files, 12 of the user skill): `startLine: line`, `limit: endLine - line + 1` returns exactly the source slice of that section, also when the page is capped to the longest line plus 10 characters, so a section is cut and continued with the hint's `startLine` and `limit` until its end. 0 wrong in 42 sections times two page sizes. |
| R4 heading rule | PASS | The heading list (line, level, end line) equals the one of an independent finder written in the check script (fences, `#` rule, section ends) for all texts. Unit tests cover the cases that the real texts do not contain (backtick and tilde fences, `#` without space, seven `#`). A real text with no headings (all 10 system skill bodies) returns an empty list and the page still reaches the end. |
| R5 safe paths | PASS | On the real installed folder: `../../../etc/passwd`, `/etc/passwd`, `references/../../../../etc/passwd`, `..`, a blank path give `skill.file_invalid_path`; a missing file and a directory give `skill.file_not_found`; a symlink in the folder to `/etc/passwd` and a symlinked directory `escape -> /etc` give `skill.file_invalid_path`; a symlink that stays inside the folder is read. The links were removed afterwards. |
| R6 repeat pointer, bounded page | PASS | The same request twice returns `alreadyRead: true` without lines; another page and `refresh: true` return lines. A page is the operator's `readDefaultChars`, tested at 50,000 (default) and smaller. `read_skill` stays in `DURABLE_TOOL_NAMES` (unchanged). |
| S2 a name is not a ref | PASS | `read_skill({ ref: "job-search" })` returns `skill.not_assigned` with "Your skills: openaidom/skills/job-search, system/base, system/..." (the refs the agent holds). |

Cost control (roadmap 8.1), after the only agent stop of this session (plan 001 section 14.1): `docker ps` shows no `herobids-agent-*`; `agent_runtime_sessions.status = 'stopped'`; `llm.input_tokens` unchanged at 10 events and 68,731 tokens. The post-fix live run used `docker run --rm` (no agent, no session, no LLM). No evaluation was run, so there is **no row in roadmap section 8.2**.

### Numbers: how large durable results get

Measured with the real texts above (a `read_skill` result is durable: never truncated within a run):

| Read | Result size (characters of JSON) | Of which content / heading list |
|------|----------------------------------|----------------------------------|
| `job-search` body, one default page | 23,554 | 21,664 / 1,484 (21 headings) |
| `references/discovering-sources.md` | 4,268 | 3,700 / 265 (4 headings) |
| `references/finding-and-validating-listings.md` | 6,643 | 5,930 / 362 (5 headings) |
| The body and both files, each read once | 34,465 | |
| The same body read in pages by `limit` (the heading list repeats on each page) | default 1 page 23.5k; 100 lines 2 pages 25.3k; 40 lines 5 pages 30.6k; 20 lines 9 pages 37.7k | overhead 1.9k, 3.6k, 8.9k, 16.0k over the 21.7k of content |

- **The real corpus is small.** Both skill repositories (12 markdown files: 10 `SKILL.md` and 2 references) hold 77,357 characters in all. The largest file is the `job-search` body (21,664 characters, 170 lines); the most headings in one file are 23 (`job-application`, 13,157 characters) against the limit of 200; the longest line is 1,172 characters. No file comes near `readDefaultChars` (50,000) or `maxHeadings`. The larger system skills are 9,969 (`base`) and 7,186 (`long-running-task`) characters.
- **Bounds.** One result is at most `readDefaultChars` (50,000) of content plus a heading list of at most `maxHeadings` (200) entries of at most `headingMaxChars` (120) characters plus about 30 of structure: at most about 30,000 characters of list, so about 80,000 characters per result in the worst case, and 1.9k at the size of the largest real skill. A repeat of the same request is a pointer of a few hundred characters. A run's durable growth is therefore bounded by the number of different pages and sections it reads, which for the real corpus is at most 34k characters for the whole `job-search` skill, against the 22k of the old whole-body read (twice in one evaluation).
- **Finding (owner decision, section 12):** the heading list is returned with every page, as ADR 020 §4 says ("every read returns the file's headings"), so reading a skill in many small pages repeats it (a 9-page read costs 16k characters more than a 1-page read). The model reads by section, not by page, if it follows the base text, so this is a cost of small pages only.

### Decisions made in this continuation (roadmap 5.2)

S1 to S12 above stand. The two questions that plan 003 left are answered by S1 (no pointer for a skill that is already in the prompt: the lines are returned like any other read, the repeat-in-a-run pointer stays) and S2 (a display name is not accepted; the `not_assigned` error lists the refs the agent holds). Live evidence for S2 is in the table above. S3 (page size reuses `tools.files.readDefaultChars`, with `readMaxChars` as the ceiling the schema enforces; no new page limit) records the answer to "reuse the file-tool limits if ADR 020 §7 allows": §7 asks for operator config with a ceiling and no literal, and names `defaultBudgets` as the place; the requirement is met, the named place is not used, and a separate budget can be added later without changing the tool.

| # | Decision | Options and reason | Reversible |
|---|----------|--------------------|------------|
| S13 | Heading text is parsed in linear time: the closing `#` run is stripped by a backwards scan, not by a regex, and the heading regex uses `[\s\S]` so a lone `\r` or U+2028 does not hide a heading. | Review finding (HIGH): `/[ \t]+#+$/` backtracks quadratically on a long run of spaces in third-party text (measured 5 s for 80k spaces, a hang for a megabyte line). A test now runs two heading lines of a million spaces each in under 500 ms. | Yes |
| S14 | `resolveSkillFile` reports a file that vanishes or cannot be opened after the path check as `skill.file_not_found` and never throws. | Review finding (MEDIUM). AGENTS.md: public functions do not throw. | Yes |
| S15 | Not changed, recorded: the file is checked by real path and then opened by path (not by one open handle with `O_NOFOLLOW`), so a link swapped in between the check and the read could be followed. | Review finding (LOW). The folder is inside the agent's own workspace and the agent can already read any workspace path with the file tools, so nothing new is exposed. Opening once with a handle is the fix if the folder ever holds data the agent must not read. | Yes |

### Not verified

- A real model using the headings: no evaluation was run (not asked for; H7 belongs to plan 005). Evaluator check P8 now describes what to look for, and has not been exercised.
- `read_skill` called by a model in a running agent (route B). The wiring `skillSession`, `DURABLE_TOOL_NAMES` and the model-facing JSON schema are unchanged from plan 003 or printed and valid, and 373 calls of the built tool ran in the real image.
- 4 of the 10 published `SKILL.md` files have no `#` heading at all (`crypto-trading`, `crypto-bot-management`, `crypto-ict-swing-trading`, `crypto-risk-monitoring`, all in `traderton-skills`): for them the heading list is empty and the agent reads pages. Home: plan 005 (content restructure) and `traderton-skills`.

## 12. Follow-ups, each with a home

- **Owner decision (Low):** return the heading list only on the first page of a read (`startLine` 1) or when asked, to stop it repeating on every page. ADR 020 §4 says every read returns it; changing that is an ADR amendment. Numbers in section 11.
- Skill content with headings, the focus skill as a hub, and `references/` file names: plan 005.
- Opening a skill file once by handle (S15): when skill folders can hold data the agent must not read.
