#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Proves infra/init-external-db.sh sets up a server that has nothing in
# it, and that the portal's migrations and partition maintenance then
# work as an ordinary (non-superuser) owner. That owner is what a
# managed database gives us.
#
# Needs a Postgres with PostGIS and pg_partman (the image built from
# infra/postgres/Dockerfile) and a superuser login:
#
#   ADMIN_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:5432/postgres \
#     ./infra/init-external-db.pg.test.sh
set -euo pipefail

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export POSTGRES_USER=gg_owner_test POSTGRES_DB=gg_external_test
export POSTGRES_PASSWORD=owner-test-pw KEYCLOAK_DB_PASSWORD=kc-test-pw

# Same server, other login and database, from the admin URL.
base="${ADMIN_DATABASE_URL%%\?*}"
query=""; [[ "$ADMIN_DATABASE_URL" == *\?* ]] && query="?${ADMIN_DATABASE_URL#*\?}"
server="${base%/*}"
hostpart="${server#*://}"; hostpart="${hostpart#*@}"
owner_url="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${hostpart}/${POSTGRES_DB}${query}"
admin_db() { psql "${server}/postgres${query}" -v ON_ERROR_STOP=1 -At "$@"; }

cleanup() {
  admin_db -c "DROP DATABASE IF EXISTS ${POSTGRES_DB}" -c "DROP DATABASE IF EXISTS keycloak" \
           -c "DROP ROLE IF EXISTS ${POSTGRES_USER}" -c "DROP ROLE IF EXISTS keycloak" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# A server with nothing in it: a future image change must not pre-fill it.
[[ "$(admin_db -c "select count(*) from pg_database where datname = 'keycloak'")" == "0" ]] \
  || fail "the server already has a keycloak database; this test needs an empty server"
cleanup

"$here/init-external-db.sh" >/dev/null
"$here/init-external-db.sh" >/dev/null || fail "second run is not idempotent"

[[ "$(psql "$owner_url" -At -c 'select rolsuper from pg_roles where rolname = current_user')" == "f" ]] \
  || fail "the owner is a superuser"
[[ "$(admin_db -c "select 1 from pg_database where datname = 'keycloak'")" == "1" ]] \
  || fail "keycloak database missing"

for m in $(ls -d "$here"/../apps/portal-api/prisma/migrations/*/ | sort); do
  [[ -f "$m/migration.sql" ]] || continue
  psql "$owner_url" -v ON_ERROR_STOP=1 -q -1 -f "$m/migration.sql" >/dev/null 2>&1 \
    || fail "migration $(basename "$m") fails as the owner"
done

psql "$owner_url" -v ON_ERROR_STOP=1 -q -c 'CALL partman.run_maintenance_proc()' \
  || fail "partition maintenance fails as the owner"
[[ "$(psql "$owner_url" -At -c "select count(*) > 12 from pg_inherits where inhparent = 'public.observation'::regclass")" == "t" ]] \
  || fail "no observation partitions"
[[ "$(psql "$owner_url" -At -c "select pg_get_userbyid(relowner) from pg_class where relname = 'observation'")" == "$POSTGRES_USER" ]] \
  || fail "observation is not owned by the owner login"
psql "$owner_url" -v ON_ERROR_STOP=1 -At -f "$here/postgres/partition-runway.sql" | grep -q . \
  || fail "partition runway check returned nothing"

echo "ok: external database setup, migrations and partition maintenance as a non-superuser owner"
