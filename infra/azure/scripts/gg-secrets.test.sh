#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests gg-secrets-sync.sh, gg-secrets-check.sh, gg-vault-update.sh and gg-seed-keyvault.sh against a small fake
# of the metadata service and Key Vault (no Azure needed).
#   bash infra/azure/scripts/gg-secrets.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
MOCK_PID=""
cleanup() { [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT
pass=0
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { pass=$((pass + 1)); echo "  ok  $*"; }

cat >"$T/mock.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
store = json.load(open(sys.argv[1]))
port = int(sys.argv[2])
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj=None):
        body = json.dumps(obj or {}).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/token':
            return self.send(200, {'access_token': 'tok'})
        if self.headers.get('Authorization') != 'Bearer tok':
            return self.send(401)
        base = 'http://127.0.0.1:%d' % port
        if path == '/secrets':
            if 'page=2' in self.path:
                return self.send(200, {'value': [{'id': base + '/secrets/prod-b', 'attributes': {'enabled': True}}]})
            items = [{'id': base + '/secrets/' + k, 'attributes': {'enabled': k != 'prod-off'}} for k in ['prod-a-secret', 'prod-off', 'pitr-x-y', 'other-ignored']]
            return self.send(200, {'value': items, 'nextLink': base + '/secrets?page=2&api-version=7.4'})
        if path.startswith('/secrets/'):
            n = path.split('/')[-1]
            return self.send(200, {'value': store[n]}) if n in store else self.send(404)
        self.send(404)
    def do_PUT(self):
        n = self.path.split('?')[0].split('/')[-1]
        if self.headers.get('Authorization') != 'Bearer tok':
            return self.send(401)
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        store[n] = body['value']
        open(sys.argv[1] + '.puts', 'a').write(n + '\n')
        json.dump(store, open(sys.argv[1], 'w'))
        self.send(200)
HTTPServer(('127.0.0.1', port), H).serve_forever()
PY
PORT=$((20000 + RANDOM % 20000))
cat >"$T/store.json" <<'JSON'
{"prod-a-secret": "one", "prod-b": "__EMPTY__", "prod-off": "no", "pitr-x-y": "p=1", "other-ignored": "zzz"}
JSON
python3 "$T/mock.py" "$T/store.json" "$PORT" &
MOCK_PID=$!
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/token" >/dev/null 2>&1 && break; sleep 0.2; done

export GG_VAULT_URL="http://127.0.0.1:$PORT" GG_IMDS_URL="http://127.0.0.1:$PORT/token"
mkdir -p "$T/gg/infra"
printf 'KEY_VAULT_NAME=testkv\nGRATIS_DIR=%s\n' "$T/gg" >"$T/azure.env"
export GG_AZURE_CONF="$T/azure.env"

# 1. Sync writes both files, maps names, handles paging and __EMPTY__.
bash "$HERE/gg-secrets-sync.sh" 2>"$T/err"
grep -qx 'A_SECRET=one' "$T/gg/infra/.env.prod" || fail "A_SECRET"
grep -qx 'B=' "$T/gg/infra/.env.prod" || fail "empty value on page 2"
grep -q 'OFF' "$T/gg/infra/.env.prod" && fail "disabled secret was written"
grep -q 'IGNORED' "$T/gg/infra/.env.prod" && fail "unprefixed secret was written"
grep -qx 'X_Y=p=1' "$T/gg/infra/.env.pitr" || fail "pitr file"
[ "$(stat -c %a "$T/gg/infra/.env.prod")" = "600" ] || fail "mode"
grep -q 'one' "$T/err" && fail "a value reached the log"
ok "sync writes env files, 0600, no values logged"

# 2. A newline in a value is refused.
printf '{"prod-a-secret": "x\\ny", "prod-b": "b", "prod-off": "n", "pitr-x-y": "p"}' >"$T/store.json"
# the mock loaded the store at start; restart it with the new data
kill "$MOCK_PID"; python3 "$T/mock.py" "$T/store.json" "$PORT" & MOCK_PID=$!
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/token" >/dev/null 2>&1 && break; sleep 0.2; done
cp "$T/gg/infra/.env.prod" "$T/before"
if bash "$HERE/gg-secrets-sync.sh" 2>/dev/null; then fail "newline value accepted"; fi
cmp -s "$T/before" "$T/gg/infra/.env.prod" || fail "file changed after a refused value"
ok "newline in a value is refused and the old file stays"

# 2b. A variable only the old file has is kept, unless pruning is asked for.
printf '{"prod-a-secret": "one", "prod-b": "b", "pitr-x-y": "p"}' >"$T/store.json"
kill "$MOCK_PID"; python3 "$T/mock.py" "$T/store.json" "$PORT" & MOCK_PID=$!
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/token" >/dev/null 2>&1 && break; sleep 0.2; done
printf 'A_SECRET=old\nADDED_BY_UPGRADE=keepme\n' >"$T/gg/infra/.env.prod"
bash "$HERE/gg-secrets-sync.sh" 2>"$T/err"
grep -qx 'A_SECRET=one' "$T/gg/infra/.env.prod" || fail "vault value not used"
grep -qx 'ADDED_BY_UPGRADE=keepme' "$T/gg/infra/.env.prod" || fail "variable missing from the vault was dropped"
grep -q 'ADDED_BY_UPGRADE' "$T/err" || fail "kept variable not logged"
grep -q 'keepme' "$T/err" && fail "a value reached the log"
GG_SYNC_PRUNE=1 bash "$HERE/gg-secrets-sync.sh" 2>/dev/null
grep -q 'ADDED_BY_UPGRADE' "$T/gg/infra/.env.prod" && fail "prune kept the variable"
ok "variables missing from the vault are kept (logged by name), pruned on request"

# 2c. --check names what differs and changes nothing.
bash "$HERE/gg-secrets-sync.sh" 2>/dev/null
printf 'A_SECRET=local-edit\nONLY_IN_FILE=zzz-secret\n' >>"$T/gg/infra/.env.prod"
sed -i '/^A_SECRET=one$/d' "$T/gg/infra/.env.prod"
cp "$T/gg/infra/.env.prod" "$T/before"
rc=0; bash "$HERE/gg-secrets-check.sh" 2>"$T/err" || rc=$?
[ "$rc" = "3" ] || fail "--check should exit 3 on a difference (got $rc)"
grep -q 'A_SECRET differs' "$T/err" || fail "--check did not name the changed variable"
grep -q 'ONLY_IN_FILE is in .env.prod but not in the vault' "$T/err" || fail "--check did not name the file-only variable"
grep -q -e 'local-edit' -e 'zzz-secret' -e 'one' "$T/err" && fail "--check printed a value"
cmp -s "$T/before" "$T/gg/infra/.env.prod" || fail "--check changed the file"
GG_SYNC_PRUNE=1 bash "$HERE/gg-secrets-sync.sh" 2>/dev/null
bash "$HERE/gg-secrets-check.sh" 2>"$T/err" || fail "$(cat "$T/err") --check should pass when the file matches the vault"
ok "--check reports differing variables by name only and writes nothing"

# 2d. --check must not say "agree" when it could not compare.
rc=0; GG_VAULT_URL="http://127.0.0.1:1" GG_IMDS_URL="http://127.0.0.1:1/token" bash "$HERE/gg-secrets-check.sh" 2>"$T/err" || rc=$?
[ "$rc" = "2" ] || fail "--check with an unreachable vault should exit 2 (got $rc)"
grep -q 'agree' "$T/err" && fail "--check claimed agreement without comparing"
ok "--check exits 2 when the vault cannot be reached"
if [ "$(id -u)" != "0" ]; then
  chmod 000 "$T/gg/infra/.env.prod"
  rc=0; bash "$HERE/gg-secrets-check.sh" 2>"$T/err" || rc=$?
  chmod 600 "$T/gg/infra/.env.prod"
  [ "$rc" = "2" ] || fail "--check with an unreadable file should exit 2 (got $rc)"
  grep -q 'with sudo' "$T/err" || fail "--check did not say to run with sudo"
  ok "--check exits 2 and says so when the file is not readable"
fi

# 3. Vault unreachable: keeps the existing file, exits 0.
cp "$T/gg/infra/.env.prod" "$T/before"
GG_VAULT_URL="http://127.0.0.1:1" GG_IMDS_URL="http://127.0.0.1:1/token" bash "$HERE/gg-secrets-sync.sh" 2>/dev/null || fail "outage with an existing file should exit 0"
cmp -s "$T/before" "$T/gg/infra/.env.prod" || fail "file changed during outage"
rm "$T/gg/infra/.env.prod"
if GG_VAULT_URL="http://127.0.0.1:1" GG_IMDS_URL="http://127.0.0.1:1/token" bash "$HERE/gg-secrets-sync.sh" 2>/dev/null; then fail "outage with no file should fail"; fi
ok "vault outage keeps the old file, fails only when there is none"

# 4. Not installed yet: nothing to do.
printf 'KEY_VAULT_NAME=testkv\nGRATIS_DIR=%s\n' "$T/missing" >"$T/azure2.env"
GG_AZURE_CONF="$T/azure2.env" bash "$HERE/gg-secrets-sync.sh" 2>/dev/null || fail "missing install dir should exit 0"
ok "no install yet exits 0"

# 5. Seed: dry run, store, skip existing, --force.
printf 'POSTGRES_PASSWORD=pw1\nKEYCLOAK_CLIENT_SECRET=\n# c\n\nA_B=x=y\n' >"$T/gg/infra/.env.prod"
rm -f "$T/gg/infra/.env.pitr"
bash "$HERE/gg-seed-keyvault.sh" --dry-run >"$T/dry"
grep -q 'would store prod-postgres-password' "$T/dry" || fail "dry run"
if bash "$HERE/gg-seed-keyvault.sh" 2>/dev/null; then fail "seed without a token should fail"; fi
export GG_KV_TOKEN=tok
GG_VAULT_URL="http://127.0.0.1:$PORT" bash "$HERE/gg-seed-keyvault.sh" >/dev/null
python3 - "$T/store.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s['prod-postgres-password'] == 'pw1', s
assert s['prod-keycloak-client-secret'] == '__EMPTY__', s
assert s['prod-a-b'] == 'x=y', s
PY
printf 'POSTGRES_PASSWORD=changed\n' >"$T/gg/infra/.env.prod"
bash "$HERE/gg-seed-keyvault.sh" >/dev/null
grep -q '"pw1"' "$T/store.json" || fail "existing secret was overwritten without --force"
bash "$HERE/gg-seed-keyvault.sh" --force >/dev/null
grep -q '"changed"' "$T/store.json" || fail "--force did not overwrite"
printf 'POSTGRES_PASSWORD=third\nA_B=other\n' >"$T/gg/infra/.env.prod"
bash "$HERE/gg-vault-update.sh" POSTGRES_PASSWORD >/dev/null
grep -q '"third"' "$T/store.json" || fail "--update did not overwrite the named variable"
python3 - "$T/store.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s['prod-a-b'] == 'x=y', "--update touched a variable it was not asked about"
PY
# --from stores values from another file, before the live file changes.
printf 'POSTGRES_HOST=new.example.org\nA_B=nope\nPOSTGRES_CA_FILE=/etc/new.pem\n' >"$T/newvals"
if bash "$HERE/gg-vault-update.sh" --from "$T/newvals" POSTGRES_HOST >/dev/null 2>"$T/err"; then fail "--from must refuse a file others can read"; fi
grep -q 'readable by others' "$T/err" || fail "--from did not say why it refused"
chmod 600 "$T/newvals"
bash "$HERE/gg-vault-update.sh" --from "$T/newvals" POSTGRES_HOST >/dev/null
grep -q '"new.example.org"' "$T/store.json" || fail "--from did not store the value from the given file"
python3 - "$T/store.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
assert s['prod-a-b'] == 'x=y', "--from touched a variable it was not asked about"
PY
grep -q 'POSTGRES_HOST' "$T/gg/infra/.env.prod" && fail "--from must not need or change the live file"
if bash "$HERE/gg-vault-update.sh" --from "$T/missing-file" POSTGRES_HOST >/dev/null 2>&1; then fail "--from must fail for a missing file"; fi
# A misspelt name stops the run before anything is stored.
: >"$T/store.json.puts"
printf 'POSTGRES_HOST=other.example.org\nPOSTGRES_CA_FIEL=x.pem\n' >"$T/typo"; chmod 600 "$T/typo"
if bash "$HERE/gg-vault-update.sh" --from "$T/typo" POSTGRES_HOST,POSTGRES_CA_FILE >/dev/null 2>"$T/err"; then fail "a misspelt name must fail"; fi
grep -q 'Nothing was changed' "$T/err" || fail "the failure must say nothing was changed"
[ ! -s "$T/store.json.puts" ] || fail "a misspelt later name must not leave earlier names stored"
grep -q '"new.example.org"' "$T/store.json" || fail "the vault changed on a failed run"
# The server settings are stored first, whatever order the names are typed in.
printf 'ZZ_LAST=1\nPOSTGRES_CA_FILE=/etc/new.pem\nPOSTGRES_HOST=third.example.org\n' >"$T/ordered"; chmod 600 "$T/ordered"
: >"$T/store.json.puts"
bash "$HERE/gg-vault-update.sh" --from "$T/ordered" ZZ_LAST,POSTGRES_CA_FILE,POSTGRES_HOST >/dev/null
[ "$(paste -sd' ' "$T/store.json.puts")" = "prod-postgres-host prod-postgres-ca-file prod-zz-last" ] || fail "order was: $(paste -sd' ' "$T/store.json.puts")"
# No value is put on a command line (it would show in the process list).
grep -n 'jq -n --arg' "$HERE/gg-vault-update.sh" && fail "gg-vault-update.sh must not pass values to jq as arguments"
ok "seed stores, skips existing, overwrites with --force, and gg-vault-update.sh changes only what is named"

echo "all $pass checks passed"
