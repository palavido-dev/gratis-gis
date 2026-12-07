#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Switch the row-level security lock (RB-06) off, or back on. For a
# hosted install that has to go back to the state before the lock.
#
#   OWNER_DATABASE_URL=postgresql://owner:pw@host:5432/gratisgis \
#     infra/postgres/rls-rollback.sh off            # list what it would do
#   ... rls-rollback.sh off --yes                   # do it
#   ... rls-rollback.sh off --yes --drop-policies   # and drop the policies
#   ... rls-rollback.sh on --yes                    # lock again (policies kept)
#
# Run it as the table owner (the MIGRATE_DATABASE_URL login), never as
# the app login. The change is one transaction: all tables or none. It
# is idempotent. Without --yes it changes nothing and lists the tables.
#
# After "off" the app login reads every org's rows, so do this only
# when it is the way back to a single-organization install, or while
# the stack is stopped. Then set GRATIS_TENANCY back and point
# DATABASE_URL at the owner login again (the multi-mode boot check
# still refuses the owner login, by design; this script adds no way
# around it).
#
# Plain "off" keeps the policies, so "on" restores the lock exactly.
# --drop-policies cannot be undone here; restore a backup for that. It
# also breaks any later migration that ALTERs or DROPs one of those
# policies (the guest slot work, RB-26, does), so use it only for a full
# removal, and not on an install that will keep upgrading.
#
# "off --yes" refuses while a restricted login (the app login) is
# connected: stop the stack first. "on" fails when there is no policy
# left to lock.
#
# Multi mode (GRATIS_TENANCY=multi) also refuses to start while the lock
# is off, so a stack left in multi mode after "off" does not boot.
set -euo pipefail

mode="${1:-}"
shift || true
yes=0
drop=0
for arg in "$@"; do
  case "$arg" in
    --yes) yes=1 ;;
    --drop-policies) drop=1 ;;
    *) echo "FATAL: unknown argument: $arg" >&2; exit 2 ;;
  esac
done
if [[ "$mode" != "off" && "$mode" != "on" ]]; then
  echo "usage: rls-rollback.sh off|on [--yes] [--drop-policies]" >&2
  exit 2
fi
if [[ "$mode" == "on" && "$drop" == 1 ]]; then
  echo "FATAL: --drop-policies only goes with off" >&2
  exit 2
fi

url="${OWNER_DATABASE_URL:-${MIGRATE_DATABASE_URL:-}}"
if [[ -z "$url" ]]; then
  echo "FATAL: set OWNER_DATABASE_URL (the table owner login)" >&2
  exit 2
fi
# libpq rejects Prisma's ?schema= parameter.
conn="$(printf '%s' "$url" | sed -E 's/([?&])schema=[^&]*&/\1/; s/[?&]schema=[^&]*$//')"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[rls-rollback] tables with row-level security on or policies present:"
psql "$conn" -At -v ON_ERROR_STOP=1 -c "
  SELECT '  ' || c.relname || CASE WHEN c.relrowsecurity THEN ' (on)' ELSE ' (off)' END
         || ' policies=' || (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
     AND (c.relrowsecurity OR c.relforcerowsecurity
          OR EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname))
   ORDER BY c.relname"

if [[ "$yes" != 1 ]]; then
  echo "[rls-rollback] dry run. Nothing changed. Add --yes to switch the lock $mode."
  exit 0
fi

if [[ "$mode" == "off" ]]; then
  # Stop the stack first. A connected app login would read every org's
  # rows the moment the lock goes off. The owner, superusers and logins
  # that bypass the lock anyway (the system login) do not count.
  live="$(psql "$conn" -At -v ON_ERROR_STOP=1 -c "
    SELECT a.usename || ' (' || count(*) || ' session(s))'
      FROM pg_stat_activity a JOIN pg_roles r ON r.rolname = a.usename
     WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
       AND a.usename <> current_user AND NOT r.rolsuper AND NOT r.rolbypassrls
     GROUP BY a.usename")"
  if [[ -n "$live" ]]; then
    echo "FATAL: these logins are connected, so the stack is still running. Stop it first:" >&2
    echo "$live" | sed 's/^/  /' >&2
    exit 1
  fi
fi

file="$here/rls-$mode.sql"
psql "$conn" -v ON_ERROR_STOP=1 -q --single-transaction -v drop_policies="$drop" -f "$file"
echo "[rls-rollback] done: lock $mode"
