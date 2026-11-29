#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Create the two restricted database logins used when one install
# serves several organizations. Idempotent. Run it as the database
# owner, never from a Prisma migration (roles belong to the whole
# cluster and need passwords).
#
#   OWNER_DATABASE_URL=postgresql://owner:pw@host:5432/gratisgis \
#   APP_DB_PASSWORD=... SYSTEM_DB_PASSWORD=... \
#   infra/postgres/create-db-roles.sh
#
# Logins:
#   gratisgis_app     Reads and writes rows, cannot change tables, and
#                     does NOT bypass row-level security. It is the
#                     login for request handling (DATABASE_URL).
#   gratisgis_system  Reads and writes rows, cannot change tables, and
#                     DOES bypass row-level security. It is for work
#                     that has no single organization: sign-in lookups,
#                     job claims, scheduled work, and offline jobs such
#                     as credential rekeying (SYSTEM_DATABASE_URL).
#
# The owner stays the login for migrations and pg_dump
# (MIGRATE_DATABASE_URL). Self-hosted installs do not run this script.
# They keep using the owner for everything.
#
# Optional: DB_NAME (default: the database in OWNER_DATABASE_URL),
# APP_ROLE and SYSTEM_ROLE (default gratisgis_app, gratisgis_system).
set -euo pipefail

: "${OWNER_DATABASE_URL:?OWNER_DATABASE_URL is required}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is required}"
: "${SYSTEM_DB_PASSWORD:?SYSTEM_DB_PASSWORD is required}"
APP_ROLE="${APP_ROLE:-gratisgis_app}"
SYSTEM_ROLE="${SYSTEM_ROLE:-gratisgis_system}"

# Role names go into SQL as identifiers, so only plain names pass.
for name in "$APP_ROLE" "$SYSTEM_ROLE"; do
  if [[ ! "$name" =~ ^[a-z_][a-z0-9_]{0,39}$ ]]; then
    echo "FATAL: unsafe role name: $name" >&2
    exit 1
  fi
done
if [[ "$APP_ROLE" == "$SYSTEM_ROLE" ]]; then
  echo "FATAL: the app and system roles must be different" >&2
  exit 1
fi

# libpq rejects Prisma's ?schema= parameter.
conn="${OWNER_DATABASE_URL%%\?*}"

psql "$conn" -v ON_ERROR_STOP=1 -q \
  -v app="$APP_ROLE" -v sys="$SYSTEM_ROLE" \
  -v app_pw="$APP_DB_PASSWORD" -v sys_pw="$SYSTEM_DB_PASSWORD" <<'SQL'
SELECT current_database() AS db, current_user AS owner \gset

-- Create each login once; always reset the password and attributes.
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app') AS app_new \gset
\if :app_new
  CREATE ROLE :"app" LOGIN;
\endif
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'sys') AS sys_new \gset
\if :sys_new
  CREATE ROLE :"sys" LOGIN;
\endif

ALTER ROLE :"app" LOGIN PASSWORD :'app_pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE :"sys" LOGIN PASSWORD :'sys_pw' NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- Same query time limit as the owner (migration 20260518150000).
ALTER ROLE :"app" SET statement_timeout = '30s';
ALTER ROLE :"sys" SET statement_timeout = '30s';

GRANT CONNECT ON DATABASE :"db" TO :"app", :"sys";
GRANT USAGE ON SCHEMA public TO :"app", :"sys";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app", :"sys";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app", :"sys";
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO :"app", :"sys";

-- Tables, sequences and functions the owner creates later (new
-- migrations) get the same grants without rerunning this script.
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app", :"sys";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app", :"sys";
ALTER DEFAULT PRIVILEGES FOR ROLE :"owner" IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO :"app", :"sys";

-- The partition runway check reads the partman schema.
SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'partman') AS has_partman \gset
\if :has_partman
  GRANT USAGE ON SCHEMA partman TO :"app", :"sys";
  GRANT SELECT ON ALL TABLES IN SCHEMA partman TO :"app", :"sys";
\endif
SQL

echo "[create-db-roles] ready: $APP_ROLE (enforces row-level security), $SYSTEM_ROLE (bypasses it)"
