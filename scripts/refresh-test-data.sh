#!/usr/bin/env bash
# GitHub pauses the 3-hourly update after 60 days without a commit. After 30 quiet days this commits
# the forecast that has just passed all checks as the new test data, at most once a month.
set -euo pipefail

check=src/__tests__/fixtures/forecast-check.json
quiet_days=$((($(date +%s) - $(git log -1 --format=%ct)) / 86400))
if [ "$quiet_days" -lt 30 ]; then
  echo "The last commit is $quiet_days days old. Nothing to do."
  exit 0
fi
if [ ! -f forecast/check.json ]; then
  echo "::warning::No checked forecast to refresh the test data with."
  exit 0
fi
cp forecast/check.json "$check"
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git add "$check"
git diff --cached --quiet || git commit -m 'Refresh the recorded forecast for the overlay checks'
git push
