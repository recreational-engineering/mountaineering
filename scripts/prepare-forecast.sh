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

# A single lost connection ends the script, so it gets three tries
build() {
  python -m pip install --quiet -r scripts/requirements-forecast.txt || return 1
  for try in 1 2 3; do
    rm -rf forecast-new
    mkdir -p forecast-new
    if timeout 1500 python scripts/build-forecast-files.py forecast-new/files forecast-new/check.json; then return 0; fi
    echo "::warning::Try $try to prepare the forecast failed."
    sleep $((try * 20))
  done
  return 1
}

if [ "$age_s" -le "$max_age_s" ]; then
  echo "The last forecast is $((age_s / 60)) minutes old."
elif build; then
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
