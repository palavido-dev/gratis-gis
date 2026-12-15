#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Provider groups to roles (#1032) against a REAL Keycloak 26.0. One
# container brokers to a second realm on itself, so no outside provider is
# needed. The test builds the setup the Admin > Security page builds, signs
# in through the broker, and checks the claims the portal reads:
# idp_alias comes from the sign-in session, idp_groups follows the
# provider, a password sign-in carries no method, and a person cannot
# edit their own idp_groups. The script in idp-group-claim.kc.test.py
# holds the steps and the six assertions.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${KC_TEST_CONTAINER:-gg-kc-idp-groups}"
# The authorize address is followed by this process and by Keycloak
# itself, so the published port must equal the container port.
PORT=8080

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=bootstrap-test-secret \
  -p "127.0.0.1:${PORT}:8080" \
  quay.io/keycloak/keycloak:26.8.2 start-dev >/dev/null

cleanup() {
  if [[ "${KC_TEST_KEEP:-0}" != "1" ]]; then docker rm -f "$NAME" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

ready=0
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:${PORT}/realms/master" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
[[ "$ready" -eq 1 ]] || { echo "FAIL: keycloak did not become ready" >&2; docker logs "$NAME" 2>&1 | tail -20 >&2; exit 1; }

KC_BASE="http://127.0.0.1:${PORT}" \
KC_ADMIN_PASSWORD=bootstrap-test-secret \
GG_REPO_ROOT="$ROOT" \
  python3 -I "$ROOT/infra/idp-group-claim.kc.test.py" || {
    rc=$?
    echo "--- keycloak log (last lines) ---" >&2
    docker logs --tail 40 "$NAME" 2>&1 | cut -c1-300 >&2
    exit "$rc"
  }
