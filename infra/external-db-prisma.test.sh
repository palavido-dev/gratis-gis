#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Proves, with the real Prisma CLI, that the external-database migration
# path works on a server that refuses CREATE EXTENSION to the table owner
# (Azure does, even with IF NOT EXISTS):
#   - prisma migrate deploy from the repository's own migrations fails,
#   - the same command with PRISMA_MIGRATIONS_DIR set to the guarded copy
#     (apps/portal-api/prisma/guard-extensions.mjs) applies every migration,
#   - and a second run has nothing to do.
#
#   ADMIN_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:5432/postgres \
#     ./infra/external-db-prisma.test.sh
#
# Uses PRISMA_APP_DIR (a directory with prisma.config.ts, prisma/ and the
# prisma package installed) when set; otherwise installs the Prisma CLI of
# the version the portal pins into a temporary directory.
set -euo pipefail

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$here/.."
fail() { echo "FAIL: $*" >&2; exit 1; }

export POSTGRES_USER=gg_prisma_owner POSTGRES_PASSWORD=prisma-owner-pw
export KEYCLOAK_DB_USER=gg_prisma_kc KEYCLOAK_DB_NAME=gg_prisma_kcdb KEYCLOAK_DB_PASSWORD=prisma-kc-pw
POS_DB=gg_prisma_pos NEG_DB=gg_prisma_neg

base="${ADMIN_DATABASE_URL%%\?*}"
query=""; [[ "$ADMIN_DATABASE_URL" == *\?* ]] && query="?${ADMIN_DATABASE_URL#*\?}"
server="${base%/*}"
hostpart="${server#*://}"; hostpart="${hostpart#*@}"
admin_db() { psql "${server}/postgres${query}" -v ON_ERROR_STOP=1 -At "$@"; }
work="$(mktemp -d)"
cleanup() {
  admin_db -c "DROP DATABASE IF EXISTS ${POS_DB}" -c "DROP DATABASE IF EXISTS ${NEG_DB}" \
           -c "DROP DATABASE IF EXISTS ${KEYCLOAK_DB_NAME}" -c "DROP ROLE IF EXISTS ${POSTGRES_USER}" \
           -c "DROP ROLE IF EXISTS ${KEYCLOAK_DB_USER}" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cleanup; work="$(mktemp -d)"

# Where Prisma runs.
if [[ -n "${PRISMA_APP_DIR:-}" ]]; then
  app="$PRISMA_APP_DIR"
else
  app="$work/app"
  mkdir -p "$app"
  version="$(node -p "require('$repo/apps/portal-api/package.json').devDependencies.prisma.replace(/^[^0-9]*/, '')")"
  cp "$repo/apps/portal-api/prisma.config.ts" "$app/"
  cp -R "$repo/apps/portal-api/prisma" "$app/prisma"
  ( cd "$app" && npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error "prisma@${version}" )
fi
prisma="$app/node_modules/.bin/prisma"
[[ -x "$prisma" ]] || fail "no prisma CLI at $prisma"

# A server where the owner is refused CREATE EXTENSION, as on Azure.
make_db() {  # $1 = database name
  POSTGRES_DB="$1" "$here/init-external-db.sh" >/dev/null 2>&1 || fail "init-external-db.sh failed for $1"
  psql "${server}/$1${query}" -v ON_ERROR_STOP=1 -q >/dev/null <<SQL
CREATE FUNCTION gg_refuse_create_extension() RETURNS event_trigger LANGUAGE plpgsql AS \$f\$
BEGIN
  IF session_user = '${POSTGRES_USER}' THEN
    RAISE EXCEPTION 'Because this extension is not trusted, only members of "azure_pg_admin" are allowed to use CREATE EXTENSION' USING ERRCODE = '42501';
  END IF;
END \$f\$;
CREATE EVENT TRIGGER gg_refuse_create_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION gg_refuse_create_extension();
SQL
}
owner_url() { echo "postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${hostpart}/$1${query}"; }

make_db "$NEG_DB"
make_db "$POS_DB"

# 1. The repository's own migrations are refused. The reason must be the
# extension refusal, not something else.
out="$(cd "$app" && DATABASE_URL="$(owner_url "$NEG_DB")" "$prisma" migrate deploy 2>&1)" \
  && fail "migrate deploy from the repository's migrations succeeded; the refusal is not in force"
grep -q 'azure_pg_admin' <<<"$out" || fail "migrate deploy failed, but not because of the extension refusal: $out"

# 2. The guarded copy applies everything, and only because Prisma read
# PRISMA_MIGRATIONS_DIR (the same command without it failed above).
node "$repo/apps/portal-api/prisma/guard-extensions.mjs" "$repo/apps/portal-api/prisma/migrations" "$work/guarded" >/dev/null \
  || fail "guard-extensions.mjs failed"
out="$(cd "$app" && DATABASE_URL="$(owner_url "$POS_DB")" PRISMA_MIGRATIONS_DIR="$work/guarded" "$prisma" migrate deploy 2>&1)" \
  || fail "migrate deploy from the guarded copy failed: $out"
grep -q 'successfully applied' <<<"$out" || fail "migrate deploy printed no success line: $out"
want="$(ls -d "$work"/guarded/*/ | wc -l | tr -d ' ')"
got="$(psql "$(owner_url "$POS_DB")" -At -c 'select count(*) from _prisma_migrations where finished_at is not null')"
[[ "$got" == "$want" ]] || fail "applied $got migrations, expected $want"

# 3. A second run has nothing to do, and so does a run from the repository's
# own migrations on that database (deploy does not compare checksums).
out="$(cd "$app" && DATABASE_URL="$(owner_url "$POS_DB")" PRISMA_MIGRATIONS_DIR="$work/guarded" "$prisma" migrate deploy 2>&1)" || fail "second run failed: $out"
grep -q 'No pending migrations' <<<"$out" || fail "second run was not a no-op: $out"
out="$(cd "$app" && DATABASE_URL="$(owner_url "$POS_DB")" "$prisma" migrate deploy 2>&1)" || fail "run from the repository's migrations on a migrated database failed: $out"
grep -q 'No pending migrations' <<<"$out" || fail "run from the repository's migrations was not a no-op: $out"

echo "ok: prisma migrate deploy reads PRISMA_MIGRATIONS_DIR and applies the guarded copy as a plain owner"
