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
  local d r
  for d in "$SRC" gg_move_kcsrc gg_move_empty "$NEG" "$POS" "$KEYCLOAK_DB_NAME"; do
    admin_db -c "DROP DATABASE IF EXISTS ${d}" >/dev/null 2>&1 || true
  done
  for r in gg_move_app gg_move_sys "$POSTGRES_USER" "$KEYCLOAK_DB_USER" "$AZ_GROUP"; do
    admin_db -c "DROP ROLE IF EXISTS ${r}" >/dev/null 2>&1 || true
  done
  rm -rf "$work"
}
trap cleanup EXIT
cleanup; work="$(mktemp -d)"

# --- The source: built the way the bundled database is. One login, a
# superuser, owns everything; its name is the one the managed server will use
# for the owner login (default privileges and grants name it).
admin_db -c "CREATE ROLE ${POSTGRES_USER} LOGIN SUPERUSER PASSWORD '${POSTGRES_PASSWORD}'" >/dev/null
src_url="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${hostpart}/${SRC}${query}"
admin_db -c "CREATE DATABASE ${SRC} OWNER ${POSTGRES_USER}" >/dev/null
src_db() { psql "$src_url" -v ON_ERROR_STOP=1 -At "$@"; }
src_db -q -c 'CREATE EXTENSION postgis' -c 'CREATE EXTENSION postgis_topology' -c 'CREATE EXTENSION pg_stat_statements' -c 'CREATE SCHEMA partman' \
  -c 'CREATE EXTENSION pg_partman SCHEMA partman' -c 'CREATE SCHEMA tiles' >/dev/null
