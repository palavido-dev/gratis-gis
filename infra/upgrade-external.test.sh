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
awk '/^gg_db_query\(\) \{/{p=1} /^# Put the old version back/{p=0} p' "$here/upgrade.sh" > "$tmp/fns.sh"
grep -q gg_external_db_gate "$tmp/fns.sh" || fail "could not read the gate functions out of upgrade.sh"
say() { printf '%s\n' "$*" >> "$tmp/said"; }
# shellcheck disable=SC1091
. "$tmp/fns.sh"
# shellcheck disable=SC1091
. "$here/lib-db-mode.sh"

state_with() {  # $1 = restore time, $2 = migration count at the stop (optional)
  mkdir -p "$tmp/dir"
  { echo "FROM_REF=v1"
    [[ -z "${1:-}" ]] || echo "DB_RESTORE_BEFORE=$1"
    [[ -z "${2:-}" ]] || echo "DB_MIGRATIONS_AT_STOP=$2"
  } > "$tmp/dir/STATE"
}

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
# With the count taken at the stop, no clock is involved.
state_with "2026-12-23 19:30:00" 40
[[ "$(run_gate 1 40)" == 0 ]] || fail "an unchanged migration count must let the old version start"
grep -q "SELECT count(\*) FROM _prisma_migrations\$" "$FAKE_LOG" || fail "with a count at the stop the query must not use the clock"
[[ "$(run_gate 1 42)" == 4 ]] || fail "more migrations than at the stop must leave the site stopped"
grep -q "2 database migration" "$tmp/said" || fail "the message must say how many ran"
[[ "$(run_gate 1 39)" == 4 ]] || fail "fewer migrations than at the stop is not understood and must leave the site stopped"
# The snapshot taken at the stop.
export FAKE_COUNT="2026-12-23T19:30:00|40"; snap="$(gg_db_stop_snapshot)"
[[ "$snap" == "2026-12-23T19:30:00|40" ]] || fail "stop snapshot: got '$snap'"
export FAKE_COUNT="garbage"; snap="$(gg_db_stop_snapshot)"
[[ -z "$snap" ]] || fail "an unreadable snapshot must be empty"
# The migration login is used when it is set.
grep -q 'MIGRATE_DATABASE_URL:-\$DATABASE_URL' "$here/upgrade.sh" || fail "the gate must prefer MIGRATE_DATABASE_URL"
# --rollback after the database moved: the copy's .env.prod names the old server.
mkdir -p "$tmp/site/infra" "$tmp/copy"
printf 'POSTGRES_HOST=old.example.org\nPOSTGRES_PORT=5432\nKEEP=1\nAPP_DATABASE_URL=postgresql://a@old.example.org/db\n' > "$tmp/copy/env.prod"
printf 'POSTGRES_HOST=new.example.org\nPOSTGRES_PORT=6432\nKEEP=2\nAPP_DATABASE_URL=postgresql://a@new.example.org/db\n' > "$tmp/site/infra/.env.prod"
choose() {  # $1 = GG_ROLLBACK_DATABASE; prints the return code
  : > "$tmp/said"
  (cd "$tmp/site" && GG_DB_EXTERNAL=1 GG_ROLLBACK_DATABASE="$1" gg_rollback_db_choice "$tmp/copy" >/dev/null && echo 0 || echo $?)
}
[[ "$(choose "")" == 5 ]] || fail "different hosts and no choice must stop the rollback"
(cd "$tmp/site" && GG_DB_EXTERNAL=1 gg_rollback_db_choice "$tmp/copy") >/dev/null || true
GG_DB_EXTERNAL=1 bash -c '. "$1"; say(){ printf "%s\n" "$*"; }; . "$2"; cd "$3"; gg_rollback_db_choice "$4"' _ "$here/lib-db-mode.sh" "$tmp/fns.sh" "$tmp/site" "$tmp/copy" > "$tmp/msg" 2>&1 || true
grep -q "old.example.org" "$tmp/msg" && grep -q "new.example.org" "$tmp/msg" || fail "the message must name both hosts"
grep -q "GG_ROLLBACK_DATABASE=current" "$tmp/msg" || fail "the message must say how to choose"
[[ "$(choose current)" == 0 ]] || fail "choosing current must go on"
[[ "$(choose saved)" == 0 ]] || fail "choosing saved must go on"
printf 'POSTGRES_HOST=old.example.org\n' > "$tmp/site/infra/.env.prod"
[[ "$(choose "")" == 0 ]] || fail "the same host needs no choice"
printf 'POSTGRES_HOST=new.example.org\n' > "$tmp/site/infra/.env.prod"
GG_DB_EXTERNAL=0 gg_rollback_db_choice "$tmp/copy" >/dev/null || fail "bundled mode needs no choice"
# current: the copy is put back, then the database lines of the current file win.
cp "$tmp/copy/env.prod" "$tmp/restored"
printf 'POSTGRES_HOST=new.example.org\nPOSTGRES_PORT=6432\nPOSTGRES_PASSWORD=newsecret\nAPP_DATABASE_URL=postgresql://a@new.example.org/db\n' > "$tmp/currentfile"
printf 'POSTGRES_PASSWORD=oldsecret\n' >> "$tmp/restored"
gg_keep_db_lines "$tmp/currentfile" "$tmp/restored"
grep -qx 'POSTGRES_HOST=new.example.org' "$tmp/restored" || fail "current host not kept"
grep -qx 'POSTGRES_PORT=6432' "$tmp/restored" || fail "current port not kept"
grep -qx 'APP_DATABASE_URL=postgresql://a@new.example.org/db' "$tmp/restored" || fail "current URL not kept"
grep -qx 'POSTGRES_PASSWORD=newsecret' "$tmp/restored" || fail "current password not kept"
[[ "$(grep -c '^POSTGRES_PASSWORD=' "$tmp/restored")" == 1 ]] || fail "the password line must appear once"
gg_keep_db_lines "$tmp/currentfile" "$tmp/restored" | grep -q secret && fail "a password was printed"
grep -qx 'KEEP=1' "$tmp/restored" || fail "other lines of the copy must stay"
[[ "$(grep -c '^POSTGRES_HOST=' "$tmp/restored")" == 1 ]] || fail "the host line must appear once"
# the wiring in the script itself
grep -q 'gg_rollback_db_choice "\$ROLLBACK_DIR"' "$here/upgrade.sh" || fail "--rollback must ask for the choice"
awk '/rrc" -eq 4/{f=1} f&&/open an issue/{bad=1} f&&/exit 4/{f=0} END{exit bad}' "$here/upgrade.sh" || fail "no issue request when the site is left stopped on purpose"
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
  snap="$(GG_DB_EXTERNAL=1 gg_db_stop_snapshot)"
  [[ "$snap" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}\|2$ ]] || fail "real snapshot: got '$snap'"
  state_with "2026-12-23 19:30:00" 2
  r="$(GG_DB_EXTERNAL=1 gg_db_migrations_since "$tmp/dir")"
  [[ "$r" == 0 ]] || fail "real count: expected 0 new migrations, got '$r'"
  psql "$url" -qc "INSERT INTO _prisma_migrations VALUES ('later', now())"
  r="$(GG_DB_EXTERNAL=1 gg_db_migrations_since "$tmp/dir")"
  [[ "$r" == 1 ]] || fail "real count: expected 1 new migration, got '$r'"
  echo "ok: real query against a real _prisma_migrations table"
