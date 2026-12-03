#!/usr/bin/env bash
# Waits until a PR's checks have finished, then says whether they all passed. `gh pr checks --watch`
# can end with exit code 0 while the `e2e` jobs are still pending (they start after `check`, #102),
# so this reads `gh pr checks` itself until no check is pending.
#
#   bash .claude/scripts/wait-checks.sh 249
#   WAIT_CHECKS_TIMEOUT_MIN=60 WAIT_CHECKS_INTERVAL=20 bash .claude/scripts/wait-checks.sh 249
#
# Reads the checks every WAIT_CHECKS_INTERVAL seconds (default 30). It stops when two reads in a row
# have no pending check: a job that starts after another one can show up a moment late, and right
# after a push GitHub reports no checks at all, which counts as pending. Then it prints every check
# (the `gh pr checks` table) and exits:
#   0  every check passed (a `skipping` check counts as passed: its workflow chose not to run it)
#   1  a check failed or was cancelled (a cancelled run tested nothing)
#   3  still pending after WAIT_CHECKS_TIMEOUT_MIN minutes (default 40)
#   64 bad usage, or the PR cannot be read
# Written for macOS bash 3.2.
set -uo pipefail

repo="ryokky59/reading-room"
timeout_min="${WAIT_CHECKS_TIMEOUT_MIN:-40}"
interval="${WAIT_CHECKS_INTERVAL:-30}"

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: bash .claude/scripts/wait-checks.sh <PR number>" >&2
  exit 64
fi
if ! [[ "$timeout_min" =~ ^[0-9]+$ ]] || ! [[ "$interval" =~ ^[0-9]+$ ]] || [ "$interval" -eq 0 ]; then
  echo "wait-checks: WAIT_CHECKS_TIMEOUT_MIN and WAIT_CHECKS_INTERVAL must be whole numbers" >&2
  exit 64
fi
pr="$1"

if ! gh pr view "$pr" --repo "$repo" --json state >/dev/null; then
  echo "wait-checks: cannot read PR #$pr in $repo" >&2
  exit 64
fi

deadline=$(( $(date +%s) + timeout_min * 60 ))
clear_reads=0

while :; do
  # One "<bucket> <name>" line per check. The exit code is not used: gh exits 8 while checks are
  # pending and 1 when there are none yet, and either way the lines say what we need.
  buckets="$(gh pr checks "$pr" --repo "$repo" --json bucket,name --jq '.[] | "\(.bucket) \(.name)"' 2>/dev/null)"
  pending="$(printf '%s\n' "$buckets" | grep -c '^pending ')"
  total="$(printf '%s\n' "$buckets" | grep -c .)"

  if [ "$total" -gt 0 ] && [ "$pending" -eq 0 ]; then
    clear_reads=$(( clear_reads + 1 ))
  else
    clear_reads=0
  fi
  if [ "$total" -eq 0 ]; then
    echo "wait-checks: $(date '+%H:%M:%S') PR #$pr: no checks yet (counted as pending)" >&2
  else
    echo "wait-checks: $(date '+%H:%M:%S') PR #$pr: ${total} checks, ${pending} pending" >&2
  fi
  [ "$clear_reads" -ge 2 ] && break

  if [ "$(date +%s)" -ge "$deadline" ]; then
    gh pr checks "$pr" --repo "$repo"
    echo "wait-checks: still pending after ${timeout_min} min" >&2
    exit 3
  fi
  sleep "$interval"
done

gh pr checks "$pr" --repo "$repo"
bad="$(printf '%s\n' "$buckets" | grep -E '^(fail|cancel) ')"
if [ -n "$bad" ]; then
  echo "wait-checks: failed or cancelled:" >&2
  printf '%s\n' "$bad" >&2
  exit 1
fi
echo "wait-checks: every check passed" >&2
exit 0
