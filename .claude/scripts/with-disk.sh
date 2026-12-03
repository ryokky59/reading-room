#!/usr/bin/env bash
# Runs a command only when the disk has enough free space, so `npm ci`, a build or an E2E run
# does not start on a nearly full disk and stop the shell midway, losing what it had found
# (#56, #138, #162).
#
#   bash .claude/scripts/with-disk.sh npm run build
#   MIN_FREE_GB=5 bash .claude/scripts/with-disk.sh npm ci
#
# Start an E2E run with `E2E_PORT=<port> bash .claude/scripts/e2e-run.sh` (it goes through this
# script). A run started here directly cannot be stopped by e2e-stop.sh, so an E2E start given here
# (`npm [options] run|run-script [options] test:e2e`, `npm [options] exec|x playwright test`, the
# same with npm's -- before the script or command (`npm run -- test:e2e`, `npm -- run test:e2e`,
# `npm -- exec playwright test`), `npx [options] playwright test`, `playwright test`; see
# is_e2e_start) stops with exit 64 and the e2e-run.sh line, unless E2E_RUN_LOG is set (e2e-run.sh
# sets it) (#247, #254, #259, #263, #265, #267).
# .github/scripts/test-with-disk.sh tests these checks with stub commands; CI runs it.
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
# Sets quoted to words "$@" joined by spaces, each quoted so the line can be pasted back into a
# shell: a word of safe ASCII characters only (letters, digits and _ . / : = @ % + , -) as it is,
# any other (Japanese, spaces, quotes, $, an empty word) in single quotes, a ' inside as '\''.
# Not printf %q: bash 3.2's cuts Japanese into bytes and escapes, which cannot be copied back (#263).
# The letters are listed, not given as ranges, so no locale can widen them.
safe_word='^[abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./:=@%+,-]+$'
quote_words() {
  local word one escaped="'\\''"
  quoted=""
  for word in "$@"; do
    if [[ "$word" =~ $safe_word ]]; then
      one=$word
    else
      one="'${word//\'/$escaped}'"
    fi
    quoted="${quoted:+$quoted }$one"
  done
}

# Sets quoted like quote_words for assignments NAME=value: NAME= as it is and only the value quoted
# (E2E_BASE='a b'), since a quoted whole word ('E2E_BASE=a b') is read as a command's name (#265).
quote_assigns() {
  local word all=""
  for word in "$@"; do
    if [ -n "${word#*=}" ]; then
      quote_words "${word#*=}"
    else
      quoted=""
    fi
    all="${all:+$all }${word%%=*}=$quoted"
  done
  quoted=$all
}

# Returns 0 when "$@" runs `playwright [options] test [args]`: a word that is playwright or
# */playwright whose first following word not starting with - is test. Any word may be that one, so
# an option's value before it (`npx -p @playwright/test playwright test`, even `npx -p playwright
# playwright test`) needs no list of options. Sets e2e_args to the words after test.
find_playwright_test() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      playwright | */playwright)
        shift
        local rest=("$@")
        while [ "$#" -gt 0 ] && [[ "$1" == -* ]]; do shift; done
        if [ "${1:-}" = test ]; then
          shift
          if [ "$#" -gt 0 ]; then e2e_args=("$@"); fi
          return 0
        fi
        if [ "${#rest[@]}" -eq 0 ]; then return 1; fi
        set -- "${rest[@]}"
        ;;
      *) shift ;;
    esac
  done
  return 1
}

# Returns 0 when "$@", the words after npm's run|run-script, name the script test:e2e, setting
# e2e_args to the words after it (a first -- dropped): a word before the first -- is test:e2e, or
# the word right after that -- is (npm reads every word after -- as no option, the first being the
# script, #267), unless a word before the -- surely is the script: one not starting with - whose
# previous word does not start with - or has an = (`npm run build -- test:e2e` runs build). A word
# after an option such as -w may be its value (`npm run -w x -- test:e2e`), so it does not count.
find_run_test_e2e() {
  local prev=run named=""
  while [ "$#" -gt 0 ] && [ "$1" != test:e2e ]; do
    if [ "$1" = -- ]; then
      [ -z "$named" ] && [ "${2:-}" = test:e2e ] || return 1
      shift
      break
    fi
    if [[ "$1" != -* ]] && [[ "$prev" != -* || "$prev" == *=* ]]; then named=1; fi
    prev=$1
    shift
  done
  [ "$#" -gt 0 ] || return 1
  shift
  [ "${1:-}" = -- ] && shift
  if [ "$#" -gt 0 ]; then e2e_args=("$@"); fi
  return 0
}

