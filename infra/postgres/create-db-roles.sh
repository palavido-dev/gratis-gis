#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Create the two restricted database logins used when one install
# serves several organizations. Idempotent. Never run it from a Prisma
# migration (roles belong to the whole cluster and need passwords).
#
# Run it as an administrator login. That is either
#   - a database SUPERUSER (in the production compose that is
#     POSTGRES_USER), or
#   - on a managed server with no superuser (Azure Database for
#     PostgreSQL, PostgreSQL 16 or newer), the administrator login: it
#     needs CREATEROLE and the BYPASSRLS attribute itself (a login can
#     only hand out attributes it has), and it must be a member of the
#     table owner (infra/init-external-db.sh arranges that).
# Creating a login that bypasses row-level security needs one of the two,
# and the script stops with a clear message otherwise.
#
#   OWNER_DATABASE_URL=postgresql://admin:pw@host:5432/gratisgis \
#   APP_DB_PASSWORD=... SYSTEM_DB_PASSWORD=... \
#   infra/postgres/create-db-roles.sh
#
# The URL's password and the two new passwords never appear on a command
# line (they go to psql through the environment). Needs psql 15 or newer.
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
# Who may connect: a new database lets every login on the server connect
# to it (the PUBLIC right). This script removes that right and grants
# CONNECT only to the logins the portal uses: the app login, the system
# login, the table owner (migrations, backups, partition maintenance) and
# the login that runs the script. The superuser and the database owner
# always can; replication connections do not use a database, and the
# Keycloak login connects to its own database, so none of those change.
# Before it revokes, the script lists any other login that can connect
# now. A login of your own (reporting, monitoring, a BI tool) is on that
# list; it needs one line, run as the administrator:
#   GRANT CONNECT ON DATABASE <database> TO <login>;
# KEEP_PUBLIC_CONNECT=1 leaves the PUBLIC right as it is. The Keycloak
# login (KEYCLOAK_DB_USER, default keycloak) uses its own database and is
# not listed.
#
# ROLES_ONLY=1 creates the two logins and stops (see the note in the script).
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

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib-pg-conn.sh
. "$here/../lib-pg-conn.sh"
gg_require_psql15
gg_pg_env_from_url OWNER_DATABASE_URL
unset OWNER_DATABASE_URL
export APP_DB_PASSWORD SYSTEM_DB_PASSWORD

psql -v ON_ERROR_STOP=1 -q -v app="$APP_ROLE" -v sys="$SYSTEM_ROLE" -v kc="${KEYCLOAK_DB_USER:-keycloak}" <<'SQL'
\getenv app_pw APP_DB_PASSWORD
\getenv sys_pw SYSTEM_DB_PASSWORD
SELECT current_database() AS db,
       coalesce(
         (SELECT pg_get_userbyid(c.relowner) FROM pg_class c
           WHERE c.relname = '_prisma_migrations' AND c.relnamespace = 'public'::regnamespace),
         (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database())
       ) AS owner,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super,
       (SELECT rolcreaterole AND rolbypassrls FROM pg_roles WHERE rolname = current_user) AS can_make_bypass \gset

