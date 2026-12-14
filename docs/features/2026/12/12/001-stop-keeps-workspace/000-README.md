# PROGRESS OF docs/features/2026/12/12/001-stop-keeps-workspace/001-plan.md in branch feat/redesign-stop

## Done

**Plan:** `001-plan.md` has resolved decisions 1–11, the item statuses, and an Outstanding Issues list.

**Item 1 (Shutdown rename and gated Delete): built and tested, not committed.**
- The `herobids` repo has 58 changed or untracked entries. They are the item 1 code, two migrations (0098, 0099), and the plan folder.
- Delete now runs its checks first, then Shutdown, then waits up to 45s for the worker to confirm removal, then purges. A timeout returns 503 and keeps the rows.
- Fail-fast: Start, Edit, Update, PATCH, connection changes, go-live and Telegram grant/revoke all return 409 during a Delete. A failed Delete keeps the block until a retry succeeds, and the response carries a warning.
- Unit and DB-backed integration tests passed on the final code. Two `capability-policy` rate-limit tests fail, and the implementer says they also fail on the baseline.
- Nginx `/api/` timeout is back to the original 60s.
- The last review found one High and I accepted it as a documented gap. If the database refuses the failed-state write twice, the block expires after 10 minutes.

## Left

1. **Items 2–5 not started.**
   - 2: New Stop that rebuilds the container and keeps the workspace.
   - 3: Start rebuilds from the database and restores the retained workspace.
   - 4: Sweeps and cleanup must not discard a stopped agent's retained container.
   - 5: Telegram `/stop` becomes the new Stop, with docs and copy in en, ar and hi.
   - The earlier estimate was about 2–3 weeks. Item 1 alone took far longer than its 2-day estimate, so treat that number as unreliable.
2. **Plan cleanups.** The plan has two items labelled M2, and the Decision 11 text still describes failures as 5xx only.
3. **Not verified:**
   - Manual Docker and Nomad runs of the flow.
   - The UI, since the Stop buttons are gone and Delete is shown only for stopped or crashed agents until item 2.
   - Arabic and Hindi warning text, which needs a native speaker.
   - The Playwright e2e suite, which needs a live stack.
4. **Environment check.** `docker ps` now shows no containers, including the other project's Redis and Postgres that were running earlier. I haven't touched them. Please check that project, because I can't tell whether it was affected.