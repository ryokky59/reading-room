#!/usr/bin/env bash
# Tests what .claude/automation/precheck.sh does when gh fails: it skips and says how many times in a
# row, starts the agent (exit 0) on the third failure in a row and only once while gh keeps failing,
# and resets the count when gh works again. CI runs it in the check job. Run from the repository
# root: `bash .github/scripts/test-precheck.sh`.
#
# Nothing reaches GitHub: gh on PATH is a stub whose answer is set by the file $tmp/mode:
#   fail     every call exits 1 (as on 12/10, when gh's cache was broken)
#   later    the first query works, the later ones fail
#   garbage  every call exits 0 but prints something that is not a count
#   none     every count is 0 (nothing to pick)
#   work     one `auto` Issue to pick, nothing in progress
#   busy     an `auto` Issue in progress
# precheck.sh runs from a copy in a temporary directory, so its cleanup touches no real worktree or
# branch, and its state goes to a temporary READING_ROOM_STATE_DIR. The last cases run several at once
# and hold the lock. Written for macOS's bash 3.2.
set -euo pipefail

script=.claude/automation/precheck.sh
[ -f "$script" ] || {
  echo "test-precheck: run from the repository root ($script not found)" >&2
  exit 1
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/repo/.claude/automation" "$tmp/state"
cp "$script" "$tmp/repo/.claude/automation/precheck.sh"
cat >"$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
mode=$(cat "$STUB_MODE_FILE")
[ "$1 $2" = "issue list" ] || { echo "stub gh: unexpected $*" >&2; exit 1; }
case $mode in
  fail) echo "failed to read the cache: unexpected end of JSON input" >&2; exit 1 ;;
  later) case "$*" in *number,labels*) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;; *) echo 0 ;; esac ;;
  garbage) echo "<html>error</html>" ;;
  none) echo 0 ;;
  work) case "$*" in *in-progress\ --json\ number\ *) echo 0 ;; *--label\ auto\ *) echo 1 ;; *) echo 0 ;; esac ;;
  busy) echo 1 ;;
  *) echo "stub gh: unknown mode $mode" >&2; exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/gh"

state=$tmp/state
cases=0
failures=0

fail() {
  echo "FAIL $1" >&2
  printf '%s\n' "$out" | sed 's/^/    /' >&2
  failures=$((failures + 1))
}

# run <label> <mode> <expected exit> <expected text in output> <expected count file: a number or ->
# <expected woke marker: yes or no>
run() {
  local label=$1 mode=$2 want=$3 text=$4 count=$5 woke=$6 code=0 got
  echo "$mode" >"$tmp/mode"
  out=$(PATH="$tmp/bin:$PATH" STUB_MODE_FILE="$tmp/mode" READING_ROOM_STATE_DIR="$state" \
    GIT_CEILING_DIRECTORIES="$tmp" "$BASH" "$tmp/repo/.claude/automation/precheck.sh" 2>&1) || code=$?
  cases=$((cases + 1))
  if [ "$code" != "$want" ] || [[ "$out" != *"$text"* ]]; then
    fail "$label: exit $code (want $want), output should contain '$text':"
    return
  fi
  got=$(cat "$state/precheck-gh-failures" 2>/dev/null || echo -)
  [ "$got" = "$count" ] || { fail "$label: count file is '$got' (want '$count'):"; return; }
  if [ -e "$state/precheck-gh-woke" ]; then got=yes; else got=no; fi
  [ "$got" = "$woke" ] || fail "$label: woke marker $got (want $woke):"
}

run "first failure skips"                  fail 1 "gh が落ちた（1 回続けて）: failed to read the cache" 1 no
run "the reason says when it wakes"        fail 1 "3 回続けて落ちたらエージェントを起こす" 2 no
run "third failure starts the agent"       fail 0 "エージェントを起こして原因を調べさせる" 3 yes
run "fourth failure does not start again"  fail 1 "起こし済み" 4 yes
for n in 5 6 7 8 9 10; do run "failure $n does not start again" fail 1 "gh が落ちた（$n 回続けて）" "$n" yes; done
[[ "$out" == *"起こし済み"* ]] || fail "failure 10 does not say the agent was started:"
run "gh back: count and marker removed"    none 1 "gh が戻ったので、失敗の数を消す（10 回続けて落ちていた）" - no
run "nothing to pick after the reset"      none 1 "拾える auto のイシューも、まだ見ていない idea も無いので飛ばす" - no
run "no reset message when nothing failed" work 0 "拾える auto のイシューが 1 件" - no
[[ "$out" != *"gh が戻った"* ]] || fail "no reset message when nothing failed: it printed one:"

# A new run of failures after a recovery starts the agent once again.
run "new outage: first"                    fail 1 "（1 回続けて）" 1 no
run "new outage: second"                   fail 1 "（2 回続けて）" 2 no
run "new outage: third starts the agent"   fail 0 "エージェントを起こして" 3 yes
run "gh back while busy"                   busy 1 "作業中の auto イシューがあるので飛ばす" - no
[[ "$out" == *"gh が戻ったので"* ]] || fail "gh back while busy: no reset message:"

# A later query failing counts too, and so does an answer that is not a count.
run "a later query fails"                  later 1 "gh が落ちた（1 回続けて）: HTTP 502: Bad Gateway" 1 no
run "not a count"                          garbage 1 "gh が落ちた（2 回続けて）: 数でない答え: <html>error</html>" 2 no
run "third of mixed failures wakes"        later 0 "エージェントを起こして" 3 yes
run "reset"                                none 1 "gh が戻った" - no

