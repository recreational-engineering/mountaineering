#!/usr/bin/env bash
# Prepares the satellite snow map that is published with the app, and hands raw image values to the
# tests. Satellites pass about once a day, so a map from the last 10 hours is kept, and also the last
# one if the images cannot be reached.
set -euo pipefail

max_age_s=36000
check=src/__tests__/fixtures/snow-check.json
age_s=$((max_age_s + 1))
if [ -f snow/files/index.json ] && [ -f snow/check.json ]; then
  created=$(node -p "Date.parse(JSON.parse(require('fs').readFileSync('snow/files/index.json')).createdAt)")
  age_s=$(($(date +%s) - created / 1000))
fi

if [ "$age_s" -le "$max_age_s" ]; then
  echo "The last snow map is $((age_s / 60)) minutes old."
elif mkdir -p snow/state && rm -rf snow/new && mkdir -p snow/new &&
  python -m pip install --quiet -r scripts/requirements-snow-map.txt &&
  timeout 2400 python scripts/build-snow-map.py snow/new/files snow/state snow/new/check.json; then
  rm -rf snow/files
  mv snow/new/files snow/files
  mv snow/new/check.json snow/check.json
  echo "is_new=true" >> "${GITHUB_OUTPUT:-/dev/null}"
elif [ -f snow/check.json ]; then
  echo "::warning::No new snow map. Publishing the one from $((age_s / 3600)) hours ago."
else
  echo "::warning::No snow map. The app shows that it is not available."
  rm -rf snow
fi
rm -rf snow/new

if [ -f snow/check.json ]; then cp snow/check.json "$check"; fi
