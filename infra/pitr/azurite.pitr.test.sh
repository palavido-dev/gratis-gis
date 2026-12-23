#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Proof that the continuous backup overlay works with an Azure Blob
# container, run against Azurite (Microsoft's storage emulator). This is
# part B of docs/cloud/pitr-test-plan.md with an Azure repository:
# setup, status, a restore to a time, and expire.
#
#   bash infra/pitr/azurite.pitr.test.sh
#
# Needs Docker and about 2 GB of disk. It builds the postgres image of
# the prod compose file (unless GG_PITR_SKIP_BUILD=1 and the image is
# already there), runs Azurite on a throwaway network and uses the real
# infra/pitr-*.sh scripts. It writes infra/.env.pitr and removes it at
# the end, so it refuses to run when that file, or the prod postgres
# container, already exists: never run it on a server in use.
#
# What Azurite cannot prove (it has no Entra ID, no immutability
# policy, no soft delete, no versioning, no lifecycle rules, and its
# SAS support is basic): managed identity sign-in (key type auto),
# the storage account protections in docs/cloud/backup-design.md, and
# real throughput. Those are checked in a real subscription (test plan
# part E).
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
tmp="$(mktemp -d)"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
expect() { # NAME ACTUAL EXPECTED
  if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1: got '$2', want '$3'"; fi
}

# The account name and key every Azurite instance has. They are public
# and only open the emulator.
ACCOUNT=devstoreaccount1
KEY=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw== # gitleaks:allow
AZURITE_IMAGE="${AZURITE_IMAGE:-mcr.microsoft.com/azure-storage/azurite@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec}"
AZURITE_PORT="${AZURITE_PORT:-10000}"
NET=gratis-gis-prod_gratis-net
PG=gratis-gis-prod-postgres
export PITR_PROD_ENV="$tmp/env.prod"

if [[ -e infra/.env.pitr ]]; then
  echo "azurite.pitr.test: infra/.env.pitr exists. This test replaces it; move it away first." >&2
  exit 2
fi
if docker inspect "$PG" >/dev/null 2>&1; then
  echo "azurite.pitr.test: a container named $PG exists. This test is not for a server in use." >&2
  exit 2
fi

cleanup() {
  set +e
  docker rm -f -v pitr-azurite >/dev/null 2>&1
  # shellcheck disable=SC2086
  [[ -f "$PITR_PROD_ENV" ]] && docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml \
    --env-file "$PITR_PROD_ENV" down -v >/dev/null 2>&1
  docker network rm "$NET" >/dev/null 2>&1
  rm -f infra/.env.pitr
  rm -rf "$tmp"
}
trap cleanup EXIT

C=(docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml --env-file "$PITR_PROD_ENV")

# 1. Dummy prod env with only what compose requires.
grep -oE '\$\{[A-Z0-9_]+:\?' infra/docker-compose.prod.yml | sort -u \
  | sed -E 's/\$\{([A-Z0-9_]+):\?/\1=proof-only-value/' >"$PITR_PROD_ENV"

# 2. The image, with a pgBackRest that is new enough.
if [[ "${GG_PITR_SKIP_BUILD:-0}" != 1 ]]; then
  "${C[@]}" build postgres
fi
echo "pgBackRest in the image: $(docker run --rm -u postgres gratis-gis-postgres:prod pgbackrest version)"

# The key type used for a managed identity must be one this pgBackRest
# knows. Azurite cannot sign a managed identity in, but the option
# itself can be checked.
if docker run --rm -u postgres gratis-gis-postgres:prod \
  pgbackrest help backup repo-azure-key-type 2>&1 | grep -qE '(^|[^a-z])auto([^a-z]|$)'; then
  ok "pgBackRest in the image lists key type auto"
else
  bad "pgBackRest in the image does not list key type auto"
fi

# 3. Azurite with TLS (pgBackRest's Azure driver wants HTTPS). The
# certificate is self-signed, so the proof turns certificate checks off.
mkdir -p "$tmp/certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=pitr-azurite \
  -addext subjectAltName=DNS:pitr-azurite \
  -keyout "$tmp/certs/key.pem" -out "$tmp/certs/cert.pem" 2>/dev/null
chmod 644 "$tmp/certs/key.pem"
# The labels let compose use this network later instead of refusing it.
docker network create \
  --label com.docker.compose.project=gratis-gis-prod \
  --label com.docker.compose.network=gratis-net "$NET" >/dev/null
docker run -d --name pitr-azurite --network "$NET" -p "127.0.0.1:${AZURITE_PORT}:10000" -v "$tmp/certs:/certs:ro" "$AZURITE_IMAGE" \
  azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck --disableTelemetry \
  --cert /certs/cert.pem --key /certs/key.pem >/dev/null
sleep 4

