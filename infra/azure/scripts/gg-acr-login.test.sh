#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests gg-acr-login.sh with a fake curl and docker (no Azure needed).
#   bash infra/azure/scripts/gg-acr-login.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "  ok  $*"; }

cat >"$T/bin/curl" <<'SH'
#!/usr/bin/env bash
args="$*"
echo "$args" >>"$FAKE_LOG"
case "$args" in
  *oauth2/token*) [[ "${FAKE_NO_IDENTITY:-}" == 1 ]] && exit 22; echo '{"access_token":"aad-token"}' ;;
  *oauth2/exchange*)
    case "$args" in *access_token=aad-token*) ;; *) exit 22 ;; esac
    [[ "${FAKE_REFUSE:-}" == 1 ]] && { echo '{}'; exit 0; }
    echo '{"refresh_token":"refresh-secret"}' ;;
  *) exit 22 ;;
esac
SH
cat >"$T/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
cat >"$FAKE_STDIN"
SH
chmod +x "$T/bin/curl" "$T/bin/docker"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/log" FAKE_STDIN="$T/stdin" GG_AZURE_ENV="$T/azure.env"
: >"$FAKE_LOG"

out="$(bash "$HERE/gg-acr-login.sh" myreg.azurecr.io)" || fail "login failed"
[[ "$out" == *"signed in to myreg.azurecr.io"* ]] || fail "no success line: $out"
[[ "$(cat "$FAKE_STDIN")" == "refresh-secret" ]] || fail "docker did not get the refresh token on stdin"
grep -q "docker login myreg.azurecr.io -u 00000000-0000-0000-0000-000000000000 --password-stdin" "$FAKE_LOG" || fail "docker login arguments"
if grep -q "refresh-secret" "$FAKE_LOG"; then fail "token leaked into arguments"; fi
ok "logs in with the identity token and passes the token on stdin"

echo "ACR_LOGIN_SERVER=fromenv.azurecr.io" >"$GG_AZURE_ENV"
bash "$HERE/gg-acr-login.sh" >/dev/null || fail "env file login"
grep -q "docker login fromenv.azurecr.io" "$FAKE_LOG" || fail "did not read the registry from the env file"
ok "reads the registry from azure.env"

rm "$GG_AZURE_ENV"
if bash "$HERE/gg-acr-login.sh" 2>/dev/null; then fail "ran with no registry"; fi
if bash "$HERE/gg-acr-login.sh" 'evil.example.com' 2>/dev/null; then fail "accepted a non-registry host"; fi
ok "refuses a missing or non-registry name"

if FAKE_NO_IDENTITY=1 bash "$HERE/gg-acr-login.sh" myreg.azurecr.io 2>/dev/null; then fail "ran without an identity"; fi
if FAKE_REFUSE=1 bash "$HERE/gg-acr-login.sh" myreg.azurecr.io 2>/dev/null; then fail "ran when the registry refused"; fi
ok "fails clearly when the identity or the exchange fails"
echo "all gg-acr-login checks passed"