fi
# The way forward is printed BEFORE the files are restored, so a restore that
# fails (a missing helper image, a damaged copy) cannot hide it.
awk '/^gg_recover\(\) \{/{p=1} p{print} p && /^}/{exit}' "$here/upgrade.sh" > "$tmp/recover.sh"
grep -q gg_external_db_gate "$tmp/recover.sh" || fail "could not read gg_recover out of upgrade.sh"
(
  set +e
  say() { printf '%s\n' "$*" >> "$tmp/rec_said"; }
  gg_emergency_space() { :; }
  gg_logged() { shift; "$@"; }
  gg_external_db_gate() { say "GATE-PRINTED"; return 4; }
  gg_restore_volumes() { say "RESTORE-RAN"; return 1; }
  COMPOSE=(true); HELPER_IMAGE=img
  mkdir -p "$tmp/rdir"; printf 'FROM_REF=v1\nFROM_COMMIT=abc\n' > "$tmp/rdir/STATE"
  : > "$tmp/rec_said"
  # shellcheck disable=SC1091
  . "$tmp/recover.sh"
  gg_recover "$tmp/rdir" 1 >/dev/null; rc=$?
  [[ "$rc" == 1 ]] || { echo "FAIL: a failed restore must return 1, got $rc" >&2; exit 1; }
  grep -q GATE-PRINTED "$tmp/rec_said" || { echo "FAIL: the database instructions were not printed" >&2; exit 1; }
  [[ "$(grep -n -m1 GATE-PRINTED "$tmp/rec_said" | cut -d: -f1)" -lt "$(grep -n -m1 RESTORE-RAN "$tmp/rec_said" | cut -d: -f1)" ]] || { echo "FAIL: the database instructions must come before the restore" >&2; cat "$tmp/rec_said" >&2; exit 1; }
) || exit 1
echo "ok: database instructions are printed before the volume restore"
echo "upgrade-external: ok"
