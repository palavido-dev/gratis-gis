#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Proves the move of an existing install (docs/cloud/external-database.md,
# "Moving an existing install"): a dump of a database built the way the
# bundled one is (a superuser owns it, the extensions are installed) restores
# as a plain owner login onto a server prepared the way a managed one is
# (infra/init-external-db.sh, public schema owned by an administrators' group
# with USAGE only for everyone else, CREATE EXTENSION refused to the owner),
# using the list from infra/restore-list.sh.
#
# Needs a Postgres with PostGIS and pg_partman (the image from
# infra/postgres/Dockerfile), a superuser login, and pg_dump / pg_restore of
# the server's major version on PATH:
#
#   ADMIN_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:5432/postgres \
#     ./infra/restore-list.pg.test.sh
set -euo pipefail

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$here/.."
fail() { echo "FAIL: $*" >&2; exit 1; }

export POSTGRES_USER=gg_move_owner POSTGRES_PASSWORD=move-owner-pw
export KEYCLOAK_DB_USER=gg_move_kc KEYCLOAK_DB_NAME=gg_move_kcdb KEYCLOAK_DB_PASSWORD=move-kc-pw
SRC=gg_move_src NEG=gg_move_neg POS=gg_move_pos AZ_GROUP=gg_move_az_group

base="${ADMIN_DATABASE_URL%%\?*}"
query=""; [[ "$ADMIN_DATABASE_URL" == *\?* ]] && query="?${ADMIN_DATABASE_URL#*\?}"
server="${base%/*}"
hostpart="${server#*://}"; hostpart="${hostpart#*@}"
admin_db() { psql "${server}/postgres${query}" -v ON_ERROR_STOP=1 -At "$@"; }
src_db() { psql "${server}/${SRC}${query}" -v ON_ERROR_STOP=1 -At "$@"; }
owner_url() { echo "postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${hostpart}/$1${query}"; }
work="$(mktemp -d)"

