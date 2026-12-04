#!/usr/bin/env bash
# Tests .claude/scripts/check-codex-review.sh: which reviews count as Codex Reviewer's passing review
# on a PR's head commit (exit 0), which mean there is none (1) or 要修正 is left (2), and bad usage (64).
# CI runs it in the check job. Run from the repository root:
# `bash .github/scripts/test-check-codex-review.sh`.
#
# Nothing reaches GitHub: gh on PATH is a stub. `gh pr view` prints STUB_HEAD, and `gh api` runs its
# --jq filter with the real jq over the JSON file STUB_REVIEWS (one array per page, as --paginate
# applies the filter page by page). STUB_FAIL=view or STUB_FAIL=api makes that call exit 1.
# Written for macOS's bash 3.2. Nothing is written outside a temporary directory.
set -euo pipefail

script=.claude/scripts/check-codex-review.sh
[ -f "$script" ] || {
  echo "test-check-codex-review: run from the repository root ($script not found)" >&2
  exit 1
}
command -v jq >/dev/null || {
  echo "test-check-codex-review: needs jq for the stub gh" >&2
  exit 1
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  pr)
    [ "${STUB_FAIL:-}" = view ] && { echo "stub gh: view failed" >&2; exit 1; }
    echo "$STUB_HEAD"
    ;;
  api)
    [ "${STUB_FAIL:-}" = api ] && { echo "stub gh: api failed" >&2; exit 1; }
    filter=
    while [ "$#" -gt 0 ]; do
      [ "$1" = --jq ] && { filter=$2; shift; }
      shift
    done
    jq -r "$filter" "$STUB_REVIEWS"
    ;;
  *) echo "stub gh: unexpected $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/gh"

head=1111111111111111111111111111111111111111
old=2222222222222222222222222222222222222222
cases=0
failures=0

# review <id> <commit> <body>: one review object. The body is passed through jq so newlines and
# CRs are escaped as GitHub sends them.
review() {
  jq -n --argjson id "$1" --arg commit "$2" --arg body "$3" \
    '{id: $id, commit_id: $commit, body: $body,
      html_url: ("https://github.com/ryokky59/reading-room/pull/9#pullrequestreview-\($id)")}'
}

# check <label> <expected exit> <expected text in output> [args...]: runs the script on the reviews
# in $tmp/reviews.json with STUB_HEAD=$stub_head.
check() {
  local label=$1 want=$2 text=$3
  shift 3
  local out code=0
  out=$(PATH="$tmp/bin:$PATH" STUB_HEAD="$stub_head" STUB_REVIEWS="$tmp/reviews.json" \
    STUB_FAIL="${stub_fail:-}" "$BASH" "$script" "$@" 2>&1) || code=$?
  cases=$((cases + 1))
  if [ "$code" != "$want" ] || [[ "$out" != *"$text"* ]]; then
    echo "FAIL $label: exit $code (want $want), output should contain '$text':" >&2
    printf '%s\n' "$out" | sed 's/^/    /' >&2
    failures=$((failures + 1))
  fi
}

# pages <review>...: writes the reviews as one page. Use pages2 for two.
pages() {
  if [ "$#" -eq 0 ]; then echo '[]' >"$tmp/reviews.json"; else printf '%s\n' "$@" | jq -s . >"$tmp/reviews.json"; fi
}

stub_head=$head
stub_fail=

pages
check "no reviews" 1 "no review starting with '## Codex Reviewer:'" 9

pages "$(review 1 $head $'## Codex Reviewer: 問題なし\n\n指摘なし')"
check "問題なし on head" 0 "pullrequestreview-1" 9

pages "$(review 1 $head $'## Codex Reviewer: 問題なし\r\n\r\n指摘なし')"
check "問題なし with CRLF" 0 "pullrequestreview-1" 9

pages "$(review 1 $old '## Codex Reviewer: 問題なし')"
check "問題なし on an older commit only" 1 "no review" 9

pages "$(review 1 $old '## Codex Reviewer: 問題なし')" "$(review 2 $head '## Codex Reviewer: 要修正')"
check "要修正 on head, 問題なし on older" 2 "要修正 left" 9

pages "$(review 1 $head '## Codex Reviewer: 問題なし')" "$(review 2 $head $'## Codex Reviewer: 要修正\n- a')"
check "要修正 after 問題なし" 2 "pullrequestreview-2" 9

pages "$(review 1 $head '## Codex Reviewer: 要修正')" "$(review 2 $head '## Codex Reviewer: 問題なし')"
check "問題なし after 要修正" 0 "pullrequestreview-2" 9

pages "$(review 1 $head '## 判定: マージしてよい')" "$(review 2 $head '## 問題なし')"
check "Claude's review and the old heading do not count" 1 "no review" 9

pages "$(review 1 $head 'Codex Reviewer: 問題なし')" "$(review 2 $head $'見ました\n## Codex Reviewer: 問題なし')"
check "the heading must start the body" 1 "no review" 9

pages "$(review 1 $head '## Codex Reviewer: 問題なし')" "$(review 2 $head '## 判定: マージしてよい')"
check "a later review of another kind does not hide it" 0 "pullrequestreview-1" 9

pages "$(jq -n --arg c $head '{id: 1, commit_id: $c, body: null, html_url: "u"}')"
check "a review with no body" 1 "no review" 9

pages "$(review 1 $head $'## Codex Reviewer: 問題なし  \n')"
check "trailing spaces on the heading" 0 "pullrequestreview-1" 9

pages "$(review 1 $head '## Codex Reviewer: 問題なしではない')"
check "a heading that only begins with 問題なし" 2 "neither" 9

pages "$(review 1 $head '## Codex Reviewer:問題なし')"
check "no space after the colon" 2 "neither" 9

pages "$(review 1 $head '## Codex Reviewer: 要修正')" "$(review 2 $head '## Codex Reviewer: 問題なし' | jq '.state = "PENDING"')"
check "a draft review does not count" 2 "pullrequestreview-1" 9

pages "$(review 1 $head '## Codex Reviewer: 保留')"
check "neither 問題なし nor 要修正" 2 "neither" 9

{
  printf '%s\n' "$(review 1 $head '## Codex Reviewer: 問題なし')" | jq -s .
  printf '%s\n' "$(review 2 $head '## Codex Reviewer: 要修正')" | jq -s .
} >"$tmp/reviews.json"
check "two pages, 要修正 on the second" 2 "pullrequestreview-2" 9

pages "$(review 1 $head '## Codex Reviewer: 問題なし')"
check "no argument" 64 "usage"
check "not a number" 64 "usage" 9a
check "two arguments" 64 "usage" 9 10
stub_fail=view
check "pr view fails" 64 "cannot read the head" 9
stub_fail=api
check "api fails" 64 "cannot read the reviews" 9
stub_fail=
stub_head=not-a-sha
check "head is not a SHA" 64 "cannot read the head" 9

if [ "$failures" -gt 0 ]; then
  echo "test-check-codex-review: $failures of $cases cases failed" >&2
  exit 1
fi
echo "test-check-codex-review: all $cases cases passed"
