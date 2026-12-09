#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Applies the lock and rolls it back on a migrated database, and checks
# each step from the catalog and as the restricted app login.
#
#   OWNER_DATABASE_URL=...  table owner (migrations already applied)
#   APP_DATABASE_URL=...    gratisgis_app, made by create-db-roles.sh
#   SYSTEM_DATABASE_URL=... gratisgis_system
#
# Seeds one org and one org_entitlement row, and removes them at the end.
set -euo pipefail

: "${OWNER_DATABASE_URL:?}" "${APP_DATABASE_URL:?}" "${SYSTEM_DATABASE_URL:?}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
roll="$here/rls-rollback.sh"
ORG=1a000000-0000-4000-8000-0000000000bb

q() { psql "$1" -At -v ON_ERROR_STOP=1 -c "$2"; }
locked() { q "$OWNER_DATABASE_URL" "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND relrowsecurity"; }
forced() { q "$OWNER_DATABASE_URL" "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND relforcerowsecurity"; }
policies() { q "$OWNER_DATABASE_URL" "SELECT count(*) FROM pg_policies WHERE schemaname='public'"; }
all_rows() { q "$OWNER_DATABASE_URL" "SELECT count(*) FROM org_entitlement"; }
app_rows() { q "$APP_DATABASE_URL" "SELECT count(*) FROM org_entitlement"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
cleanup() {
  q "$OWNER_DATABASE_URL" "DELETE FROM org_entitlement WHERE org_id='$ORG'; DELETE FROM organization WHERE id='$ORG'" >/dev/null || true
}
trap cleanup EXIT

q "$OWNER_DATABASE_URL" "INSERT INTO organization (id, slug, name) VALUES ('$ORG','rls-rollback-test','rls-rollback-test')" >/dev/null
q "$OWNER_DATABASE_URL" "INSERT INTO org_entitlement (org_id) VALUES ('$ORG')" >/dev/null

# Start state: locked, with policies. If a table later gets a policy
# but is missing from this count, the checks below still cover it,
# because the script reads the catalog.
n_locked="$(locked)"; n_pol="$(policies)"
[ "$n_locked" -ge 25 ] || fail "expected at least 25 locked tables, found $n_locked"
[ "$(forced)" = "0" ] || fail "a table has FORCE on before the test"
[ "$(app_rows)" = "0" ] || fail "app login sees rows with no stamp before the rollback"

# A dry run changes nothing.
OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" off >/dev/null
[ "$(locked)" = "$n_locked" ] || fail "dry run changed the lock"

# The app login is not the owner and must not be able to do it.
if OWNER_DATABASE_URL="$APP_DATABASE_URL" bash "$roll" off --yes >/dev/null 2>&1; then
  fail "the app login switched the lock off"
fi
[ "$(locked)" = "$n_locked" ] || fail "a refused rollback left the lock half off"

# A connected app login stops the rollback (the stack is still running).
psql "$APP_DATABASE_URL" -q -c "SELECT pg_sleep(60)" >/dev/null 2>&1 &
sleeper=$!
for _ in $(seq 1 20); do
  [ "$(q "$OWNER_DATABASE_URL" "SELECT count(*) FROM pg_stat_activity WHERE usename = (SELECT rolname FROM pg_roles WHERE rolname = split_part(split_part('$APP_DATABASE_URL', '//', 2), ':', 1))")" -ge 1 ] && break
  sleep 0.5
done
if OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" off --yes >/dev/null 2>&1; then
  kill "$sleeper" 2>/dev/null || true
  fail "the rollback ran while the app login was connected"
fi
[ "$(locked)" = "$n_locked" ] || fail "a refused rollback changed the lock"
kill "$sleeper" 2>/dev/null || true
wait "$sleeper" 2>/dev/null || true
q "$OWNER_DATABASE_URL" "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename <> current_user AND pid <> pg_backend_pid() AND datname = current_database()" >/dev/null

# Turn it off. Policies stay, nothing is locked, the app login now
# reads the row without a stamp, the system login is unchanged.
OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" off --yes
[ "$(locked)" = "0" ] || fail "tables still locked after rollback: $(locked)"
[ "$(forced)" = "0" ] || fail "FORCE still on after rollback"
[ "$(policies)" = "$n_pol" ] || fail "plain rollback changed the policies"
[ "$(app_rows)" = "$(all_rows)" ] || fail "app login does not see every row after rollback"
[ "$(q "$SYSTEM_DATABASE_URL" "SELECT count(*) FROM org_entitlement")" = "$(all_rows)" ] || fail "system login changed"

# Idempotent.
OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" off --yes
[ "$(locked)" = "0" ] || fail "second rollback broke something"

# Back on: the same tables are locked again and the app login is held.
OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" on --yes
[ "$(locked)" = "$n_locked" ] || fail "restore locked $(locked) tables, expected $n_locked"
[ "$(forced)" = "0" ] || fail "restore turned FORCE on"
[ "$(app_rows)" = "0" ] || fail "app login sees rows after the lock came back"
[ "$(all_rows)" -ge 1 ] || fail "owner lost sight of the rows after restore"

# Drop the policies.
OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" off --yes --drop-policies
[ "$(locked)" = "0" ] || fail "tables locked after drop"
[ "$(policies)" = "0" ] || fail "policies remain after --drop-policies: $(policies)"
[ "$(app_rows)" = "$(all_rows)" ] || fail "app login does not see every row after drop"
if OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" on --yes >/dev/null 2>&1; then
  fail "on succeeded with no policy left"
fi
[ "$(locked)" = "0" ] || fail "a failed restore left tables locked"
if OWNER_DATABASE_URL="$OWNER_DATABASE_URL" bash "$roll" on --drop-policies --yes >/dev/null 2>&1; then
  fail "on accepted --drop-policies"
fi

echo "rls-rollback: ok ($n_locked tables locked, $n_pol policies)"
