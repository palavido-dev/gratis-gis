#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Checks the load test scripts against a mock portal, with no real server.
# Needs node 20+ and k6 on the path (or K6=/path/to/k6).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'kill $mock 2>/dev/null || true; rm -rf "$tmp"' EXIT
port="${PORT:-4010}"
MOCK_THROTTLE_EVERY="${MOCK_THROTTLE_EVERY:-40}" node "$here/selftest/mock-portal.mjs" "$port" & mock=$!
sleep 1
printf 'testkey-one\ntestkey-two\n' > "$tmp/keys"
node "$here/seed.mjs" --base "http://localhost:$port/api" --key-file "$tmp/keys" --state "$tmp/state.json" --preload 120 --confirm-host "localhost:$port"
CONFIRM_HOST="localhost:$port" STATE_FILE="$tmp/state.json" RESULTS_DIR="$tmp" "$here/run.sh" smoke "$tmp/keys" selftest
grep -q "Photos sent: [1-9]" "$tmp/selftest-summary.md" || { echo "no photos were sent" >&2; exit 1; }
grep -q "Failed steps: 0.00 percent" "$tmp/selftest-summary.md" || { echo "steps failed" >&2; cat "$tmp/selftest-summary.md"; exit 1; }
# PHOTOS_MAX=0 must really run without photos (0 is not "unset").
PHOTOS_MIN=0 PHOTOS_MAX=0 CONFIRM_HOST="localhost:$port" STATE_FILE="$tmp/state.json" RESULTS_DIR="$tmp" "$here/run.sh" smoke "$tmp/keys" nophotos
grep -q "Photos sent: 0" "$tmp/nophotos-summary.md" || { echo "photos were sent with PHOTOS_MAX=0" >&2; exit 1; }
grep -q "Failed steps: 0.00 percent" "$tmp/nophotos-summary.md" || { echo "steps failed without photos" >&2; cat "$tmp/nophotos-summary.md"; exit 1; }
if node "$here/seed.mjs" --base "http://localhost:$port/api" --key-file "$tmp/keys" --state "$tmp/state.json" --confirm-host "localhost:$port" 2>/dev/null; then echo "second seed was allowed" >&2; exit 1; fi
node "$here/cleanup.mjs" --key-file "$tmp/keys" --state "$tmp/state.json" --confirm-host "localhost:$port"
echo "selftest passed"
