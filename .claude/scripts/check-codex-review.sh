#!/usr/bin/env bash
# Says whether Codex Reviewer's review is on a PR, for the PR's current head commit, and passed.
# Read this before merging, not Codex Reviewer's answer: PRs #261-#270 were merged on an answer of
# 問題なし whose review was never posted (its link was Claude's review, or no review at all).
#
#   bash .claude/scripts/check-codex-review.sh 271
#
# Reads the head SHA (`gh pr view --json headRefOid`) and every review on the PR
# (`gh api .../pulls/<n>/reviews --paginate`). Of the reviews whose commit_id is that SHA and whose
# body starts with `## Codex Reviewer:` (not a draft), the latest decides. Prints one line saying why, with the
# review's URL when there is one, and exits:
#   0  the latest's first line is `## Codex Reviewer: 問題なし` (trailing spaces aside)
#   1  there is none for the head commit (not asked, not posted, or posted on an older commit)
#   2  the latest starts with `## Codex Reviewer: 要修正`, or with anything else after the colon
#   64 bad usage, or the PR or its reviews cannot be read
# Needs only gh (its --jq), not jq. Written for macOS bash 3.2.
set -uo pipefail

repo="ryokky59/reading-room"
prefix='## Codex Reviewer:'

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: bash .claude/scripts/check-codex-review.sh <PR number>" >&2
  exit 64
fi
pr="$1"

if ! head=$(gh pr view "$pr" --repo "$repo" --json headRefOid -q .headRefOid) ||
  ! [[ "$head" =~ ^[0-9a-f]{40}$ ]]; then
  echo "check-codex-review: cannot read the head commit of PR #$pr in $repo" >&2
  exit 64
fi

# One line per Codex review on the head commit, oldest first (the API lists reviews in the order
# they were submitted): "<html_url> <first line of the body>". The SHA is checked as hex above, so
# it can go into the filter as it is.
if ! lines=$(gh api "repos/$repo/pulls/$pr/reviews" --paginate --jq \
  ".[] | select(.commit_id == \"$head\" and .state != \"PENDING\")
   | select((.body // \"\") | startswith(\"$prefix\"))
   | \"\(.html_url) \(.body | split(\"\n\")[0] | sub(\"[[:space:]]+$\"; \"\"))\""); then
  echo "check-codex-review: cannot read the reviews of PR #$pr in $repo" >&2
  exit 64
fi

short=${head:0:7}
if [ -z "$lines" ]; then
  echo "check-codex-review: PR #$pr has no review starting with '$prefix' on its head $short"
  exit 1
fi

latest=$(printf '%s\n' "$lines" | tail -n 1)
url=${latest%% *}
heading=${latest#* }
case "$heading" in
  "$prefix 問題なし")
    echo "check-codex-review: PR #$pr passed on $short: $url"
    exit 0
    ;;
  "$prefix 要修正"*)
    echo "check-codex-review: PR #$pr has 要修正 left on $short: $url"
    exit 2
    ;;
  *)
    echo "check-codex-review: PR #$pr: the latest Codex review on $short is neither 問題なし nor 要修正 ('$heading'): $url"
    exit 2
    ;;
esac