for m in $(ls -d "$repo"/apps/portal-api/prisma/migrations/*/ | sort); do
  psql "$src_url" -v ON_ERROR_STOP=1 -q -1 -f "$m/migration.sql" >/dev/null 2>&1 \
    || fail "source migration $(basename "$m") failed"
done
# The bookkeeping table `prisma migrate deploy` keeps (a stand-in with two rows).
src_db -q -c "CREATE TABLE _prisma_migrations (id text PRIMARY KEY, migration_name text)" \
  -c "INSERT INTO _prisma_migrations VALUES ('a', '20260417214222_init'), ('b', 'later')" >/dev/null
# The multi-organization logins, as a bundled multi install has them.
export APP_ROLE=gg_move_app SYSTEM_ROLE=gg_move_sys APP_DB_PASSWORD=move-app-pw SYSTEM_DB_PASSWORD=move-sys-pw
OWNER_DATABASE_URL="$src_url" "$repo/infra/postgres/create-db-roles.sh" >/dev/null 2>&1 || fail "create-db-roles.sh failed on the source"
# Real rows: an organization with entitlements, and observations in two
# months so that more than one partition holds data; a sequence past 1.
src_db -q -c "CALL partman.run_maintenance_proc()" >/dev/null
src_db -q <<'SQL' >/dev/null
INSERT INTO organization (id, slug, name) VALUES ('1a000000-0000-4000-8000-00000000000b', 'move-test', 'move-test');
INSERT INTO org_entitlement (org_id) VALUES ('1a000000-0000-4000-8000-00000000000b');
SELECT nextval('feature_oid_oid_seq') FROM generate_series(1, 7);
INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, author_sub, source)
SELECT gen_random_uuid(), now() - (g || ' days')::interval, now(), 'move-test', gen_random_uuid(), 'observe', 'sub', '{}'
  FROM generate_series(0, 70, 10) g;
SQL
[[ "$(src_db -c "SELECT count(DISTINCT tableoid) FROM observation")" -ge 2 ]] || fail "the source observations are in one partition only"
pg_dump -s --no-owner -n public -n partman -n tiles -d "$src_url" -f "$work/src-schema.sql" || fail "schema dump of the source failed"
pg_dump -Fc -d "$src_url" -f "$work/portal.dump" || fail "pg_dump failed"
# A Keycloak-like database: nothing but plpgsql, a few tables, some rows.
admin_db -c "CREATE DATABASE gg_move_kcsrc OWNER ${POSTGRES_USER}" >/dev/null
psql "${server}/gg_move_kcsrc${query}" -v ON_ERROR_STOP=1 -q >/dev/null <<'SQL'
CREATE TABLE realm (id text PRIMARY KEY, name text);
CREATE TABLE user_entity (id text PRIMARY KEY, realm_id text REFERENCES realm (id), username text);
INSERT INTO realm VALUES ('r1', 'gratis');
INSERT INTO user_entity SELECT 'u' || g, 'r1', 'user' || g FROM generate_series(1, 25) g;
SQL
pg_dump -Fc -d "${server}/gg_move_kcsrc${query}" -f "$work/keycloak.dump" || fail "pg_dump of the Keycloak-like database failed"
# What the target gets: the owner is a plain login, as on a managed server.
admin_db -c "ALTER ROLE ${POSTGRES_USER} NOSUPERUSER" >/dev/null

counts() {  # $1 = a connection URL: row counts of every table in public and partman
  psql "$1" -At -c "
    SELECT n.nspname || '.' || c.relname || '=' ||
           (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'partman')
       AND c.relname NOT IN ('spatial_ref_sys')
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
CREATE SCHEMA gg_test_guard;
CREATE FUNCTION gg_test_guard.refuse() RETURNS event_trigger LANGUAGE plpgsql AS \$f\$
BEGIN
  IF session_user = '${POSTGRES_USER}' THEN
    RAISE EXCEPTION 'only members of "azure_pg_admin" are allowed to use CREATE EXTENSION' USING ERRCODE = '42501';
  END IF;
END \$f\$;
CREATE EVENT TRIGGER gg_refuse_create_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION gg_test_guard.refuse();
SQL
}
make_target "$NEG"
make_target "$POS"

# The multi-organization logins on the target, before the restore (the dump
# grants to them), with no grants yet: grants before the restore would become
# default privileges on every restored table.
ROLES_ONLY=1 OWNER_DATABASE_URL="${server}/${POS}${query}" "$repo/infra/postgres/create-db-roles.sh" >/dev/null 2>&1 \
  || fail "create-db-roles.sh (logins only) failed on the target"

# 1. Without the list the restore fails (so this test sees the problem the
#    list solves), and leaves a half-built database behind.
if out="$(pg_restore --no-owner --role="$POSTGRES_USER" --exit-on-error -d "$(owner_url "$NEG")" "$work/portal.dump" 2>&1)"; then
  fail "a plain restore as the owner worked; the target is not prepared like a managed server"
fi
grep -Eq 'already exists|permission denied|must be owner|azure_pg_admin' <<<"$out" \
  || fail "the plain restore failed for an unexpected reason: $out"

# 2. With the list it restores everything else.
"$here/restore-list.sh" "$work/portal.dump" "$work/portal.toc" 2>"$work/list.err" || fail "restore-list.sh failed: $(cat "$work/list.err")"
[[ -s "$work/portal.toc" ]] || fail "no list was written"
for pat in 'EXTENSION' 'SCHEMA - partman' 'SCHEMA - tiles' 'SCHEMA - topology' 'ACL - SCHEMA partman' 'TABLE DATA public spatial_ref_sys' 'TABLE DATA topology '; do
  ! grep -q "$pat" "$work/portal.toc" || fail "the list still holds: $pat"
done
grep -q 'TABLE DATA partman part_config' "$work/portal.toc" || fail "the list lost partman.part_config"
# Grants on extension objects are left out (the owner cannot grant them: the
# plain restore stops at pg_stat_statements_reset), our own grants stay.
! grep -q 'ACL public FUNCTION pg_stat_statements_reset' "$work/portal.toc" || fail "the list keeps the grant on pg_stat_statements_reset"
! grep -q 'ACL public FUNCTION st_area' "$work/portal.toc" || fail "the list keeps a grant on a PostGIS function"
grep -q "ACL public FUNCTION gg_feature_current_register" "$work/portal.toc" || fail "the list lost a grant on our own function"
grep -q 'ACL public FUNCTION pg_stat_statements_reset' <(pg_restore -l "$work/portal.dump") \
  || fail "the source dump has no grant on pg_stat_statements_reset, so this test proves nothing"
pg_restore -L "$work/portal.toc" --no-owner --role="$POSTGRES_USER" --exit-on-error -d "$(owner_url "$POS")" "$work/portal.dump" \
  || fail "the restore with the list failed"
target_url="$(owner_url "$POS")"
# After the restore, the whole role setup (it repeats the revokes the blanket
# grants would undo).
OWNER_DATABASE_URL="${server}/${POS}${query}" "$repo/infra/postgres/create-db-roles.sh" >/dev/null 2>&1 \
  || fail "create-db-roles.sh failed on the target after the restore"

# Row counts of every table (partitions included).
after="$(counts "$target_url")"
[[ "$before" == "$after" ]] || fail "row counts differ after the restore:
$(diff <(echo "$before") <(echo "$after"))"
[[ "$after" == *"public._prisma_migrations=2"* && "$after" == *"public.organization=1"* && "$after" == *"public.org_entitlement=1"* ]] \
  || fail "the seeded rows are missing after the restore"
[[ "$(psql "$target_url" -At -c "select count(*) from observation")" == "8" ]] || fail "observations are missing"
[[ "$(psql "$target_url" -At -c "select count(distinct tableoid) from observation")" -ge 2 ]] || fail "observations are in one partition only"

# The structure: tables, indexes, constraints, triggers, functions, views, row
# level security policies and grants, all in one diff. Extension lines and the
# schemas the setup script made are not part of a dump of the owner's objects.
pg_dump -s --no-owner -n public -n partman -n tiles -d "$target_url" -f "$work/dst-schema.sql" || fail "schema dump of the target failed"
norm() {
  # Left out: the setup script's own grants (the owner uses partman and creates
  # in public, and gets default privileges on partman tables), and extension lines.
  grep -v -E '^\\(un)?restrict |^-- Dumped |^CREATE EXTENSION|^COMMENT ON EXTENSION|^-- Name: [a-z_-]+; Type: EXTENSION|^GRANT ALL ON SCHEMA partman TO |^GRANT CREATE ON SCHEMA public TO ' "$1" \
    | perl -0pe 's/--\n-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: partman; Owner: -\n--\n\nALTER DEFAULT PRIVILEGES[^\n]*\n\n\n//g'
}
diff <(norm "$work/src-schema.sql") <(norm "$work/dst-schema.sql") >"$work/schema.diff" \
  || fail "the structure differs after the restore:
$(head -40 "$work/schema.diff")"

# Sequence positions, and row level security flags per table.
seqs() { psql "$1" -At -c "select schemaname || '.' || sequencename || '=' || coalesce(last_value::text, 'null') from pg_sequences where schemaname in ('public', 'partman', 'tiles') order by 1"; }
[[ "$(seqs "${server}/${SRC}${query}")" == "$(seqs "$target_url")" ]] || fail "sequence positions differ: $(diff <(seqs "${server}/${SRC}${query}") <(seqs "$target_url"))"
[[ "$(seqs "$target_url")" == *"feature_oid_oid_seq=7"* ]] || fail "the sequence did not keep its position"
rls() { psql "$1" -At -c "select c.relname || '=' || c.relrowsecurity || c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1"; }
[[ "$(rls "${server}/${SRC}${query}")" == "$(rls "$target_url")" ]] || fail "row level security flags differ"
[[ "$(rls "$target_url" | grep -c '=true')" -ge 40 ]] || fail "too few tables with row level security after the restore"

# The restricted logins work on the restored data (the grants came across).
[[ "$(psql "postgresql://${SYSTEM_ROLE}:${SYSTEM_DB_PASSWORD}@${hostpart}/${POS}${query}" -At -c "select count(*) from organization")" == "1" ]] \
  || fail "the system login cannot read the restored data"
[[ "$(psql "postgresql://${APP_ROLE}:${APP_DB_PASSWORD}@${hostpart}/${POS}${query}" -At -c "select count(*) from organization")" == "0" ]] \
  || fail "the app login sees rows without an organization stamp"
[[ "$(psql "$target_url" -At -c "select pg_get_userbyid(relowner) from pg_class where relname = 'organization'")" == "$POSTGRES_USER" ]] \
  || fail "organization is not owned by the owner login after the restore"
psql "$target_url" -v ON_ERROR_STOP=1 -q -c 'CALL partman.run_maintenance_proc()' || fail "partition maintenance fails after the restore"

# The grants check that deploy.sh and doctor.sh run: clean now, and it names
# wide grants however they came about.
grants() { psql "$target_url" -At -v ON_ERROR_STOP=1 -v "app=${APP_ROLE}" -v "sys=${SYSTEM_ROLE}" -f "$repo/infra/postgres/multi-grants-check.sql"; }
[[ -z "$(grants)" ]] || fail "the grants check complains about a correct setup: $(grants)"
part="$(psql "$target_url" -At -c "select relname from pg_class where relkind = 'r' and starts_with(relname, 'feature_current_p') limit 1")"
[[ -n "$part" ]] || fail "no feature_current partition to test with"
psql "$target_url" -q -c "GRANT SELECT ON public.${part} TO ${APP_ROLE}" -c "GRANT INSERT ON public.feature_current TO ${SYSTEM_ROLE}" >/dev/null
out="$(grants)"
grep -q "${APP_ROLE} can read the partition public.${part}" <<<"$out" || fail "a readable partition is not reported: $out"
grep -q "${SYSTEM_ROLE} can INSERT public.feature_current" <<<"$out" || fail "a writable feature_current is not reported: $out"
psql "$target_url" -q -c "REVOKE SELECT ON public.${part} FROM ${APP_ROLE}" -c "REVOKE INSERT ON public.feature_current FROM ${SYSTEM_ROLE}" >/dev/null
[[ -z "$(grants)" ]] || fail "the grants check still complains after the revokes: $(grants)"

# 3. A Keycloak-like dump (no extension but plpgsql) gives a list and restores.
"$here/restore-list.sh" "$work/keycloak.dump" "$work/keycloak.toc" 2>"$work/err" || fail "the Keycloak list failed: $(cat "$work/err")"
pg_restore -L "$work/keycloak.toc" --no-owner --role="$KEYCLOAK_DB_USER" --exit-on-error \
  -d "postgresql://${KEYCLOAK_DB_USER}:${KEYCLOAK_DB_PASSWORD}@${hostpart}/${KEYCLOAK_DB_NAME}${query}" "$work/keycloak.dump" \
  || fail "the Keycloak restore failed"
[[ "$(psql "postgresql://${KEYCLOAK_DB_USER}:${KEYCLOAK_DB_PASSWORD}@${hostpart}/${KEYCLOAK_DB_NAME}${query}" -At -c 'select (select count(*) from realm)::text || (select count(*) from user_entity)::text')" == "125" ]] \
  || fail "the Keycloak rows are missing after the restore"

# 4. The stops. A stop leaves no list behind, not even an old one.
stop_case() {  # $1 = dump, $2 = expected exit code, $3 = text in the message
  echo stale >"$work/case.toc"
  local rc=0
  "$here/restore-list.sh" "$1" "$work/case.toc" >/dev/null 2>"$work/err" || rc=$?
  [[ "$rc" == "$2" ]] || fail "expected exit $2, got $rc: $(cat "$work/err")"
  grep -q "$3" "$work/err" || fail "the message lacks '$3': $(cat "$work/err")"
  [[ ! -e "$work/case.toc" ]] || fail "a list was left behind after a stop"
}
# A table with no rows is still a table: an empty database is not.
admin_db -c "CREATE DATABASE gg_move_empty" >/dev/null
pg_dump -Fc -d "${server}/gg_move_empty${query}" -f "$work/empty.dump"
stop_case "$work/empty.dump" 2 "no tables"
admin_db -c "DROP DATABASE gg_move_empty" >/dev/null
stop_case "$work/nothing.dump" 2 "usage"

src_db -q -c "INSERT INTO spatial_ref_sys (srid, auth_name, auth_srid, srtext, proj4text) VALUES (990001, 'custom', 1, 'x', '+proj=longlat')" >/dev/null
pg_dump -Fc -d "$src_url" -f "$work/custom.dump"
stop_case "$work/custom.dump" 5 "990001"
echo stale >"$work/case.toc"; rc=0; "$here/restore-list.sh" "$work/custom.dump" "$work/case.toc" >/dev/null 2>&1 || rc=$?
grep -q '990001' "$work/case.toc.added-srs.sql" || fail "the added projection was not written for the administrator"
GG_RESTORE_LIST_SRS_DONE=1 "$here/restore-list.sh" "$work/custom.dump" "$work/case.toc" >/dev/null 2>&1 \
  || fail "the list must continue once the administrator has added the projections"
[[ -s "$work/case.toc" ]] || fail "no list after the projections were confirmed"
src_db -q -c "DELETE FROM spatial_ref_sys WHERE srid = 990001" >/dev/null

src_db -q -c "SELECT topology.CreateTopology('gg_move_topo', 4326)" >/dev/null
pg_dump -Fc -d "$src_url" -f "$work/topo.dump"
stop_case "$work/topo.dump" 4 "topology.topology has"
src_db -q -c "SELECT topology.DropTopology('gg_move_topo')" >/dev/null 2>&1

src_db -q -c "CREATE EXTENSION fuzzystrmatch" >/dev/null
pg_dump -Fc -d "$src_url" -f "$work/ext.dump"
stop_case "$work/ext.dump" 3 "fuzzystrmatch"

echo "ok: dumps of the bundled databases restore as a plain owner onto an Azure-style server, structure and data intact"
