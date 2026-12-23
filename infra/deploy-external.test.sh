#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# deploy.sh in external-database mode must not start the portal on an empty
# server while the bundled database volume still holds the install's data.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# The guard block, taken from the script itself.
awk '/# Switching an install that has data/{p=1} /# The database server keeps its own backups/{p=0} p' "$here/deploy.sh" > "$tmp/block.sh"
grep -q GG_EXTERNAL_DB_EMPTY_OK "$tmp/block.sh" || fail "could not read the guard out of deploy.sh"

# shellcheck source=lib-db-mode.sh
. "$here/lib-db-mode.sh"
mkdir -p "$tmp/bin"
cat > "$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
case "$1 $2" in
  "volume ls") [[ "${FAKE_VOLUME:-}" == "1" ]] && echo "gratis-gis-prod_pgdata" ;;
esac
SH
chmod +x "$tmp/bin/docker"
cat > "$tmp/bin/compose" <<'SH'
#!/usr/bin/env bash
# Runs the command deploy.sh hands to "sh -c" in the portal-api container.
cmd="${@: -1}"
[[ -n "${FAKE_COUNT+x}" ]] || exit 1
export DATABASE_URL="${REAL_URL:-fake}"
exec sh -c "$cmd"
SH
cat > "$tmp/bin/psql" <<'SH'
#!/usr/bin/env bash
# Keycloak's database is asked about its realm table, the portal's about migrations.
case "$*" in
  *public.realm*) [[ "${FAKE_KC:-3}" == unreadable ]] && exit 2; printf '%s\n' "${FAKE_KC:-3}" ;;
  *) if [[ -n "${REAL_PSQL:-}" ]]; then exec "$REAL_PSQL" "$@"; fi; printf '%s\n' "$FAKE_COUNT" ;;
esac
SH
chmod +x "$tmp/bin/psql"
chmod +x "$tmp/bin/compose"

run() {  # prints the exit code of the guard; $1 volume, $2 count, $3 ack, $4 Keycloak realms
  ( export PATH="$tmp/bin:$PATH" FAKE_VOLUME="$1" GG_EXTERNAL_DB_EMPTY_OK="${3:-0}" FAKE_KC="${4:-3}"
    COMPOSE=("$tmp/bin/compose")
    if [[ "$2" == "unreadable" ]]; then unset FAKE_COUNT; else export FAKE_COUNT="$2"; fi
    set -e
    # shellcheck disable=SC1090
    . "$tmp/block.sh" >"$tmp/out" 2>&1 ) && echo 0 || echo $?
}

[[ "$(run 1 0\|0\|0)" == 1 ]] || fail "an empty server with old data must stop the deploy"
grep -q "Moving an existing install" "$tmp/out" || fail "the message must point to the docs"
[[ "$(run 1 150\|2\|9)" == 0 ]] || fail "a server that holds the data must be allowed"
[[ "$(run 0 0\|0\|0)" == 0 ]] || fail "a new install with no old volume must be allowed"
[[ "$(run 1 0\|0\|0 1)" == 0 ]] || fail "GG_EXTERNAL_DB_EMPTY_OK=1 must allow a deliberate fresh start"
[[ "$(run 1 150\|0\|0)" == 1 ]] || fail "a half restored server (no organizations or users) must stop the deploy"
[[ "$(run 1 150\|1\|0)" == 1 ]] || fail "a server with no users must stop the deploy"
[[ "$(run 1 150\|2\|9 0 0)" == 1 ]] || fail "an empty Keycloak database with old data must stop the deploy"
grep -q "Keycloak" "$tmp/out" || fail "the Keycloak message must name Keycloak"
[[ "$(run 1 150\|2\|9 0 unreadable)" == 1 ]] || fail "an unreadable Keycloak database with old data must stop the deploy"
[[ "$(run 1 150\|2\|9 1 0)" == 0 ]] || fail "GG_EXTERNAL_DB_EMPTY_OK=1 must also skip the Keycloak check"
[[ "$(run 0 150\|2\|9 0 0)" == 0 ]] || fail "no old volume: the Keycloak check must not run"
[[ "$(run 1 unreadable)" == 1 ]] || fail "an unreadable server with old data must stop the deploy"
# The SQL itself, against a real server when one is given.
if [[ -n "${ADMIN_DATABASE_URL:-}" ]]; then
  REAL_PSQL="$(command -v psql)"; export REAL_PSQL   # the fake one still answers for Keycloak's realm table
  # Work in a database of its own, so no other test's tables are touched.
  psql "$ADMIN_DATABASE_URL" -qc 'DROP DATABASE IF EXISTS gg_deploy_guard_test' -c 'CREATE DATABASE gg_deploy_guard_test' >/dev/null 2>&1
  TEST_URL="$(python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); print(u.urlunsplit(p._replace(path="/gg_deploy_guard_test")))' "$ADMIN_DATABASE_URL")"
  SERVER_URL="$ADMIN_DATABASE_URL"
  trap 'psql "$SERVER_URL" -qc "DROP DATABASE IF EXISTS gg_deploy_guard_test" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
  ADMIN_DATABASE_URL="$TEST_URL"
  q() { ( export PATH="$tmp/bin:$PATH" REAL_URL="$ADMIN_DATABASE_URL" FAKE_VOLUME=1 FAKE_COUNT=x COMPOSE=("$tmp/bin/compose")
          ( . "$tmp/block.sh" ) >"$tmp/out" 2>&1; echo $? ); }
  psql "$ADMIN_DATABASE_URL" -qc 'DROP TABLE IF EXISTS _prisma_migrations, organization, "user"' >/dev/null
  [[ "$(q)" == 1 ]] && grep -qF "= 0|0|0" "$tmp/out" || fail "real server, no tables: expected counts 0|0|0, got: $(cat "$tmp/out")"
  psql "$ADMIN_DATABASE_URL" -qc 'CREATE TABLE _prisma_migrations(i int); CREATE TABLE organization(i int); CREATE TABLE "user"(i int); INSERT INTO _prisma_migrations VALUES (1); INSERT INTO organization VALUES (1)' >/dev/null
  [[ "$(q)" == 1 ]] && grep -qF "= 1|1|0" "$tmp/out" || fail "real server, no users: expected 1|1|0, got: $(cat "$tmp/out")"
  psql "$ADMIN_DATABASE_URL" -qc 'INSERT INTO "user" VALUES (1)' >/dev/null
  [[ "$(q)" == 0 ]] || fail "real server with all three tables filled must pass: $(cat "$tmp/out")"
  psql "$ADMIN_DATABASE_URL" -qc 'DROP TABLE _prisma_migrations, organization, "user"' >/dev/null
fi
echo "deploy-external: ok"
