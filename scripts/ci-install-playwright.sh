#!/usr/bin/env bash
# Installs Playwright's chromium-headless-shell and its system dependencies on
# a CI runner.
#
# packages.microsoft.com sometimes answers 403. `apt-get update` (run by
# `--with-deps`) then exits 100 and the install fails. So any apt source that
# points at packages.microsoft.com is removed first, and the install is retried.
#
# Usage: scripts/ci-install-playwright.sh [working-dir]
#   working-dir  optional; run the install from this directory (e.g. admin) so
#                the browser revision matches that package's @playwright/test.
set -euo pipefail

MAX_ATTEMPTS=3
RETRY_DELAY_SECONDS=10

if [ "$#" -gt 1 ]; then
  echo "usage: $0 [working-dir]" >&2
  exit 2
fi

if [ -n "${1:-}" ]; then
  cd "$1"
fi

# Drop apt sources that point at packages.microsoft.com. Having none is fine.
mapfile -t stale_lists < <(grep -l 'packages\.microsoft\.com' /etc/apt/sources.list.d/* 2>/dev/null || true)
for file in "${stale_lists[@]}"; do
  echo "Removing apt source $file"
  sudo rm -f -- "$file"
done

if [ -f /etc/apt/sources.list ] && grep -q 'packages\.microsoft\.com' /etc/apt/sources.list; then
  echo "Removing packages.microsoft.com lines from /etc/apt/sources.list"
  sudo sed -i '/packages\.microsoft\.com/d' /etc/apt/sources.list
fi

attempt=1
until bunx playwright install --with-deps chromium-headless-shell; do
  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    echo "playwright install failed after $MAX_ATTEMPTS attempts" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  echo "playwright install failed; attempt $attempt of $MAX_ATTEMPTS in ${RETRY_DELAY_SECONDS}s" >&2
  sleep "$RETRY_DELAY_SECONDS"
done
