#!/usr/bin/env bash
# Fails when CLAUDE.md is larger than MAX_BYTES. CLAUDE.md is read at the start of every task, and
# retrospectives kept adding sentences to it (9 KB on 11/25, 18 KB on 12/3, cut back in #244), so
# growing it past the limit should be a choice someone sees in CI, not a drift (#248).
# Run from the repository root. An optional argument names another file to check (a copy, to try
# the script).
set -euo pipefail

# The only place the limit is written.
MAX_BYTES=10000

file=${1:-CLAUDE.md}
size=$(wc -c <"$file" | tr -d ' ')

if [ "$size" -gt "$MAX_BYTES" ]; then
  echo "error: $file is $size bytes, over the limit of $MAX_BYTES bytes." >&2
  echo "E2E・CI の注意は e2e/README.md、作業ごとの注意はそのエージェントや手順のファイルへ。足すなら近い項目にまとめるか古い項目を消す。" >&2
  exit 1
fi

echo "$file is $size bytes (limit $MAX_BYTES)."
