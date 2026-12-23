#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# One-time setup of a Postgres server that is NOT part of the compose
# stack: Azure Database for PostgreSQL, another VM, a DBA-run cluster.
# It does what the bundled database does on its first boot
# (init-prod-db.sql and init-prod-db.sh), but over the network and with
# a separate, ordinary owner login.
#
#   ADMIN_DATABASE_URL=postgresql://admin:pw@db.example:5432/postgres?sslmode=require \
#   POSTGRES_PASSWORD=... KEYCLOAK_DB_PASSWORD=... \
#   infra/init-external-db.sh
#
# ADMIN_DATABASE_URL is a login that can create roles, databases and
# extensions: a superuser, or on Azure the administrator login (a member
# of azure_pg_admin). It is used for this script only and is never put in
# .env.prod. POSTGRES_USER, POSTGRES_DB, POSTGRES_PASSWORD and
# KEYCLOAK_DB_PASSWORD are the same values that go in .env.prod.
#
# What it creates (all idempotent, so a rerun is safe):
#   - the owner login (POSTGRES_USER, default gratisgis): no superuser, no
#     CREATEROLE. The portal and its migrations run as this login. It must
#     own the tables, not the administrator: pg_partman's maintenance
#     (the hourly job that creates observation partitions) must not run as
#     azure_pg_admin or a member of it.
#   - the app database, owned by it, with the extensions the migrations
#     need already installed, so the owner never has to create one.
#   - the keycloak login and database.
#
# Not done here: allow-listing extensions on Azure. Set the server
# parameter azure.extensions first (see docs/cloud/external-database.md);
# without it CREATE EXTENSION fails with a message that says so.
set -euo pipefail

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"
: "${KEYCLOAK_DB_PASSWORD:?KEYCLOAK_DB_PASSWORD is required}"
export POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-pg-conn.sh
. "$here/lib-pg-conn.sh"
gg_require_psql15

# Turn ADMIN_DATABASE_URL into libpq environment variables, so psql is
# started with no URL (and no password) on its command line.
if [[ -n "${ADMIN_DATABASE_URL:-}" ]]; then
  gg_pg_env_from_url ADMIN_DATABASE_URL
fi
: "${PGHOST:?set ADMIN_DATABASE_URL or PGHOST (with PGUSER and PGPASSWORD)}"
: "${PGUSER:?the administrator login is missing (ADMIN_DATABASE_URL or PGUSER)}"
unset ADMIN_DATABASE_URL
OWNER="${POSTGRES_USER:-gratisgis}"
DB="${POSTGRES_DB:-gratisgis}"
KC_USER="${KEYCLOAK_DB_USER:-keycloak}"
KC_DB="${KEYCLOAK_DB_NAME:-keycloak}"

# Names go into SQL as identifiers, so only plain ones pass.
for name in "$OWNER" "$DB" "$KC_USER" "$KC_DB"; do
  if [[ ! "$name" =~ ^[a-z_][a-z0-9_]{0,39}$ ]]; then
    echo "FATAL: unsafe name: $name" >&2
    exit 1
  fi
done

# psql against the server, one database. Connection settings come from
# the environment (see above), never from the command line.
run_psql() {
  local db="$1"; shift
  PGDATABASE="$db" psql -v ON_ERROR_STOP=1 -q "$@"
}

echo "[init-external-db] creating the logins and databases"
run_psql postgres \
  -v owner="$OWNER" -v db="$DB" -v kc_user="$KC_USER" -v kc_db="$KC_DB" <<'SQL'
-- The passwords are read from the environment inside psql, so they are
-- not on its command line.
\getenv owner_pw POSTGRES_PASSWORD
\getenv kc_pw KEYCLOAK_DB_PASSWORD
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner') AS owner_exists \gset
\if :owner_exists
  ALTER ROLE :"owner" WITH LOGIN PASSWORD :'owner_pw';
