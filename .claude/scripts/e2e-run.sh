#!/usr/bin/env bash
# Runs the E2E tests in a process group of their own and records it, so that
# `.claude/scripts/e2e-stop.sh` can stop this run and nothing else. Stopping by name
# (`pkill -f "playwright test"`) also stops other worktrees' runs: they have the same command line
# (#152, #247).
#
#   E2E_PORT=3401 bash .claude/scripts/e2e-run.sh
#   E2E_PORT=3401 bash .claude/scripts/e2e-run.sh e2e/board.spec.ts:12 --project desktop
#
# The arguments go to `npx playwright test`, which runs through `with-disk.sh` (it does not start
# with under 2 GB free, and then this exits 2). The process group's id is written to
# .data/e2e-run.pid while the run lasts, and the output goes both here and to
# .data/e2e-run-<date>-<time>.log; only the 10 newest logs are kept. Exits with Playwright's exit
# code.
# Written for macOS bash 3.2.
set -uo pipefail

# The physical path (-P): e2e-stop.sh compares it with the run's cwd from lsof, which is physical,
# so a worktree opened through a symbolic link still matches (#254).
root="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$root" || exit 64

pidfile=".data/e2e-run.pid"
# The run's group leader; e2e-stop.sh recognizes a run by its command line starting with this.
run_script='set -o pipefail; bash .claude/scripts/with-disk.sh npx playwright test "$@" 2>&1 | tee "$E2E_RUN_LOG"'
port="${E2E_PORT:-3210}"
mkdir -p .data

# One run at a time per worktree: every run here uses the same database under .data/e2e.
if [ -f "$pidfile" ]; then
  old="$(cat "$pidfile")"
  # A group whose leader is not a run started here took a recorded id that was left behind.
  if [[ "$old" =~ ^[0-9]+$ ]] && kill -0 -- "-$old" 2>/dev/null &&
    [[ "$(ps -o command= -p "$old" 2>/dev/null)" == "bash -c $run_script"* ]]; then
    echo "e2e-run: a run is still going in this worktree (process group $old)." >&2
    echo "e2e-run: wait for it, or stop it with: bash .claude/scripts/e2e-stop.sh" >&2
    exit 64
  fi
fi

# Keep the 9 newest logs, so 10 are left with this run's (#254). The names hold the date and time,
# so the glob's sorted order is oldest first.
logs=()
for f in .data/e2e-run-*.log; do
  [ -f "$f" ] && logs+=("$f")
done
i=0
while [ $((i + 9)) -lt "${#logs[@]}" ]; do
  rm -f -- "${logs[$i]}"
  i=$((i + 1))
done

log=".data/e2e-run-$(date +%Y%m%d-%H%M%S).log"
echo "e2e-run: E2E_PORT=$port (stub $((port + 1)), AI stub $((port + 1000)))"
echo "e2e-run: log $root/$log"

# perl's setpgrp makes the run the leader of a new process group before it becomes bash, so the
# group's id is the pid we get here. tee is inside the group too; pipefail keeps Playwright's code.
E2E_PORT="$port" E2E_RUN_LOG="$log" perl -e 'setpgrp(0, 0); exec @ARGV or die "e2e-run: exec: $!\n"' \
  bash -c "$run_script" \
  e2e-run "$@" &
pgid=$!
echo "$pgid" >"$pidfile"
echo "e2e-run: process group $pgid (written to $pidfile)"

cleanup() {
  # Leave the file alone if a newer run has written its own.
  [ "$(cat "$pidfile" 2>/dev/null)" = "$pgid" ] && rm -f "$pidfile"
}

# Stopping this script (Ctrl-C, a stopped background task) stops the run with it: it is in a
# process group of its own, so the signal does not reach it.
on_signal() {
  bash .claude/scripts/e2e-stop.sh
  cleanup
  exit 130
}
trap on_signal INT TERM HUP

wait "$pgid"
code=$?
cleanup
echo "e2e-run: exit code $code (log $root/$log)"
exit "$code"
