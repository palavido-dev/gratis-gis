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
#   - on a new app database, who may connect: a new database lets every login
#     on the server connect to it. The script removes that right and grants
#     CONNECT to the owner login and to the administrator running it. The
#     Keycloak login connects to its own database; replication connections
#     use no database; a superuser can always connect. A login of your own
#     (reporting, monitoring, a BI tool) needs one line, run as the
#     administrator:  GRANT CONNECT ON DATABASE <database> TO <login>;
#     KEEP_PUBLIC_CONNECT=1 leaves the default right in place. A database
#     that already exists is not changed: if every login can still connect,
#     the script prints how to limit it.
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
\set keep_public 0
\getenv keep_public KEEP_PUBLIC_CONNECT
SELECT (:'keep_public' = '1') AS keep_public_connect \gset
\if :db_exists
  -- An existing database is left as it is. If every login on the server can still
  -- connect to it, say how to limit that.
  SELECT EXISTS (
    SELECT 1 FROM pg_database d,
      LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
     WHERE d.datname = :'db' AND a.grantee = 0 AND a.privilege_type = 'CONNECT'
  ) AS public_connect \gset
  \if :public_connect
    SELECT format('init-external-db: every login on this server can connect to %I. Nothing was changed. To limit it to the logins the portal uses, run as the administrator:  REVOKE CONNECT ON DATABASE %I FROM PUBLIC;  GRANT CONNECT ON DATABASE %I TO %I;  and the same GRANT for any login of your own (reporting, monitoring) that connects to it.',
                  :'db', :'db', :'db', :'owner') AS advice \gset
    \echo :advice
  \endif
\else
  CREATE DATABASE :"db" OWNER :"owner";
  -- A new database lets every login on the server connect to it. Limit that to the
  -- portal's login and the administrator running this script (the Keycloak login uses
  -- its own database). KEEP_PUBLIC_CONNECT=1 leaves it open.
  \if :keep_public_connect
  \else
    REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
    GRANT CONNECT ON DATABASE :"db" TO :"owner";
    SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db', current_user) \gexec
  \endif
\endif

SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'kc_db') AS kc_db_exists \gset
\if :kc_db_exists
\else
  CREATE DATABASE :"kc_db" OWNER :"kc_user";
\endif
SQL

echo "[init-external-db] installing extensions and schemas in $DB"
run_psql "$DB" -v owner="$OWNER" -f "$here/postgres/external-db-setup.sql"
run_psql "$DB" -v owner="$OWNER" -f "$here/postgres/external-db-partman.sql"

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
