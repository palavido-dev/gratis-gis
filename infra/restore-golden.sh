#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Restore the GratisGIS prod stack to the captured golden state.
# Used by the daily public-testing-mode reset cron (#138). Run
# manually for testing; otherwise the systemd timer
# `gg-reset-demo.timer` invokes it at 04:00 UTC daily.
#
# What gets restored:
#   - `gratisgis` Postgres database  (drop + restore from
#     /var/lib/gratis-gis-golden/postgres-app.dump).
#   - `keycloak` Postgres database  (same, from
#     /var/lib/gratis-gis-golden/postgres-keycloak.dump).
#   - Feedback (#146) is carried ACROSS the restore rather than
#     wiped with everything else: it is written by visitors we cannot
#     contact again and is the reason the public demo exists.
#   - `miniodata` Docker volume contents  (wipe + untar from
#     /var/lib/gratis-gis-golden/minio.tar; uncompressed on purpose,
#     see snapshot-golden.sh for why).
#
# What does NOT get restored:
#   - TLS / ACME state (caddy-data, caddy-config). Reset never
#     touches certs; reissuing them takes minutes and rate-limits
#     hit fast.
#   - The /var/lib/gratis-gis-golden/ snapshot itself. It is read-
#     only as far as this script is concerned.
#
# Safety gate: this script REFUSES to run unless
# `PORTAL_PUBLIC_TESTING` is truthy. Without that gate, a stray cron
# trigger on a normal-use deploy would silently destroy real data.
#
# Downtime: about 20 minutes on the demo (the observation GIN index
# rebuild alone is 15 to 20). The script stops app services,
# wipes the live DBs and the live MinIO volume, restores from the
# snapshot, and restarts services. Caddy stays up the entire time,
# so users see a brief 502 (which Caddy returns as its own polite
# error page) rather than a connection error.
set -euo pipefail

GOLDEN_DIR="/var/lib/gratis-gis-golden"
COMPOSE_PROJECT="gratis-gis-prod"
COMPOSE_FILE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/docker-compose.prod.yml"
ENV_FILE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/.env.prod"
LOG_FILE="/var/log/gg-reset-demo.log"
# shellcheck source=infra/lib-db-mode.sh
. "$(dirname "$COMPOSE_FILE")/lib-db-mode.sh"
gg_db_refuse_external "$ENV_FILE" "restore-golden.sh" \
  "It replaces the demo databases inside the bundled container. A database outside the stack is restored from the server's own backups."

# Mirror stdout + stderr into a rolling log; systemd-journal also
# captures the unit's output, but the file is the durable record
# the operator can `tail -F` when triaging a failed reset.
exec > >(tee -a "$LOG_FILE") 2>&1
echo ""
echo "=== Reset run at $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="

if [[ $EUID -ne 0 ]]; then
  echo "FATAL: restore-golden.sh must run as root (docker + volume access)." >&2
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "FATAL: $ENV_FILE missing." >&2
  exit 1
fi

# Mutex with snapshot-golden.sh AND deploy.sh. When the 04:00 UTC
# systemd timer fires while an operator is part-way through a manual
# snapshot, the restore reads the half-written postgres-app.dump,
# errors after the DROP DATABASE, and leaves the live stack with an
# empty `gratisgis` schema; when it fires mid-deploy, the two fight
# over stopping and starting the same containers. Better to skip
# this run (the next tick is 24h out; nobody dies) than to race.
# Same lock file deploy.sh holds for its whole run and the
# gg-reset-demo systemd unit checks via ExecCondition; override
# GRATISGIS_LOCK_FILE in every script together or not at all.
LOCK_FILE="${GRATISGIS_LOCK_FILE:-/var/lock/gratisgis-deploy.lock}"
mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "WARN: another golden-state operation is in progress (lock=$LOCK_FILE)." >&2
  echo "      Skipping this reset run. Will retry on the next tick." >&2
  exit 0
fi
# Lock auto-releases on fd 9 close (process exit).

# Parsed, not sourced: bash expands values on the way in, which is
# how a bcrypt STATS_HASH once became a PID and took Caddy down.
# shellcheck source=infra/lib-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib-env.sh"
gg_load_env_file "$ENV_FILE"
gg_normalize_keycloak_features

# Safety gate. The check is intentionally permissive (any truthy
# string) so an operator can pass it ad hoc on the command line
# during testing. The systemd unit sets it explicitly via
# Environment= so the timer doesn't need the env file to carry it.
TESTING_FLAG="${PORTAL_PUBLIC_TESTING:-}"
case "${TESTING_FLAG,,}" in
  1|true|yes|on)
    ;;
  *)
    echo "FATAL: PORTAL_PUBLIC_TESTING is not set in the env." >&2
    echo "       Refusing to wipe the live stack on a non-testing deploy." >&2
    exit 1
    ;;
esac

# Confirm snapshot artifacts exist before doing anything destructive.
# Bailing here is the operator-friendly mode: the live stack stays
# up, and the operator gets a clear error pointing at the missing
# file. If we deleted the live DB first and THEN noticed the snapshot
# was incomplete, we'd be in a much worse spot.
for f in postgres-app.dump postgres-keycloak.dump minio.tar; do
  if [[ ! -s "$GOLDEN_DIR/$f" ]]; then
    echo "FATAL: snapshot artifact missing or empty: $GOLDEN_DIR/$f" >&2
    echo "       Run infra/snapshot-golden.sh first to seed the golden state." >&2
    exit 1
  fi
done

POSTGRES_USER="${POSTGRES_USER:-gratisgis}"
POSTGRES_DB_APP="${POSTGRES_DB:-gratisgis}"
KEYCLOAK_DB_NAME="${KEYCLOAK_DB_NAME:-keycloak}"
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
INFRA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

dc() {
  # --profile '*' is load-bearing, not tidiness.
  #
  # Services behind a `profiles:` key are invisible to compose unless
  # their profile is active. `script-runner` (#221) is in the "scripts"
  # profile, so `docker compose stop <list>` and even
  # `docker compose config --services` silently pretended it did not
  # exist, while the container itself was up and polling the database
  # every three seconds. The 2026-08-08 reset died on
  # "database is being accessed by other users" because of it.
  #
  # There is no `dc up` in this script, so enabling every profile only
  # widens what stop/start/ps can SEE, which is exactly what we want:
  # a reset must account for everything running, not everything the
  # default profile admits to.
  docker compose -p "$COMPOSE_PROJECT" -f "$COMPOSE_FILE" \
    --env-file "$ENV_FILE" --profile '*' "$@"
}