# Make the container. Azurite has no CLI for this, so the request is
# signed here with the account key (Shared Key, version 2021-08-06).
# The container's port is published on the host's loopback for this.
azure_create_container() { # NAME: prints the HTTP status
  local name="$1" date sig sts hexkey
  date="$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S GMT')"
  # Verb, then 12 empty standard headers (content length 0 is empty),
  # then the x-ms headers, then the resource (Azurite repeats the
  # account name in it) and the query parameters.
  sts="PUT\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:$date\nx-ms-version:2021-08-06\n/$ACCOUNT/$ACCOUNT/$name\nrestype:container"
  hexkey="$(printf '%s' "$KEY" | base64 -d | od -An -vtx1 | tr -d ' \n')"
  sig="$(printf '%b' "$sts" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$hexkey" -binary | base64 -w0)"
  curl -sk -o /dev/null -w '%{http_code}' -X PUT -H "x-ms-date: $date" -H "x-ms-version: 2021-08-06" \
    -H "Content-Length: 0" -H "Authorization: SharedKey $ACCOUNT:$sig" \
    "https://127.0.0.1:${AZURITE_PORT}/$ACCOUNT/$name?restype=container"
}
code=""
for _ in 1 2 3 4 5; do
  code="$(azure_create_container pgbackrest || true)"
  [[ "$code" == 201 || "$code" == 409 ]] && break
  sleep 3
done
if [[ "$code" == 201 || "$code" == 409 ]]; then ok "container created in Azurite"; else bad "container created in Azurite (HTTP $code)"; fi

# 4. .env.pitr for Azure, shared key, pointing at Azurite.
cat >infra/.env.pitr <<EOF
PGBACKREST_REPO1_TYPE=azure
PGBACKREST_REPO1_AZURE_ACCOUNT=$ACCOUNT
PGBACKREST_REPO1_AZURE_CONTAINER=pgbackrest
PGBACKREST_REPO1_AZURE_KEY_TYPE=shared
PGBACKREST_REPO1_AZURE_KEY=$KEY
PGBACKREST_REPO1_AZURE_ENDPOINT=pitr-azurite:10000
PGBACKREST_REPO1_AZURE_URI_STYLE=path
PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n
PGBACKREST_REPO1_CIPHER_PASS=CHANGE_ME
EOF
chmod 600 infra/.env.pitr

# 5. Setup: new key, restart postgres with archiving, stanza, check,
# full backup.
printf 'SAVED\n' | infra/pitr-setup.sh --confirm-project gratis-gis-prod --new-key
infra/pitr-status.sh && ok "status is OK after setup" || bad "status is OK after setup"

# 6. Restore to a time returns exactly the rows before it.
P() { docker exec -u postgres "$PG" psql -X -At -U gratisgis -d gratisgis -c "$1"; }
P "CREATE TABLE pitr_mark (id int PRIMARY KEY)" >/dev/null
for i in $(seq 1 50); do P "INSERT INTO pitr_mark (id) VALUES ($i)" >/dev/null; done
sleep 2
T="$(P "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')")+00"
sleep 2
for i in $(seq 51 100); do P "INSERT INTO pitr_mark (id) VALUES ($i)" >/dev/null; done
sleep 70 # archive_timeout plus upload
infra/pitr-status.sh && ok "status is OK before the restore" || bad "status is OK before the restore"
printf 'RESTORE %s\n' "$T" | infra/pitr-restore.sh --confirm-project gratis-gis-prod --time "$T"
expect "restore paused at the target" "$(P "SELECT pg_get_wal_replay_pause_state()")" paused
expect "only the rows before the target" "$(P "SELECT count(*) || '|' || max(id) FROM pitr_mark")" "50|50"
P "SELECT pg_wal_replay_resume()" >/dev/null
sleep 5
expect "writable after resume" "$(P "SELECT pg_is_in_recovery()")" f

# 7. Expire deletes through Azure. The credential must be allowed to
# delete: Azure has no hide markers like B2.
infra/pitr-backup.sh full
infra/pitr-backup.sh full
docker exec -u postgres "$PG" pgbackrest --stanza=gratisgis \
  --repo1-retention-full-type=count --repo1-retention-full=1 expire
fulls="$(docker exec -u postgres "$PG" pgbackrest --stanza=gratisgis info --output=json | grep -o '"type":"full"' | wc -l)"
expect "expire keeps one full backup" "$fulls" 1

# 8. The repository is encrypted before it leaves the server.
if docker exec -u postgres "$PG" pgbackrest --stanza=gratisgis info | grep -q 'cipher: aes-256-cbc'; then
  ok "repository is encrypted"
else
  bad "repository is encrypted"
fi

if [[ "$fails" -ne 0 ]]; then
  echo "$fails check(s) failed"
  exit 1
fi
echo "all passed"
