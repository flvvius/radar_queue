# Queue Radar agent rules

**Finishing this hackathon build is extremely time-sensitive.** Keep both writing and running tests limited. Ship the smallest complete change for the assigned behavior. Avoid speculative refactors, broad formatting, unrelated cleanup and dependency changes.

## Before writing

1. Work inside the `radar_queue` Git root. Read the relevant parts of `RADAR_QUEUE_ASSESSMENT.md` and `IMPLEMENTATION_PLAN.md`. Inspect the current code before assuming a finding is still open.
2. Check `git status -sb`, `git worktree list`, `git branch -avv` and recent remote commits. Check open PRs and active tasks when available. Compare overlapping branches with `git diff --name-only HEAD...<ref>`. Local status cannot show a colleague's unpublished work.
3. Use **one writer per file** across all parallel tasks. The coordinator assigns a named owner, exact paths, interface and completion condition before dispatch. Include new files, tests and CSS. Read other files freely. An assignment never grants permission to replace existing unrelated edits.
4. The coordinator records active assignments in the shared task list or `agent-claims.md` under `git rev-parse --git-common-dir` for local worktrees. Only the coordinator writes that list. Check the list before starting. On separate machines communicate the path list in the shared task or PR. If ownership is unclear, work on a disjoint file first and flag the conflict. Don't use this tracked guidance file as a live lock.
5. Recheck the diff before applying a patch and before handoff. If a file changed under you, preserve those changes and coordinate a handoff. Never reset, stash, clean, switch branches, force-push or discard another contributor's work to make a task easier.

## Integration boundaries

- Reserve one explicit owner each for `server/store.ts`, `server/sqlite.ts`, `server/app.ts`, `src/lib/radar-client.tsx` and `src/engine/types.ts`. Split new behavior into focused modules. Send requested contract changes and the intended caller to the owner rather than editing the same file in parallel.
- Keep map geometry, generated site files, venue IDs and QR venue indices stable. Check for the Nibiru site branch and in-flight map work before touching those surfaces. Keep separate feature styles local.
- Only the designated integrator edits package manifests, lockfiles, global CSS, routing, shared tests, CI or deployment config. No concurrent installs, builds, dev servers on the same port or writes to a shared SQLite file. Use in-memory or isolated temporary databases.
- Keep public venue data separate from private passes and squad data. Preserve signed QR compatibility, offline operation, capacity and sponsor budget constraints. Mark simulated demand and revenue clearly. Never commit credentials or personal data.

## Frequent commits and pushes

- Commit and push small, coherent changes as soon as they pass a focused check. Aim for a checkpoint every 5–10 minutes during active work and at each handoff so other agents can build on the latest changes. If a change is incomplete, share its status and outstanding dependencies instead of pushing broken code.
- In a shared checkout, **one coordinator handles Git writes**. Send ready paths and a short summary to the coordinator at each checkpoint. The coordinator stages only those paths, inspects the staged diff and pushes promptly. Agents with their own authorized branch and checkout commit and push their own work there.
- Fetch before integrating a checkpoint. If the remote has advanced, inspect the incoming paths and coordinate conflicts with their owners before retrying. Never force-push. Share the branch, commit hash and any interface changes after pushing.

## Verification and handoff

- Prefer one existing focused test or a short direct check. Add a small regression only for a material new invariant or failure. Avoid duplicate tests, broad suites, repeated builds, coverage runs and long browser sessions. Preserve existing tests and report failures honestly.
- For Node on Windows use `node --experimental-sqlite --no-warnings node_modules/vitest/vitest.mjs run <file> -t "<case>"` if the shell cannot parse POSIX scripts. The integrator runs one combined typecheck/build when shared interfaces change and a brief demo-path check where necessary.
- Report changed files, integration points, commands and results, remaining risks and any requested follow-up. Release ownership explicitly. Leave committing, publishing and branch integration to the coordinator unless the task specifically delegates them. Never stage unassigned files.

## Progress page

`/progress` is an internal page that shows the team which features from `IMPLEMENTATION_PLAN.md` exist. Its data is `src/features/progress/progress-data.ts`. Keep it true. Any agent may edit that file; keep edits to the entries you touched.

**When.** Update it in the same commit as any change that adds, finishes, partly builds, breaks or removes a user-facing feature. Pure refactors, tests and tooling don't need an entry.

**How.**

1. Find the feature by `id` in `FEATURES`. Update `status`, `have`, `missing` and set `updated` to today (`YYYY-MM-DD`). Add paths to `where` if useful.
2. Add one line at the top of `LOG` (newest first): date, the feature ids, and one plain sentence about what a user can now do.
3. New feature: add an entry. Never rename or delete an `id`. A dropped feature stays, with the reason in `missing`.
4. Run `pnpm test tests/progress.test.ts`. It checks the file.

| Status | Meaning |
|---|---|
| `done` | A user can do the whole `what` line today, shown by a test or the running app. `missing` is empty. |
| `partial` | Something works (`have`) but the `what` line isn't fully true yet. |
| `todo` | Nothing usable yet. |

Write features, not implementation: what a fan, staff member, operator or sponsor can do, in short plain lines. A known bug that breaks the `what` line keeps the feature `partial`.