\if :is_super
\elif :can_make_bypass
  -- A managed server's administrator. It has to act for the table owner
  -- (default privileges and grants on the owner's tables).
  SELECT pg_has_role(current_user, :'owner', 'MEMBER') AS is_owner_member \gset
  \if :is_owner_member
  \else
    \echo 'FATAL: this login must be a member of the table owner role. Run: GRANT <owner> TO <this login>; (infra/init-external-db.sh does it).'
    DO $$ BEGIN RAISE EXCEPTION 'the administrator login is not a member of the table owner'; END $$;
  \endif
\else
  \echo 'FATAL: run create-db-roles.sh as a database superuser, or as a login that has both CREATEROLE and BYPASSRLS (a managed server administrator on PostgreSQL 16 or newer). A login that bypasses row-level security can only be created by one of those.'
  DO $$ BEGIN RAISE EXCEPTION 'create-db-roles.sh needs a superuser or an administrator with CREATEROLE and BYPASSRLS'; END $$;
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

-- Only a superuser may write the SUPERUSER or REPLICATION attributes, even
-- to switch them off (and CREATEDB needs the same attribute on the
-- writer). A managed server's administrator skips those clauses; a login
-- this script creates has none of them, and one that already existed with
-- any is refused below.
\if :is_super
  ALTER ROLE :"app" LOGIN PASSWORD :'app_pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ALTER ROLE :"sys" LOGIN PASSWORD :'sys_pw' NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
\else
  ALTER ROLE :"app" LOGIN PASSWORD :'app_pw' NOBYPASSRLS NOCREATEROLE;
  ALTER ROLE :"sys" LOGIN PASSWORD :'sys_pw' BYPASSRLS NOCREATEROLE;
  -- NOCREATEDB can only be written by a login that has CREATEDB itself.
  SELECT rolcreatedb AS can_createdb FROM pg_roles WHERE rolname = current_user \gset
  \if :can_createdb
    ALTER ROLE :"app" NOCREATEDB;
    ALTER ROLE :"sys" NOCREATEDB;
  \endif
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN (:'app', :'sys') AND (rolsuper OR rolreplication OR rolcreatedb)) AS bad_attrs \gset
  \if :bad_attrs
    \echo 'FATAL: the app or system login has SUPERUSER, REPLICATION or CREATEDB, and this login cannot remove it. Drop the login or have a superuser fix it.'
    DO $$ BEGIN RAISE EXCEPTION 'restricted login has SUPERUSER, REPLICATION or CREATEDB'; END $$;
  \endif
\endif

-- Same query time limit as the owner (migration 20260518150000).
ALTER ROLE :"app" SET statement_timeout = '30s';
ALTER ROLE :"sys" SET statement_timeout = '30s';

-- Neither login may belong to any role. A member of the table owner (or
-- of the administrator, or of the system login) can SET ROLE to it or
-- inherit it, and the table owner skips row-level security and can switch
-- it off, so the lock would mean nothing. The script does not create such
-- memberships; this catches one made by hand or left from an earlier setup.
SELECT EXISTS (
  SELECT 1 FROM pg_auth_members m
   WHERE m.member IN (SELECT oid FROM pg_roles WHERE rolname IN (:'app', :'sys'))
) AS has_memberships \gset
\if :has_memberships
  \echo 'FATAL: the app or system login belongs to another role. Remove the membership (REVOKE <role> FROM <login>) and run this again:'
  SELECT format('  %s is a member of %s', pg_get_userbyid(m.member), pg_get_userbyid(m.roleid))
    FROM pg_auth_members m
   WHERE m.member IN (SELECT oid FROM pg_roles WHERE rolname IN (:'app', :'sys'));
  DO $$ BEGIN RAISE EXCEPTION 'the app or system login is a member of another role'; END $$;
\endif

-- Neither login may own anything. The owner of a table skips row-level
-- security and can switch it off, so a login that owns even one table (or
-- the schema or database) makes the lock meaningless for the whole
-- database. Typical cause: the app login was used to run migrations.
SELECT EXISTS (
  SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
   WHERE r.rolname IN (:'app', :'sys')
     AND c.relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\_%' OR nspname = 'information_schema')
  UNION ALL
  SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
   WHERE r.rolname IN (:'app', :'sys')
     AND p.pronamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\_%' OR nspname = 'information_schema')
  UNION ALL
  SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner
   WHERE r.rolname IN (:'app', :'sys')
  UNION ALL
  SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
   WHERE r.rolname IN (:'app', :'sys') AND d.datname = :'db'
) AS owns_objects \gset
\if :owns_objects
  \echo 'FATAL: the app or system login owns objects in this database, which would let it skip the organization lock. Change the owner (ALTER ... OWNER TO <table owner>) and run this again:'
  SELECT format('  %s owns %s', pg_get_userbyid(c.relowner), c.oid::regclass)
    FROM pg_class c
   WHERE pg_get_userbyid(c.relowner) IN (:'app', :'sys')
     AND c.relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\_%' OR nspname = 'information_schema')
   LIMIT 20;
  DO $$ BEGIN RAISE EXCEPTION 'the app or system login owns objects'; END $$;
