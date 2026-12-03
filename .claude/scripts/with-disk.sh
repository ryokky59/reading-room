#!/usr/bin/env bash
# Runs a command only when the disk has enough free space, so `npm ci`, a build or an E2E run
# does not start on a nearly full disk and stop the shell midway, losing what it had found
# (#56, #138, #162).
#
#   bash .claude/scripts/with-disk.sh npm run build
#   MIN_FREE_GB=5 bash .claude/scripts/with-disk.sh npx playwright test
#   E2E_PORT=3403 bash .claude/scripts/with-disk.sh npm run test:e2e
#
# An environment assignment goes before `bash`. Written after this script (`with-disk.sh
# E2E_PORT=3403 npm ...`) it would be taken as the command's name and fail with 127, so a first
# argument of the form NAME=value stops here with exit 64 and the right line (#250).
#
# Prints the free space of / (macOS `df -g`, whole GB). With at least MIN_FREE_GB (default 2) it
# replaces itself with the command, so the command's exit code is returned. Below that it does not
# run the command and exits 2.
set -euo pipefail

min="${MIN_FREE_GB:-2}"
if ! [[ "$min" =~ ^[0-9]+$ ]]; then
  echo "with-disk: MIN_FREE_GB must be a whole number of GB, got '$min'" >&2
  exit 64
fi
if [ "$#" -eq 0 ]; then
  echo "usage: bash .claude/scripts/with-disk.sh <command> [args...]" >&2
  exit 64
fi
if [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
  assigns=()
  while [ "$#" -gt 0 ] && [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do
    assigns+=("$1")
    shift
  done
  if [ "${#assigns[@]}" -eq 1 ]; then
    what="'${assigns[0]}' is an environment assignment, not a command. Put it"
  else
    what="'${assigns[*]}' are environment assignments, not a command. Put them"
  fi
  # Each word is shell-quoted (%q leaves plain words as they are), so the line can be pasted back.
  printf -v fixed '%q ' "${assigns[@]}"
  fixed+="bash .claude/scripts/with-disk.sh"
  if [ "$#" -eq 0 ]; then
    fixed+=" <command>"
  else
    printf -v rest ' %q' "$@"
    fixed+="$rest"
  fi
  echo "with-disk: $what before bash: $fixed" >&2
  exit 64
fi

free="$(df -g / | awk 'NR==2{print $4}')"
if ! [[ "$free" =~ ^[0-9]+$ ]]; then
  echo "with-disk: could not read the free disk from 'df -g /'" >&2
  exit 64
fi

if [ "$free" -lt "$min" ]; then
  echo "with-disk: ${free} GB free, under ${min} GB. Not running: $*" >&2
  echo "with-disk: write on the Issue or PR what is done and what is left, and report." >&2
  exit 2
fi

echo "with-disk: ${free} GB free (need ${min} GB). Running: $*" >&2
exec "$@"
