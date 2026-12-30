# Morning report (steps for the Orca automation)

Orca starts this at 7:00 every morning in a fresh worktree from `origin/main`. The owner is not there; they read the result on their phone over the morning. They read the app's own 「今朝の 5 本」, from the top of the Board and from the notifications that bring them one at a time through the day (README 「通知」), so the point is that a problem with those five (or with how the app is used) reaches them in a line or as a proposal instead of going unnoticed.

This run only reads: the code, the Issues and the production data. It changes no file and opens no PR. Follow `CLAUDE.md`. Write to the owner in Japanese.

## Labels

- `report`: the one open Issue that collects these reports, one comment a morning.
- `curator`: an Issue that came from a morning report. It also carries `idea`, and `auto` and `ready` when it has a recommended option, so the automation in `pick-issue.md` builds it without waiting for the owner (`CLAUDE.md` 「Decisions」).

## Steps

1. **Prepare**: if `node_modules` is missing, run `npm ci` (the data script and the activity export need it). Check that the data can be read: `echo "select 1 as ok" | node .claude/scripts/reading-data.mjs`. If it cannot, today's report (step 5) is that, with the error and what the owner should do (usually `npx neonctl auth`); skip steps 3 and 4.
2. **Find the report Issue**: `gh issue list --repo ryokky59/reading-room --state open --label report`. If there is none, create it with the title 「朝のレポート」, the label `report`, and a body of two or three lines saying what arrives here and when. Read its last seven comments (`gh issue view <n> --comments`): they are what the owner has already been told, and a reply the owner wrote among them is an answer to use from now on.
3. **Ask the curator**: start one `curator` agent (Agent tool, subagent_type `curator`). Give it the earlier reports and ask for these four things, saying that the owner is away, so it should decide what it can, recommend one option wherever it offers a choice, and say what it could not:
   - **読まれ方**: yesterday and the last seven days. How much came in, how much was opened and read, and what the owner did since the last report (a feed stopped or added, a pile marked 既読). From the activity log, when it has rows for the period: on which device and at what time of day they read, and for how long.
   - **アプリの今朝の 5 本の点検**: check the five the app chose (`picks`, README 「今朝の 5 本」); do not choose articles of its own. The app's hourly cron saves today's rows on its first run of the pick day (`pickDay` in `src/lib/format.ts`), some time in the 6 o'clock hour JST (around 6:44 in recent weeks; on the Hobby plan Vercel runs a cron anywhere within its hour), and a failed run is retried the next hour, so at 7:00 today's rows are usually there: look at today's rows if there are any, otherwise yesterday's, and say which day they are.
     - Look for: `char_count = 0` (no body was fetched); a very short body (a paywall or login wall is suspected; the curator sets the threshold from the `char_count` of existing articles and calls it an estimate); the same story twice (another site's version or a translation of the same article, judged from `title_ja` and `source`); and a lean in `source` or `lang` (`"ja"` / `"other"`), for example 3 of the 5 from HN, or 4 of the 5 not in Japanese.
     - Add these numbers for yesterday's picks: how many there were (`picks`; some days have fewer than five); how many of them a person opened in production during that pick day, from anywhere (`opened`; `props->>'automated' is null` leaves out programs, as `openedOn` in `src/lib/push.ts` does); and, by each article's first open, from where: the picks row (`from_row`, `source = 'picks'`), a notification (`from_push`, `source = 'push'`) or elsewhere (`other`). Each article counts in one of the three, so they add up to `opened`. Yesterday is the pick day before today's, counted from this run's date in JST, whichever day's rows were checked: when today's rows are missing, the rows checked and the day counted are the same day, yesterday. A notification's open was `direct` until #288 was deployed (README 「行動ログ」): on the pick day it was deployed, those are in `other`.
     - When nothing is wrong, 「問題なし」 in one line is the answer.
     - When the same kind of problem was found in three or more of the last seven reports' checks, treat it as a new proposal under **機能** below (new by the same test as there: not an open Issue, not an earlier proposal, not declined by the owner).

     The rows, with `<day>` the pick day being checked, and the numbers, with `<day>` yesterday's pick day as above (both YYYY-MM-DD; one statement per call of the data script):

     ```sql
     select p.day, p.position, p.article_id, a.title_ja, a.source, a.lang, a.char_count from picks p join articles a on a.id = p.article_id where p.day = '<day>' order by p.position
     select (select count(*) from picks where day = '<day>') as picks, count(f.article_id) as opened, count(*) filter (where f.source = 'picks') as from_row, count(*) filter (where f.source = 'push') as from_push, count(*) filter (where f.source is distinct from 'picks' and f.source is distinct from 'push') as other from (select distinct on (e.article_id) e.article_id, e.source from events e join picks p on p.article_id = e.article_id and p.day = '<day>' where e.type = 'open' and e.env = 'production' and e.props->>'automated' is null and to_char(e.created_at at time zone 'Asia/Tokyo' - interval '6 hours', 'YYYY-MM-DD') = p.day order by e.article_id, e.created_at) f
     ```
   - **フィード**: only what changed since the last report: a feed that broke, a proposal the owner acted on and what it did to the numbers. A review of every feed only when the last one in the reports is more than seven days old.
   - **機能**: the one thing that most gets in the way of reading now, with a proposal, when it is new. Not new: an open Issue covers it, an earlier report proposed it, or the owner declined it (a closed `curator` Issue with no merged PR). "Nothing new today" is a good answer and the usual one; a proposal every morning would only teach the owner to skip them.
4. **Turn a new proposal into an Issue**: at most one a run, and only while fewer than three open Issues carry `curator` (`gh issue list --repo ryokky59/reading-room --state open --label curator`). With three open, name the proposal in the report and leave it there. Otherwise start a `planner` agent with the curator's proposal and evidence (say it may not connect to production), and ask it to create the Issue with `--label idea --label curator`, plus `--label auto --label ready` when, by its rules, the draft has a recommended option and nothing that cannot be undone. The curator's proposal is that recommendation unless the planner finds a better one and says why. A proposal that needs a production setting (an environment variable or key in Vercel's Production or in another service production uses) or a new external service or account is written by the planner's rule for it (`planner.md`): the code goes ahead, and that step waits for the owner's 「よい」 on an Issue of its own, opened when the code is merged; say so in the report's line on the new Issue.
5. **Post** the report as one comment on the report Issue (`gh issue comment <n> --body-file ...`, the file outside the repository). The curator's answer is your material, not the comment: write what the owner needs this morning, short enough for one phone screen or two.

   ```
   ## M/D（曜日）

   ### アプリの今朝の 5 本
   - M/D の分（前日 M/D の n 本のうち N 本を開いた。行から a・通知から b・ほか c）: 問題なし。
   (or, when something is wrong, one or two lines on what: 「<id> は本文が空」「5 本中 3 本が HN、4 本が英語」. Three or more times in seven reports makes it a proposal under 提案.)

   ### 読まれ方
   - 昨日: 入った N 本、開いた N 本、読了 N 本。直近 7 日: 入った N 本、開いた N 本、読了 N 本。
   - (what changed, or what the owner's last action did; leave out if nothing)

   ### フィード
   (only when something changed or the weekly review ran; otherwise leave the section out)

   ### 提案
   (the new Issue with its number, one line on why, and whether it goes ahead automatically (`auto`) or waits for the owner (and on what); or 「今日はなし」. Then the open `curator` Issues: in progress, or `auto:blocked` with what they wait for, as numbers.)
   ```

   Mark an estimate as one. Do not quote the owner's メモ, 学び or chats; say what they show in your own words.

   **What only the owner can do** (a login such as `npx neonctl auth`, a key or a production setting, a check on a real phone, a decision) is asked once, as a question on an Orca item, and not again each morning on the report Issue: the Neon login, asked there four mornings running from 12/21, waited; asked on an item on 12/23, it was tried at once. This run is in reading-room Developer's chat, so the item is that bot's. First look for an open one that asks the same: `orca bot item list` shows the open items, and these titles start with 「朝のレポート:」. With none, add one and ask on it with the number `add` prints: `orca bot item add --title '朝のレポート: <what is needed>'`, then `orca bot item set <n> --status needs-you --comment '<what is stuck, and why only the owner can do it>' --ask '<one question under 140 characters, ending in ?>'`, adding `--option '<answer>'` for each choice and `--recommended <k>` for the one to take (`orca bot item set --help`). While it is in Needs you, the report gives the request one line with the item's number (「Neon のログイン待ち（項目 <n> で質問中）」), not the steps again. When the owner has answered (the reply moves the item to In progress and shows in `orca bot item show <n>`; like a reply on the report Issue in step 2, it is an answer to use from now on) or the request is no longer needed (for the login, step 1 reads the data), close the item with `orca bot item done <n> --note '<the answer, or what happened>'` and leave it out of the report from then on; a later run finds the answer in the closed item (`orca bot item list --all`). Adding, asking on and closing these items is the one thing this run writes besides the report and a `curator` Issue, an exception to Never below.
6. **Close**: write two or three lines on what you did, then run as the very last command `/Applications/Orca.app/Contents/Resources/bin/orca worktree rm --worktree current --force`. It removes this worktree and this terminal, so nothing runs after it.

## Never

- Change, commit or push a file, or open or merge a PR.
- Change a feed or anything else in production. The data script is the only way this run touches production, and it only reads.
- Create more than one Issue a run (the report Issue, when missing, does not count), or edit, close or relabel an Issue. The only comment you write is the report.
- Skip the report because there is little to say. A short one tells the owner the run happened.
