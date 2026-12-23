#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# The external-database safety gate in upgrade.sh: after a failed upgrade the
# old version may start only if no migration ran since the site stopped.
#
# Always runs with a fake compose that answers the migration count.
# With ADMIN_DATABASE_URL set (any Postgres where it may create a database),
# it also runs the real query against a real _prisma_migrations table.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# Only the two gate functions, taken from the script itself.
awk '/^gg_db_migrations_since\(\) \{/{p=1} /^# Put the old version back/{p=0} p' "$here/upgrade.sh" > "$tmp/fns.sh"
grep -q gg_external_db_gate "$tmp/fns.sh" || fail "could not read the gate functions out of upgrade.sh"
say() { printf '%s\n' "$*" >> "$tmp/said"; }
# shellcheck disable=SC1091
. "$tmp/fns.sh"

state_with() { mkdir -p "$tmp/dir"; printf 'FROM_REF=v1\n%s' "${1:+DB_RESTORE_BEFORE=$1
}" > "$tmp/dir/STATE"; }

# Fake compose: logs its arguments, prints $FAKE_COUNT.
cat > "$tmp/fake-compose" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_LOG"
[[ -z "${FAKE_COUNT:-}" ]] || printf '%s\n' "$FAKE_COUNT"
SH
chmod +x "$tmp/fake-compose"
COMPOSE=("$tmp/fake-compose")
export FAKE_LOG="$tmp/log"

run_gate() {  # $1 = external, $2 = FAKE_COUNT; prints the return code
  : > "$tmp/said"; : > "$FAKE_LOG"
  GG_DB_EXTERNAL="$1" FAKE_COUNT="$2" gg_external_db_gate "$tmp/dir" >/dev/null && echo 0 || echo $?
}

state_with "2026-12-23 19:30:00"
[[ "$(run_gate 0 5)" == 0 ]] || fail "bundled mode must never block"
[[ ! -s "$FAKE_LOG" ]] || fail "bundled mode must not touch the database"
[[ "$(run_gate 1 0)" == 0 ]] || fail "no migration since the stop must let the old version start"
grep -q "_prisma_migrations" "$FAKE_LOG" || fail "the query must read _prisma_migrations"
grep -q "2026-12-23 19:30:00" "$FAKE_LOG" || fail "the query must use the recorded stop time"
[[ "$(run_gate 1 3)" == 4 ]] || fail "a migration since the stop must leave the site stopped"
grep -q "2026-12-23 19:30:00 UTC" "$tmp/said" || fail "the message must name the stop time"
grep -q "STOPPED" "$tmp/said" || fail "the message must say the site stays stopped"
grep -q "Restore the database server" "$tmp/said" || fail "the message must give the way forward"
[[ "$(run_gate 1 "")" == 4 ]] || fail "an unreadable database must count as migrated"
state_with ""
[[ "$(run_gate 1 7)" == 0 ]] || fail "no recorded stop means the database was never touched"
echo "ok: fake compose cases"

# The real query against a real table.
if [[ -n "${ADMIN_DATABASE_URL:-}" ]]; then
  command -v psql >/dev/null || fail "psql is needed for the real query"
  db="gg_gate_test_$$"
  psql "$ADMIN_DATABASE_URL" -qc "CREATE DATABASE $db"
  trap 'psql "$ADMIN_DATABASE_URL" -qc "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null 2>&1; rm -rf "$tmp"' EXIT
  url="$(printf '%s' "$ADMIN_DATABASE_URL" | sed "s#/[^/?]*\(\?.*\)\?\$#/$db\1#")"
  psql "$url" -qc "CREATE TABLE _prisma_migrations (migration_name text, started_at timestamptz NOT NULL DEFAULT now())" \
    -c "INSERT INTO _prisma_migrations VALUES ('old', '2026-12-23 10:00:00+00')"
  cat > "$tmp/real-compose" <<SH
#!/usr/bin/env bash
# run --rm -T --no-deps --entrypoint sh portal-api -c '<script>' sh <sql>
shift 7
DATABASE_URL='$url' sh "\$1" "\$2" "\$3" "\$4"
SH
  chmod +x "$tmp/real-compose"
  COMPOSE=("$tmp/real-compose")
  state_with "2026-12-23 19:30:00"
  r="$(GG_DB_EXTERNAL=1 gg_db_migrations_since "$tmp/dir")"
  [[ "$r" == 0 ]] || fail "real query: expected 0 migrations since the stop, got '$r'"
  psql "$url" -qc "INSERT INTO _prisma_migrations VALUES ('new', '2026-12-23 19:31:00+00')"
  r="$(GG_DB_EXTERNAL=1 gg_db_migrations_since "$tmp/dir")"
  [[ "$r" == 1 ]] || fail "real query: expected 1 migration since the stop, got '$r'"
  echo "ok: real query against a real _prisma_migrations table"
fi
echo "upgrade-external: ok"
