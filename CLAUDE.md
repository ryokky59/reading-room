@AGENTS.md

# Reading Room

A personal app: RSS articles on tech and business, read on phone and PC and discussed with Claude. The UI and all user-facing text are in Japanese. Code, comments and commit messages are in English.

## Development flow

Work is tracked as GitHub Issues in `ryokky59/reading-room` and moves through labels:

`idea` → `ready` → `in-progress` → (PR merged, Issue closed)

- `idea`: written by the planner; a feature or product change. With a recommended option it also gets `auto` and `ready` and is built without waiting (see Decisions below).
- `ready`: it can be picked up.
- `in-progress`: a developer has a branch for it.
- `auto`: the Orca automation builds it. It picks these up one at a time, develops, reviews and merges them by `.claude/automation/pick-issue.md`. The planner gives it, with `ready`, to every Issue that has a recommended way to go and nothing that cannot be undone.
- `auto:blocked`: the automation stopped and asked the owner on the Issue, for one of the reasons under Decisions. Removing the label lets it pick the Issue up again.
- `needs-owner`: a third or later follow-up on one target (`planner.md` 「Follow-ups」). It waits for the owner and never gets `auto`.
- `curator`: the idea came from a morning report (below), not from the owner. Labeled like any other Issue.
- `report`: the one Issue where the morning reports arrive as comments. It is not work to pick up.

Rules:

- What to read from and what to build next is proposed by the `curator` agent, from the owner's reading data (read-only, through `.claude/scripts/reading-data.mjs`). Each proposal names the option it recommends, so it can be built without waiting; the owner can still stop or change it on the Issue. A second Orca automation runs it at 6:00 every morning by `.claude/automation/morning-report.md`: a report on the `report` Issue, and at most one new `idea` Issue.
- Issues are drafted by the `planner` agent, including small follow-ups from a review.
- One Issue, one branch, one PR. Branch names are `issue-<number>-<short-slug>`.
- Never push to `main` directly. A PR is merged once the reviewer's 判定 is マージしてよい and every check passes, under the conditions in `.claude/automation/pick-issue.md` step 5: by the automation, or by the session that ran `/dev`. The developer and reviewer agents themselves do not merge.
- A PR body starts with `Closes #<number>` (`Refs #<number>` when its Issue still waits for a production setting, below) and lists how each acceptance criterion was checked.
- What only a real phone or the Vercel preview can show does not hold a PR back. It is written after merging in a PR comment under オーナーに確かめてほしいこと, and the owner checks it on their phone (#77).
- After each Issue's PR is reviewed, run a retrospective (`/retro`). It prefers a mechanism (a script, a shared test helper, a CI check) to a new sentence, puts a sentence where only that work reads it (`e2e/README.md`, an agent's file, `pick-issue.md`) rather than here, merges it into the nearest rule or deletes an outdated one, and may end with no change. This file keeps only what every task needs. Process changes go in their own PR on a `retro-<issue>-<slug>` branch.

## Decisions

The default (the owner, 2026-11-26): do not wait for the owner. When an Issue, a review or an agent's report has a recommended option (「おすすめ」, 「案 A（おすすめ）」, 「このドラフトは〜で書いている」, or only one sensible way), go ahead with it: build, open the PR, review and merge, and say in the PR which option was taken and why. The owner reads the result and can change course on the Issue or with a new one. An answer the owner has written on the Issue always wins over the recommendation.

Stop and ask the owner (`auto:blocked`, with the options and what each would do) only when:

- there is no recommended option, or several options and none is marked as the one to take; or
- the step cannot be undone: deleting or overwriting production data (a migration that drops a table or column, or rewrites or deletes rows; a delete from production outside a migration), deleting a feed's history, or anything else whose loss a revert does not bring back; or
- it needs something only the owner can give: a secret's value, a login (`npx neonctl auth`), a paid plan; or
- it changes production's settings: adds, changes or removes a Vercel Production environment variable or key, even one an agent can generate, or starts using a new external service or account. Only that step waits for the owner's 「よい」 on the Issue: code that works without the setting still merges (`pick-issue.md` step 4).

