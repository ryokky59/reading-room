---
name: retro
description: Look back on one finished Reading Room Issue and improve the development process. Runs at the end of /dev for each Issue, or when the owner says /retro <issue or PR number>.
---

Issue or PR number: $ARGUMENTS
(If none was given, take the most recently closed Issue: `gh issue list --repo ryokky59/reading-room --state closed --limit 1`.)

The goal is a better process next time, not a report. Run this yourself (not in a subagent): the conversation with the owner is part of the evidence.

1. Gather what happened:
   - The Issue with comments, and its PR: `gh pr view <n> --repo ryokky59/reading-room --comments`, `gh pr checks <n>`, the commit list.
   - How many review rounds there were and what the reviewer flagged.
   - What the developer reported as unchecked or left undone.
   - What the owner had to correct, ask twice, or check by hand, and anything after merge (a revert, a follow-up fix, a production problem).
2. For each friction point, name the cause in the process: an Issue that was vague or wrong, an agent instruction that was missing or misleading, a check that did not catch it, a step the owner had to do that an agent could have done. Skip what went fine; skip one-off bad luck.
3. For each cause, decide what change would stop it, in this order. A sentence is the last resort: process files grew from 9 KB to 18 KB in a week of retros, and a rule buried in a long file is not read.
   1. **A mechanism.** Could a script (`.claude/scripts/`), a shared test helper (`e2e/test.ts`, `e2e/nav.ts`), or a CI check (`.github/scripts/`) make the mistake impossible or loud? A small script under `.claude/scripts/` may go in the retro PR. Anything that touches `e2e/`, `.github/` or app code, or is bigger, goes to the `planner` as an Issue (with `auto` when it has a recommended way, up to the second follow-up on one target: the planner's 「Follow-ups」), so it is developed and reviewed like any other; write at most a pointer to that Issue.
   2. **A sentence, where that work is read.** Put it in the file read only during that work: `e2e/README.md` for writing, running or reading tests and CI; the agent's own file (`.claude/agents/*.md`) for a step only that agent takes; `.claude/automation/pick-issue.md` for the automation's steps; a skill's `SKILL.md` for that skill. `CLAUDE.md` is read by every task: add to it only a rule every task needs, and only in a line or two.
   3. **Merge or delete, not append.** Sharpen the nearest existing rule instead of adding one beside it, and delete a rule the change makes outdated (a mechanism now enforces it, the code it names is gone). Name the Issue as `(#n)`; the story stays on the Issue, not in the rule.
   Ending with no change is fine: a cause that was one-off bad luck, or that an existing rule already covers, needs none. Do not change app code here; that needs an Issue.
4. Post the retrospective on the PR (or the Issue when there is no PR) in Japanese with `gh pr comment <n> --body-file ...`:
   - うまくいったこと (one or two lines)
   - 手戻り・詰まったこと と その原因
   - 改善 (file and the change; for a mechanism, the script or check, or the Issue that will build it), or 「今回は変更なし」
   When it says Codex Reviewer found nothing (「Codex 問題なし」), link the review: the URL `bash .claude/scripts/check-codex-review.sh <PR>` prints (the review's html_url). Without one on the PR, say there was none: an answer in the chat is not a review (#261-#270 were merged on such answers).
5. If there are changes, make them in a worktree on a branch `retro-<issue>-<slug>` from the latest `origin/main`, and open a PR titled `振り返り #<issue>: ...` whose body links the retrospective comment and gives the size in bytes of each process file it grew (`wc -c`). Merge it once its checks pass (`gh pr merge <PR> --merge`), unless it changes app code or removes a stop for a step that cannot be undone (`.claude/automation/pick-issue.md` step 7); then leave it open with a comment saying why. Never push to `main`.
6. Tell the owner in Japanese, in about three lines: the main lesson, and the process PR URL and whether it was merged (or that nothing changed).
