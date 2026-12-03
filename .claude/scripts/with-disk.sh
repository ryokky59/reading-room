#!/usr/bin/env bash
# Runs a command only when the disk has enough free space, so `npm ci`, a build or an E2E run
# does not start on a nearly full disk and stop the shell midway, losing what it had found
# (#56, #138, #162).
#
#   bash .claude/scripts/with-disk.sh npm run build
#   MIN_FREE_GB=5 bash .claude/scripts/with-disk.sh npm ci
#
# Start an E2E run with `E2E_PORT=<port> bash .claude/scripts/e2e-run.sh` (it goes through this
# script). A run started here directly cannot be stopped by e2e-stop.sh, so `npm run test:e2e` or
# `npx playwright test` given here stops with exit 64 and the e2e-run.sh line, unless E2E_RUN_LOG
# is set (e2e-run.sh sets it) (#247, #254, #259).
#
# An environment assignment goes before `bash`. Written after this script (`with-disk.sh
# MIN_FREE_GB=5 npm ...`) it would be taken as the command's name and fail with 127, so a first
# argument of the form NAME=value stops here with exit 64 and the right line (#250).
#
# Both checks come before the disk's. Prints the free space of / (macOS `df -g`, whole GB). With at
# least MIN_FREE_GB (default 2) it replaces itself with the command, so the command's exit code is
# returned. Below that it does not run the command and exits 2.
# Written for macOS bash 3.2: an empty array is not expanded under `set -u`.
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
# Sets e2e_args to the words after the start and returns 0 when "$@" starts an E2E run:
# `npm [options] run test:e2e [-- args]`, or `[npx [options]] playwright [options] test [args]`.
is_e2e_start() {
  e2e_args=()
  if [ "${1:-}" = npm ]; then
    shift
    while [ "$#" -gt 0 ] && [[ "$1" == -* ]]; do shift; done
    if [ "$#" -lt 2 ] || { [ "$1" != run ] && [ "$1" != run-script ]; } || [ "$2" != test:e2e ]; then
      return 1
    fi
    shift 2
    [ "${1:-}" = -- ] && shift
  else
    if [ "${1:-}" = npx ]; then
      shift
      while [ "$#" -gt 0 ] && [[ "$1" == -* ]]; do shift; done
    fi
    case "${1:-}" in
      playwright | */playwright) shift ;;
      *) return 1 ;;
    esac
    while [ "$#" -gt 0 ] && [[ "$1" == -* ]]; do shift; done
    [ "${1:-}" = test ] || return 1
    shift
  fi
  if [ "$#" -gt 0 ]; then e2e_args=("$@"); fi
  return 0
}

assigns=()
while [ "$#" -gt 0 ] && [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do
  assigns+=("$1")
  shift
done

if [ -z "${E2E_RUN_LOG:-}" ] && is_e2e_start "$@"; then
  # Each word is shell-quoted (%q leaves plain words as they are), so the line can be pasted back.
  fixed=""
  has_port=""
  if [ "${#assigns[@]}" -gt 0 ]; then
    printf -v fixed '%q ' "${assigns[@]}"
    for a in "${assigns[@]}"; do
      [[ "$a" == E2E_PORT=* ]] && has_port=1
    done
  fi
  if [ -z "$has_port" ]; then
    if [ -n "${E2E_PORT:-}" ]; then
      printf -v fixed '%sE2E_PORT=%q ' "$fixed" "$E2E_PORT"
    else
      fixed+="E2E_PORT=<port> "
    fi
  fi
  fixed+="bash .claude/scripts/e2e-run.sh"
  if [ "${#e2e_args[@]}" -gt 0 ]; then
    printf -v rest ' %q' "${e2e_args[@]}"
    fixed+="$rest"
  fi
  echo "with-disk: not running '$*': e2e-stop.sh cannot stop an E2E run started here (#247)." >&2
  echo "with-disk: start E2E with: $fixed" >&2
  exit 64
fi

if [ "${#assigns[@]}" -gt 0 ]; then
  if [ "${#assigns[@]}" -eq 1 ]; then
    what="'${assigns[0]}' is an environment assignment, not a command. Put it"
  else
    what="'${assigns[*]}' are environment assignments, not a command. Put them"
  fi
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