A new dependency, a change to AI cost, a schema migration that only adds, and a change to these process files are not reasons to stop by themselves: they follow the recommendation like anything else, and the PR says what they cost.

## Checks

Run all of these before opening or updating a PR (CI runs the same):

```sh
npm run lint
npm run typecheck
npm run build
E2E_PORT=<port> bash .claude/scripts/e2e-run.sh   # needs a fresh build; Playwright Chromium (`npx playwright install chromium`)
```

- Every user-visible change adds or updates an E2E test. **Read `e2e/README.md` before writing or changing a test, running the suite, or reading a CI failure.** It has the rules for seed rows, waits, stable tests, ports, stopping a run, reading results, and CI's groups and time limits.
- Start every `npm ci` and build through `bash .claude/scripts/with-disk.sh <command>`, and every E2E run through `e2e-run.sh` (it uses with-disk.sh; a direct start cannot be stopped): with-disk.sh runs the command only with 2 GB free or more (`MIN_FREE_GB`) and otherwise exits 2. When it refuses, do not start: write on the Issue or PR what is done and what is left, and report. Look right before each run: other worktrees fill the disk within the hour (#162). With too little disk, see `e2e/README.md` 「Running locally」.
- Worktrees share `origin/main`, and another one's `git fetch` moves it. See your own change with `git diff origin/main...HEAD` (three dots) or `gh pr diff` (#164).
- `next build` stops every other build in an agent's shell with a known-vulnerability notice (`SecurityFatalError`, exit code 1). Run it again within 5 minutes and it builds; say in the report that it appeared. Do not run the upgrade it suggests (`next upgrade --agent=security`) in another Issue's PR: that is Issue #111's work.
- If new Tailwind classes have no effect, delete `.next` and build again.

## Notes

- **Migrations.** Local dev without `DATABASE_URL` uses PGlite under `.data/` and migrates automatically. A schema change needs a Drizzle migration in `drizzle/`. A PR with one merges like any other once CI passes; whoever merged it applies it to production Neon at once and checks the deploy, by `.claude/automation/pick-issue.md` step 5 (a production build fails while a migration is not applied, `scripts/check-migrations.mts` #235; preview, CI and local builds do not read the database). Write migrations so the code before and after them both run where possible: the old code runs on the new schema until the deploy is Ready. If two migrations collide on a number, regenerate one with `drizzle-kit generate`: a renamed file keeps its old `when`, and Drizzle silently skips it in production. Read whether a migration is in production, do not take it from memory (#102): `echo "select hash from drizzle.__drizzle_migrations order by created_at desc limit 1" | node .claude/scripts/reading-data.mjs` gives the `shasum -a 256` of the last file applied.
- Production is protected by Vercel Authentication; there is no app-level login. An agent reads a preview or production page through the Vercel MCP tool `web_fetch_vercel_url` (through a share link). The Board comes back as over 1 MB of HTML in a file: count strings in it (`data-row`, a section's label, `Application error`) rather than reading it, and say in the PR that the HTML was checked, not the look in a browser.
- The production database is Neon project `round-feather-65545481`. Give the id in every `neonctl` command (`npx neonctl connection-string main --project-id round-feather-65545481`); without it the CLI asks for an org and hangs inside `$(...)`.
- Vercel has one `DATABASE_URL` for Production and Preview, so a preview may use the production database. A PR with a migration or a new write says so under オーナーに確かめてほしいこと.
- Models are set in `src/lib/ai.ts`.
- A Cookie the client writes to tell the server what to send (`listed`, `layout`) is shared by every window and tab, which can differ in size and in what is open. Code that depends on one must cope with another window having rewritten it; test that by setting the Cookie from the test while the page is open (#65).
- On phones the list stays mounted under `display: none` while an article is open (`InboxShell.tsx`). Code that measures or animates the list must cope with zero sizes while it is hidden.
- In `npm run dev` only, opening an article URL with no query (`/articles/1`) at PC width leaves the address bar at `/articles/<id>/list`; the screen is right. A production build (E2E, Vercel) returns the URL. It is the dev router's, not a bug to fix: replacing `router.replace` with `history.replaceState` was turned down (#173).
