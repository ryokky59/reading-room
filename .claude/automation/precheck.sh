#!/usr/bin/env bash
# Precheck for the Orca automation 「イシューを自動で進める」 (see pick-issue.md).
# Exit 0 starts the agent; exit 1 skips this run without starting it (no cost).
#   - an `auto` Issue is already `in-progress` (an earlier run is still working) → skip
#   - no open `auto` Issue without `auto:blocked`, `in-progress` and `needs-owner`, and no open `idea` Issue
#     without `auto` or `needs-owner` (step 1 labels or stops those) → skip
#   - `gh` fails (or answers something that is not a count) → skip, saying so and how many times in a
#     row. On the third failure in a row it starts the agent once instead, to find out why
#     (pick-issue.md 「When gh fails」); it is not started again until `gh` works, which resets the
#     count. On 12/10-12/11 a broken gh cache failed every run for three hours, and `set -e` skipped
#     them all with no output, so nobody heard of it.
#     The count lives outside the repository, in $READING_ROOM_STATE_DIR (default
#     ~/.cache/reading-room): precheck-gh-failures holds the count, precheck-gh-woke (a directory) marks
#     that the agent was started. .github/scripts/test-precheck.sh tests this with a stub gh.
set -euo pipefail
REPO=ryokky59/reading-room
ORCA=/Applications/Orca.app/Contents/Resources/bin/orca
# The checkout the cleanup below works on. The Orca bot runs a copy of this file read from main
# with `gh api` (outside any checkout), and passes the checkout as PRECHECK_ROOT.
ROOT="${PRECHECK_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"

