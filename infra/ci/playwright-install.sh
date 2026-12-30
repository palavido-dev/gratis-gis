#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Install Playwright browsers on a CI runner without letting a hung
# download eat the whole job.
#
# `playwright install` has no overall time limit, and a stalled download
# once held the "DuckDB spatial under the page policy" job until its
# 25-minute limit cancelled it. Each attempt here is capped (default
# 300 s) and a failed or timed-out attempt is retried, so a stuck
# connection costs minutes, not the job. With the browsers already in the
# cache (~/.cache/ms-playwright) there is nothing to download and the
# first attempt finishes at once; --with-deps still installs the system
# libraries.
#
# Usage: infra/ci/playwright-install.sh <browser>...
# Run it from the repository root. Env: PW_ATTEMPTS (3), PW_ATTEMPT_SECONDS (300).
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: $0 <browser>..." >&2; exit 2; }
attempts="${PW_ATTEMPTS:-3}"
limit="${PW_ATTEMPT_SECONDS:-300}"
# Give up on a connection that makes no progress rather than waiting on it.
export PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT="${PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT:-60000}"
for i in $(seq 1 "$attempts"); do
  if timeout --kill-after=15 "$limit" pnpm -C e2e exec playwright install --with-deps "$@"; then
    exit 0
  fi
  echo "::warning::Playwright install attempt $i of $attempts failed or passed ${limit}s."
  [ "$i" = "$attempts" ] || sleep $((i * 10))
done
echo "::error::Playwright install failed after $attempts attempts."
exit 1
