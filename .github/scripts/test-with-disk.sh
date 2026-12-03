#!/usr/bin/env bash
# Tests .claude/scripts/with-disk.sh: which command lines it stops as a direct E2E start (exit 64 and
# the e2e-run.sh line, #259, #263, #267), which it runs, the #250 line for an assignment written
# after it, and the disk check. CI runs it in the check job. Run from the repository root:
# `bash .github/scripts/test-with-disk.sh`.
#
# Nothing real runs: npm, npx and playwright on PATH are stubs that print "STUB RAN: <name> <args>"
# and exit 0, and df is a stub that prints `df -g /`'s shape with 50 GB free (ubuntu's df has no
# -g). Never try a case by hand without such stubs: a form the check misses starts an E2E run that
# e2e-stop.sh cannot stop (#263). Every case runs under LC_ALL=C and LC_ALL=C.UTF-8. Nothing is
# written outside a temporary directory, which is removed at the end.
#
# with-disk.sh runs under the same bash as this script ($BASH), not the first bash on PATH, so
# `/bin/bash .github/scripts/test-with-disk.sh` tests it with macOS's bash 3.2. Written for 3.2: no
# associative arrays or mapfile, and no empty array expanded under `set -u`.
set -euo pipefail

script=.claude/scripts/with-disk.sh
[ -f "$script" ] || {
  echo "test-with-disk: run from the repository root ($script not found)" >&2
  exit 1
}
status_before=$(git status --porcelain --ignored 2>/dev/null || true)

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
for name in npm npx playwright; do
  printf '#!/bin/sh\necho "STUB RAN: %s $*"\n' "$name" >"$tmp/bin/$name"
done
cat >"$tmp/bin/df" <<'EOF'
#!/bin/sh
echo "Filesystem 1G-blocks Used Available Capacity Mounted on"
echo "/dev/stub 460 410 50 90% /"
EOF
chmod +x "$tmp/bin/"*
stub_path="$tmp/bin:$PATH"

cases=0
failures=0
locale=
label=
out=
code=

fail() {
  echo "FAIL [$locale] $label: $*" >&2
  echo "  output:" >&2
  printf '%s\n' "$out" | sed 's/^/    /' >&2
  failures=$((failures + 1))
}

# Runs with-disk.sh: the words before -- are environment assignments for it, the words after are
# its arguments. Sets out (stdout and stderr) and code. E2E_PORT, E2E_RUN_LOG and MIN_FREE_GB are
# removed from the environment first, so only a case's own assignments count.
run() {
  local envs=()
  while [ "$1" != -- ]; do
    envs+=("$1")
    shift
  done
  shift
  cases=$((cases + 1))
  set +e
  if [ "${#envs[@]}" -gt 0 ]; then
    out=$(env -u E2E_PORT -u E2E_RUN_LOG -u MIN_FREE_GB PATH="$stub_path" LC_ALL="$locale" \
      "${envs[@]}" "$BASH" "$script" "$@" 2>&1)
  else
    out=$(env -u E2E_PORT -u E2E_RUN_LOG -u MIN_FREE_GB PATH="$stub_path" LC_ALL="$locale" \
      "$BASH" "$script" "$@" 2>&1)
  fi
  code=$?
  set -e
}

# The rest of the output line starting with "$1", or nothing (and status 1) when there is none.
line_after() {
  local line
  while IFS= read -r line; do
    case "$line" in
      "$1"*)
        printf '%s' "${line#"$1"}"
        return 0
        ;;
    esac
  done <<<"$out"
  return 1
}

# Checks that the last run stopped as an E2E start: exit 64, no stub ran, and the e2e-run.sh line
# is exactly "$1".
check_stop() {
  local guide
  [ "$code" -eq 64 ] || fail "exit $code, expected 64"
  case "$out" in *"STUB RAN"*) fail "a stub ran" ;; esac
  if ! guide=$(line_after "with-disk: start E2E with: "); then
    fail "no 'start E2E with' line"
    return
  fi
  [ "$guide" = "$1" ] || fail "the line is [$guide], expected [$1]"
  case "$guide" in *"\$'"* | *'\2'* | *'\3'*) fail "the line has \$' or a byte escape" ;; esac
}

# label "$1"; with-disk.sh with the words after -- (assignments before it) stops as an E2E start and
# prints the line "$2".
stops() {
  label=$1
  local expected=$2
  shift 2
  run "$@"
  check_stop "$expected"
}

