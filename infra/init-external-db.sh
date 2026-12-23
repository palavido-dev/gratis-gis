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

psql_major="$(psql --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
if [[ ! "$psql_major" =~ ^[0-9]+$ ]] || (( psql_major < 15 )); then
  echo "FATAL: psql 15 or newer is required (found: $(psql --version 2>&1 | head -1))" >&2
  exit 1
fi

# Percent-decode a URL part.
urldecode() {
  # Backslashes first: %b would read them as escapes.
  local s="${1//\\/\\\\}"
  printf '%b' "${s//%/\\x}"
}

# Turn ADMIN_DATABASE_URL into libpq environment variables, so psql is
# started with no URL (and no password) on its command line.
if [[ -n "${ADMIN_DATABASE_URL:-}" ]]; then
  re='^postgres(ql)?://(([^:@/]*)(:([^@]*))?@)?([^:/?]+|\[[^]]+\])(:([0-9]+))?(/([^?]*))?(\?(.*))?$'
  if [[ ! "$ADMIN_DATABASE_URL" =~ $re ]]; then
    echo "FATAL: ADMIN_DATABASE_URL is not a postgresql:// URL" >&2
    exit 1
  fi
  [[ -n "${BASH_REMATCH[3]}" ]] && export PGUSER="$(urldecode "${BASH_REMATCH[3]}")"
  [[ -n "${BASH_REMATCH[5]}" ]] && export PGPASSWORD="$(urldecode "${BASH_REMATCH[5]}")"
  host="${BASH_REMATCH[6]}"; host="${host#[}"; host="${host%]}"
  export PGHOST="$(urldecode "$host")"
  [[ -n "${BASH_REMATCH[8]}" ]] && export PGPORT="${BASH_REMATCH[8]}"
  query="${BASH_REMATCH[12]}"
  IFS='&' read -ra pairs <<< "$query"
  for pair in "${pairs[@]}"; do
    key="${pair%%=*}"; val="$(urldecode "${pair#*=}")"
    case "$key" in
      sslmode) export PGSSLMODE="$val" ;;
      sslrootcert) export PGSSLROOTCERT="$val" ;;
      sslcert) export PGSSLCERT="$val" ;;
      sslkey) export PGSSLKEY="$val" ;;
      connect_timeout) export PGCONNECT_TIMEOUT="$val" ;;
      schema|"") ;;
      *) echo "FATAL: ADMIN_DATABASE_URL has a parameter this script does not pass on: $key (use the PG* variables)" >&2; exit 1 ;;
    esac
  done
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
SQL

# Optional: the bundled database has these too, but nothing breaks
# without them, so a refusal is a warning.
for ext in postgis_topology pg_stat_statements; do
  if ! run_psql "$DB" -c "CREATE EXTENSION IF NOT EXISTS $ext" 2>/dev/null; then
    echo "[init-external-db] warning: could not create $ext (not allowed on this server?). Continuing."
  fi
done

echo "[init-external-db] done. Set in infra/.env.prod: POSTGRES_HOST, POSTGRES_USER=$OWNER, POSTGRES_DB=$DB"