restore_template1() {
  psql "${server}/template1${query}" -At -q \
    -c "ALTER SCHEMA public OWNER TO pg_database_owner" \
    -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" \
    -c "GRANT USAGE ON SCHEMA public TO PUBLIC" \
    -c "GRANT CREATE ON SCHEMA public TO pg_database_owner" >/dev/null 2>&1 || true
}
cleanup() {
  restore_template1
  admin_db -c "DROP DATABASE IF EXISTS ${SRC}" -c "DROP DATABASE IF EXISTS ${NEG}" -c "DROP DATABASE IF EXISTS ${POS}" \
           -c "DROP DATABASE IF EXISTS ${KEYCLOAK_DB_NAME}" -c "DROP ROLE IF EXISTS ${POSTGRES_USER}" \
           -c "DROP ROLE IF EXISTS ${KEYCLOAK_DB_USER}" -c "DROP ROLE IF EXISTS ${AZ_GROUP}" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cleanup; work="$(mktemp -d)"

# --- The source: built as a superuser, the way the bundled database is.
admin_db -c "CREATE DATABASE ${SRC}" >/dev/null
src_db -q -c 'CREATE EXTENSION postgis' -c 'CREATE EXTENSION postgis_topology' -c 'CREATE SCHEMA partman' \
  -c 'CREATE EXTENSION pg_partman SCHEMA partman' -c 'CREATE SCHEMA tiles' >/dev/null
for m in $(ls -d "$repo"/apps/portal-api/prisma/migrations/*/ | sort); do
  psql "${server}/${SRC}${query}" -v ON_ERROR_STOP=1 -q -1 -f "$m/migration.sql" >/dev/null 2>&1 \
    || fail "source migration $(basename "$m") failed"
done
# The bookkeeping table `prisma migrate deploy` keeps (a stand-in with two rows).
src_db -q -c "CREATE TABLE _prisma_migrations (id text PRIMARY KEY, migration_name text)" \
  -c "INSERT INTO _prisma_migrations VALUES ('a', '20260417214222_init'), ('b', 'later')" >/dev/null
src_db -q -c "INSERT INTO organization (id, slug, name) VALUES ('1a000000-0000-4000-8000-00000000000b', 'move-test', 'move-test')" >/dev/null
pg_dump -Fc -d "${server}/${SRC}${query}" -f "$work/portal.dump" || fail "pg_dump failed"

counts() {  # $1 = a connection URL: row counts of every table in public and partman
  psql "$1" -At -c "
    SELECT n.nspname || '.' || c.relname || '=' ||
           (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'partman')
       AND c.relname NOT IN ('spatial_ref_sys')
       AND NOT c.relispartition
     ORDER BY 1"
}
before="$(counts "${server}/${SRC}${query}")"
[[ "$before" == *"organization=1"* ]] || fail "the source has no organization row"
[[ "$before" == *"partman.part_config="* ]] || fail "the source has no part_config"

# --- The target, as on Azure: public belongs to a group, the owner may not create extensions.
admin_db -c "CREATE ROLE ${AZ_GROUP} NOLOGIN" >/dev/null
psql "${server}/template1${query}" -v ON_ERROR_STOP=1 -At -q \
  -c "ALTER SCHEMA public OWNER TO ${AZ_GROUP}" -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" \
  -c "GRANT USAGE ON SCHEMA public TO PUBLIC" >/dev/null
make_target() {  # $1 = database
  POSTGRES_DB="$1" "$here/init-external-db.sh" >/dev/null 2>&1 || fail "init-external-db.sh failed for $1"
  psql "${server}/$1${query}" -v ON_ERROR_STOP=1 -q >/dev/null <<SQL
CREATE FUNCTION gg_refuse_create_extension() RETURNS event_trigger LANGUAGE plpgsql AS \$f\$
BEGIN
  IF session_user = '${POSTGRES_USER}' THEN
    RAISE EXCEPTION 'only members of "azure_pg_admin" are allowed to use CREATE EXTENSION' USING ERRCODE = '42501';
  END IF;
END \$f\$;
CREATE EVENT TRIGGER gg_refuse_create_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION gg_refuse_create_extension();
SQL
}
make_target "$NEG"
make_target "$POS"

# 1. Without the list the restore fails (so this test sees the problem the
#    list solves), and leaves a half-built database behind.
if out="$(pg_restore --no-owner --role="$POSTGRES_USER" --exit-on-error -d "$(owner_url "$NEG")" "$work/portal.dump" 2>&1)"; then
  fail "a plain restore as the owner worked; the target is not prepared like a managed server"
fi
grep -Eq 'already exists|permission denied|must be owner|azure_pg_admin' <<<"$out" \
  || fail "the plain restore failed for an unexpected reason: $out"

# 2. With the list it restores everything else, and the counts match.
"$here/restore-list.sh" "$work/portal.dump" >"$work/portal.toc" 2>"$work/list.err" || fail "restore-list.sh failed: $(cat "$work/list.err")"
grep -q 'no added projections' "$work/list.err" || fail "expected the no-added-projections note: $(cat "$work/list.err")"
for pat in 'EXTENSION' 'SCHEMA - partman' 'SCHEMA - tiles' 'SCHEMA - topology' 'TABLE DATA public spatial_ref_sys' 'TABLE DATA topology '; do
  ! grep -q "$pat" "$work/portal.toc" || fail "the list still holds: $pat"
done
grep -q 'TABLE DATA partman part_config' "$work/portal.toc" || fail "the list lost partman.part_config"
pg_restore -L "$work/portal.toc" --no-owner --role="$POSTGRES_USER" --exit-on-error -d "$(owner_url "$POS")" "$work/portal.dump" \
  || fail "the restore with the list failed"
after="$(counts "$(owner_url "$POS")")"
[[ "$before" == "$after" ]] || fail "row counts differ after the restore:
$(diff <(echo "$before") <(echo "$after"))"
[[ "$after" == *"public._prisma_migrations=2"* ]] || fail "migration records missing after the restore"
[[ "$(psql "$(owner_url "$POS")" -At -c "select pg_get_userbyid(relowner) from pg_class where relname = 'organization'")" == "$POSTGRES_USER" ]] \
  || fail "organization is not owned by the owner login after the restore"
psql "$(owner_url "$POS")" -v ON_ERROR_STOP=1 -q -c 'CALL partman.run_maintenance_proc()' || fail "partition maintenance fails after the restore"

# 3. The warnings and the stops.
src_db -q -c "INSERT INTO spatial_ref_sys (srid, auth_name, auth_srid, srtext, proj4text) VALUES (990001, 'custom', 1, 'x', '+proj=longlat')" >/dev/null
pg_dump -Fc -d "${server}/${SRC}${query}" -f "$work/custom.dump"
"$here/restore-list.sh" "$work/custom.dump" >/dev/null 2>"$work/err" || fail "a custom projection must not stop the list"
grep -q '990001' "$work/err" || fail "the custom projection is not named: $(cat "$work/err")"
src_db -q -c "DELETE FROM spatial_ref_sys WHERE srid = 990001" >/dev/null

src_db -q -c "SELECT topology.CreateTopology('gg_move_topo', 4326)" >/dev/null
pg_dump -Fc -d "${server}/${SRC}${query}" -f "$work/topo.dump"
rc=0; "$here/restore-list.sh" "$work/topo.dump" >/dev/null 2>"$work/err" || rc=$?
[[ "$rc" == 4 ]] || fail "topology data must stop the list with 4, got $rc"
grep -q 'topology.topology has' "$work/err" || fail "the topology message is missing"
src_db -q -c "SELECT topology.DropTopology('gg_move_topo')" >/dev/null 2>&1

src_db -q -c "CREATE EXTENSION fuzzystrmatch" >/dev/null
pg_dump -Fc -d "${server}/${SRC}${query}" -f "$work/ext.dump"
rc=0; "$here/restore-list.sh" "$work/ext.dump" >/dev/null 2>"$work/err" || rc=$?
[[ "$rc" == 3 ]] || fail "an unknown extension must stop the list with 3, got $rc"
grep -q 'fuzzystrmatch' "$work/err" || fail "the unknown extension is not named"

echo "ok: a dump of the bundled database restores as a plain owner onto an Azure-style server"