\endif

-- ROLES_ONLY=1 stops here: the logins exist, with no grants and no default
-- privileges. Use it before restoring a dump into an empty database (the
-- dump grants to these logins, so they must exist), then run the whole
-- script again after the restore. Granting before the restore would give the
-- logins default privileges on every table the restore creates, which
-- undoes the revokes below for feature_current and its partitions.
\set roles_only 0
\getenv roles_only ROLES_ONLY
SELECT (:'roles_only' = '1') AS stop_here \gset
\if :stop_here
  \echo 'create-db-roles: logins created, no grants (ROLES_ONLY=1). Run again without it after the restore.'
  \quit
\endif

GRANT CONNECT ON DATABASE :"db" TO :"app", :"sys";

-- Connecting is limited to the logins the portal uses. The table owner and
-- the login running this script keep it by an explicit grant; the database
-- owner and superusers always have it. Other logins that can connect now
-- are listed first, with the line that gives one back.
\set keep_public 0
\getenv keep_public KEEP_PUBLIC_CONNECT
SELECT (:'keep_public' = '1') AS keep_public_connect \gset
SELECT (rolsuper OR pg_has_role(current_user, (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = :'db'), 'MEMBER')) AS can_revoke
  FROM pg_roles WHERE rolname = current_user \gset
\if :keep_public_connect
  \echo 'create-db-roles: KEEP_PUBLIC_CONNECT=1, every login on this server can still connect to the database.'
\elif :can_revoke
  -- Only logins that can connect through the default right alone: one with an explicit
  -- grant (itself or through a role it belongs to) keeps it, so it is not listed. A login with
  -- the replication attribute does not use a database, so it is left out too.
  CREATE TEMP TABLE gg_connect_losers AS
    SELECT r.rolname
      FROM pg_roles r
     WHERE r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolreplication AND r.rolname !~ '^pg_'
       AND r.rolname NOT IN (:'app', :'sys', :'owner', :'kc', current_user)
       AND NOT pg_has_role(r.oid, (SELECT datdba FROM pg_database WHERE datname = :'db'), 'MEMBER')
       AND has_database_privilege(r.oid, :'db', 'CONNECT')
       AND NOT EXISTS (
         SELECT 1
           FROM aclexplode(coalesce((SELECT datacl FROM pg_database WHERE datname = :'db'),
                                    acldefault('d', (SELECT datdba FROM pg_database WHERE datname = :'db')))) a
          WHERE a.grantee <> 0 AND a.privilege_type = 'CONNECT' AND pg_has_role(r.oid, a.grantee, 'MEMBER'));
  SELECT count(*) > 0 AS has_others FROM gg_connect_losers \gset
  \if :has_others
    SELECT format('create-db-roles: these logins can connect to %s now and will not after this run: %s. To give one back, run as the administrator:  GRANT CONNECT ON DATABASE %I TO <login>;',
                  :'db', string_agg(rolname, ', ' ORDER BY rolname), :'db') AS others_msg FROM gg_connect_losers \gset
    \echo :others_msg
  \endif
  REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
  GRANT CONNECT ON DATABASE :"db" TO :"owner";
  SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db', current_user) \gexec
\else
  \echo 'create-db-roles: this login cannot change who may connect (it is not a superuser or a member of the database owner), so that was left as it is.'
\endif

GRANT USAGE ON SCHEMA public TO :"app", :"sys";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app", :"sys";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app", :"sys";
-- A superuser grants every function in the schema, as before. A managed
-- server's administrator may not own the extension functions (the
-- platform installs pg_stat_statements, and its reset function cannot be
-- granted by anyone else: the whole statement fails), so it grants only
-- the functions the table owner created. Extension functions that the
-- portal calls (PostGIS, pg_trgm) already allow PUBLIC to run them.
\if :is_super
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO :"app", :"sys";
\else
  SELECT format('GRANT EXECUTE ON ROUTINE %s TO %I, %I', p.oid::regprocedure, :'app', :'sys')
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace
     AND pg_get_userbyid(p.proowner) = :'owner' \gexec
\endif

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