# A count file that is not a number starts from 0.
echo "broken" >"$state/precheck-gh-failures"
run "unreadable count file"                fail 1 "（1 回続けて）" 1 no

# Prechecks that overlap: with two failures counted, five at once count to 7 and start the agent once.
rm -rf "$state"/*
echo 2 >"$state/precheck-gh-failures"
echo fail >"$tmp/mode"
for i in 1 2 3 4 5; do
  (
    code=0
    PATH="$tmp/bin:$PATH" STUB_MODE_FILE="$tmp/mode" READING_ROOM_STATE_DIR="$state" \
      GIT_CEILING_DIRECTORIES="$tmp" "$BASH" "$tmp/repo/.claude/automation/precheck.sh" >"$tmp/par$i" 2>&1 || code=$?
    echo "$code" >"$tmp/par$i.code"
  ) &
done
wait
cases=$((cases + 1))
started=$(cat "$tmp"/par?.code | grep -c '^0$' || true)
out=$(cat "$tmp"/par?)
[ "$started" = 1 ] || fail "overlapping prechecks: $started of 5 started the agent (want 1):"
[ "$(cat "$state/precheck-gh-failures")" = 7 ] || fail "overlapping prechecks: count is $(cat "$state/precheck-gh-failures") (want 7):"
[ ! -L "$state/precheck-gh-lock" ] || fail "overlapping prechecks: the lock was left behind:"

# A live lock is waited for, not taken over: three prechecks wait while it is held (longer than the
# 5 seconds after which an earlier version took a lock over), then all count.
rm -rf "$state"/*
ln -s "$(date +%s)" "$state/precheck-gh-lock"
for i in 1 2 3; do
  (
    PATH="$tmp/bin:$PATH" STUB_MODE_FILE="$tmp/mode" READING_ROOM_STATE_DIR="$state" \
      GIT_CEILING_DIRECTORIES="$tmp" "$BASH" "$tmp/repo/.claude/automation/precheck.sh" >"$tmp/wait$i" 2>&1 || true
    echo done >"$tmp/wait$i.done"
  ) &
done
sleep 7
cases=$((cases + 1))
out=$(cat "$tmp"/wait?)
[ ! -e "$state/precheck-gh-failures" ] && ! ls "$tmp"/wait?.done >/dev/null 2>&1 ||
  fail "held lock: a precheck counted or finished while another held the lock:"
rm -f "$state/precheck-gh-lock"
wait
out=$(cat "$tmp"/wait?)
[ "$(cat "$state/precheck-gh-failures" 2>/dev/null)" = 3 ] || fail "held lock: count is $(cat "$state/precheck-gh-failures" 2>/dev/null) after the lock was freed (want 3):"
[ "$(grep -c 'エージェントを起こして' <<<"$out" || true)" = 1 ] || fail "held lock: the agent should be started once:"

# A lock left by a killed precheck (taken more than 2 minutes ago) is taken over.
rm -rf "$state"/*
ln -s $(($(date +%s) - 300)) "$state/precheck-gh-lock"
run "a stale lock is taken over"           fail 1 "（1 回続けて）" 1 no
[ ! -L "$state/precheck-gh-lock" ] || fail "a stale lock is taken over: a lock was left:"

# A live lock held past the wait skips without counting and does not start the agent (in a UTF-8
# locale: bash 3.2 once read the message's full-width bracket as part of a variable name, and set -u
# stopped the script with exit 0).
rm -rf "$state"/*
echo 2 >"$state/precheck-gh-failures"
ln -s "$(date +%s)" "$state/precheck-gh-lock"
code=0
out=$(LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 PRECHECK_LOCK_WAIT=5 PATH="$tmp/bin:$PATH" STUB_MODE_FILE="$tmp/mode" \
  READING_ROOM_STATE_DIR="$state" GIT_CEILING_DIRECTORIES="$tmp" \
  "$BASH" "$tmp/repo/.claude/automation/precheck.sh" 2>&1) || code=$?
cases=$((cases + 1))
[ "$code" = 1 ] && [[ "$out" == *"0 秒取れないので、数えずに飛ばす"* ]] ||
  fail "a lock held past the wait: exit $code (want 1 and the give-up message):"
[ "$(cat "$state/precheck-gh-failures")" = 2 ] && [ ! -e "$state/precheck-gh-woke" ] ||
  fail "a lock held past the wait: it counted or marked the agent as started:"

# PRECHECK_ROOT points the cleanup at another checkout (the bot runs a copy of precheck.sh from
# outside any checkout): a local branch already on origin/main there is deleted.
git init -q --bare -b main "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/checkout" 2>/dev/null
git -C "$tmp/checkout" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
git -C "$tmp/checkout" push -q origin HEAD:main
git -C "$tmp/checkout" branch issue-1-done
rm -rf "$state"/*
echo none >"$tmp/mode"
code=0
out=$(PRECHECK_ROOT="$tmp/checkout" PATH="$tmp/bin:$PATH" STUB_MODE_FILE="$tmp/mode" \
  READING_ROOM_STATE_DIR="$state" "$BASH" "$tmp/repo/.claude/automation/precheck.sh" 2>&1) || code=$?
cases=$((cases + 1))
[ "$code" = 1 ] && [[ "$out" == *"マージ済みのブランチを消す: issue-1-done"* ]] &&
  ! git -C "$tmp/checkout" rev-parse -q --verify issue-1-done >/dev/null ||
  fail "PRECHECK_ROOT: the merged branch in that checkout should be deleted (exit $code):"

if [ "$failures" -gt 0 ]; then
  echo "test-precheck: $failures of $cases cases failed" >&2
  exit 1
fi
echo "test-precheck: all $cases cases passed"