# Tidy up after earlier runs (a failure here does not stop the check). Agents close their own
# worktree (pick-issue.md step 8); this catches what they missed:
#   - worktrees of runs that picked nothing (still on an auto-run-* branch), 60 minutes after creation
#   - local issue-/retro-/auto-run- branches used by no worktree whose work is on main
#     (an ancestor of origin/main, or a merged PR)
cleanup() {
  git -C "$ROOT" fetch -q origin main
  git -C "$ROOT" worktree list --porcelain | awk '/^worktree /{p=$2} /^branch /{print p, $2}' |
    while read -r path branch; do
      case "$path" in */orca/workspaces/*/auto-run-*) ;; *) continue ;; esac
      case "$branch" in refs/heads/*auto-run-*) ;; *) continue ;; esac
      [ -n "$(find "$path" -maxdepth 0 -mmin +60)" ] || continue
      echo "拾わずに終わった回の worktree を消す: $path"
      "$ORCA" worktree rm --worktree "path:$path" --force >/dev/null
    done
  git -C "$ROOT" branch --format='%(refname:short) %(worktreepath)' |
    awk '$2 == "" && ($1 ~ /^(issue|retro)-/ || $1 ~ /auto-run-/) {print $1}' |
    while read -r b; do
      if git -C "$ROOT" merge-base --is-ancestor "$b" origin/main ||
        [ "$(gh pr list --repo "$REPO" --head "$b" --state merged --json number -q 'length')" -gt 0 ]; then
        git -C "$ROOT" branch -q -D "$b" && echo "マージ済みのブランチを消す: $b"
      fi
    done
}
cleanup || echo "片付けに失敗した（判定は続ける）"

STATE_DIR=${READING_ROOM_STATE_DIR:-$HOME/.cache/reading-room}
FAILS="$STATE_DIR/precheck-gh-failures"
WOKE="$STATE_DIR/precheck-gh-woke"
LOCK="$STATE_DIR/precheck-gh-lock"
WAKE_AFTER=3
errf=$(mktemp)
# Keep the exit status: 0 would start the agent.
trap 'st=$?; rm -f "$errf"; exit $st' EXIT

# gh_failed <reason>: counts one more failure in a row, then skips, or starts the agent once.
# Prechecks can overlap, so the count is updated under a lock, and only the precheck whose mkdir
# creates the marker (a directory: mkdir is atomic) starts the agent.
# The lock is a symbolic link whose target is the time it was taken: `ln -s` creates it with its
# time in one step and fails when it exists, so no one reads a lock without its time or half of it.
# A precheck lives at most 60 seconds (Orca's precheck timeout), so a lock taken more than 2 minutes
# ago was left by one that was killed: it is taken over by renaming it, which only one precheck can
# do. If that rename caught a fresh lock taken in between, its holder's count may be lost; that
# only delays the wake by a run, and the marker still lets one precheck start the agent.
# Waiting more than 30 seconds (PRECHECK_LOCK_WAIT tenths of a second) for a live lock skips this
# run without counting.
# Write a variable before a full-width character as ${VAR}: bash 3.2 takes the character's first
# byte as part of the name, and set -u then stops the script.
gh_failed() {
  local n at stale i=0 wait=${PRECHECK_LOCK_WAIT:-300}
  mkdir -p "$STATE_DIR"
  while ! ln -s "$(date +%s)" "$LOCK" 2>/dev/null; do
    at=$(readlink "$LOCK" 2>/dev/null || true)
    case $at in '' | *[!0-9]*) at=$(date +%s) ;; esac
    stale="$LOCK.stale.$$"
    if [ $(($(date +%s) - at)) -gt 120 ] && mv "$LOCK" "$stale" 2>/dev/null; then
      rm -f "$stale"
      continue
    fi
    i=$((i + 1))
    if [ "$i" -ge "$wait" ]; then
      echo "gh が落ちた: $1"
      echo "失敗の数のロック（${LOCK}）が $((wait / 10)) 秒取れないので、数えずに飛ばす"
      exit 1
    fi
    sleep 0.1
  done
  n=$(cat "$FAILS" 2>/dev/null || true)
  case $n in '' | *[!0-9]*) n=0 ;; esac
  n=$((n + 1))
  echo "$n" >"$FAILS"
  rm -f "$LOCK"
  echo "gh が落ちた（${n} 回続けて）: $1"
  if [ "$n" -lt "$WAKE_AFTER" ]; then
    echo "${WAKE_AFTER} 回続けて落ちたらエージェントを起こす。今回は飛ばす"
    exit 1
  fi
  if ! mkdir "$WOKE" 2>/dev/null; then
    echo "エージェントは起こし済み。gh が戻るまで起こさずに飛ばす"
    exit 1
  fi
  echo "gh が ${n} 回続けて落ちたので、エージェントを起こして原因を調べさせる（pick-issue.md 「When gh fails」）"
  exit 0
}

# gh_count <var> <gh issue list args...>: sets var to the count gh prints, or calls gh_failed.
gh_count() {
  local var=$1 out
  shift
  if ! out=$(gh issue list --repo "$REPO" --state open "$@" 2>"$errf"); then
    gh_failed "$(head -n 1 "$errf")"
  fi
  case $out in '' | *[!0-9]*) gh_failed "数でない答え: $(printf '%s' "$out" | head -n 1 | cut -c 1-80)" ;; esac
  printf -v "$var" '%s' "$out"
}

gh_count busy --label auto --label in-progress --json number -q 'length'
gh_count ready --label auto --json number,labels \
  -q '[.[] | select(all(.labels[]; .name != "auto:blocked" and .name != "in-progress" and .name != "needs-owner"))] | length'
gh_count ideas --label idea --json number,labels \
  -q '[.[] | select(all(.labels[]; .name != "auto" and .name != "auto:blocked" and .name != "in-progress" and .name != "report" and .name != "needs-owner"))] | length'
if [ -e "$FAILS" ] || [ -e "$WOKE" ]; then
  echo "gh が戻ったので、失敗の数を消す（$(cat "$FAILS" 2>/dev/null || echo 0) 回続けて落ちていた）"
  rm -rf "$FAILS" "$WOKE"
fi

if [ "$busy" -gt 0 ]; then echo "作業中の auto イシューがあるので飛ばす"; exit 1; fi
if [ "$ready" -eq 0 ] && [ "$ideas" -eq 0 ]; then echo "拾える auto のイシューも、まだ見ていない idea も無いので飛ばす"; exit 1; fi

echo "拾える auto のイシューが ${ready} 件、まだ見ていない idea が ${ideas} 件ある"
