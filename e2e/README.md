# E2E tests, CI and local runs

Read this before writing or changing a test in `e2e/`, before running the suite, and when reading CI. `CLAUDE.md` keeps only what every task needs. A rule here names the Issue it came from as `(#n)`: read the Issue for the story.

## How the suite is built

- The specs run against a production build with a seeded PGlite database (`e2e/seed.mts`). They must not call the Anthropic API or the network.
- Import `test` from `./test`, not from `@playwright/test`: after a failed test it puts the database back to the seed, so a retry and the tests after it start clean.
- The Service Worker is blocked (`serviceWorkers: "block"` in `playwright.config.ts`), because `page.route` does not reach the requests of a page a Service Worker controls. A test that needs it turns it on for its own describe (`test.use({ serviceWorkers: "allow" })`) and cuts the network with `context.setOffline()`, not `page.route`. Only reloading an opened article offline is covered that way (`leave.spec.ts`, #128); any other change to offline reading or cached pages is checked in a real browser, and the PR says so.

## Writing a test

- Add or update a test for each user-visible change. `test.fixme` or `test.skip` on an existing test is a last resort: report what the test shows, and when skipping is the recommended way, the comment above the test names the Issue that brings it back.
- **Seed rows.** Add rows rather than relying on test order, and only as many as the test needs: every unread row shows on the Board at `/`, and a heavier Board slows every test that loads it. New rows take the next free article number and folder `position` at the end of `seed.mts`, so two open PRs take the same ones: when merging `main` into a branch that adds seed rows, compare both ranges with what `main` added, also where git reports no conflict (#102).
- A seed article with no summary and tries left is digested again by any test that fetches (「今すぐ取得」), and the stub in `digest.spec.ts` fails it, so its `digestAttempts` rises during the suite. A row that must stay "still to come" gets a `digestTriedAt` in the future (#68).
- **Waits on a shared path.** A change that sends a new request on a path tests already wait on (`/api/activity`, an API route) makes their unfiltered `waitForRequest` / `waitForResponse` catch the new one. Filter every wait on that path by what it is for (the body's `type`), in the same PR (#238).
- **After the page goes away.** A test of what the server does after the page is closed, left or offline waits for a sign the server saw it go (the stub's request being closed) before letting the rest happen; `page.close()` returning is not one, and without the sign the test also passes on the old code. When there is no such sign, the PR says the test does not show the old code failing (#145).
- **Undo.** An undo must put the screen back as it was, not only the rows it changed. Test it after a different action has left state of its own (another button's `cut` in the listed Cookie, an open article), and test that it brings back nothing else: rows that must stay away (seen earlier, cut), in both orders around the one undone (#112).
- **Remembered view.** Once a test has shown the timeline, `/` is replaced by `/?v=t` after hydration (`useRememberedView`), so `openTab` or a press right after `page.goto("/")` races that replace. Move on by what is on screen (the folder tab on the timeline) instead (#222).
- **Slide-in.** From 1024px wide an opened article slides in from the right for 0.22s, and `toBeVisible()` passes while it is still off screen. Read its position with `expect.poll`, or compare sizes a transform does not change (#132).

## Showing a test is stable

- Run it several times with a fresh seed before each run, each run's output in its own file: a failure seen only in a summary cannot be read afterwards (#193). Never `--repeat-each`: it reuses one seed, so tests that open or mark rows fail from the second repeat on.
- A passing full run does not show a test is stable alone. After a change to what every test shares (`playwright.config.ts`, `e2e/test.ts`, `e2e/server.mts`, the seed), also run alone, each with a fresh seed, the tests that use what changed (#127).

## Running locally

- **Disk.** Start each `npm ci`, build or E2E run through `bash .claude/scripts/with-disk.sh <command>` (`bash .claude/scripts/with-disk.sh npx playwright test …`): it prints the free disk and runs the command only with 2 GB free or more (`MIN_FREE_GB`), otherwise exits 2. When it refuses, do not start: write on the Issue or PR what is done and what is left, and report. Other worktrees fill the disk within the hour, and a full disk stops the shell mid-run, losing what it had found (#56, #162).
- With too little disk for `npm ci`, clone another worktree's `node_modules` when its `package-lock.json` is the same (`cmp`): `cp -cR ../<worktree>/node_modules node_modules` is an APFS copy-on-write clone, made in seconds and taking almost no disk; lint, typecheck, build and E2E all run on it (#153). Linking it instead (`ln -s`) ran only lint and typecheck, leaving the build and E2E to CI (#168).
- **Ports.** When several worktrees test at once, set `E2E_PORT` at least 2 apart and not 1000 apart (`E2E_PORT + 1` and `E2E_PORT + 1000` are used too).
- **Stopping.** Stop a run of your own by its background task or its PIDs, never by name (`pkill -f "playwright test"`, `pkill -f e2e/server.mts`): every worktree's run has the same command line (#152).
- The full run takes over 10 minutes locally, longer than a foreground shell call may last: run it in the background and read its result when it ends (#184, #199). If you watch it, match only failed tests and the summary line: the AI stub's intended errors print all through the run (#186).
- **Reading the result.** Read it from the `N failed` line or `test-results/.last-run.json`, not the last line of output: `| tail` hides the failed list and replaces Playwright's exit code.
- **When the server died, not the tests.** A page of `chrome-error://`, or `ECONNREFUSED .data/e2e-reset.sock`, followed by a row of 0ms failures means the server stopped answering, often because the disk ran low or another worktree's run was heavy (#138, #164). Do not change tests for it: look at the free disk (`bash .claude/scripts/with-disk.sh true` prints it), rerun alone, each with a fresh seed, only the tests that failed before the 0ms ones (`npx playwright test e2e/<spec>:<line>`), and take the full result from CI. `npx playwright test --last-failed` also starts a fresh seed, but reruns every failed test, the 0ms ones too: use it only in place of a whole new run (#164).

## CI

- E2E runs in three jobs, `e2e 1` to `e2e 3`, each with its own seed, server and report (`playwright-report-<group>`), each running the spec files listed for its group in `.github/workflows/ci.yml`, both projects. A new spec goes in the group that took least time; `check` fails while a spec is in no group or in two. Locally, `npm run test:e2e` runs everything at once.
- Playwright stops itself at 15 minutes in CI (`globalTimeout`): the job fails, its report is uploaded, and `test-results/.last-run.json` says `"status": "timedout"`. The job's 20-minute limit only catches a job stuck outside Playwright (cancelled, no report). Before re-running, read the log for a failed test: a re-run only helps when nothing had failed.
- Judge whether the groups need rebalancing by the time on each job's Playwright summary line (`N passed (X.Xm)`), not the job's time. Past 10 minutes, say so in the PR so the groups get rebalanced before the limit. A job over 12 minutes whose summary line is under 10 minutes is not a reason: write in the PR the step that took the time and its seconds (#232).
- `gh pr checks <n> --watch` can end with exit code 0 while the `e2e` jobs are still pending (they start after `check`). Run `gh pr checks <n>` once more and merge or report only when no line says `pending` (#102).
- **A failure in a spec the PR does not touch** is likely `main`'s when another open PR fails the same test (`gh pr checks` on them); `main`'s own CI does not show it, since each push to `main` cancels the run before it. Re-run it once at most (#126). Do not fix it in the PR. Before filing an Issue, find the open PR that touches that spec (`gh pr list --repo ryokky59/reading-room --json number,files -q '.[]|select(any(.files[];.path=="e2e/<spec>"))|.number'`); it can be another Issue's (#133, #145). Wait for that PR, merge `main` in again, and let CI run.
