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
  quay.io/keycloak/keycloak:26.8.4 start-dev >/dev/null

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

# Ending a person's sessions (the provider check, "sessions ended" and "sign in again" answers) must also end the
# offline sessions the phones and the plugin hold. Both calls the portal makes are proven here, each on its own:
#  - the admin log-out ends every session the person holds, so the next refresh answers 400 invalid_grant
#    ("Stale token" on Keycloak 26.8.2, "Offline user session not found" on 26.8.4; it is timed by the
#    second, so the token must be older than the log-out). Either wording is a refusal that is not
#    "User disabled", which is all the apps rely on;
#  - deleting the person's consent for a client ends that client's offline sessions, and the next refresh answers
#    invalid_grant "Offline user session not found".
# Neither says "User disabled", so the apps sign the person out and clear nothing.
for client in field-app qgis-plugin; do
  kcadm create clients -r gratis-gis -s "clientId=${client}" -s publicClient=true \
    -s directAccessGrantsEnabled=true -s standardFlowEnabled=false >/dev/null
done
offline_login() {
  curl -sS -X POST "$TOKEN_URL" -d "client_id=$1" -d grant_type=password -d username=field-tech -d password=test-secret \
    -d scope=offline_access | python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["refresh_token"])'
}
refresh_status() {
  curl -sS -o /tmp/gg-kc-end.$$ -w '%{http_code}' -X POST "$TOKEN_URL" -d "client_id=$1" -d grant_type=refresh_token -d "refresh_token=$2"
}
refresh_text() {
  python3 -c 'import json,sys; d=json.loads(open(sys.argv[1]).read()); print(d.get("error"), "|", d.get("error_description"))' /tmp/gg-kc-end.$$
}
declare -A rt
for client in field-app qgis-plugin; do rt[$client]="$(offline_login "$client")"; done
for client in field-app qgis-plugin; do
  [[ "$(refresh_status "$client" "${rt[$client]}")" == "200" ]] || fail "a fresh offline token of $client did not refresh"
done
sleep 2
kcadm create "users/${user_id}/logout" -r gratis-gis -b '{}' >/dev/null 2>&1 || fail "the admin log-out call failed"
for client in field-app qgis-plugin; do
  status="$(refresh_status "$client" "${rt[$client]}")"
  [[ "$status" == "400" ]] || fail "after an admin log-out the $client refresh answered $status, not 400"
  text="$(refresh_text)"
  case "$text" in
    "invalid_grant | Stale token"|"invalid_grant | Offline user session not found") ;;
    *) fail "after an admin log-out the $client refresh said: $text" ;;
  esac
done
# A sign-in after the log-out works again, and deleting the consent then ends that client's offline session.
sleep 2
for client in field-app qgis-plugin; do rt[$client]="$(offline_login "$client")"; done
for client in field-app qgis-plugin; do
  [[ "$(refresh_status "$client" "${rt[$client]}")" == "200" ]] || fail "a sign-in after the log-out did not work for $client"
done
for client in field-app qgis-plugin; do
  kcadm delete "users/${user_id}/consents/${client}" -r gratis-gis >/dev/null || fail "could not delete the consent for $client"
done
for client in field-app qgis-plugin; do
  status="$(refresh_status "$client" "${rt[$client]}")"
  [[ "$status" == "400" ]] || fail "after ending sessions the $client refresh answered $status, not 400"
  text="$(refresh_text)"
  [[ "$text" == "invalid_grant | Offline user session not found" ]] || fail "after deleting the consent the $client refresh said: $text"
done
rm -f /tmp/gg-kc-end.$$ /tmp/gg-kc-disabled.$$

# The check reads each person's stored provider token with the broker read-token role. The portal's own account cannot
# give that role (no manage-clients), so the deploy step puts it in the realm's default role. Prove the step does,
# says so when it is missing, and is safe to repeat.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RECONCILE="${ROOT}/infra/keycloak/reconcile-sign-in.py"
KCADM_PREFIX="docker exec -i ${NAME} /opt/keycloak/bin/kcadm.sh"
before="$(python3 "$RECONCILE" --kcadm "$KCADM_PREFIX" --check 2>&1 || true)"
grep -q "read-token" <<<"$before" || fail "the upgrade check did not report the missing read-token role: $before"
python3 "$RECONCILE" --kcadm "$KCADM_PREFIX" >/dev/null || fail "the upgrade step failed"
python3 "$RECONCILE" --kcadm "$KCADM_PREFIX" --check >/dev/null || fail "after the upgrade step the check still reports something missing"
python3 "$RECONCILE" --kcadm "$KCADM_PREFIX" >/dev/null || fail "running the upgrade step twice failed"
default_role="$(kcadm get realms/gratis-gis | python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["defaultRole"]["name"])')"
composites="$(kcadm get "roles/${default_role}/composites" -r gratis-gis)"
grep -q '"read-token"' <<<"$composites" \
  || fail "the realm's default role does not hold read-token after the upgrade step"

echo "keycloak disabled user text, ended offline sessions and the read-token role: passed"