# Postgres + DB role for the keycloak DB owner. Init-prod-db.sh
# (run on first postgres-container boot) creates a separate
# `keycloak` role; that role survives the DB drop because it's a
# server-level role, not a per-DB object. Same for the `gratisgis`
# role.
KEYCLOAK_DB_USER="${KEYCLOAK_DB_USER:-keycloak}"

# Deep-verify every artifact BEFORE the first destructive statement.
# The -s existence loop above catches a missing file; these catch a
# truncated or corrupt one. pg_restore --list parses the custom-
# format archive's table of contents end to end, and tar -tf walks
# the whole tar. snapshot-golden.sh verifies the same way before it
# publishes an artifact, so a failure here means on-disk corruption
# after the fact, and wiping the live stack on top of that would be
# unrecoverable. The stack is still fully up while this runs.
echo "=== Verifying snapshot artifacts before touching the live stack ==="
PG_CONTAINER="$(dc ps -q postgres | head -n 1)"
if [[ -z "$PG_CONTAINER" ]]; then
  echo "FATAL: postgres container not running; cannot verify or restore." >&2
  exit 1
fi
# Plain docker exec with stdin from the file on purpose; compose's
# exec wrapper hangs on stdio (see the pg_restore notes below).
docker exec -i "$PG_CONTAINER" pg_restore --list \
    < "$GOLDEN_DIR/postgres-app.dump" > /dev/null \
  || { echo "FATAL: postgres-app.dump failed pg_restore --list verification; refusing to restore." >&2; exit 1; }
docker exec -i "$PG_CONTAINER" pg_restore --list \
    < "$GOLDEN_DIR/postgres-keycloak.dump" > /dev/null \
  || { echo "FATAL: postgres-keycloak.dump failed pg_restore --list verification; refusing to restore." >&2; exit 1; }
tar -tf "$GOLDEN_DIR/minio.tar" > /dev/null \
  || { echo "FATAL: minio.tar failed tar -tf verification; refusing to restore." >&2; exit 1; }
echo "All artifacts verified."

drop_and_restore() {
  local db="$1"
  local owner="$2"
  local dump="$3"

  echo "--- Restoring database: $db (owner=$owner) ---"

  # Disconnect any active sessions so DROP DATABASE doesn't block, and
  # keep them from coming straight back.
  #
  # This used to say CONNECTION LIMIT 0, which reads like a door being
  # locked and is not one: Postgres does not enforce a connection limit
  # for superusers, and every portal service connects as `gratisgis`,
  # which is a superuser. The limit was set, the terminate ran, and the
  # client reconnected through it milliseconds later. Verified on the
  # live box, not inferred from the manual.
  #
  # ALLOW_CONNECTIONS false is the real lock. It applies to superusers
  # too, which is why you cannot connect to template0. The trap set up
  # further down turns it back on if we die before CREATE DATABASE,
  # because a database nobody can connect to is a worse outage than the
  # one we were trying to avoid.
  dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
    psql -U gratisgis -d postgres -c "ALTER DATABASE \"$db\" WITH ALLOW_CONNECTIONS false;" \
    || true
  dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
    psql -U gratisgis -d postgres -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db' AND pid <> pg_backend_pid();" \
    || true

  # Assert the thing we actually need, rather than trusting the two
  # statements above to have achieved it. This is the check that would
  # have turned a forty-minute outage into a clean "reset skipped":
  # DROP DATABASE fails on a single leftover session, and the useful
  # question when it does is *which* session, which the Postgres error
  # does not tell you.
  local leftovers
  leftovers="$(dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
    psql -U gratisgis -d postgres -tAc \
    "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db' AND pid <> pg_backend_pid();" \
    | tr -d '[:space:]')"
  if [[ "$leftovers" != "0" ]]; then
    echo "FATAL: $leftovers session(s) still connected to \"$db\" after terminate." >&2
    echo "       Something outside the stopped service list is holding it open:" >&2
    dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
      psql -U gratisgis -d postgres -c \
      "SELECT pid, usename, application_name, client_addr, state
         FROM pg_stat_activity
        WHERE datname = '$db' AND pid <> pg_backend_pid();" >&2 || true
    exit 1
  fi

  dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
    psql -U gratisgis -d postgres -c "DROP DATABASE IF EXISTS \"$db\";"
  dc exec -T -e PGPASSWORD="$POSTGRES_PASSWORD" postgres \
    psql -U gratisgis -d postgres -c "CREATE DATABASE \"$db\" OWNER \"$owner\";"

  # Restore the dump.  Two non-obvious choices:
  #
  #   1. Copy the dump into the postgres container first, then run
  #      pg_restore against the local file inside the container.
  #      The naive `cat "$dump" | dc exec -T postgres pg_restore`
  #      pipeline hangs after pg_restore exits because compose
  #      wraps stdio in a way that waits indefinitely for both
  #      sides to close cleanly.  `docker cp` + in-container path
  #      sidesteps that entirely and is faster on a fat dump
  #      (no pipe, no docker-stdio overhead).
  #
  #   2. `docker exec` straight against the container name, not
  #      `docker compose exec`.  Same hang reason as (1); compose's
  #      exec wrapper is the slow path.
  #
  # --no-owner + --role lets the restore re-grant objects to the
  # correct owner regardless of who they were owned by at dump
  # time.  --jobs=4 parallelizes index + constraint rebuild after
  # the data load; harmless on a single-CPU box (jobs serialize).
  local pg_container
  pg_container="$(dc ps -q postgres)"
  local in_container="/tmp/restore-$db.dump"
  docker cp "$dump" "${pg_container}:${in_container}"
  # `< /dev/null` on the docker exec call is load-bearing.  Without
  # it the wrapper hangs after pg_restore exits, blocking the rest
  # of the script for several minutes per DB.  Observed:
  # pg_restore completes inside the container, the inner workers
  # all exit, but docker exec stays alive waiting on a stdin pipe
  # that the script never wrote to.  Explicitly null'ing stdin
  # gives the wrapper a clean EOF to return on.
  #
  # A golden dump taken from a database that once had the PostGIS
  # tiger geocoder carries the postgis_tiger_geocoder extension and the
  # tiger schema. The 2.0 postgres image does not ship that extension,
  # so those items fail (six errors) and the run exits non-zero. Nothing
  # in the app uses them, so leave them out with a filtered table of
  # contents. The filter runs inside the container, so it needs no tool
  # on the host.
  #
  # Two passes, both parallel: pre-data plus data, then post-data.
  # Triggers are post-data, so none exists while rows load. A parallel
  # restore can otherwise schedule the trigger on the observation parent
  # before the partitions have loaded, and then the trigger numbers
  # ObjectIDs that the dump already carries. No --clean: the database
  # was just created, and --clean cannot be split by section (the
  # foreign keys are post-data, so the pre-data table drops fail).
  docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" "$pg_container" sh -c '
    set -e
    dump="$1"; db="$2"; owner="$3"; toc="$1.toc"
    trap "rm -f \"$toc\"" EXIT
    pg_restore --list "$dump" \
      | grep -v -E "(postgis_tiger_geocoder| tiger | tiger_data )" > "$toc"
    pg_restore -U gratisgis -d "$db" --no-owner --role="$owner" \
      --jobs=4 --use-list="$toc" \
      --section=pre-data --section=data "$dump"
    pg_restore -U gratisgis -d "$db" --no-owner --role="$owner" \
      --jobs=4 --use-list="$toc" --section=post-data "$dump"
  ' sh "$in_container" "$db" "$owner" < /dev/null
  docker exec "$pg_container" rm -f "$in_container" < /dev/null || true
}

