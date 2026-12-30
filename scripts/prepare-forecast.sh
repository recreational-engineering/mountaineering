#!/usr/bin/env bash
# Prepares the forecast that is published with the app, and hands its raw data to the tests.
# Keeps the last checked one if it is new enough or if the weather services cannot be reached.
set -euo pipefail

max_age_s=5400
check=src/__tests__/fixtures/forecast-check.json
age_s=$((max_age_s + 1))
if [ -f forecast/files/index.json ] && [ -f forecast/check.json ]; then
  created=$(node -p "Date.parse(JSON.parse(require('fs').readFileSync('forecast/files/index.json')).createdAt)")
  age_s=$(($(date +%s) - created / 1000))
fi

if [ "$age_s" -le "$max_age_s" ]; then
  echo "The last forecast is $((age_s / 60)) minutes old."
elif python -m pip install --quiet -r scripts/requirements-forecast.txt &&
  mkdir -p forecast-new &&
  timeout 2400 python scripts/build-forecast-files.py forecast-new/files forecast-new/check.json; then
  rm -rf forecast
  mv forecast-new forecast
  echo "is_new=true" >> "${GITHUB_OUTPUT:-/dev/null}"
elif [ -f forecast/check.json ]; then
  echo "::warning::No new forecast. Publishing the one from $((age_s / 3600)) hours ago."
else
  echo "::warning::No forecast. The app asks Open-Meteo for single points instead."
  rm -rf forecast
fi

if [ -f forecast/check.json ]; then cp forecast/check.json "$check"; fi
