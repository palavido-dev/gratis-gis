#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Create the two restricted database logins used when one install
# serves several organizations. Idempotent. Never run it from a Prisma
# migration (roles belong to the whole cluster and need passwords).
#
# MUST run as a database SUPERUSER (in the production compose that is
# POSTGRES_USER). Creating a login that bypasses row-level security
# needs it, and the script stops with a clear message otherwise.
#
#   OWNER_DATABASE_URL=postgresql://superuser:pw@host:5432/gratisgis \
#   APP_DB_PASSWORD=... SYSTEM_DB_PASSWORD=... \
#   infra/postgres/create-db-roles.sh
#
# Logins:
#   gratisgis_app     Reads and writes rows, cannot change tables, and
#                     does NOT bypass row-level security. It is the
#                     login for request handling. In the production
#                     compose, set APP_DATABASE_URL to it; the services
#                     receive it as DATABASE_URL.
#   gratisgis_system  Reads and writes rows, cannot change tables, and
#                     DOES bypass row-level security. It is for work
#                     that has no single organization: sign-in lookups,
#                     job claims, scheduled work, and offline jobs such
#                     as credential rekeying (SYSTEM_DATABASE_URL).
#
# Neither login can create tables, indexes or partitions. The table
# owner stays the login for migrations, pg_dump, backups and partition
# maintenance (MIGRATE_DATABASE_URL). Self-hosted installs do not run
# this script. They keep using the owner for everything.
#
# In multi mode (GRATIS_TENANCY=multi) the API, worker and script
# runner refuse to start unless DATABASE_URL is gratisgis_app and
# SYSTEM_DATABASE_URL is gratisgis_system. Partition maintenance and
# pg_dump/pg_restore use the owner login through MIGRATE_DATABASE_URL.
#
# Run-time DDL on the app login: search index and geocoder index builds
# work, because they run inside owner-rights functions
# (gg_create_observation_text_index, gg_drop_observation_index). The old
# per-item feature tables ("fs_" tables, data layer versions 1 and 2) are
# switched off in multi mode: their routes answer 404 and a data layer
# must be version 3, so no DDL for them runs on the app login. Partition
# maintenance, backup and restore use the owner login.
#
# Default privileges are set for the role that owns the schema's
# tables (the owner of _prisma_migrations, else the database owner),
# not for whoever runs the script, so tables that later migrations
# create are covered.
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

# libpq rejects Prisma's ?schema= parameter. Remove only that one, so
# sslmode and the rest still apply.
conn="$(printf '%s' "$OWNER_DATABASE_URL" | sed -E 's/([?&])schema=[^&]*&/\1/; s/[?&]schema=[^&]*$//')"

psql "$conn" -v ON_ERROR_STOP=1 -q \
  -v app="$APP_ROLE" -v sys="$SYSTEM_ROLE" \
  -v app_pw="$APP_DB_PASSWORD" -v sys_pw="$SYSTEM_DB_PASSWORD" <<'SQL'
SELECT current_database() AS db,
       coalesce(
         (SELECT pg_get_userbyid(c.relowner) FROM pg_class c
           WHERE c.relname = '_prisma_migrations' AND c.relnamespace = 'public'::regnamespace),
         (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database())
       ) AS owner,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super \gset

\if :is_super
\else
  \echo 'FATAL: run create-db-roles.sh as a database superuser. A login that bypasses row-level security can only be created by one.'
  DO $$ BEGIN RAISE EXCEPTION 'create-db-roles.sh needs a superuser login'; END $$;
\endif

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

-- Only the triggers and owner-rights functions write feature_current and
-- its registry; the partitions are not readable at all, so a read cannot
-- step around the policy on the parent. Same revokes as migration
-- 20261210100000, repeated because the blanket grant above undoes them.
SELECT format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM %I, %I', c.relname, :'app', :'sys')
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
   AND c.relname IN ('feature_current', 'feature_current_scope') \gexec
SELECT format('REVOKE ALL ON public.%I FROM %I, %I', c.relname, :'app', :'sys')
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
   AND starts_with(c.relname, 'feature_current_p') \gexec

-- The partition runway check reads the partman schema.
SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'partman') AS has_partman \gset
\if :has_partman
  GRANT USAGE ON SCHEMA partman TO :"app", :"sys";
  GRANT SELECT ON ALL TABLES IN SCHEMA partman TO :"app", :"sys";
\endif
SQL

echo "[create-db-roles] ready: $APP_ROLE (enforces row-level security), $SYSTEM_ROLE (bypasses it)"
