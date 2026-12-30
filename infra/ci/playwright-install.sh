#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Install Playwright browsers on a CI runner without letting a hung
# download eat the whole job.
#
# `playwright install` has no overall time limit, and a stalled download
# once held the "DuckDB spatial under the page policy" job until its
# 25-minute limit cancelled it. Two steps, each with its own cap:
#   1. the system libraries (`install-deps`, apt) run once, capped at
#      900 s because a slow Ubuntu mirror can take over ten minutes and
#      still succeed, and never inside the retries, because a killed apt can leave dpkg locked and break
#      every attempt after it;
#   2. the browser download (`install`) is capped per attempt (default
#      240 s) and retried, so a stuck connection costs minutes, not the
#      job. With the browsers already in the cache
#      (~/.cache/ms-playwright) there is nothing to download and the
#      first attempt finishes at once.
# Worst case: the libraries cap plus attempts x cap plus backoff, 28.5
# minutes by default, kill grace included. A job that calls this needs a
# limit above that.
#
# Usage: infra/ci/playwright-install.sh <browser>...
# Run it from the repository root. Env: PW_ATTEMPTS (3), PW_ATTEMPT_SECONDS (240), PW_DEPS_SECONDS (900).
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: $0 <browser>..." >&2; exit 2; }
attempts="${PW_ATTEMPTS:-3}"
limit="${PW_ATTEMPT_SECONDS:-240}"
deps_limit="${PW_DEPS_SECONDS:-900}"
# System libraries first, once. No retry: see above.
timeout --kill-after=15 "$deps_limit" pnpm -C e2e exec playwright install-deps "$@" \
  || { echo "::error::Playwright install-deps failed or passed ${deps_limit}s."; exit 1; }
for i in $(seq 1 "$attempts"); do
  if timeout --kill-after=15 "$limit" pnpm -C e2e exec playwright install "$@"; then
    exit 0
  fi
  echo "::warning::Playwright install attempt $i of $attempts failed or passed ${limit}s."
  [ "$i" = "$attempts" ] || sleep $((i * 10))
done
echo "::error::Playwright install failed after $attempts attempts."
exit 1
