#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Prove what a real Keycloak says when a refresh token belongs to a disabled user. The Android and iOS apps clear a
# removed account's data only when the sign-in server answers 400 invalid_grant with the exact text "User disabled"
# (see RevocationSignal in clients/android and clients/ios). If a Keycloak upgrade changes that text the apps fail safe
# (nothing is cleared) but the feature would silently stop working, so this check fails first.
set -euo pipefail

NAME="${KC_TEST_CONTAINER:-gg-kc-disabled-test}"
PORT="${KC_TEST_PORT:-18081}"

fail() { echo "FAIL: $*" >&2; exit 1; }

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=bootstrap-test-secret \
  -p "127.0.0.1:${PORT}:8080" \
  quay.io/keycloak/keycloak:26.8.2 start-dev >/dev/null

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

ready=0
for _ in $(seq 1 60); do
  if docker exec "$NAME" /opt/keycloak/bin/kcadm.sh config credentials \
      --server http://127.0.0.1:8080 --realm master \
      --user admin --password bootstrap-test-secret >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
[[ "$ready" -eq 1 ]] || fail "keycloak did not become ready"

kcadm() { docker exec "$NAME" /opt/keycloak/bin/kcadm.sh "$@"; }

kcadm create realms -s realm=gratis-gis -s enabled=true >/dev/null
kcadm create users -r gratis-gis \
  -s username=field-tech -s enabled=true -s emailVerified=true \
  -s email=field-tech@example.test -s firstName=Field -s lastName=Tech >/dev/null
kcadm set-password -r gratis-gis --username field-tech --new-password test-secret >/dev/null
user_id="$(kcadm get users -r gratis-gis -q username=field-tech --fields id --format csv --noquotes)"
kcadm update "users/${user_id}" -r gratis-gis -s 'requiredActions=[]' -s emailVerified=true >/dev/null
kcadm create clients -r gratis-gis \
  -s clientId=disabled-check -s publicClient=true \
  -s directAccessGrantsEnabled=true -s standardFlowEnabled=false >/dev/null

TOKEN_URL="http://127.0.0.1:${PORT}/realms/gratis-gis/protocol/openid-connect/token"

# An offline refresh token, like the apps hold.
login="$(curl -sS -X POST "$TOKEN_URL" -d client_id=disabled-check -d grant_type=password \
  -d username=field-tech -d password=test-secret -d scope=offline_access)"
refresh="$(printf '%s' "$login" | python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["refresh_token"])')" \
  || fail "could not get an offline refresh token"

refresh_call() {
  curl -sS -o /tmp/gg-kc-disabled.$$ -w '%{http_code}' -X POST "$TOKEN_URL" \
    -d client_id=disabled-check -d grant_type=refresh_token -d "refresh_token=${refresh}"
}
field() { python3 -c 'import json,sys; print(json.loads(open(sys.argv[1]).read()).get(sys.argv[2], ""))' /tmp/gg-kc-disabled.$$ "$1"; }

[[ "$(refresh_call)" == "200" ]] || fail "a refresh for an enabled user did not work"
# Keycloak may rotate the token; this one is reusable, but pick up a new one if given.
new="$(field refresh_token)"; [[ -n "$new" ]] && refresh="$new"

kcadm update "users/${user_id}" -r gratis-gis -s enabled=false >/dev/null
status="$(refresh_call)"
[[ "$status" == "400" ]] || { rm -f /tmp/gg-kc-disabled.$$; fail "a disabled user's refresh answered $status, not 400"; }
[[ "$(field error)" == "invalid_grant" ]] || { rm -f /tmp/gg-kc-disabled.$$; fail "error was not invalid_grant"; }
description="$(field error_description)"
[[ "$description" == "User disabled" ]] || { rm -f /tmp/gg-kc-disabled.$$; fail "description changed to: $description (the apps look for exactly: User disabled)"; }

# Enabled again, the same token works, so a disable that is undone costs nothing.
kcadm update "users/${user_id}" -r gratis-gis -s enabled=true >/dev/null
[[ "$(refresh_call)" == "200" ]] || { rm -f /tmp/gg-kc-disabled.$$; fail "a re-enabled user's refresh did not work again"; }
rm -f /tmp/gg-kc-disabled.$$

echo "keycloak disabled user text: passed"