# label "$1"; with-disk.sh with the words after -- runs the stub, printing "STUB RAN: $2", exit 0.
runs() {
  label=$1
  local expected=$2
  shift 2
  run "$@"
  [ "$code" -eq 0 ] || fail "exit $code, expected 0"
  case "$out" in *"STUB RAN: $expected"*) ;; *) fail "no 'STUB RAN: $expected'" ;; esac
  case "$out" in *"start E2E with"* | *"not running"*) fail "printed the E2E line" ;; esac
}

# label "$1"; `npx playwright test` followed by the words after "$2" stops with the e2e-run.sh line
# ending in "$2", and the words after e2e-run.sh in that line read back (eval) as exactly those words.
round_trip() {
  label=$1
  local suffix=$2
  shift 2
  run -- npx playwright test "$@"
  check_stop "E2E_PORT=<port> bash .claude/scripts/e2e-run.sh$suffix"
  local guide
  guide=$(line_after "with-disk: start E2E with: ") || return 0
  local words=${guide#"E2E_PORT=<port> bash .claude/scripts/e2e-run.sh"}
  local given=("$@") back=()
  eval "set -- $words"
  if [ "$#" -gt 0 ]; then back=("$@"); fi
  if [ "${#back[@]}" -ne "${#given[@]}" ]; then
    fail "read back ${#back[@]} words, expected ${#given[@]}"
    return
  fi
  local i=0
  while [ "$i" -lt "${#given[@]}" ]; do
    [ "${back[$i]}" = "${given[$i]}" ] || fail "word $i read back as [${back[$i]}], expected [${given[$i]}]"
    i=$((i + 1))
  done
}

for locale in C C.UTF-8; do
  # Japanese stays Japanese, byte for byte.
  stops "Japanese -g" "E2E_PORT=<port> bash .claude/scripts/e2e-run.sh -g '一覧のテスト'" \
    -- npx playwright test -g "一覧のテスト"

  # Quoting reads back word by word; plain words stay unquoted.
  round_trip "a quote and spaces" " -g 'it'\\''s a b'" -g "it's a b"
  round_trip "\$ and backslash" " --grep 'a\$b\\c'" --grep 'a$b\c'
  round_trip "an empty word" " ''" ""
  round_trip "a spec and line" " e2e/board.spec.ts:12" e2e/board.spec.ts:12
  round_trip "--last-failed" " --last-failed" --last-failed
  round_trip "Japanese and a spec" " -g '一覧のテスト' e2e/board.spec.ts:12" -g "一覧のテスト" e2e/board.spec.ts:12

  # #250's line quotes the same way.
  label="#250 line with Japanese"
  run -- MIN_FREE_GB=5 echo "一覧"
  [ "$code" -eq 64 ] || fail "exit $code, expected 64"
  case "$out" in *"STUB RAN"*) fail "a stub ran" ;; esac
  [ "$(line_after "with-disk: 'MIN_FREE_GB=5' is an environment assignment, not a command. Put it before bash: " || true)" = \
    "MIN_FREE_GB=5 bash .claude/scripts/with-disk.sh echo '一覧'" ] || fail "wrong #250 line"

  label="#250 line, npm ci"
  run -- MIN_FREE_GB=5 npm ci
  [ "$code" -eq 64 ] || fail "exit $code, expected 64"
  case "$out" in *"STUB RAN"*) fail "a stub ran" ;; esac
  [ "$(line_after "with-disk: 'MIN_FREE_GB=5' is an environment assignment, not a command. Put it before bash: " || true)" = \
    "MIN_FREE_GB=5 bash .claude/scripts/with-disk.sh npm ci" ] || fail "wrong #250 line"

  # #265: an assignment's value is quoted, not the whole word, so the line still sets it.
  stops "assignment with a space" "E2E_BASE='a b' E2E_PORT=<port> bash .claude/scripts/e2e-run.sh" \
    -- E2E_BASE="a b" npx playwright test
  label="assignment with a space sets it"
  if guide=$(line_after "with-disk: start E2E with: "); then
    # The assignments before bash, with <port> filled in as when pasting it.
    prefix=${guide%%bash .claude/scripts/e2e-run.sh*}
    got=$("$BASH" -c "${prefix//<port>/3401} printenv E2E_BASE" 2>&1) ||
      fail "the assignments before bash failed: $got"
    [ "$got" = "a b" ] || fail "E2E_BASE read back as [$got], expected [a b]"
  fi
  stops "E2E_PORT with a space before bash" "E2E_PORT='3 4' bash .claude/scripts/e2e-run.sh" \
    "E2E_PORT=3 4" -- npx playwright test
  label="#250 line, Japanese value"
  run -- MIN_FREE_GB=5 FOO=一覧 echo x
  [ "$code" -eq 64 ] || fail "exit $code, expected 64"
  case "$out" in *"STUB RAN"* | *"Running:"*) fail "the command ran" ;; esac
  guide=$(line_after "with-disk: 'MIN_FREE_GB=5 FOO=一覧' are environment assignments, not a command. Put them before bash: " || true)
  [ "$guide" = "MIN_FREE_GB=5 FOO='一覧' bash .claude/scripts/with-disk.sh echo x" ] || fail "wrong #250 line [$guide]"
  case "$guide" in *"\$'"* | *'\2'* | *'\3'*) fail "the line has \$' or a byte escape" ;; esac

  # Forms missed before #263: an option's value before the command.
  line="E2E_PORT=<port> bash .claude/scripts/e2e-run.sh"
  stops "npx -p" "$line" -- npx -p @playwright/test playwright test
  stops "npx --package" "$line" -- npx --package @playwright/test playwright test
  stops "npx -p playwright" "$line" -- npx -p playwright playwright test
  stops "npm --prefix" "$line" -- npm --prefix . run test:e2e
  stops "npm -w" "$line" -- npm -w x run test:e2e
  stops "npm --workspace" "$line" -- npm --workspace x run test:e2e
  stops "npm exec" "$line" -- npm exec playwright test
  stops "npm exec --" "$line" -- npm exec -- playwright test
  stops "npm x" "$line" -- npm x playwright test

  # #259's forms.
  stops "npm run test:e2e" "$line" -- npm run test:e2e
  stops "npm run test:e2e -- spec" "$line e2e/board.spec.ts" -- npm run test:e2e -- e2e/board.spec.ts
  stops "npx playwright test" "$line" -- npx playwright test
  stops "npx --no-install --last-failed" "$line --last-failed" -- npx --no-install playwright test --last-failed
  stops "MIN_FREE_GB=999 before bash" "$line" MIN_FREE_GB=999 -- npx playwright test
  stops "E2E_PORT after with-disk.sh" "E2E_PORT=3403 bash .claude/scripts/e2e-run.sh" -- E2E_PORT=3403 npm run test:e2e

  # #265: npm options between run|run-script and test:e2e.
  stops "npm run --silent" "$line" -- npm run --silent test:e2e
  stops "npm run -s" "$line" -- npm run -s test:e2e
  stops "npm run-script --silent" "$line" -- npm run-script --silent test:e2e
  stops "npm run -w x" "$line" -- npm run -w x test:e2e
  stops "npm run --workspace=x" "$line" -- npm run --workspace=x test:e2e
  stops "npm run --silent test:e2e -- spec" "$line e2e/board.spec.ts" -- npm run --silent test:e2e -- e2e/board.spec.ts

  # #267: npm's -- before the script or the command.
  stops "npm run -- test:e2e" "$line" -- npm run -- test:e2e
  stops "npm run-script -- test:e2e" "$line" -- npm run-script -- test:e2e
  stops "npm run -s -- test:e2e" "$line" -- npm run -s -- test:e2e
  stops "npm run -w x -- test:e2e" "$line" -- npm run -w x -- test:e2e
  stops "npm run -- test:e2e spec" "$line e2e/board.spec.ts" -- npm run -- test:e2e e2e/board.spec.ts
  stops "npm run -- test:e2e -- spec" "$line e2e/board.spec.ts" -- npm run -- test:e2e -- e2e/board.spec.ts
  stops "npm -- run test:e2e" "$line" -- npm -- run test:e2e
  stops "npm -s -- run test:e2e" "$line" -- npm -s -- run test:e2e
  stops "npm -- run-script test:e2e" "$line" -- npm -- run-script test:e2e
  stops "npm -- exec playwright test" "$line" -- npm -- exec playwright test
  stops "npm -- x playwright test" "$line" -- npm -- x playwright test
  stops "E2E_PORT before bash, npm run --" "E2E_PORT=3407 bash .claude/scripts/e2e-run.sh" \
    E2E_PORT=3407 -- npm run -- test:e2e

  # Forms that stopped before #263 too.
  stops "npx --package=" "$line" -- npx --package=@playwright/test playwright test
  stops "npx --" "$line" -- npx -- playwright test
  stops "npm --workspace=" "$line" -- npm --workspace=x run test:e2e
  stops "playwright test" "$line" -- playwright test
  stops "node_modules/.bin/playwright test" "$line" -- node_modules/.bin/playwright test
  stops "E2E_PORT before bash" "E2E_PORT=3405 bash .claude/scripts/e2e-run.sh" E2E_PORT=3405 -- npx playwright test

  # The first line names the command as given, assignments included.
  label="first line with an assignment"
  run -- E2E_PORT=3403 npx playwright test x
  [ "$(line_after "with-disk: not running '" || true)" = \
    "E2E_PORT=3403 npx playwright test x': e2e-stop.sh cannot stop an E2E run started here (#247)." ] ||
    fail "wrong first line"
  label="first line without an assignment"
  run -- npx playwright test x
  [ "$(line_after "with-disk: not running '" || true)" = \
    "npx playwright test x': e2e-stop.sh cannot stop an E2E run started here (#247)." ] ||
    fail "wrong first line"

  # Near forms that are not an E2E start still run.
  label="true"
  run -- true
  [ "$code" -eq 0 ] || fail "exit $code, expected 0"
  case "$out" in *"Running: true"*) ;; *) fail "no 'Running: true'" ;; esac
  runs "npm run build" "npm run build" -- npm run build
  runs "npm run lint" "npm run lint" -- npm run lint
  runs "npm ci" "npm ci" -- npm ci
  runs "npx playwright install chromium" "npx playwright install chromium" -- npx playwright install chromium
  runs "npx playwright install --help" "npx playwright install --help" -- npx playwright install --help
  runs "npx playwright show-report" "npx playwright show-report" -- npx playwright show-report
  runs "npx -p show-report" "npx -p @playwright/test playwright show-report" -- npx -p @playwright/test playwright show-report
  runs "npm --prefix . run build" "npm --prefix . run build" -- npm --prefix . run build
  runs "npm exec playwright install" "npm exec playwright install" -- npm exec playwright install
  runs "npm run --silent build" "npm run --silent build" -- npm run --silent build
  runs "npm run-script -s lint" "npm run-script -s lint" -- npm run-script -s lint
  runs "npm run build -- test:e2e" "npm run build -- test:e2e" -- npm run build -- test:e2e
  # #267: test:e2e after a script's name, or after a second --, is not the script.
  runs "npm run -- build -- test:e2e" "npm run -- build -- test:e2e" -- npm run -- build -- test:e2e
  runs "npm run -- build test:e2e" "npm run -- build test:e2e" -- npm run -- build test:e2e
  runs "npm -- run build -- test:e2e" "npm -- run build -- test:e2e" -- npm -- run build -- test:e2e
  runs "npm run -- -- test:e2e" "npm run -- -- test:e2e" -- npm run -- -- test:e2e
  runs "npm -- run -- test:e2e" "npm -- run -- test:e2e" -- npm -- run -- test:e2e
  runs "npm -- exec playwright install" "npm -- exec playwright install" -- npm -- exec playwright install
  label="echo playwright test"
  run -- echo playwright test
  [ "$code" -eq 0 ] || fail "exit $code, expected 0"
  case "$out" in *"start E2E with"*) fail "printed the E2E line" ;; esac
  case "$out" in *"playwright test"*) ;; *) fail "echo did not run" ;; esac
  runs "from e2e-run.sh (E2E_RUN_LOG)" "npx playwright test" E2E_RUN_LOG=x -- npx playwright test

  # Too little disk: nothing runs, exit 2.
  label="MIN_FREE_GB=999 npm run build"
  run MIN_FREE_GB=999 -- npm run build
  [ "$code" -eq 2 ] || fail "exit $code, expected 2"
  case "$out" in *"STUB RAN"*) fail "a stub ran" ;; esac
done

status_after=$(git status --porcelain --ignored 2>/dev/null || true)
if [ "$status_before" != "$status_after" ]; then
  label="git status"
  out=$status_after
  fail "the working tree changed while the cases ran"
fi

if [ "$failures" -gt 0 ]; then
  echo "test-with-disk: $failures checks failed in $cases cases (bash $BASH_VERSION)" >&2
  exit 1
fi
echo "test-with-disk: $cases cases passed (bash $BASH_VERSION, LC_ALL=C and C.UTF-8)"
