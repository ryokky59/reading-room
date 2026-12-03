#!/usr/bin/env bash
# Stops this worktree's E2E run, the one `.claude/scripts/e2e-run.sh` recorded in .data/e2e-run.pid,
# and nothing else: never stop a run by name, since every worktree's run has the same command line
# (#152, #247).
#
#   bash .claude/scripts/e2e-stop.sh
#
# Playwright starts its web servers (e2e/server.mts with the app, e2e/stub.mts) and the browsers in
# process groups of their own, so stopping the recorded group alone would leave them running and
# holding the ports. This first collects every process started from the recorded group, then
# sends SIGTERM to each of their groups, and SIGKILL to what is left after 10 seconds.
# Does nothing when the file is missing or the run has already ended.
# Written for macOS bash 3.2.
set -uo pipefail

# The physical path (-P), as lsof gives the run's cwd: through a symbolic link to the worktree,
# `pwd` would give the link's path and never match (#254).
root="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$root" || exit 64
pidfile=".data/e2e-run.pid"

if [ ! -f "$pidfile" ]; then
  echo "e2e-stop: no run recorded in $pidfile; nothing to stop"
  exit 0
fi
pgid="$(cat "$pidfile")"
if ! [[ "$pgid" =~ ^[0-9]+$ ]] || [ "$pgid" -le 1 ]; then
  echo "e2e-stop: $pidfile does not hold a process group id ('$pgid'); not stopping anything" >&2
  exit 64
fi
if ! kill -0 -- "-$pgid" 2>/dev/null; then
  echo "e2e-stop: process group $pgid has already ended"
  rm -f "$pidfile"
  exit 0
fi

# The id could have been reused since the run ended without removing the file (a reboot, a SIGKILL).
# The group's leader must be e2e-run.sh's Playwright run (its `bash -c` command line, which no
# other process starts with), started in this worktree.
leader="$(ps -o command= -p "$pgid" 2>/dev/null)"
cwd="$(lsof -a -p "$pgid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
if [[ "$leader" != "bash -c set -o pipefail; bash .claude/scripts/with-disk.sh npx playwright test "* ]] ||
  [ "$cwd" != "$root" ]; then
  echo "e2e-stop: process group $pgid is not this worktree's E2E run; not stopping it" >&2
  echo "e2e-stop: leader: ${leader:0:120}, in ${cwd:-unknown}" >&2
  exit 64
fi

# Every process in the group and every process started from one of them, and their groups.
groups="$(ps -A -o pid=,ppid=,pgid= | awk -v root="$pgid" '
  { pid[NR] = $1; ppid[NR] = $2; grp[NR] = $3 }
  END {
    for (i = 1; i <= NR; i++) if (grp[i] == root) mine[pid[i]] = 1
    do {
      added = 0
      for (i = 1; i <= NR; i++)
        if (!(pid[i] in mine) && (ppid[i] in mine)) { mine[pid[i]] = 1; added = 1 }
    } while (added)
    for (i = 1; i <= NR; i++) if (pid[i] in mine) seen[grp[i]] = 1
    for (g in seen) print g
  }')"
groups="$(printf '%s\n' $groups | sort -n | tr '\n' ' ')"

echo "e2e-stop: stopping process groups $groups(the run is $pgid)"
for g in $groups; do kill -TERM -- "-$g" 2>/dev/null; done

alive() {
  local g
  for g in $groups; do kill -0 -- "-$g" 2>/dev/null && return 0; done
  return 1
}
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  alive || break
  sleep 0.5
done
if alive; then
  echo "e2e-stop: still running after 10 s; sending SIGKILL"
  for g in $groups; do kill -KILL -- "-$g" 2>/dev/null; done
fi

[ "$(cat "$pidfile" 2>/dev/null)" = "$pgid" ] && rm -f "$pidfile"
echo "e2e-stop: stopped"
