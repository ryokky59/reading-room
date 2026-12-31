#!/usr/bin/env bash
# Waits for Codex Reviewer's review on a PR's current head commit. Codex Reviewer may ask the owner in
# its own chat before posting and post only on their OK, so the review can land minutes after its
# answer said it had not posted (#296). This runs check-codex-review.sh until it exits other than 1.
#
#   bash .claude/scripts/wait-codex-review.sh 296
#   WAIT_CODEX_TIMEOUT_MIN=10 WAIT_CODEX_INTERVAL=20 bash .claude/scripts/wait-codex-review.sh 296
#
# Runs check-codex-review.sh every WAIT_CODEX_INTERVAL seconds (default 30) for up to
# WAIT_CODEX_TIMEOUT_MIN minutes (default 30), prints its last line and exits with its code:
#   0  問題なし on the head commit
#   1  still no Codex review on the head commit when the time ran out
#   2  要修正, or an unknown heading
#   64 bad usage, or the PR or its reviews cannot be read
# Written for macOS bash 3.2.
set -uo pipefail

timeout_min="${WAIT_CODEX_TIMEOUT_MIN:-30}"
interval="${WAIT_CODEX_INTERVAL:-30}"

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: bash .claude/scripts/wait-codex-review.sh <PR number>" >&2
  exit 64
fi
if ! [[ "$timeout_min" =~ ^[0-9]+$ ]] || ! [[ "$interval" =~ ^[0-9]+$ ]] || [ "$interval" -eq 0 ]; then
  echo "wait-codex-review: WAIT_CODEX_TIMEOUT_MIN and WAIT_CODEX_INTERVAL must be whole numbers" >&2
  exit 64
fi
pr="$1"
check="$(cd "$(dirname "$0")" && pwd)/check-codex-review.sh"
deadline=$(($(date +%s) + timeout_min * 60))

while :; do
  out=$(bash "$check" "$pr" 2>&1)
  code=$?
  if [ "$code" -ne 1 ] || [ "$(date +%s)" -ge "$deadline" ]; then
    printf '%s\n' "$out"
    if [ "$code" -eq 1 ]; then
      echo "wait-codex-review: still none after $timeout_min minutes"
    fi
    exit "$code"
  fi
  sleep "$interval"
done
