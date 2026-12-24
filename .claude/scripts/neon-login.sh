#!/usr/bin/env bash
# Whether this Mac's Neon CLI is logged in and reaches the production project: exits 0 when it is,
# 1 when it is not (the owner runs `npx neonctl auth`). It never starts a login: with CI=1 neonctl
# fails at once instead of opening a browser sign-in, which it may otherwise do in an agent's shell.
# Run it before merging a PR with a migration (.claude/automation/pick-issue.md step 5, #286).
#
#   bash .claude/scripts/neon-login.sh
set -u
PROJECT_ID=round-feather-65545481 # reading-room-db

if err=$(CI=1 timeout 60 npx -y neonctl projects get "$PROJECT_ID" --output json 2>&1 >/dev/null </dev/null); then
  echo "neon-login: logged in, project $PROJECT_ID reachable"
  exit 0
fi
echo "neon-login: no Neon CLI login, or project $PROJECT_ID not reachable. The owner may need to run \`npx neonctl auth\`." >&2
printf '%s\n' "$err" | head -3 >&2
exit 1