# Everything that is not infrastructure has to be down while the
# databases are dropped and the MinIO volume is swapped.
#
# Derived from compose rather than hand-listed, and that is the whole
# point. The hand-listed version is what failed on 2026-08-08: the
# script-runner added for scheduled scripts (#221) polls the database
# every three seconds, nobody thought to add it to the list, and it
# reconnected in the gap between pg_terminate_backend and the restore.
# The run aborted on "database is being accessed by other users" with
# every app service already stopped, and the public site stayed down
# until a human noticed.
#
# A list you have to remember to update is a list that will be wrong
# again. Inverting it means a new service is stopped by default and
# has to be named in KEEP_UP to opt out, which is the safe direction
# to be wrong in.
#
# Two kinds of service are exempt, for two different reasons:
#
#   postgres, minio  the storage we are restoring INTO. (minio is
#                    stopped separately further down, around its own
#                    volume swap.)
#   caddy            stays up throughout, so visitors get its polite
#                    error page instead of a dead socket.
#   portal-migrate   a one-shot, not a service. It gets run explicitly
#                    after the restore (see the migrate step below),
#                    which is a different thing from being swept up in
#                    a blanket stop and start.
LEAVE_ALONE=(postgres minio caddy portal-migrate)

# `ps --services` (RUNNING only), NOT `ps -a` and NOT `config`.
#
# The reset stops the app services to free the databases, restores, then
# starts them again. The set it starts must be exactly the set that was
# running when it began: anything an operator deliberately stopped should
# STAY stopped.
#
# `ps -a` (the previous version) included exited containers, so a service
# turned off with `docker compose stop` -- the natural way to disable
# scripts without editing the profile -- was resurrected at 04:00 UTC.
# For the executor, which runs untrusted code, that is the wrong
# direction to be wrong in: a demo where scripts had been switched off
# would have them back on after the nightly reset. Capturing the running
# set at the top and restarting exactly that set fixes it, and stopping
# only-running services is all the reset needs anyway.
mapfile -t RUNNING_SERVICES < <(dc ps --services | sort -u)
if [[ ${#RUNNING_SERVICES[@]} -eq 0 ]]; then
  echo "FATAL: no RUNNING services for project '$COMPOSE_PROJECT'." >&2
  echo "       The stack is already down; refusing to guess what to start." >&2
  exit 1
fi
APP_SERVICES=()
for svc in "${RUNNING_SERVICES[@]}"; do
  exempt=
  for k in "${LEAVE_ALONE[@]}"; do
    [[ "$svc" == "$k" ]] && exempt=1 && break
  done
  [[ -n "$exempt" ]] || APP_SERVICES+=("$svc")
done
# An empty list would make `dc stop` (and the EXIT trap's `dc start`)
# act on every service, including postgres, caddy and anything an
# operator stopped on purpose.
if [[ ${#APP_SERVICES[@]} -eq 0 ]]; then
  echo "No app services are running; nothing to reset. Start the stack first." >&2
  exit 1
fi

# Start only the named services that actually exist here, so the
# ordered startup below is subject to the same rule as the sweep.
start_if_present() {
  local wanted=() svc have
  for svc in "$@"; do
    for have in "${APP_SERVICES[@]}"; do
      if [[ "$svc" == "$have" ]]; then
        wanted+=("$svc")
        break
      fi
    done
  done
  if [[ ${#wanted[@]} -gt 0 ]]; then
    dc start "${wanted[@]}"
  fi
}

# Bring the stack back up however this script exits.
#
# Everything between here and "Restarting app services" is destructive
# and can fail: a corrupt artifact, a stray connection, a full disk.
# Before this trap existed, any one of those left the site down until
# somebody looked. Forty minutes, in the case that prompted it. A
# failed reset should mean the demo missed a reset, not that the demo
# is gone.
APP_SERVICES_STOPPED=0
bring_app_back_up() {
  local rc=$?
  trap - EXIT
  if [[ $rc -ne 0 && $APP_SERVICES_STOPPED -eq 1 ]]; then
    echo ""
    echo "=== Reset FAILED (exit $rc). Restoring service before giving up. ==="
    # Best effort throughout: the reset has already failed, and a
    # second failure here must not stop us trying the rest.
    #
    # Connections first. If we died between ALLOW_CONNECTIONS false and
    # CREATE DATABASE, the app would come back up and find a database
    # it is not allowed to open, which looks like total data loss to
    # anyone reading the logs at 4am.
    for db in "$POSTGRES_DB_APP" "$KEYCLOAK_DB_NAME"; do
      dc exec -T -e PGPASSWORD="${POSTGRES_PASSWORD:-}" postgres \
        psql -U gratisgis -d postgres -c \
        "ALTER DATABASE \"$db\" WITH ALLOW_CONNECTIONS true;" >/dev/null 2>&1 || true
    done
    dc start minio || true
    dc start "${APP_SERVICES[@]}" || true
    echo "=== App services restarted. The reset itself did NOT complete. ==="
  fi
  exit "$rc"
}
trap bring_app_back_up EXIT

# The helper image for the volume steps is pulled now, while nothing
# is stopped. The nightly image prune removes it (no container uses
# it), and a failed pull after the databases were replaced left the
# demo half restored.
docker image inspect alpine:3.20 >/dev/null 2>&1 || docker pull -q alpine:3.20 >/dev/null \
  || { echo "FATAL: could not pull alpine:3.20; nothing was stopped." >&2; exit 1; }

echo "=== Stopping app services ==="
echo "    ${APP_SERVICES[*]}"
dc stop "${APP_SERVICES[@]}"
APP_SERVICES_STOPPED=1

# Feedback (#146) is the one table on the demo that must SURVIVE a
# reset. Everything else here is disposable by design: items, users,
# and edits made by visitors are exactly what the nightly wipe exists
# to clear. Feedback is the opposite. It is the reason the public demo
# exists, it is written by people we cannot contact again, and losing
# a night of it because a timer fired at 04:00 UTC would quietly
# destroy the only copy of the thing we most wanted.
#
# So: dump the table to a file before the destructive restore, and
# re-insert it after. Done with COPY rather than a table-level
# pg_restore because the golden dump also contains a `feedback` table
# (empty, or holding whatever existed at bake time) and the restore
# would otherwise clobber it.
#
# Every step is non-fatal. A reset that cannot preserve feedback is
# still better than a demo that does not reset, and the failure is
# loud in the unit log either way.
# Plain `docker exec -i` rather than `dc exec`, matching the
# pg_restore calls above: compose's exec wrapper hangs when stdio is
# redirected, which is exactly what \copy needs.
FEEDBACK_CARRY="/tmp/gg-feedback-carry-$$.tsv"
echo "=== Preserving feedback across the reset ==="
if docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" "$PG_CONTAINER" \
     psql -U gratisgis -d "$POSTGRES_DB_APP" -Atc \
     "SELECT to_regclass('public.feedback') IS NOT NULL" 2>/dev/null \
     | grep -qx t; then
  if docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" "$PG_CONTAINER" \
       psql -U gratisgis -d "$POSTGRES_DB_APP" -v ON_ERROR_STOP=1 \
       -c "\\copy feedback TO STDOUT" > "$FEEDBACK_CARRY" 2>/dev/null; then
    echo "Carried $(wc -l < "$FEEDBACK_CARRY") feedback row(s) across the reset."
  else
    echo "WARN: could not read the feedback table; this reset will lose it." >&2
    rm -f "$FEEDBACK_CARRY"
    FEEDBACK_CARRY=""
  fi
else
  echo "No feedback table yet (portal predates #146 persistence); nothing to carry."
  FEEDBACK_CARRY=""
fi

echo "=== Restoring Postgres databases ==="
drop_and_restore "$POSTGRES_DB_APP" "$POSTGRES_USER" "$GOLDEN_DIR/postgres-app.dump"
drop_and_restore "$KEYCLOAK_DB_NAME" "$KEYCLOAK_DB_USER" "$GOLDEN_DIR/postgres-keycloak.dump"

# NB: the carried rows are re-inserted much further down, after the
# migrate step. They cannot go here. Whenever the golden snapshot was
# baked before #146 persistence, the restored database has no
# `feedback` table at this point and the insert fails with
# `relation "feedback" does not exist`.

echo "=== Restoring MinIO volume ==="
# Stop minio so nothing writes the volume while we swap its contents.
dc stop minio
# Feedback screenshots ride along with the rows carried above. Without
# this, a preserved submission would point at an object the wipe just
# deleted, and the triage view would offer a "View screenshot" link
# that 404s. Copied out to a host directory, then back in after the
# untar, because the whole volume is emptied in between.
#
# The bucket layout is <bucket>/feedback-screenshot/<uuid>, and the
# bucket name is configurable, so the copy globs one level down rather
# than assuming a name.
FEEDBACK_SHOTS="$(mktemp -d /tmp/gg-feedback-shots-XXXXXX)"
docker run --rm \
  -v "${COMPOSE_PROJECT}_miniodata":/data:ro \
  -v "$FEEDBACK_SHOTS":/out \
  alpine:3.20 \
  sh -c 'for d in /data/*/feedback-screenshot; do [ -d "$d" ] || continue; b=$(basename "$(dirname "$d")"); mkdir -p "/out/$b" && cp -a "$d" "/out/$b/"; done' \
  || echo "WARN: could not copy feedback screenshots out; carried rows may lose their images." >&2
docker run --rm \
  -v "${COMPOSE_PROJECT}_miniodata":/data \
  -v "$GOLDEN_DIR":/in:ro \
  alpine:3.20 \
  sh -c 'rm -rf /data/..?* /data/.[!.]* /data/* && tar xf /in/minio.tar -C /data'
docker run --rm \
  -v "${COMPOSE_PROJECT}_miniodata":/data \
  -v "$FEEDBACK_SHOTS":/in:ro \
  alpine:3.20 \
  sh -c 'for b in /in/*; do [ -d "$b" ] || continue; mkdir -p "/data/$(basename "$b")" && cp -a "$b"/. "/data/$(basename "$b")/"; done' \
  || echo "WARN: could not copy feedback screenshots back in." >&2
rm -rf "$FEEDBACK_SHOTS"
dc start minio

echo "=== Applying migrations to the restored database ==="
# The golden dump is a point-in-time snapshot, so its schema is
# whatever the box was running when the snapshot was baked. Every
# migration merged since has to be applied on top of it.
#
# This step is belt and braces, not a bug fix, and the distinction is
# worth writing down because the first version of this comment got it
# wrong. The claim was that nothing migrated the restored database.
# Measured on the box: it does. `docker compose start portal-api`
# resolves depends_on, including
# `portal-migrate: service_completed_successfully`, so the one-shot
# runs and `prisma migrate deploy` applies whatever the snapshot
# lacked. The old comment nearby was still wrong about the mechanism
# (it credited portal-api, which runs with SKIP_MIGRATE=true and says
# so in its own boot log), but the outcome was fine.
#
# Doing it explicitly anyway, for two reasons. It puts the migration
# before the app services rather than tangled up in their startup, so
# the feedback re-insert further down has an ordering it can rely on.
# And when migrations fail, this prints the migrate logs and stops,
# instead of surfacing as a confusing `dc start` failure with the
# reason buried in a container nobody thought to look at.
#
# --force-recreate because a no-op `up` on an already-exited one-shot
# would leave the old container in place and `docker wait` would hand
# back a stale exit code from last night's run.
#
# `up`, not `start`, on purpose: this one-shot is in LEAVE_ALONE and so
# is not in APP_SERVICES, and `up` creates the container if a fresh host
# has never run it.
dc up -d --no-deps --force-recreate portal-migrate
MIGRATE_RC="$(docker wait "${COMPOSE_PROJECT}-portal-migrate")"
if [[ "$MIGRATE_RC" != "0" ]]; then
  echo "FATAL: migrations failed on the restored database (exit $MIGRATE_RC)." >&2
  docker logs --tail 40 "${COMPOSE_PROJECT}-portal-migrate" >&2 || true
  exit 1
fi
echo "Migrations applied to the restored database."

echo "=== Restarting app services ==="
# Give minio + postgres a couple of seconds to settle before app
# services start hitting them.
sleep 3
start_if_present keycloak
sleep 5  # Keycloak boot is slower than postgres / minio.
start_if_present portal-web portal-worker pointcloud-worker portal-api

# Then anything else that was stopped. Started last on purpose: these
# are consumers (the script claimer, the print renderers) that talk to
# the portal, and nothing above depends on them. Computed as a set
# difference so a service added to compose later comes back up without
# anyone editing this line.
STARTED=(keycloak portal-web portal-worker pointcloud-worker portal-api)
REMAINING=()
for svc in "${APP_SERVICES[@]}"; do
  done_already=
  for s in "${STARTED[@]}"; do
    [[ "$svc" == "$s" ]] && done_already=1 && break
  done
  [[ -n "$done_already" ]] || REMAINING+=("$svc")
done
if [[ ${#REMAINING[@]} -gt 0 ]]; then
  echo "=== Starting remaining services: ${REMAINING[*]} ==="
  dc start "${REMAINING[@]}"
fi

# -----------------------------------------------------------
# Post-restore Keycloak reconciliation.
#
# The restored Keycloak DB is a point-in-time snapshot. Anything
# added to the realm AFTER the snapshot was taken (a new OIDC
# client, a role grant on the tester users) gets wiped on restore.
# Re-running the same idempotent kcadm reconciliation deploy.sh
# uses keeps the realm in the desired shape every night.
#
# Today this guarantees:
#   1. The qgis-plugin and field-app OIDC clients exist (and arcgis-pro-addin when ENABLE_ARCGIS_PRO_ADDIN=1) (PKCE,
#      redirect URIs, org / org_role protocol mappers), and
#      field-app's redirect list is the native scheme only.
#   2. Every restored realm user holds offline_access, so the
#      native clients' PKCE flow doesn't 400 with "Offline tokens
#      not allowed for the user or client" on first sign-in.
#   3. (Retired.) The offline session idle timeout is no longer pinned
#      here; it is set in Admin > Security.
#   4. The portal-api-admin service account keeps its portal-admin
#      identity (org / org_role mappers + attributes), which the
#      pre-snapshot cleanup in snapshot-golden.sh depends on.
#
# MIRROR of the block in infra/deploy.sh; change both.
#
# Fail open: a kcadm hiccup logs WARN but doesn't abort restore.
# -----------------------------------------------------------

KEYCLOAK_CONTAINER="${KEYCLOAK_CONTAINER:-gratis-gis-prod-keycloak}"

echo "=== Reconciling Keycloak realm (native clients + offline_access) ==="

# Wait up to 60s for Keycloak's admin endpoint to be responsive
# after the restart above.
# kcadm reads the password from KC_CLI_PASSWORD. `-e KC_CLI_PASSWORD`
# with no value copies it from this shell, so the master-realm password
# never appears on a command line that `ps` shows.
kc_wait() {
  local i
  export KC_CLI_PASSWORD="$KEYCLOAK_ADMIN_PASSWORD"
  for i in $(seq 1 30); do
    if docker exec -e KC_CLI_PASSWORD "$KEYCLOAK_CONTAINER" \
        /opt/keycloak/bin/kcadm.sh config credentials \
          --server http://localhost:8080 \
          --realm master \
          --user "$KEYCLOAK_ADMIN" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

if ! kc_wait; then
  echo "WARN: Keycloak admin endpoint never came up post-restore; skipping reconciliation." >&2
else
  KC() { docker exec "$KEYCLOAK_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@"; }

  # Internal id of a client by clientId, or empty when absent.
  kc_client_id() {
    KC get clients -r gratis-gis -q "clientId=$1" --fields id 2>/dev/null \
      | python3 -c 'import sys,json; arr=json.load(sys.stdin); print(arr[0]["id"] if arr else "")' \
        2>/dev/null || true
  }

  # Create a client from its block in the realm template when it is
  # missing. Prefer the rendered template the deploy path
  # materialized; a restore on a host that never ran deploy.sh falls
  # back to the in-repo JSON. Never updates an existing client.
  kc_ensure_client() {
    local cid="$1"
    if [[ -n "$(kc_client_id "$cid")" ]]; then
      echo "$cid client already present; skipping create."
      return 0
    fi
    echo "Creating $cid client from realm template..."
    local src_realm="/opt/gratis-gis/infra/keycloak/import/realm-gratis-gis.json"
    if [[ ! -f "$src_realm" ]]; then
      src_realm="/opt/gratis-gis/infra/keycloak/realm-gratis-gis.json"
    fi
    python3 -c "
import json, sys
import os
opt = '/opt/gratis-gis/infra/keycloak/optional/$cid.json'
if os.path.exists(opt):
    client = json.load(open(opt))
else:
    realm = json.load(open('$src_realm'))
    client = next(
        (c for c in realm.get('clients', []) if c.get('clientId') == '$cid'),
        None,
    )
if client is None:
    sys.exit('realm template is missing the $cid client')
json.dump(client, sys.stdout)
" > "/tmp/gg-$cid.json"
    docker cp "/tmp/gg-$cid.json" "$KEYCLOAK_CONTAINER:/tmp/gg-$cid.json"
    if KC create clients -r gratis-gis -f "/tmp/gg-$cid.json"; then
      echo "  $cid client created."
    else
      echo "WARN: $cid client create failed; check kcadm output above." >&2
    fi
    rm -f "/tmp/gg-$cid.json"
  }

  # --- native OIDC clients ---
  kc_ensure_client qgis-plugin
  kc_ensure_client field-app
  # ArcGIS Pro add-in browser sign-in (PKCE, loopback redirect). Opt in with
  # ENABLE_ARCGIS_PRO_ADDIN=1 in .env; off by default. Created only when
  # missing; an existing client is never touched or removed.
  case "${ENABLE_ARCGIS_PRO_ADDIN:-}" in
    1|true|TRUE|yes) kc_ensure_client arcgis-pro-addin ;;
  esac
  # Password check for ArcGIS Pro sign-in (generateToken).
  kc_ensure_client esri-desktop

  # --- field-app: native redirect only (see deploy.sh for why) ---
  GG_FIELD_CID="$(kc_client_id field-app)"
  if [[ -n "$GG_FIELD_CID" ]]; then
    printf '%s' '{"redirectUris":["gratisgis://auth-callback"],"webOrigins":[],"attributes":{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":"+"}}' \
      > /tmp/gg-field-app-update.json
    docker cp /tmp/gg-field-app-update.json \
      "$KEYCLOAK_CONTAINER:/tmp/gg-field-app-update.json"
    if KC update "clients/$GG_FIELD_CID" -r gratis-gis -f /tmp/gg-field-app-update.json; then
      echo "field-app redirect list reconciled."
    else
      echo "WARN: field-app client update failed; check kcadm output above." >&2
    fi
    rm -f /tmp/gg-field-app-update.json
  fi

  # --- qgis-plugin: loopback redirect needs a port separator ---
  # (see deploy.sh for why; portal-api cannot do it itself)
  GG_QGIS_CID="$(kc_client_id qgis-plugin)"
  if [[ -n "$GG_QGIS_CID" ]]; then
    if KC get "clients/$GG_QGIS_CID" -r gratis-gis --fields redirectUris 2>/dev/null \
        | python3 -c '
import json, sys
open_loopback = {"http://127.0.0.1*", "https://127.0.0.1*", "http://localhost*", "https://localhost*"}
cur = json.load(sys.stdin).get("redirectUris") or []
nxt = [u for u in cur if u not in open_loopback]
for u in ("gratisgis-qgis://auth-callback", "http://127.0.0.1:*"):
    if u not in nxt:
        nxt.append(u)
if nxt == cur:
    sys.exit(3)
json.dump({"redirectUris": nxt}, sys.stdout)
' > /tmp/gg-qgis-update.json; then
      docker cp /tmp/gg-qgis-update.json "$KEYCLOAK_CONTAINER:/tmp/gg-qgis-update.json"
      if KC update "clients/$GG_QGIS_CID" -r gratis-gis -f /tmp/gg-qgis-update.json; then
        echo "qgis-plugin redirect list reconciled."
      else
        echo "WARN: qgis-plugin client update failed; check kcadm output above." >&2
      fi
    else
      echo "qgis-plugin redirect list already tight (or could not be read)."
    fi
    rm -f /tmp/gg-qgis-update.json
  fi

  # --- realm: sign-in and admin events ---
  # Login, failed login, MFA and admin events are stored for
  # KEYCLOAK_EVENTS_RETENTION_DAYS (default 90) and logged to the
  # container output for a log shipper. Same values as the realm
  # template (infra/keycloak/events-config.json). Idempotent.
  GG_EVENTS_DAYS="${KEYCLOAK_EVENTS_RETENTION_DAYS:-90}"
  case "$GG_EVENTS_DAYS" in ''|*[!0-9]*|0) GG_EVENTS_DAYS=90 ;; esac
  [[ "$GG_EVENTS_DAYS" -gt 3650 ]] && GG_EVENTS_DAYS=3650
  # Keep any listener an operator added: jboss-logging is added to the
  # current list, never swapped in for it.
  GG_EVENTS_NOW="$(KC get events/config -r gratis-gis 2>/dev/null || true)"
  printf '%s' "$GG_EVENTS_NOW" | python3 -c "
import json, sys
c = json.load(open(sys.argv[1]))
c['eventsExpiration'] = int(sys.argv[2]) * 86400
try:
    now = json.loads(sys.stdin.read() or '{}')
except ValueError:
    now = {}
listeners = list(now.get('eventsListeners') or [])
if 'jboss-logging' not in listeners:
    listeners.append('jboss-logging')
c['eventsListeners'] = listeners
json.dump(c, sys.stdout)
" "$INFRA_DIR/keycloak/events-config.json" "$GG_EVENTS_DAYS" > /tmp/gg-events-config.json
  docker cp /tmp/gg-events-config.json "$KEYCLOAK_CONTAINER:/tmp/gg-events-config.json"
  if KC update events/config -r gratis-gis -f /tmp/gg-events-config.json; then
    echo "Keycloak login and admin events are on (kept $GG_EVENTS_DAYS days)."
  else
    echo "WARN: Keycloak events config update failed." >&2
  fi
  rm -f /tmp/gg-events-config.json

  # --- user profile: declare org and org_role ---
  # Keycloak 26 drops user attributes the user-profile schema does not
  # declare, and the realm import does not carry that schema. Without
  # this, an invited user loses org / org_role and every sign-in 401s
  # with "JWT is missing required org claim". The NAS bootstrap does
  # the same on every start. Idempotent.
  GG_PROFILE="$(KC get users/profile -r gratis-gis 2>/dev/null || true)"
  GG_PROFILE_RC=0
  GG_PATCHED="$(printf '%s' "$GG_PROFILE" \
    | python3 "$INFRA_DIR/keycloak/patch-user-profile-via-docker.py" --filter 2>/dev/null)" \
    || GG_PROFILE_RC=$?
  if [[ -z "$GG_PROFILE" ]]; then
    echo "WARN: could not read the user-profile schema." >&2
  elif [[ "$GG_PROFILE_RC" -eq 3 ]]; then
    echo "User-profile schema already declares org and org_role."
  elif [[ "$GG_PROFILE_RC" -eq 0 ]] \
      && printf '%s' "$GG_PATCHED" | docker exec -i "$KEYCLOAK_CONTAINER" \
        /opt/keycloak/bin/kcadm.sh update users/profile -r gratis-gis -f - >/dev/null; then
    echo "User-profile schema now declares org and org_role."
  else
    echo "WARN: could not update the user-profile schema." >&2
  fi
  # --- narrow account for registering web app addresses ---
  # Only when .env.prod carries KEYCLOAK_PROVISIONER_CLIENT_SECRET (and
  # Keycloak runs with admin-fine-grained-authz:v1 in KEYCLOAK_FEATURES).
  # Makes a second service account that can edit the web client and
  # nothing else; portal-api-admin is left as it is. Idempotent. A
  # failure stops the run: without this account no organization can be
  # given its address, and that is better found now than per org.
  if [[ -n "${KEYCLOAK_PROVISIONER_CLIENT_SECRET:-}" ]]; then
    if KC_ADMIN_PASS="$KEYCLOAK_ADMIN_PASSWORD" \
        PROVISIONER_SECRET="$KEYCLOAK_PROVISIONER_CLIENT_SECRET" \
        python3 "$INFRA_DIR/keycloak/provisioner-account.py"; then
      :
    else
      echo "FATAL: could not set up the narrow web client account." >&2
      echo "       Check that Keycloak runs with KEYCLOAK_FEATURES=admin-fine-grained-authz:v1." >&2
      exit 1
    fi
  fi
  # The import may already have dropped them from the first admin.
  GG_ADMIN_ROW="$(KC get users -r gratis-gis -q username=admin -q exact=true \
      --fields id,attributes 2>/dev/null \
    | python3 -c 'import sys,json
rows = json.load(sys.stdin)
if rows:
    attrs = rows[0].get("attributes") or {}
    print(rows[0]["id"], "has-org" if attrs.get("org") else "no-org")' 2>/dev/null || true)"
  if [[ "$GG_ADMIN_ROW" == *" no-org" ]]; then
    if KC update "users/${GG_ADMIN_ROW%% *}" -r gratis-gis \
        -s "attributes.org=[\"${DEFAULT_ORG_SLUG:-gratis-gis}\"]" \
        -s 'attributes.org_role=["admin"]' >/dev/null 2>&1; then
      echo "Restored org and org_role on the admin user."
    else
      echo "WARN: could not restore org and org_role on the admin user." >&2
    fi
  fi

  # --- offline_access on the realm's default role ---
  # The realm template names `viewer` as the default role, and viewer
  # does not carry offline_access, so a user created after the import
  # (an admin invite, or anyone on a fresh install) could not sign in
  # to the field app or QGIS: "Offline tokens not allowed for the user
  # or client". Adding offline_access to the default role covers every
  # user who holds it, including future ones. Idempotent.
  # kcadm's --fields drops nested objects unless their fields are
  # named, so plain `--fields defaultRole` returned {} and this step
  # warned on every reset. add-roles also fails when the role is
  # already a composite, so check before adding (same as deploy.sh).
  GG_DEFAULT_ROLE="$(KC get realms/gratis-gis --fields 'defaultRole(name)' 2>/dev/null \
    | python3 -c 'import sys,json; print((json.load(sys.stdin).get("defaultRole") or {}).get("name",""))' \
      2>/dev/null || true)"
  if [[ -z "$GG_DEFAULT_ROLE" ]]; then
    echo "WARN: could not read the realm's default role." >&2
  elif KC get-roles -r gratis-gis --rname "$GG_DEFAULT_ROLE" --fields name 2>/dev/null \
      | python3 -c 'import sys,json; sys.exit(0 if any(r.get("name")=="offline_access" for r in json.load(sys.stdin)) else 1)' \
        2>/dev/null; then
    echo "Default role $GG_DEFAULT_ROLE includes offline_access."
  elif KC add-roles -r gratis-gis --rname "$GG_DEFAULT_ROLE" --rolename offline_access >/dev/null; then
    echo "Added offline_access to the default role $GG_DEFAULT_ROLE."
  else
    echo "WARN: could not add offline_access to the default role $GG_DEFAULT_ROLE." >&2
  fi

  # --- offline_access for every restored realm user ---
  echo "Granting offline_access to every realm user..."
  GG_KC_OFFSET=0
  while :; do
    GG_KC_PAGE="$(KC get users -r gratis-gis --fields username \
        --offset "$GG_KC_OFFSET" --limit 100 2>/dev/null \
      | python3 -c "import sys,json; [print(u['username']) for u in json.load(sys.stdin)]" \
        2>/dev/null || true)"
    [[ -n "$GG_KC_PAGE" ]] || break
    while read -r username; do
      if [[ -z "$username" ]]; then continue; fi
      KC add-roles -r gratis-gis --uusername "$username" \
          --rolename offline_access >/dev/null 2>&1 \
        && echo "  + $username" \
        || echo "  = $username (already had role)"
    done <<< "$GG_KC_PAGE"
    GG_KC_OFFSET=$((GG_KC_OFFSET + 100))
  done

  # --- portal-api-admin: portal-admin identity for snapshot tooling ---
  # Mirrors the same block in deploy.sh (see the rationale there).
  # The golden snapshot normally already contains this state, but a
  # restore from a pre-fix snapshot, or a realm re-import, would
  # silently drop it and the next snapshot's cleanup pass would fail
  # closed. Idempotent; converges in one pass.
  echo "Ensuring portal-api-admin can act as a portal admin (snapshot tooling)..."
  KCI() { docker exec -i "$KEYCLOAK_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@"; }
  GG_ADMIN_CID="$(KC get clients -r gratis-gis -q clientId=portal-api-admin --fields id 2>/dev/null \
    | python3 -c 'import sys,json; arr=json.load(sys.stdin); print(arr[0]["id"] if arr else "")' 2>/dev/null || true)"
  if [[ -z "$GG_ADMIN_CID" ]]; then
    echo "WARN: portal-api-admin client not found in realm; skipping mapper reconcile." >&2
  else
    GG_EXISTING_MAPPERS="$(KC get "clients/$GG_ADMIN_CID/protocol-mappers/models" \
      -r gratis-gis --fields name 2>/dev/null || true)"
    for GG_CLAIM in org org_role; do
      if printf '%s' "$GG_EXISTING_MAPPERS" | grep -q "\"name\" *: *\"$GG_CLAIM\""; then
        echo "  mapper $GG_CLAIM already present."
      else
        if printf '{
  "name": "%s",
  "protocol": "openid-connect",
  "protocolMapper": "oidc-usermodel-attribute-mapper",
  "consentRequired": false,
  "config": {
    "userinfo.token.claim": "true",
    "user.attribute": "%s",
    "id.token.claim": "true",
    "access.token.claim": "true",
    "claim.name": "%s",
    "jsonType.label": "String"
  }
}' "$GG_CLAIM" "$GG_CLAIM" "$GG_CLAIM" \
            | KCI create "clients/$GG_ADMIN_CID/protocol-mappers/models" \
                -r gratis-gis -f - >/dev/null 2>&1; then
          echo "  + mapper $GG_CLAIM created."
        else
          echo "WARN: could not create $GG_CLAIM mapper on portal-api-admin." >&2
        fi
      fi
    done
    GG_SA_UID="$(KC get "clients/$GG_ADMIN_CID/service-account-user" -r gratis-gis 2>/dev/null \
      | python3 -c 'import sys,json; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
    if [[ -z "$GG_SA_UID" ]]; then
      echo "WARN: could not resolve portal-api-admin service-account user; skipping attribute reconcile." >&2
    else
      # One update call on purpose: Keycloak replaces the whole
      # attributes map when the field is present, so setting org and
      # org_role in separate calls would wipe whichever went first.
      if KC update "users/$GG_SA_UID" -r gratis-gis \
          -s 'firstName=Portal' -s 'lastName=Service Account' \
          -s "attributes.org=[\"${DEFAULT_ORG_SLUG:-gratis-gis}\"]" \
          -s 'attributes.org_role=["admin"]' >/dev/null 2>&1; then
        echo "  service-account user attributes reconciled."
      else
        echo "WARN: could not update portal-api-admin service-account attributes." >&2
      fi
      # Same sign-in roles as deploy.sh. A golden restore from a
      # snapshot taken before they existed would otherwise bring the
      # 403 back at 04:00 UTC.
      echo "Ensuring portal-api-admin can read sign-in settings..."
      for GG_ROLE in manage-realm view-identity-providers manage-identity-providers; do
        if KC add-roles -r gratis-gis \
            --uusername service-account-portal-api-admin \
            --cclientid realm-management \
            --rolename "$GG_ROLE" >/dev/null 2>&1; then
          echo "  + $GG_ROLE"
        else
          echo "  = $GG_ROLE (already granted or unavailable)"
        fi
      done
      # Keycloak 26.8.2 rejects Admin REST API tokens that lack the
      # kc-admin-api client scope, and it is not a default scope of our
      # own clients. Keycloak creates the scope in every realm itself;
      # assigning one that is already assigned changes nothing.
      GG_SCOPE_ID="$(KC get client-scopes -r gratis-gis --fields id,name 2>/dev/null \
        | python3 -c 'import sys,json; print(next((s["id"] for s in json.load(sys.stdin) if s.get("name")=="kc-admin-api"),""))' 2>/dev/null || true)"
      if [[ -n "$GG_SCOPE_ID" ]]; then
        # The API and worker are already running at this point and read
        # the admin token at start, so a scope added just now needs a
        # restart of both, or their startup tasks keep failing with 401.
        GG_SCOPE_WAS_SET=0
        if KC get "clients/$GG_ADMIN_CID/default-client-scopes" -r gratis-gis 2>/dev/null | grep -q '"kc-admin-api"'; then
          GG_SCOPE_WAS_SET=1
        fi
        KC update "clients/$GG_ADMIN_CID/default-client-scopes/$GG_SCOPE_ID" -r gratis-gis -n >/dev/null 2>&1 || true
        if KC get "clients/$GG_ADMIN_CID/default-client-scopes" -r gratis-gis 2>/dev/null | grep -q '"kc-admin-api"'; then
          echo "  + kc-admin-api scope"
          if [[ "$GG_SCOPE_WAS_SET" == "0" ]]; then
            echo "  Restarting portal-api and portal-worker so they pick up the new scope..."
            dc restart portal-api portal-worker >/dev/null 2>&1 \
              || echo "WARN: could not restart portal-api and portal-worker; restart them by hand." >&2
          fi
        else
          echo "ERROR: portal-api-admin does not have the kc-admin-api scope." >&2
          echo "       The Users page will fail with HTTP 401 until it is added." >&2
        fi
      fi
    fi
  fi
fi

# Hand the sample workspace to the tester accounts. This runs after
# the restore, not before the snapshot, and that asymmetry is
# deliberate: snapshot-golden.sh purges every item not owned by the
# bootstrap admin, so the golden dump is and must stay 100%
# admin-owned. Applying the split here means a tester still lands on
# owned and shared content, and the purge keeps working as the guard
# against visitor pollution.
#
# Non-fatal on purpose. A reset that restored cleanly but could not
# reassign ownership has left a working demo with buried content,
# which is worth a warning rather than a failed unit.
# Re-insert the feedback carried from before the restore. This has to
# happen after the migrate step above, not next to the dump: on any
# portal whose golden snapshot predates #146 persistence, the
# `feedback` table does not exist until migrations have run, and the
# insert fails with `relation "feedback" does not exist`.
if [[ -n "$FEEDBACK_CARRY" && -s "$FEEDBACK_CARRY" ]]; then
  echo "=== Restoring carried feedback ==="
  # Wait for migrations to land the table. portal-api was started
  # seconds ago and migrate runs before it serves traffic, so this is
  # normally a couple of iterations.
  GG_FB_PG="$(dc ps -q postgres 2>/dev/null | head -n 1)"
  FB_READY=""
  for _ in $(seq 1 30); do
    if [[ -n "$GG_FB_PG" ]] && docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" "$GG_FB_PG" \
         psql -U gratisgis -d "$POSTGRES_DB_APP" -Atc \
         "SELECT to_regclass('public.feedback') IS NOT NULL" 2>/dev/null \
         | grep -qx t; then
      FB_READY=1
      break
    fi
    sleep 2
  done

  if [[ -z "$FB_READY" ]]; then
    echo "WARN: feedback table never appeared; carried rows left at $FEEDBACK_CARRY on the host." >&2
  # The carried set is authoritative: it was read from the live table,
  # so it is a superset of golden's. It replaces golden's rows.
  #
  # user_id / handled_by_id reference the `user` table, which the
  # restore just replaced. A reporter whose account no longer exists
  # in golden would break the FK, so those columns are nulled for any
  # id that did not survive. The report is what matters; attribution
  # is a nicety, and the schema already models it as optional.
  #
  # Staging table, repaired before the insert, all in one transaction
  # (-1). Before, TRUNCATE committed on its own and the COPY then
  # failed on the FK (it is checked before the repair could run), so
  # one orphan row wiped every stored report.
  elif docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" "$GG_FB_PG" \
       psql -U gratisgis -d "$POSTGRES_DB_APP" -v ON_ERROR_STOP=1 -1 \
       -c "CREATE TEMP TABLE gg_feedback_carry (LIKE feedback INCLUDING DEFAULTS) ON COMMIT DROP" \
       -c "\\copy gg_feedback_carry FROM STDIN" \
       -c "UPDATE gg_feedback_carry SET user_id = NULL WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM \"user\")" \
       -c "UPDATE gg_feedback_carry SET handled_by_id = NULL WHERE handled_by_id IS NOT NULL AND handled_by_id NOT IN (SELECT id FROM \"user\")" \
       -c "TRUNCATE feedback" \
       -c "INSERT INTO feedback SELECT * FROM gg_feedback_carry" \
       < "$FEEDBACK_CARRY"; then
    echo "Feedback restored ($(wc -l < "$FEEDBACK_CARRY") row(s))."
    rm -f "$FEEDBACK_CARRY"
  else
    # Deliberately NOT deleted: at this moment it is the only copy.
    echo "WARN: could not restore carried feedback; the dump is at $FEEDBACK_CARRY on the host." >&2
  fi
fi

echo "=== Seeding demo tester workspace ==="
# Re-resolve the container id rather than reusing the one captured
# before the restore: the restore path stops and starts services, and
# a recreated postgres container would leave the old id stale.
GG_SEED_PG="$(dc ps -q postgres 2>/dev/null | head -n 1)"
if [[ -z "$GG_SEED_PG" ]]; then
  echo "WARN: postgres container not resolvable; skipping tester workspace seeding." >&2
elif [[ -x "$INFRA_DIR/seed-demo-workspace.sh" ]]; then
  PG_CONTAINER="$GG_SEED_PG" PG_USER="$POSTGRES_USER" PG_DB="$POSTGRES_DB_APP" \
    ADMIN_USERNAME="$ADMIN_USERNAME" \
    "$INFRA_DIR/seed-demo-workspace.sh" \
    || echo "WARN: tester workspace seeding failed; demo content stays admin-owned." >&2
else
  echo "WARN: $INFRA_DIR/seed-demo-workspace.sh not found or not executable; skipping." >&2
fi

echo "=== Reset complete at $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
echo ""
