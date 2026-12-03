#!/usr/bin/env bash
# Checks out a PR's head in its own worktree for review and prints that worktree's absolute path,
# so the reviewer works in the path it was given and not in a guessed one (#132, #259: a review
# ran its first checks in the developer's worktree after `cd` to the wrong path).
#
#   dir="$(bash .claude/scripts/review-worktree.sh 261)" && cd "$dir" && npm run lint
#   bash .claude/scripts/review-worktree.sh --remove 261
#
# The worktree is ../reading-room-review-<PR> next to the current worktree, detached at the PR's
# head. An existing one is moved to the PR's latest head. Exits 64 on bad usage or when the PR
# cannot be read. Written for macOS bash 3.2.
set -euo pipefail

repo="ryokky59/reading-room"
remove=0
if [ "${1:-}" = "--remove" ]; then remove=1; shift; fi
if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: bash .claude/scripts/review-worktree.sh [--remove] <PR number>" >&2
  exit 64
fi
pr="$1"
top="$(git rev-parse --show-toplevel)"
dir="$(cd "$top/.." && pwd)/reading-room-review-$pr"

if [ "$remove" = 1 ]; then
  if [ -d "$dir" ]; then git worktree remove --force "$dir"; fi
  echo "review-worktree: removed $dir" >&2
  exit 0
fi

if ! head="$(gh pr view "$pr" --repo "$repo" --json headRefOid --jq .headRefOid)" || [ -z "$head" ]; then
  echo "review-worktree: cannot read PR #$pr" >&2
  exit 64
fi
git fetch -q origin "pull/$pr/head" >&2
if [ -d "$dir" ]; then
  git -C "$dir" checkout -q --detach "$head" >&2
else
  git worktree add -q --detach "$dir" "$head" >&2
fi
echo "review-worktree: PR #$pr at ${head:0:7} in $dir" >&2
echo "$dir"
