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

ADMIN2=gg_admin_ns_test
REPORTER=gg_reporter_test GRANTED=gg_granted_test
REPORTER_URL="postgresql://${REPORTER}:rep-test-pw@${hostpart}/${POSTGRES_DB}${query}"
GRANTED_URL="postgresql://${GRANTED}:gr-test-pw@${hostpart}/${POSTGRES_DB}${query}"
APP_ROLE=gg_test_app SYSTEM_ROLE=gg_test_sys
export APP_ROLE SYSTEM_ROLE
AZ_GROUP=gg_az_group_test
# Put template1's public schema back the way PostgreSQL ships it.
restore_template1() {
  psql "${server}/template1${query}" -At -q \
    -c "ALTER SCHEMA public OWNER TO pg_database_owner" \
    -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" \
    -c "GRANT USAGE ON SCHEMA public TO PUBLIC" \
    -c "GRANT CREATE ON SCHEMA public TO pg_database_owner" >/dev/null 2>&1 || true
}
cleanup() {
  restore_template1
  admin_db -c "DROP DATABASE IF EXISTS gg_noext_test" -c "DROP DATABASE IF EXISTS gg_keep_test" -c "DROP DATABASE IF EXISTS ${POSTGRES_DB}" -c "DROP DATABASE IF EXISTS keycloak" \
           -c "DROP ROLE IF EXISTS ${APP_ROLE}" -c "DROP ROLE IF EXISTS ${SYSTEM_ROLE}" \
           -c "DROP DATABASE IF EXISTS gg_nsinit_test" -c "DROP DATABASE IF EXISTS gg_kcdb_ns_test" -c "DROP ROLE IF EXISTS gg_admin_init_test" -c "DROP ROLE IF EXISTS gg_owner_ns_test" -c "DROP ROLE IF EXISTS gg_kc_ns_test" -c "DROP ROLE IF EXISTS ${REPORTER}" -c "DROP ROLE IF EXISTS ${GRANTED}" -c "DROP ROLE IF EXISTS ${ADMIN2}" -c "DROP ROLE IF EXISTS ${AZ_GROUP}" \
           -c "DROP ROLE IF EXISTS ${POSTGRES_USER}" -c "DROP ROLE IF EXISTS keycloak" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# A server with nothing in it: a future image change must not pre-fill it.
[[ "$(admin_db -c "select count(*) from pg_database where datname = 'keycloak'")" == "0" ]] \
  || fail "the server already has a keycloak database; this test needs an empty server"
cleanup

# Make new databases look like Azure's: public belongs to the administrators'
# group (here a stand-in role), and everyone else has USAGE only. Without
# the CREATE grant in init-external-db.sh, the owner login cannot migrate.
admin_db -c "CREATE ROLE ${AZ_GROUP} NOLOGIN" >/dev/null
psql "${server}/template1${query}" -v ON_ERROR_STOP=1 -At -q \
  -c "ALTER SCHEMA public OWNER TO ${AZ_GROUP}" \
  -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" \
  -c "GRANT USAGE ON SCHEMA public TO PUBLIC" >/dev/null

# A login of someone else on the same server, which relied on the default right to connect.
admin_db -c "CREATE ROLE ${REPORTER} LOGIN PASSWORD 'rep-test-pw'" >/dev/null
"$here/init-external-db.sh" >/dev/null
out="$("$here/init-external-db.sh")" || fail "second run is not idempotent"
can_connect() { psql "$1" -At -c 'select 1' >/dev/null 2>&1; }
# A new database lets only the portal's logins connect.
can_connect "$owner_url" || fail "the owner login cannot connect to the new database"
can_connect "$REPORTER_URL" && fail "another login can connect to a database the script created"
grep -q "every login on this server can connect" <<<"$out" && fail "the second run gave advice for a database that is already limited"
# KEEP_PUBLIC_CONNECT=1 leaves the default right alone, and a database that exists is only advised about.
POSTGRES_DB=gg_keep_test KEEP_PUBLIC_CONNECT=1 "$here/init-external-db.sh" >/dev/null
psql "postgresql://${REPORTER}:rep-test-pw@${hostpart}/gg_keep_test${query}" -At -c 'select 1' >/dev/null 2>&1 \
  || fail "KEEP_PUBLIC_CONNECT=1 did not leave the default right in place"
out="$(POSTGRES_DB=gg_keep_test "$here/init-external-db.sh")"
grep -q "every login on this server can connect to gg_keep_test. Nothing was changed" <<<"$out" \
  || fail "no advice for an existing database that every login can connect to: $out"
psql "postgresql://${REPORTER}:rep-test-pw@${hostpart}/gg_keep_test${query}" -At -c 'select 1' >/dev/null 2>&1 \
  || fail "the advice run changed who can connect to an existing database"
admin_db -c "DROP DATABASE gg_keep_test" >/dev/null

# The same setup run by an administrator that is not a superuser, as on a managed server. A
# non-superuser cannot install PostGIS here, so the run stops at the extensions; what it did
# before that (the database, and who may connect) is what is checked.
admin_db -c "CREATE ROLE gg_admin_init_test LOGIN PASSWORD 'ns-admin-pw' NOSUPERUSER CREATEROLE CREATEDB" >/dev/null
ns_admin_url="postgresql://gg_admin_init_test:ns-admin-pw@${hostpart}/postgres${query}"
ADMIN_DATABASE_URL="$ns_admin_url" POSTGRES_USER=gg_owner_ns_test POSTGRES_DB=gg_nsinit_test \
  KEYCLOAK_DB_USER=gg_kc_ns_test KEYCLOAK_DB_NAME=gg_kcdb_ns_test \
  "$here/init-external-db.sh" >/dev/null 2>&1 || true
[[ "$(admin_db -c "select 1 from pg_database where datname = 'gg_nsinit_test'")" == "1" ]] \
  || fail "a non-superuser administrator could not create the database"
ns_db_url() { echo "postgresql://${1}:${2}@${hostpart}/gg_nsinit_test${query}"; }
can_connect "$(ns_db_url gg_owner_ns_test "$POSTGRES_PASSWORD")" || fail "the owner cannot connect to a database a non-superuser administrator set up"
can_connect "$(ns_db_url gg_admin_init_test ns-admin-pw)" || fail "the administrator lost access to the database it set up"
can_connect "$(ns_db_url "$REPORTER" rep-test-pw)" && fail "another login can connect to a database a non-superuser administrator set up"

[[ "$(psql "${server}/${POSTGRES_DB}${query}" -At -c "select pg_get_userbyid(nspowner) from pg_namespace where nspname = 'public'")" == "${AZ_GROUP}" ]] \
  || fail "the test database does not have Azure's public schema, so the test proves nothing"
psql "$owner_url" -v ON_ERROR_STOP=1 -q -c "CREATE TABLE ci_owner_probe (i int); DROP TABLE ci_owner_probe" \
  || fail "the owner login cannot create tables in public (Azure-style public schema)"
psql "postgresql://keycloak:${KEYCLOAK_DB_PASSWORD}@${hostpart}/keycloak${query}" -v ON_ERROR_STOP=1 -q \
  -c "CREATE TABLE ci_kc_probe (i int); DROP TABLE ci_kc_probe" \
  || fail "the Keycloak login cannot create tables in its public schema"
[[ "$(psql "$owner_url" -At -c 'select rolsuper from pg_roles where rolname = current_user')" == "f" ]] \
  || fail "the owner is a superuser"
[[ "$(admin_db -c "select 1 from pg_database where datname = 'keycloak'")" == "1" ]] \
  || fail "keycloak database missing"

# Azure refuses CREATE EXTENSION to a login that is not in azure_pg_admin even
# when IF NOT EXISTS applies and the extension is installed. An event trigger
# does the same here, for the owner login only. Without it this test cannot
# see the problem (a superuser is never refused).
psql "${server}/${POSTGRES_DB}${query}" -v ON_ERROR_STOP=1 -q >/dev/null <<SQL
CREATE FUNCTION gg_refuse_create_extension() RETURNS event_trigger LANGUAGE plpgsql AS \$f\$
BEGIN
  IF session_user = '${POSTGRES_USER}' THEN
    RAISE EXCEPTION 'Because this extension is not trusted, only members of "azure_pg_admin" are allowed to use CREATE EXTENSION' USING ERRCODE = '42501';
  END IF;
END \$f\$;
CREATE EVENT TRIGGER gg_refuse_create_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION gg_refuse_create_extension();
SQL
# The repository's own first migration is refused: the test sees the problem.
if out="$(psql "$owner_url" -v ON_ERROR_STOP=1 -q -1 -f "$here/../apps/portal-api/prisma/migrations/20260417214222_init/migration.sql" 2>&1)"; then
  fail "the extension refusal is not in force, so this test proves nothing"
fi
grep -q 'azure_pg_admin' <<<"$out" || fail "the original migration failed, but not because of the extension refusal: $out"
# The copy the external-database override runs is accepted, including on a
# database that is already migrated (the second pass).
guarded="$(mktemp -d)"
node "$here/../apps/portal-api/prisma/guard-extensions.mjs" "$here/../apps/portal-api/prisma/migrations" "$guarded/m" >/dev/null \
  || fail "guard-extensions.mjs failed"
for m in $(ls -d "$guarded"/m/*/ | sort); do
  [[ -f "$m/migration.sql" ]] || continue
  psql "$owner_url" -v ON_ERROR_STOP=1 -q -1 -f "$m/migration.sql" >/dev/null 2>&1 \
    || fail "migration $(basename "$m") fails as the owner"
done

# Run the guarded extension statements again on the migrated database.
for m in "$guarded"/m/*/; do
  grep -q 'gg_ext' "$m/migration.sql" || continue
  # A whole migration is not meant to run twice; only its extension lines are.
  grep 'gg_ext' "$m/migration.sql" | psql "$owner_url" -v ON_ERROR_STOP=1 -q >/dev/null 2>&1 \
    || fail "guarded extension statements in $(basename "$m") fail on a migrated database"
done
# An extension that is missing, for a login that may not create it, gets a
# message that says what to do.
admin_db -c "CREATE DATABASE gg_noext_test OWNER ${POSTGRES_USER}" >/dev/null
psql "${server}/gg_noext_test${query}" -v ON_ERROR_STOP=1 -q >/dev/null <<SQL
CREATE FUNCTION gg_refuse_create_extension() RETURNS event_trigger LANGUAGE plpgsql AS \$f\$
BEGIN
  IF session_user = '${POSTGRES_USER}' THEN
    RAISE EXCEPTION 'only members of "azure_pg_admin" are allowed to use CREATE EXTENSION' USING ERRCODE = '42501';
  END IF;
END \$f\$;
CREATE EVENT TRIGGER gg_refuse_create_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION gg_refuse_create_extension();
SQL
out="$(grep 'gg_ext' "$guarded/m/20260417214222_init/migration.sql" | psql "postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${hostpart}/gg_noext_test${query}" -v ON_ERROR_STOP=1 -q 2>&1)" \
  && fail "a missing extension was accepted for the owner login"
grep -q 'init-external-db.sh' <<<"$out" || fail "the missing-extension message does not name the setup script: $out"
admin_db -c "DROP DATABASE gg_noext_test" >/dev/null
rm -rf "$guarded"

psql "$owner_url" -v ON_ERROR_STOP=1 -q -c 'CALL partman.run_maintenance_proc()' \
  || fail "partition maintenance fails as the owner"
[[ "$(psql "$owner_url" -At -c "select count(*) > 12 from pg_inherits where inhparent = 'public.observation'::regclass")" == "t" ]] \
  || fail "no observation partitions"
[[ "$(psql "$owner_url" -At -c "select pg_get_userbyid(relowner) from pg_class where relname = 'observation'")" == "$POSTGRES_USER" ]] \
  || fail "observation is not owned by the owner login"
psql "$owner_url" -v ON_ERROR_STOP=1 -At -f "$here/postgres/partition-runway.sql" | grep -q . \
  || fail "partition runway check returned nothing"

# --- The two restricted logins, as a superuser and as a managed-style admin.
roles_url() { echo "postgresql://${1}:${2}@${hostpart}/${POSTGRES_DB}${query}"; }
check_roles() {
  local app="postgresql://${APP_ROLE}:app-test-pw@${hostpart}/${POSTGRES_DB}${query}"
  local sys="postgresql://${SYSTEM_ROLE}:sys-test-pw@${hostpart}/${POSTGRES_DB}${query}"
  local org=1a000000-0000-4000-8000-00000000000a
  psql "$owner_url" -v ON_ERROR_STOP=1 -q \
    -c "DELETE FROM org_entitlement WHERE org_id = '$org'" -c "DELETE FROM organization WHERE id = '$org'" \
    -c "INSERT INTO organization (id, slug, name) VALUES ('$org', 'ci-lock', 'ci-lock')" \
    -c "INSERT INTO org_entitlement (org_id) VALUES ('$org')"
  rows() { psql "$1" -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM org_entitlement"; }
  [[ "$(rows "$owner_url")" == "1" ]] || fail "the owner does not see the seeded row"
  [[ "$(rows "$app")" == "0" ]] || fail "the app login sees rows with no stamp"
  [[ "$(rows "$sys")" == "1" ]] || fail "the system login does not see every row"
  [[ "$(psql "$app" -At -v ON_ERROR_STOP=1 -c "SELECT set_config('gratis.org_id', '$org', false), set_config('gratis.ctx', 'org', false)" -c "SELECT count(*) FROM org_entitlement" | tail -1)" == "1" ]] \
    || fail "the app login does not see its own org"
  [[ "$(psql "$app" -At -c "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")" == "f|f" ]] || fail "app login attributes"
  [[ "$(psql "$sys" -At -c "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")" == "f|t" ]] || fail "system login attributes"
  for url in "$app" "$sys"; do
    if psql "$url" -q -c "CREATE TABLE ci_denied (id int)" 2>/dev/null; then fail "a restricted login created a table"; fi
  done
  # Neither login belongs to any role (so it cannot become the owner).
  [[ "$(admin_db -c "SELECT count(*) FROM pg_auth_members WHERE member IN ('${APP_ROLE}'::regrole, '${SYSTEM_ROLE}'::regrole)")" == "0" ]] \
    || fail "a restricted login is a member of a role"
  for r in "$POSTGRES_USER" "$ADMIN2" "$SYSTEM_ROLE"; do
    [[ "$(admin_db -c "SELECT to_regrole('$r') IS NULL")" == "t" ]] && continue
    [[ "$(admin_db -c "SELECT pg_has_role('${APP_ROLE}', '$r', 'MEMBER')")" == "f" ]] || fail "the app login can become $r"
  done
  [[ "$(admin_db -c "SELECT pg_has_role('${SYSTEM_ROLE}', '${POSTGRES_USER}', 'MEMBER')")" == "f" ]] || fail "the system login can become the owner"
}

# A membership made by hand is refused; the script names the problem.
refuses_membership() {  # $1 = script URL, $2 = granted role, $3 = login
  admin_db -c "GRANT $2 TO $3" >/dev/null
  local out
  if out="$(OWNER_DATABASE_URL="$1" "$here/postgres/create-db-roles.sh" 2>&1)"; then
    admin_db -c "REVOKE $2 FROM $3" >/dev/null
    fail "the script accepted $3 as a member of $2"
  fi
  admin_db -c "REVOKE $2 FROM $3" >/dev/null
  grep -q "belongs to another role" <<<"$out" || fail "the script failed for another reason: $out"
}

# A login that owns a table skips the organization lock; the script refuses.
refuses_ownership() {  # $1 = script URL, $2 = login
  local appdb="${server}/${POSTGRES_DB}${query}"
  psql "$appdb" -v ON_ERROR_STOP=1 -q -c "DROP TABLE IF EXISTS public.gg_own_probe" \
    -c "CREATE TABLE public.gg_own_probe (id int)" \
    -c "ALTER TABLE public.gg_own_probe OWNER TO $2" >/dev/null
  local out rc=0
  out="$(OWNER_DATABASE_URL="$1" "$here/postgres/create-db-roles.sh" 2>&1)" || rc=$?
  psql "$appdb" -v ON_ERROR_STOP=1 -q -c "DROP TABLE public.gg_own_probe" >/dev/null
  [[ $rc -ne 0 ]] || fail "the script accepted $2 owning a table"
  grep -q "owns objects" <<<"$out" || fail "the script failed for another reason: $out"
}

export APP_DB_PASSWORD=app-test-pw SYSTEM_DB_PASSWORD=sys-test-pw
# 1. A superuser (as before). The database is open to every login again first, as on an
# install that was set up before init-external-db.sh limited it.
admin_db -c "CREATE ROLE ${GRANTED} LOGIN PASSWORD 'gr-test-pw'" -c "GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO ${GRANTED}" \
         -c "GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO PUBLIC" >/dev/null
OWNER_DATABASE_URL="${server}/${POSTGRES_DB}${query}" KEEP_PUBLIC_CONNECT=1 "$here/postgres/create-db-roles.sh" >/dev/null \
  || fail "create-db-roles.sh fails with KEEP_PUBLIC_CONNECT=1"
can_connect "$REPORTER_URL" || fail "KEEP_PUBLIC_CONNECT=1 took the default right away"
out="$(OWNER_DATABASE_URL="${server}/${POSTGRES_DB}${query}" "$here/postgres/create-db-roles.sh" 2>&1)" \
  || fail "create-db-roles.sh fails as a superuser: $out"
# Logins left by the earlier runs of this test can be named too, so look for the reporter in the list.
grep -qE "will not after this run: ([^.]*, )?${REPORTER}(,|\.)" <<<"$out" || fail "the login that relied on the default right is not named: $out"
grep -q "${GRANTED}" <<<"$out" && fail "a login with its own grant is named as losing access: $out"
can_connect "$REPORTER_URL" && fail "a login without a grant can still connect"
can_connect "$GRANTED_URL" || fail "a login with its own grant lost access"
can_connect "$owner_url" || fail "the owner lost access"
out="$(OWNER_DATABASE_URL="${server}/${POSTGRES_DB}${query}" "$here/postgres/create-db-roles.sh" 2>&1)" || fail "second run fails: $out"
grep -q "will not after this run" <<<"$out" && fail "the second run names logins that already lost access: $out"
can_connect "$GRANTED_URL" || fail "a login with its own grant lost access on the second run"
check_roles
refuses_membership "${server}/${POSTGRES_DB}${query}" "$POSTGRES_USER" "$APP_ROLE"
refuses_membership "${server}/${POSTGRES_DB}${query}" "$SYSTEM_ROLE" "$APP_ROLE"
refuses_ownership "${server}/${POSTGRES_DB}${query}" "$APP_ROLE"
refuses_ownership "${server}/${POSTGRES_DB}${query}" "$SYSTEM_ROLE"
psql "${server}/${POSTGRES_DB}${query}" -v ON_ERROR_STOP=1 -q \
  -c "DROP OWNED BY ${APP_ROLE}, ${SYSTEM_ROLE}" >/dev/null
admin_db -c "DROP ROLE ${APP_ROLE}, ${SYSTEM_ROLE}" >/dev/null

# 2. An administrator that is not a superuser: CREATEROLE, CREATEDB and
# BYPASSRLS, a member of the table owner, and the owner of what it
# installed (the way a managed server's administrator is). This is a
# stand-in; the real one is checked on an Azure server.
admin_db -c "CREATE ROLE ${ADMIN2} LOGIN PASSWORD 'admin2-test-pw' NOSUPERUSER CREATEROLE CREATEDB BYPASSRLS" \
         -c "GRANT ${POSTGRES_USER} TO ${ADMIN2}" >/dev/null
psql "${server}/${POSTGRES_DB}${query}" -v ON_ERROR_STOP=1 -q \
  -c "ALTER SCHEMA partman OWNER TO ${ADMIN2}" >/dev/null
for i in 1 2; do  # twice: it must be idempotent
  OWNER_DATABASE_URL="$(roles_url "$ADMIN2" admin2-test-pw)" "$here/postgres/create-db-roles.sh" >/dev/null 2>&1 \
    || fail "create-db-roles.sh fails as a non-superuser administrator (run $i)"
done
check_roles
refuses_membership "$(roles_url "$ADMIN2" admin2-test-pw)" "$POSTGRES_USER" "$APP_ROLE"
refuses_membership "$(roles_url "$ADMIN2" admin2-test-pw)" "$POSTGRES_USER" "$SYSTEM_ROLE"
refuses_ownership "$(roles_url "$ADMIN2" admin2-test-pw)" "$APP_ROLE"

echo "ok: external database setup, migrations and partition maintenance as a non-superuser owner"
