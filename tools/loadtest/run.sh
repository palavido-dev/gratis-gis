#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Runs one load test profile with k6 and writes the summary next to the
# state file. Run it from the repository root, on a machine that is NOT the
# server (a second host on the same network gives the cleanest numbers).
#
#   tools/loadtest/run.sh <profile> <keys-file> [label]
#
# profile: 50, 150 or 300 field users (viewers default to a fifth of that),
#          or "smoke" for one minute with 3 users.
# CONFIRM_HOST must be set to the server's host name, as in the state file's base URL.
# Environment: see tools/loadtest/README.md (HOLD, RAMP, PHOTOS_MIN, ...).
set -euo pipefail
profile="${1:?usage: run.sh <50|150|300|smoke> <keys-file> [label]}"
keys="${2:?keys file}"
label="${3:-users$profile}"
here="$(cd "$(dirname "$0")" && pwd)"
export STATE_FILE="${STATE_FILE:-$here/results/state.json}"
export RESULTS_DIR="${RESULTS_DIR:-$here/results}"
mkdir -p "$RESULTS_DIR"
export KEYS_FILE
KEYS_FILE="$(cd "$(dirname "$keys")" && pwd)/$(basename "$keys")"
export LABEL="$label"
case "$profile" in
  smoke) export FIELD_USERS=3 VIEWERS=2 RAMP=10s HOLD=40s ;;
  50|150|300) export FIELD_USERS="$profile" ;;
  *) echo "profile must be 50, 150, 300 or smoke" >&2; exit 2 ;;
esac
state_host="$(node -e 'console.log(new URL(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).base).host)' "$STATE_FILE")"
if [ "${CONFIRM_HOST:-}" != "$state_host" ]; then
  echo "Set CONFIRM_HOST=$state_host to show this is the server you mean to load." >&2
  exit 2
fi
K6="${K6:-k6}"
cd "$here/k6"
# k6 reads files relative to the script, so the state and keys paths are made absolute above.
STATE_FILE="$(cd "$(dirname "$STATE_FILE")" && pwd)/$(basename "$STATE_FILE")" \
RESULTS_DIR="$(cd "$RESULTS_DIR" && pwd)" \
  "$K6" run --quiet loadtest.js
