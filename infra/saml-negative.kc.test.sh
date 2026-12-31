#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Forged, tampered, expired and replayed SAML sign-ins against a REAL Keycloak 26. The script in
# saml-negative.kc.test.py plays the identity provider and must get a correct response through and every wrong
# one refused. It needs the python packages cryptography and lxml (KC_PYTHON names an interpreter that has them).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${KC_TEST_CONTAINER:-gg-kc-saml-negative}"
# The sign-on address is followed by this process and by Keycloak itself, so the published port must equal
# the container port.
PORT=8080

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=bootstrap-test-secret \
  -p "127.0.0.1:${PORT}:8080" \
  quay.io/keycloak/keycloak:26.8.4 start-dev --hostname=http://127.0.0.1:${PORT} >/dev/null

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
  "${KC_PYTHON:-python3}" -I "$ROOT/infra/saml-negative.kc.test.py" || {
    rc=$?
    echo "--- keycloak log (last lines) ---" >&2
    docker logs --tail 40 "$NAME" 2>&1 | cut -c1-300 >&2
    exit "$rc"
  }