\else
  CREATE ROLE :"owner" LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOCREATEROLE;
\endif

SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'kc_user') AS kc_exists \gset
\if :kc_exists
  ALTER ROLE :"kc_user" WITH LOGIN PASSWORD :'kc_pw';
\else
  CREATE ROLE :"kc_user" LOGIN PASSWORD :'kc_pw' NOSUPERUSER NOCREATEROLE;
\endif

-- On a managed server the administrator is not a superuser, and
-- CREATE DATABASE ... OWNER x needs membership of x.
GRANT :"owner" TO CURRENT_USER;
GRANT :"kc_user" TO CURRENT_USER;

SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') AS db_exists \gset
\if :db_exists
\else
  CREATE DATABASE :"db" OWNER :"owner";
\endif

SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'kc_db') AS kc_db_exists \gset
\if :kc_db_exists
\else
  CREATE DATABASE :"kc_db" OWNER :"kc_user";
\endif
SQL

echo "[init-external-db] installing extensions and schemas in $DB"
run_psql "$DB" -v owner="$OWNER" <<'SQL'
-- On a managed server the public schema can belong to the administrators'
-- group and give everyone else only USAGE (Azure does this), so a login that
-- owns the database still cannot create tables there. The migrations run as
-- the owner and create everything in public, so the owner needs CREATE.
-- Only the owner: the restricted runtime logins must never get it.
GRANT CREATE ON SCHEMA public TO :"owner";

-- Needed by the migrations. A failure here stops the script.
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;
CREATE SCHEMA IF NOT EXISTS partman;
CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;

-- The owner runs partition maintenance, so it needs the whole schema,
-- including objects the administrator created.
GRANT ALL ON SCHEMA partman TO :"owner";
GRANT ALL ON ALL TABLES IN SCHEMA partman TO :"owner";
GRANT ALL ON ALL SEQUENCES IN SCHEMA partman TO :"owner";
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA partman TO :"owner";
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA partman TO :"owner";
ALTER DEFAULT PRIVILEGES IN SCHEMA partman GRANT ALL ON TABLES TO :"owner";

CREATE SCHEMA IF NOT EXISTS tiles AUTHORIZATION :"owner";

-- The GRANT ... ON ALL FUNCTIONS lines above can print "no privileges were
-- granted for <function>" when the administrator does not own that function
-- (a managed server's extension objects belong to its own account). That is
-- harmless only if the owner can run the function anyway, so check that
-- instead of trusting the warnings.
SELECT set_config('gg.owner', :'owner', false) \gset
DO $check$
DECLARE missing text;
  who text := current_setting('gg.owner');
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO missing
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'partman'
     AND p.prokind IN ('f', 'p')
     AND NOT has_function_privilege(who, p.oid, 'EXECUTE');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'the owner login cannot run these partman routines: %', missing;
  END IF;
  IF NOT has_schema_privilege(who, 'partman', 'USAGE') THEN
    RAISE EXCEPTION 'the owner login has no USAGE on schema partman';
  END IF;
END
$check$;
SQL

# The Keycloak login creates its own tables in its database, with the same
# restriction on the public schema.
echo "[init-external-db] preparing the Keycloak database $KC_DB"
run_psql "$KC_DB" -v kc_user="$KC_USER" <<'SQL'
GRANT CREATE ON SCHEMA public TO :"kc_user";
SQL

# Optional: the bundled database has these too, but nothing breaks
# without them, so a refusal is a warning.
for ext in postgis_topology pg_stat_statements; do
  if ! run_psql "$DB" -c "CREATE EXTENSION IF NOT EXISTS $ext" 2>/dev/null; then
    echo "[init-external-db] warning: could not create $ext (not allowed on this server?). Continuing."
  fi
done

echo "[init-external-db] done. Set in infra/.env.prod: POSTGRES_HOST, POSTGRES_USER=$OWNER, POSTGRES_DB=$DB"