# Sets e2e_args to the words after the start and returns 0 when "$@" starts an E2E run:
# `npm [options] run|run-script [options] test:e2e [--] [args]`, `npm [options] exec|x [options] [--]
# playwright [options] test [args]`, `npx [options] [--] playwright [options] test [args]`, or
# `playwright [options] test [args]`. An option's value is read past without a list of options:
# npm's words before -- are searched for run|run-script followed by test:e2e (find_run_test_e2e:
# `npm run -w x test:e2e`, `npm run -- test:e2e`), or exec|x followed by the playwright form
# (`npm -w x run test:e2e`: the value x is tried as exec and passed over). At npm's first --, the
# next word is the command (`npm -- run test:e2e`, `npm -- exec playwright test`), and after
# run|run-script only the word right after it is the script: `npm -- run build -- test:e2e` runs.
# A test:e2e after -- that follows a script's name (`npm run build -- test:e2e`) is that script's
# argument and runs (#267).
is_e2e_start() {
  e2e_args=()
  case "${1:-}" in
    npm)
      shift
      while [ "$#" -gt 0 ]; do
        if [ "$1" = -- ]; then
          case "${2:-}" in
            run | run-script) find_run_test_e2e -- "${@:3}" ;;
            exec | x) find_playwright_test "${@:3}" ;;
            *) return 1 ;;
          esac
          return
        fi
        case "$1" in
          run | run-script)
            if find_run_test_e2e "${@:2}"; then return 0; fi
            ;;
          exec | x)
            if find_playwright_test "${@:2}"; then return 0; fi
            ;;
        esac
        shift
      done
      return 1
      ;;
    npx)
      shift
      find_playwright_test "$@"
      ;;
    playwright | */playwright)
      find_playwright_test "$@"
      ;;
    *) return 1 ;;
  esac
}

# The command line as given, assignments included, for the messages below.
given="$*"
assigns=()
while [ "$#" -gt 0 ] && [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do
  assigns+=("$1")
  shift
done

if [ -z "${E2E_RUN_LOG:-}" ] && is_e2e_start "$@"; then
  fixed=""
  has_port=""
  if [ "${#assigns[@]}" -gt 0 ]; then
    quote_assigns "${assigns[@]}"
    fixed="$quoted "
    for a in "${assigns[@]}"; do
      [[ "$a" == E2E_PORT=* ]] && has_port=1
    done
  fi
  if [ -z "$has_port" ]; then
    if [ -n "${E2E_PORT:-}" ]; then
      quote_assigns "E2E_PORT=$E2E_PORT"
      fixed+="$quoted "
    else
      fixed+="E2E_PORT=<port> "
    fi
  fi
  fixed+="bash .claude/scripts/e2e-run.sh"
  if [ "${#e2e_args[@]}" -gt 0 ]; then
    quote_words "${e2e_args[@]}"
    fixed+=" $quoted"
  fi
  echo "with-disk: not running '$given': e2e-stop.sh cannot stop an E2E run started here (#247)." >&2
  echo "with-disk: start E2E with: $fixed" >&2
  exit 64
fi

if [ "${#assigns[@]}" -gt 0 ]; then
  if [ "${#assigns[@]}" -eq 1 ]; then
    what="'${assigns[0]}' is an environment assignment, not a command. Put it"
  else
    what="'${assigns[*]}' are environment assignments, not a command. Put them"
  fi
  quote_assigns "${assigns[@]}"
  fixed="$quoted bash .claude/scripts/with-disk.sh"
  if [ "$#" -eq 0 ]; then
    fixed+=" <command>"
  else
    quote_words "$@"
    fixed+=" $quoted"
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
