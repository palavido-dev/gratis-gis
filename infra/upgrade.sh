#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# One-command upgrade for the GratisGIS server stack, with a safety copy
# and an automatic way back.
#
#   ./infra/upgrade.sh              upgrade to the newest release
#   ./infra/upgrade.sh 2.0.0        upgrade to a specific release
#   ./infra/upgrade.sh --check      look at this server, change nothing
#   ./infra/upgrade.sh --rollback   go back to the last safety copy
#
# An install that is older than this script can fetch it from the
# release it is moving to (use that release's tag in the address, never
# main, so the script is the one that was tested with that release):
#
#   curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/v2.0.0/infra/upgrade.sh | sudo bash -s -- 2.0.0
#
# What it does, in order:
#   1. Looks at the server: Docker, the current and the new version.
#   2. Checks there is enough free disk for a safety copy and a build.
#   3. Stops the site and copies the database and the stored files.
#   4. Installs the new version (this is what ./infra/deploy.sh does).
#   5. Checks that everything came up (doctor.sh, migrations, restarts).
#   6. Starts any optional services that were running before.
#   7. Says what happened and where the safety copy is.
# Once the site has been stopped, any failure, Ctrl-C or kill puts things
# back: before the install started it starts the old site again; after,
# it restores the safety copy and reinstalls the old version. If this
# script itself is killed hard, the next run says so and tells you the
# one command to finish the job (--rollback).
#
# Environment:
#   GRATIS_DIR=/opt/gratis-gis    where the install is (when run via curl)
#   GG_SNAPSHOT_DIR=/var/backups/gratisgis   where safety copies go
#   GG_MIN_BUILD_GB=20            free disk wanted for building images (when
#                                 pulling, the real size is read from the registry)
#   GG_RESERVE_MB=256             disk held back so the way back always runs
#   GG_COMPOSE_PROJECT=gratis-gis-prod
#
# Flags: --yes (do not ask), --check, --rollback [dir],
#        --snapshot-dir DIR, --help.
#
# Everything runs inside main() so a partly downloaded copy of this
# script cannot run half of it, and so the script can safely replace
# the files it was started from while it works.
# shellcheck disable=SC2329  # the exit handler and its helpers run from traps
set -euo pipefail

# Absolute path of this file, taken before anything changes directory.
# Empty when the script is piped in from curl.
SCRIPT_SRC="$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)"
[[ -f "$SCRIPT_SRC" ]] || SCRIPT_SRC=""

GG_STEPS=7
GG_PROJECT="${GG_COMPOSE_PROJECT:-gratis-gis-prod}"
GG_SNAPSHOT_ROOT="${GG_SNAPSHOT_DIR:-/var/backups/gratisgis}"
# Volumes that hold things that cannot be rebuilt. The tile cache,
# geocoder, travel-time data, upload staging and point-cloud scratch
# volumes are skipped on purpose: deleting them only costs a rebuild.
GG_KEEP_VOLUMES=(pgdata miniodata portal-api-backups caddy-data)

# The tag that keeps the helper image alive. With a database outside the
# stack the helper is an image of the portal, and an upgrade replaces that
# image (an on-box build or a pull untags the old one, and the next
# `docker image prune` removes it). A tag makes it a named image, which the
# prune leaves alone, so a rollback with everything stopped and no internet
# can still unpack the copy.
GG_HELPER_TAG="gratis-gis-upgrade-helper:keep"

# An image with tar and sh that is on this server, to copy volumes with.
# The bundled database image is used when there is one (it is a tag, so a
# new build does not remove it). With a database outside the stack there is
# none: use the kept tag, else the image the portal runs, else an image of
# any container of the stack (stopped ones count), else an image the compose
# files name that is already here.
gg_pick_helper_image() {
  # An image named by the person (GG_HELPER_IMAGE) wins when it is here.
  if [[ -n "${GG_HELPER_IMAGE:-}" ]] && gg_helper_image "$GG_HELPER_IMAGE"; then
    return 0
  fi
  if [[ "${GG_DB_EXTERNAL:-0}" == "1" ]]; then
    local ctr id img=() cands
    # The start of an upgrade (GG_HELPER_FRESH=1) looks at the portal that is
    # running now first, so the kept tag moves to it; a rollback keeps the
    # tag, which holds the image the safety copy was made with.
    [[ "${GG_HELPER_FRESH:-0}" == "1" ]] || img+=("$GG_HELPER_TAG")
    ctr="$("${COMPOSE[@]}" ps -q portal-api 2>/dev/null | head -n 1)"
    [[ -n "$ctr" ]] && img+=("$(docker inspect -f '{{.Image}}' "$ctr" 2>/dev/null || true)")
    # Only the portal's own image: the others (Keycloak, MinIO) may have no
    # tar or sh. Stopped containers count.
    while IFS= read -r ctr; do
      [[ -n "$ctr" ]] || continue
      id="$(docker inspect -f '{{.Image}}' "$ctr" 2>/dev/null || true)"
      [[ -n "$id" ]] && img+=("$id")
    done < <("${COMPOSE[@]}" ps -aq portal-api 2>/dev/null || true)
    cands="$("${COMPOSE[@]}" config --images portal-api 2>/dev/null || true)"
    while IFS= read -r id; do [[ -n "$id" ]] && img+=("$id"); done <<<"$cands"
    [[ "${GG_HELPER_FRESH:-0}" == "1" ]] && img+=("$GG_HELPER_TAG")
    gg_helper_image "${img[@]}"
  else
    gg_helper_image gratis-gis-postgres:prod
  fi
}

# Keep the helper image under a tag (see above). Prints the name to use from
# now on: the tag when it exists after tagging, else the image itself. A
# no-op for the bundled database, whose helper is already a tag.
gg_keep_helper_image() {
  if [[ "${GG_DB_EXTERNAL:-0}" != "1" || "$1" == "$GG_HELPER_TAG" ]]; then
    printf '%s\n' "$1"
    return 0
  fi
  if docker tag "$1" "$GG_HELPER_TAG" >/dev/null 2>&1 && docker image inspect "$GG_HELPER_TAG" >/dev/null 2>&1; then
    printf '%s\n' "$GG_HELPER_TAG"
  else
    printf '%s\n' "$1"
  fi
}

# State shared with the exit handler.
GG_PHASE=""        # copy, deploy, manual, or empty (nothing to undo)
GG_DIR=""          # the safety copy folder of this run
GG_LOG=""          # where progress is also written
GG_PID=""          # a background child to stop on exit
GG_RC=0
GG_SEEN=0
GG_LIB_FILE=""
GG_TMP=()
GG_MARKER=""
GG_OWNER=""

# Output must never end the script: an SSH session that dropped makes
# every write fail, and the upgrade still has to be able to finish.
say() {
  printf '%s\n' "$*" 2>/dev/null || true
  if [[ -n "$GG_LOG" ]]; then printf '%s\n' "$*" >> "$GG_LOG" 2>/dev/null || true; fi
}
step() { say ""; say "[$1/$GG_STEPS] $2"; }
die() {
  printf '\nStopped: %s\n' "$*" >&2 || true
  exit 1
}

usage() {
  cat <<'EOT'
Usage: upgrade.sh [version] [--check] [--yes] [--snapshot-dir DIR]
       upgrade.sh --rollback [safety copy folder]

  (no version)   upgrade to the newest release
  2.0.0          upgrade to that release
  --check        look at this server and change nothing
  --yes          do not ask before starting
  --rollback     put the last complete safety copy and the old version back

The site is offline while it runs. Run it in tmux or screen if you can;
it also carries on if the connection drops.
EOT
  exit 0
}

# Where the install lives: next to this script when it is inside a
# checkout, otherwise GRATIS_DIR, /opt/gratis-gis, or the current dir.
gg_find_root() {
  local d
  if [[ -n "$SCRIPT_SRC" ]]; then
    d="$(cd "$(dirname "$SCRIPT_SRC")/.." 2>/dev/null && pwd || true)"
    if [[ -n "$d" && -f "$d/infra/docker-compose.prod.yml" ]]; then
      printf '%s\n' "$d"
      return 0
    fi
  fi
  for d in "${GRATIS_DIR:-}" /opt/gratis-gis "$PWD"; do
    if [[ -n "$d" && -f "$d/infra/docker-compose.prod.yml" ]]; then
      printf '%s\n' "$d"
      return 0
    fi
  done
  return 1
}

# Newest vX.Y.Z tag that is already fetched.
gg_newest_tag() {
  git tag -l 'v[0-9]*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1
}

# Turn a ref into a commit: a tag first, then a branch on origin, then
# anything git understands. Same order deploy.sh uses.
gg_ref_commit() {
  git rev-parse --verify --quiet "refs/tags/$1^{commit}" \
    || git rev-parse --verify --quiet "refs/remotes/origin/$1^{commit}" \
    || git rev-parse --verify --quiet "$1^{commit}"
}

# Stop whatever background child is running, with everything it started.
gg_kill_child() {
  [[ -n "$GG_PID" ]] || return 0
  kill -TERM -- "-$GG_PID" 2>/dev/null || true
  pkill -TERM -P "$GG_PID" 2>/dev/null || true
  kill -TERM "$GG_PID" 2>/dev/null || true
  wait "$GG_PID" 2>/dev/null || true
  GG_PID=""
}

# Run a shell function in the background and wait for it. Unlike a
# foreground command, `wait` returns at once when a signal arrives, so
# Ctrl-C and kill are handled without waiting for a long copy to end.
gg_bg() {
  "$@" &
  GG_PID=$!
  local rc=0
  wait "$GG_PID" || rc=$?
  GG_PID=""
  return "$rc"
}

# Print the "=== step ===" lines deploy.sh wrote since last time.
gg_show_headers() {
  local log="$1" n
  n="$(grep -c '^=== ' "$log" 2>/dev/null || true)"
  [[ -n "$n" ]] || n=0
  if (( n > GG_SEEN )); then
    local line
    while IFS= read -r line; do
      line="${line#=== }"
      say "      ${line% ===}"
    done < <(grep '^=== ' "$log" | sed -n "$((GG_SEEN + 1)),${n}p")
    GG_SEEN="$n"
  fi
}

# Run deploy.sh for a ref in its own session, so a dropped connection
# or a Ctrl-C cannot kill it half way. Output goes to the log; only the
# step headers are shown. Sets GG_RC.
gg_run_deploy() {
  local log="$1" ref="$2"
  GG_SEEN="$(grep -c '^=== ' "$log" 2>/dev/null || true)"
  [[ -n "$GG_SEEN" ]] || GG_SEEN=0
  # The output goes through a sink that never fails: on a full disk a
  # failed log write would otherwise end deploy.sh (it runs under set -e)
  # and with it the reinstall of the old version.
  setsid env GG_REF="$ref" bash infra/deploy.sh > >(gg_sink "$log") 2>&1 &
  GG_PID=$!
  while kill -0 "$GG_PID" 2>/dev/null; do
    gg_show_headers "$log"
    sleep "${GG_POLL:-2}"
  done
  GG_RC=0
  wait "$GG_PID" || GG_RC=$?
  GG_PID=""
  sleep 0.3  # let the sink write the last lines
  gg_show_headers "$log"
}

# How much disk pulling the target version's images needs, in KiB: the
# unpacked size worked out from the registry, using the target's own
# helper so the numbers match what deploy.sh will check. Prints nothing
# and fails when it cannot be worked out (an older target, no registry).
# Usage: gg_target_pull_need_kb <ref> <commit>
gg_target_pull_need_kb() {
  local ref="$1" commit="$2" lib web scripts=0 routing=0 profiles registry tag
  lib="$(mktemp)"
  GG_TMP+=("$lib")
  git show "${commit}:infra/lib-deploy.sh" > "$lib" 2>/dev/null || return 1
  (
    # shellcheck disable=SC1090
    . "$lib"
    declare -F gg_pull_total_kb >/dev/null || exit 1
    registry="${GG_IMAGE_REGISTRY:-ghcr.io/palavido-dev/gratis-gis}"
    tag="$(gg_image_tag "$ref" "$commit")"
    web="$(gg_web_image infra/.env.prod)" || exit 1
    profiles="$(gg_env_value infra/.env.prod COMPOSE_PROFILES)"
    [[ ",${profiles}," == *",scripts,"* ]] && scripts=1
    [[ ",${profiles}," == *",routing,"* ]] && routing=1
    gg_pull_total_kb "$registry" "$tag" "$web" "$scripts" "$routing" "$commit"
  )
}

# Services that were running, so optional ones (travel time) can be
# started again after the stack is rolled.
gg_running_services() {
  docker ps --filter "label=com.docker.compose.project=$GG_PROJECT" \
    --format '{{.Label "com.docker.compose.service"}}' | sort -u
}

# Every container of the project, running or not, by id.
gg_container_ids() {
  docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$GG_PROJECT" | sort -u
}

gg_restart_services() {
  local listfile="$1" svc all
  [[ -s "$listfile" ]] || return 0
  all="$("${COMPOSE[@]}" --profile '*' config --services 2>/dev/null || true)"
  while read -r svc; do
    [[ -z "$svc" ]] && continue
    grep -qxF -- "$svc" <<<"$all" || continue
    if ! gg_running_services | grep -qxF -- "$svc"; then
      say "      starting $svc again"
      "${COMPOSE[@]}" --profile '*' up -d --no-deps "$svc" >/dev/null 2>&1 \
        || say "      could not start $svc; start it with: ${COMPOSE[*]} --profile '*' up -d $svc"
    fi
  done < "$listfile"
}

# Start again the services that were running before, and only those.
# A profile-wide `start` fails on services that were never created (the
# optional scripts services), and would start ones that were stopped on
# purpose. Services that no longer exist in this release are skipped.
# Usage: gg_start_previous <running-services file>
gg_start_previous() {
  local listfile="$1" svc all svcs=()
  [[ -s "$listfile" ]] || return 0
  all="$("${COMPOSE[@]}" --profile '*' config --services 2>/dev/null || true)"
  while read -r svc; do
    [[ -z "$svc" ]] && continue
    grep -qxF -- "$svc" <<<"$all" && svcs+=("$svc")
  done < "$listfile"
  [[ "${#svcs[@]}" -gt 0 ]] || return 0
  "${COMPOSE[@]}" --profile '*' start "${svcs[@]}"
}

# Wait for the stack to settle, then report problems, one per line.
# Empty output means healthy.
gg_stack_problems() {
  local tries="${GG_HEALTH_TRIES:-24}" bad="" code
  while (( tries-- > 0 )); do
    bad="$("${COMPOSE[@]}" ps --all --format '{{.Service}} {{.State}} {{.ExitCode}}' 2>/dev/null \
      | awk '$2=="restarting" || $2=="dead" || $2=="created" || ($2=="exited" && $3!=0 && $1!="portal-migrate") {print $1 " is " $2}' || true)"
    [[ -z "$bad" ]] && break
    sleep "${GG_HEALTH_SLEEP:-5}"
  done
  if [[ -n "$bad" ]]; then printf '%s\n' "$bad"; fi
  code="$(docker inspect -f '{{.State.ExitCode}}' "${GG_PROJECT}-portal-migrate" 2>/dev/null || echo missing)"
  if [[ "$code" != "0" && "$code" != "missing" ]]; then
    echo "the database update (portal-migrate) failed with code $code"
  fi
  return 0
}

# The doctor.sh failures in a file, lower-cased with numbers removed so
# a changed wording of a count does not look like a new problem.
gg_doctor_fails() {
  { grep '^FAIL' "$1" 2>/dev/null || true; } | tr '[:upper:]' '[:lower:]' | sed 's/[0-9][0-9.]*//g' | sort -u
}

gg_load_lib() {
  local cand tmp
  for cand in "${SCRIPT_SRC:+$(dirname "$SCRIPT_SRC")/lib-upgrade.sh}" "$ROOT/infra/lib-upgrade.sh"; do
    [[ -n "$cand" && -s "$cand" ]] || continue
    GG_LIB_FILE="$cand"
    # shellcheck source=infra/lib-upgrade.sh
    . "$cand"
    return 0
  done
  # Run from curl on an install that has no copy yet: take it from the
  # release being installed.
  if [[ -n "${TARGET_COMMIT:-}" ]]; then
    tmp="$(mktemp)"
    GG_TMP+=("$tmp")
    if git show "$TARGET_COMMIT:infra/lib-upgrade.sh" > "$tmp" 2>/dev/null && [[ -s "$tmp" ]]; then
      GG_LIB_FILE="$tmp"
      # shellcheck source=/dev/null
      . "$tmp"
      return 0
    fi
  fi
  die "this release does not contain the upgrade helper (infra/lib-upgrade.sh). Pick a newer release."
}

# A yes/no question that never ends the script: --yes answers yes, no
# terminal answers no.
gg_ask() {
  [[ "$ASSUME_YES" == "1" ]] && return 0
  local ans=""
  if [[ -r /dev/tty ]]; then
    printf '\n%s [y/N] ' "$1" > /dev/tty
    read -r ans < /dev/tty || ans=""
  fi
  [[ "$ans" == "y" || "$ans" == "Y" || "$ans" == "yes" ]]
}

gg_confirm() {
  [[ "$ASSUME_YES" == "1" ]] && return 0
  local ans=""
  if [[ -r /dev/tty ]]; then
    printf '\nContinue? [y/N] ' > /dev/tty
    read -r ans < /dev/tty || ans=""
  fi
  [[ "$ans" == "y" || "$ans" == "Y" || "$ans" == "yes" ]] \
    || die "no changes were made. Run again with --yes to skip this question."
}

# The checkout belongs to the user who made it. When this runs as root
# (sudo), git and deploy.sh leave root-owned files behind; hand them back.
gg_fix_owner() {
  [[ "$(id -u)" == "0" && -n "$GG_OWNER" && "$GG_OWNER" != "root" && -d "${ROOT:-/nonexistent}/.git" ]] || return 0
  # Only what root now owns, and not the Keycloak import folder, which
  # deploy.sh makes root-owned on purpose.
  find "$ROOT" -xdev -user root -not -path "$ROOT/infra/keycloak/import*" \
    -exec chown -h "$GG_OWNER": {} + 2>/dev/null || true
}

gg_write_marker() {
  [[ -n "$GG_MARKER" ]] || return 0
  printf 'DIR=%s\nPHASE=%s\n' "$GG_DIR" "$1" > "$GG_MARKER"
}

# Free disk before the way back starts: drop the held-back reserve file
# and, only when Docker's disk is nearly full, its build cache (what a
# failed build leaves behind). The cache clear is host wide and makes a
# reinstall rebuild everything, so it is not done when there is room.
gg_emergency_space() {
  gg_release_reserve "${1:-}"
  local root free
  root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
  [[ -d "$root" ]] || root=/var/lib/docker
  free="$(gg_free_kb "$root" 2>/dev/null || echo 0)"
  [[ "$free" =~ ^[0-9]+$ ]] || free=0
  if (( free < ${GG_RECOVER_MIN_FREE_MB:-2048} * 1024 )); then
    gg_prune_build_cache
  fi
}

# External database: run one query in the portal-api image and print the
# last line of its output (stderr goes to the log, so an "unknown" can be
# explained). The migration login is used when one is set (multi mode: the
# portal's own DATABASE_URL is the restricted login, which may not read the
# migrations table).
gg_db_query() {
  "${COMPOSE[@]}" run --rm -T --no-deps --entrypoint sh portal-api -c \
    'psql "${MIGRATE_DATABASE_URL:-$DATABASE_URL}" -Atc "$1"' sh "$1" 2>>"${GG_LOG:-/dev/null}" \
    | tail -n 1 | tr -d '[:space:]' || true
}

# The database's own clock and migration count, as "YYYY-MM-DD HH24:MI:SS|n"
# (no spaces survive gg_db_query, so the time uses a T). Empty when it cannot
# be read. Taken at the stop so the check later does not depend on the
# clock of this server.
gg_db_stop_snapshot() {
  local out
  out="$(gg_db_query "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS') || '|' || count(*) FROM _prisma_migrations")"
  [[ "$out" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}\|[0-9]+$ ]] && printf '%s' "$out" || true
}

# External database: did any migration start since the site stopped? Prints
# the number, or "unknown" when the database cannot be read (treated as
# "yes" by the caller). With the count taken at the stop, any increase means
# a migration ran, and no clock is involved. Without it (the read failed at
# the stop) it falls back to the stop time on this server's clock, with two
# minutes of margin.
# Usage: gg_db_migrations_since <safety copy folder>
gg_db_migrations_since() {
  local before since out
  before="$(sed -n 's/^DB_MIGRATIONS_AT_STOP=//p' "$1/STATE" 2>/dev/null)"
  if [[ "$before" =~ ^[0-9]+$ ]]; then
    out="$(gg_db_query "SELECT count(*) FROM _prisma_migrations")"
    if [[ "$out" =~ ^[0-9]+$ ]]; then
      if (( out >= before )); then echo $(( out - before )); else echo unknown; fi
    else
      echo unknown
    fi
    return 0
  fi
  since="$(sed -n 's/^DB_RESTORE_BEFORE=//p' "$1/STATE" 2>/dev/null)"
  [[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9:]{8}$ ]] || { echo unknown; return 0; }
  out="$(gg_db_query "SELECT count(*) FROM _prisma_migrations WHERE started_at >= '$since+00'::timestamptz - interval '2 minutes'")"
  [[ "$out" =~ ^[0-9]+$ ]] && echo "$out" || echo unknown
}

# External database only: the site is put back from the copy, but the
# database is not. If a migration ran since the site stopped, the old code
# must not start on it: real users would write into a schema the old code
# does not know, and a later restore to before the stop would wipe those
# writes. Returns 0 when the old version may start, 4 when it must not
# (the message is printed here).
gg_external_db_gate() {
  [[ "${GG_DB_EXTERNAL:-0}" == "1" ]] || return 0
  local n at
  at="$(sed -n 's/^DB_RESTORE_BEFORE=//p' "$1/STATE" 2>/dev/null)"
  if [[ -z "$at" ]]; then
    # The site never stopped under this run, so nothing touched the database.
    return 0
  fi
  n="$(gg_db_migrations_since "$1")"
  if [[ "$n" == "0" ]]; then
    say "      no database migration ran since the site stopped, so the database is as it was"
    return 0
  fi
  say ""
  say "      The site is left STOPPED on purpose."
  if [[ "$n" == "unknown" ]]; then
    say "      The database could not be read to check whether a migration ran, so it is assumed one did."
  else
    say "      $n database migration(s) ran since the site stopped. Your database is outside this server,"
  fi
  say "      so putting the files back does not undo them, and the old version must not start on that schema."
  say "      The site stopped at ${at:-an unknown time} UTC. Two ways forward:"
  say "        a) Restore the database server to just before $at UTC (on Azure a point-in-time restore"
  say "           makes a NEW server: set POSTGRES_HOST, and the certificate if its name changes, in"
  say "           infra/.env.prod to the new one, and check its network access), then start the old"
  say "           version: ${COMPOSE[*]} up -d"
  say "        b) Fix the problem and run the upgrade again; it will go on from the migrated database."
  return 4
}

# --rollback puts the saved infra/.env.prod back. After a point-in-time
# restore to a NEW database server, the saved file still names the OLD one, so
# rolling back would quietly point the site at the old database (and the next
# upgrade would run there). When the saved and the current database address
# differ, say so and make the person choose, with no prompt, by setting
#   GG_ROLLBACK_DATABASE=current   keep the database settings now in .env.prod
#   GG_ROLLBACK_DATABASE=saved     use the ones in the safety copy
# Returns 0 when there is nothing to choose or a choice was made (and sets
# GG_KEEP_CURRENT_DB=1 for "current"), 5 when the person has to choose first.
#   $1 safety copy folder
gg_rollback_db_choice() {
  GG_KEEP_CURRENT_DB=0
  GG_USE_SAVED_DB=0
  [[ "${GG_DB_EXTERNAL:-0}" == "1" ]] || return 0
  local saved cur vault=""
  [[ -f "${GG_AZURE_CONF:-/etc/gratisgis/azure.env}" ]] && vault=1
  saved="$(gg_env_file_value "$1/env.prod" POSTGRES_HOST)"
  cur="$(gg_env_file_value infra/.env.prod POSTGRES_HOST)"
  [[ -n "$saved" && -n "$cur" && "$saved" != "$cur" ]] || return 0
  case "${GG_ROLLBACK_DATABASE:-}" in
    current) GG_KEEP_CURRENT_DB=1; say "Keeping the database settings now in infra/.env.prod ($cur), not the copy's ($saved)."; gg_vault_reminder "$vault"; return 0 ;;
    saved) GG_USE_SAVED_DB=1; say "Using the database settings from the safety copy ($saved), not the current ones ($cur). Migrations are counted on that database."; gg_vault_reminder "$vault"; return 0 ;;
  esac
  say ""
  say "The database address differs, so the site was NOT started and nothing was changed."
  say "  now in infra/.env.prod:  POSTGRES_HOST=$cur"
  say "  in the safety copy:      POSTGRES_HOST=$saved"
  say "A rollback puts the copy's infra/.env.prod back. If the database was moved to a new server"
  say "(for example by a point-in-time restore), the copy still names the old one, and the site would"
  say "start on the old database. Choose, then run the same command again with one of:"
  say "  GG_ROLLBACK_DATABASE=current   keep $cur (the database you use now)"
  say "  GG_ROLLBACK_DATABASE=saved     go back to $saved"
  gg_vault_reminder "$vault"
  return 5
}

# On a Key Vault install the vault, not the file, decides the database at the
# next boot. Say so when a rollback changes which database the file names.
gg_vault_reminder() {
  [[ -n "${1:-}" ]] || return 0
  say "This install keeps its settings in Key Vault, which replaces infra/.env.prod at every boot."
  say "After this, make the vault agree with the file for every database setting that changed (host,"
  say "logins, passwords, URLs). infra/azure/scripts/gg-secrets-check.sh lists the differences by name;"
  say "infra/azure/scripts/gg-vault-update.sh NAME,NAME stores them. Otherwise a reboot mixes or reverts them."
}

# Build, in $3, the safety copy's env file $1 with the database settings of
# the current env file $2 (where the database is and how to reach it: logins
# and passwords included; nothing is printed). A listed setting the current
# file does not have is removed from the result, so an old address cannot
# survive in a setting the current file builds some other way. Returns
# non-zero if any step fails.
gg_merged_env() {
  local k line keys=(POSTGRES_HOST POSTGRES_PORT POSTGRES_URL_PARAMS POSTGRES_MIGRATE_URL_PARAMS POSTGRES_CA_FILE POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD DATABASE_URL MIGRATE_DATABASE_URL APP_DATABASE_URL SYSTEM_DATABASE_URL)
  # Files holding passwords are never readable by others, even for a moment.
  local old_umask rc=0
  old_umask="$(umask)"; umask 077
  cp "$1" "$3" || rc=1
  if [[ "$rc" == 0 ]]; then
    for k in "${keys[@]}"; do
      line="$(grep "^$k=" "$2" | tail -1 || true)"
      { grep -v "^$k=" "$3" || true; } > "$3.next" || { rc=1; break; }
      [[ -z "$line" ]] || printf '%s\n' "$line" >> "$3.next" || { rc=1; break; }
      mv "$3.next" "$3" || { rc=1; break; }
    done
  fi
  umask "$old_umask"
  return "$rc"
}

# Put the safety copy's .env.prod back with the database settings now in use
# (GG_ROLLBACK_DATABASE=current). The merged file is built next to the target
# and moved over it in one step, so an error or an interrupt leaves either the
# file as it was or the finished one, never a half-written file or the plain
# copy (which would name the old database).
gg_put_env_current() {
  local tmp
  tmp="$(mktemp infra/.env.prod.XXXXXX)" || return 1
  GG_TMP+=("$tmp" "$tmp.next")
  chmod 600 "$tmp" || return 1
  gg_merged_env "$1/env.prod" infra/.env.prod "$tmp" || { unlink "$tmp" 2>/dev/null; unlink "$tmp.next" 2>/dev/null; return 1; }
  mv "$tmp" infra/.env.prod
}

# Put the old version back. Used after a failed or interrupted upgrade
# and by --rollback. The site is stopped by now.
#   $1 safety copy folder
#   $2 1 to put the data back from the copy, 0 when the data was never
#      changed (the copy is incomplete or the install had not started)
# The old containers and images still exist after `stop`, so when no
# container was replaced the old site is simply started again, with no
# rebuild and no network. Otherwise the old release is reinstalled.
gg_recover() {
  local dir="$1" restore="$2" prev_ref prev_commit log="$1/rollback.log"
  prev_ref="$(sed -n 's/^FROM_REF=//p' "$dir/STATE" 2>/dev/null)"
  prev_commit="$(sed -n 's/^FROM_COMMIT=//p' "$dir/STATE" 2>/dev/null)"
  [[ -n "$prev_ref" && -n "$prev_commit" ]] || { say "      the STATE file in $dir is incomplete."; return 1; }

  # First make room: the disk may be full, and nothing below can work
  # without a little space.
  gg_emergency_space "$dir"
  say "      stopping the site"
  gg_logged "$log" "${COMPOSE[@]}" --profile '*' stop || true
  # External database: say now whether the old version may start on it. The
  # instructions must not wait behind the file restore, which can fail. The
  # count reads the database through infra/.env.prod as it is now (the failed
  # upgrade's), not the saved one. They differ only if the upgrade changed the
  # database address or login; if the read fails the answer is "unknown",
  # which keeps the site stopped.
  local gate_rc=0
  if [[ "${GG_USE_SAVED_DB:-0}" == "1" ]]; then
    # The site will start on the database named in the safety copy, so that
    # is the one whose migrations are counted.
    local COMPOSE=("${COMPOSE[@]}") i
    for i in "${!COMPOSE[@]}"; do
      if [[ "${COMPOSE[$i]}" == "infra/.env.prod" ]]; then COMPOSE[i]="$dir/env.prod"; fi
    done
  fi
  gg_external_db_gate "$dir" || gate_rc=$?
  if [[ "$restore" == "1" ]]; then
    say "      putting your data back from the safety copy, to be sure it is as it was"
    gg_logged "$log" gg_restore_volumes "$HELPER_IMAGE" "$dir" \
      || { say "      the restore did not finish; see $log"; return 1; }
  else
    say "      your data was not changed, so there is nothing to restore"
  fi
  gg_logged "$log" git reset --hard --quiet "$prev_commit" \
    || { say "      could not put the old code back; see $log"; return 1; }
  if [[ "${GG_KEEP_CURRENT_DB:-0}" == "1" ]]; then
    gg_put_env_current "$dir" || { say "      could not put .env.prod back with the database settings you use now; it was left as it is"; return 1; }
    say "      kept the database settings you use now"
  else
    cp "$dir/env.prod" infra/.env.prod || { say "      could not put .env.prod back"; return 1; }
    chmod 600 infra/.env.prod
  fi

  [[ "$gate_rc" -eq 0 ]] || return 4

  if [[ -s "$dir/containers-before" ]] && [[ "$(gg_container_ids)" == "$(sort -u "$dir/containers-before")" ]]; then
    say "      starting the old site again"
    if gg_logged "$log" gg_start_previous "$dir/running-services" && [[ -z "$(gg_stack_problems)" ]]; then
      gg_restart_services "$dir/running-services"
      return 0
    fi
    say "      that did not work; reinstalling $prev_ref instead"
    gg_logged "$log" "${COMPOSE[@]}" --profile '*' stop || true
  else
    say "      reinstalling $prev_ref (this rebuilds the old version)"
  fi
  gg_run_deploy "$log" "$prev_ref"
  if [[ "$GG_RC" -ne 0 ]]; then
    say "      reinstalling $prev_ref failed (code $GG_RC); see $log"
    return 1
  fi
  gg_restart_services "$dir/running-services"
  return 0
}

# The command that works as typed: the copy folder is root-only, and the
# install may not be in /opt/gratis-gis or the current folder.
gg_rollback_cmd() {
  printf 'sudo GRATIS_DIR=%q bash %q --rollback %q' "$ROOT" "$1/upgrade.sh" "$1"
}

# Add what failed to the log before the way back replaces the containers.
gg_save_failure_logs() {
  [[ -n "$GG_DIR" && -d "$GG_DIR" ]] || return 0
  # Room first, and a cap on the size: a full disk must not stop the
  # way back from running, and nothing here is worth more than that.
  gg_emergency_space "$GG_DIR"
  {
    echo ""
    echo "=== container states at the failure ==="
    "${COMPOSE[@]}" ps --all 2>&1 | head -c 16384 || true
    echo "=== portal-migrate log ==="
    "${COMPOSE[@]}" logs --no-color --tail=100 portal-migrate 2>&1 | head -c 65536 || true
  } 2>/dev/null | gg_sink "$GG_DIR/upgrade.log"
}

manual_help() {
  local dir="$1"
  cat <<EOF

The automatic way back did not finish. Your safety copy is intact:
  $dir
Nothing in it has been changed or deleted. To try again:
  $(gg_rollback_cmd "$dir")
If that fails too, open an issue and attach $dir/rollback.log,
$dir/upgrade.log and the output of ./infra/doctor.sh.
Look through the logs first for anything private (host names, addresses)
and remove it before you attach them.
EOF
}

# Runs on every exit once the checkout is known. Does nothing unless the
# site was stopped by this run and not yet put right.
gg_on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  trap '' HUP
  { exec 1>&3 2>&4; } 2>/dev/null || true
  gg_kill_child
  local phase="$GG_PHASE" keep_list=""
  GG_PHASE=""
  case "$phase" in
    copy)
      say ""
      say "Stopped while copying your data. Putting the site back as it was."
      GG_LOG=""
      keep_list="$(mktemp)"
      cp "$GG_DIR/running-services" "$keep_list" 2>/dev/null || : > "$keep_list"
      [[ -n "$GG_DIR" && "$GG_DIR" == "$GG_SNAPSHOT_ROOT"/pre-upgrade-* ]] && rm -rf "$GG_DIR"
      gg_start_previous "$keep_list" >/dev/null 2>&1 || say "      could not start the site; run: ${COMPOSE[*]} up -d"
      [[ -n "$GG_MARKER" ]] && rm -f "$GG_MARKER"
      [[ "$rc" -eq 0 ]] && rc=1
      ;;
    deploy)
      say ""
      say "The upgrade stopped before it was checked. Going back to the old version."
      gg_save_failure_logs
      local rrc=0
      gg_recover "$GG_DIR" 1 || rrc=$?
      if [[ "$rrc" -eq 0 ]]; then
        [[ -n "$GG_MARKER" ]] && rm -f "$GG_MARKER"
        if [[ "${GG_DB_EXTERNAL:-0}" == "1" ]]; then
          say "You are back on the old version. The database was not changed. The logs are in $GG_DIR (upgrade.log, deploy.log)"
        else
          say "You are back on the old version with your data as it was. The logs are in $GG_DIR (upgrade.log, deploy.log)"
        fi
        rc=2
      elif [[ "$rrc" -eq 4 ]]; then
        [[ -n "$GG_MARKER" ]] && rm -f "$GG_MARKER"
        say "The logs are in $GG_DIR (upgrade.log, deploy.log)"
        rc=4
      else
        manual_help "$GG_DIR"
        rc=3
      fi
      ;;
    manual)
      manual_help "$GG_DIR"
      [[ "$rc" -eq 0 ]] && rc=3
      ;;
  esac
  gg_fix_owner
  [[ -z "$keep_list" ]] || rm -f "$keep_list"
  if (( ${#GG_TMP[@]} )); then rm -f "${GG_TMP[@]}" 2>/dev/null || true; fi
  exit "$rc"
}

main() {
  local TARGET_ARG="" CHECK_ONLY=0 ROLLBACK=0 ROLLBACK_DIR=""
  ASSUME_YES="${GG_UPGRADE_ASSUME_YES:-0}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --check) CHECK_ONLY=1 ;;
      --yes|-y) ASSUME_YES=1 ;;
      --rollback)
        ROLLBACK=1
        if [[ -n "${2:-}" && "${2:0:1}" != "-" ]]; then ROLLBACK_DIR="$2"; shift; fi
        ;;
      --snapshot-dir) GG_SNAPSHOT_ROOT="${2:?--snapshot-dir needs a folder}"; shift ;;
      -h|--help) usage ;;
      -*) die "unknown option $1 (try --help)" ;;
      *) TARGET_ARG="$1" ;;
    esac
    shift
  done

  GG_SNAPSHOT_ROOT="$(readlink -m "$GG_SNAPSHOT_ROOT")"
  ROOT="$(gg_find_root)" || die "cannot find a GratisGIS install. Run this from the install folder, or set GRATIS_DIR=/path/to/gratis-gis."
  cd "$ROOT"
  COMPOSE=(docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod)
  # A database outside this stack (docs/cloud/external-database.md). An
  # older checkout has no such mode, so only look when the helper exists.
  GG_DB_EXTERNAL=0
  if [[ -f infra/lib-db-mode.sh ]]; then
    # shellcheck source=infra/lib-db-mode.sh
    . infra/lib-db-mode.sh
    if gg_db_external_in infra/.env.prod; then
      GG_DB_EXTERNAL=1
      COMPOSE=(docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.external-db.yml --env-file infra/.env.prod)
      # There is no pgdata volume to copy: the database is somewhere else.
      GG_KEEP_VOLUMES=(miniodata portal-api-backups caddy-data)
    fi
  fi
  GG_OWNER="$(stat -c %U "$ROOT" 2>/dev/null || true)"
  # Run from inside a safety copy: its parent folder is where copies live.
  if [[ -n "$SCRIPT_SRC" && "$(basename "$(dirname "$SCRIPT_SRC")")" == pre-upgrade-* && "$ROLLBACK" == "1" && -z "${GG_SNAPSHOT_DIR:-}" ]]; then
    GG_SNAPSHOT_ROOT="$(dirname "$(dirname "$SCRIPT_SRC")")"
  fi
  if [[ -n "$ROLLBACK_DIR" && "$ROLLBACK" == "1" ]]; then
    ROLLBACK_DIR="$(cd "$ROLLBACK_DIR" 2>/dev/null && pwd || echo "$ROLLBACK_DIR")"
    GG_SNAPSHOT_ROOT="$(dirname "$ROLLBACK_DIR")"
  fi
  # Kept inside the checkout's .git, so it is found whatever folder the
  # safety copies go to, and git never touches it.
  GG_MARKER="$ROOT/.git/gratisgis-upgrade-in-progress"
  TARGET_COMMIT=""
  # The exit handler must print to the terminal, not into whatever
  # redirection (the copy's log file) was active when the signal came.
  exec 3>&1 4>&2
  trap gg_on_exit EXIT
  trap 'exit 130' INT TERM

  # --- single-runner lock, shared with deploy.sh ---
  # deploy.sh sees GG_DEPLOY_REEXEC plus an open fd 9 and does not try
  # to take the lock a second time (v1.6.0 and later; older releases are
  # refused below).
  local lock="${GRATISGIS_LOCK_FILE:-/var/lock/gratisgis-deploy.lock}"
  mkdir -p "$(dirname "$lock")"
  exec 9>"$lock"
  flock -n 9 || die "another deploy or upgrade is running (lock $lock). Wait for it to finish."
  export GG_DEPLOY_REEXEC=1

  for bin in docker git flock setsid; do
    command -v "$bin" >/dev/null || die "$bin is not installed."
  done

  # --- an earlier run that was killed hard ---
  if [[ -f "$GG_MARKER" && "$ROLLBACK" != "1" ]]; then
    local prev_dir
    prev_dir="$(sed -n 's/^DIR=//p' "$GG_MARKER")"
    cat >&2 <<EOF

An earlier upgrade was stopped before it finished, and the site may be
stopped or half upgraded. Nothing has been changed by this run.
Finish the job first:
  $(gg_rollback_cmd "${prev_dir:-<safety copy folder>}")
That puts the site back on the version and data it had before that
upgrade. Do not run ./infra/deploy.sh now: on an old checkout it would
install the newest release without a safety copy.
EOF
    exit 1
  fi

  if [[ "$ROLLBACK" == "1" ]]; then
    gg_load_lib
    docker info >/dev/null 2>&1 || die "cannot talk to Docker. Run this as root or as a user in the docker group."
    local restore=1 phase=""
    if [[ -f "$GG_MARKER" ]]; then
      [[ -n "$ROLLBACK_DIR" ]] || ROLLBACK_DIR="$(sed -n 's/^DIR=//p' "$GG_MARKER")"
      phase="$(sed -n 's/^PHASE=//p' "$GG_MARKER")"
    fi
    [[ -n "$ROLLBACK_DIR" ]] || ROLLBACK_DIR="$(gg_latest_complete "$GG_SNAPSHOT_ROOT" 'pre-upgrade-*')"
    [[ -n "$ROLLBACK_DIR" && -f "$ROLLBACK_DIR/STATE" ]] \
      || die "no complete safety copy found in $GG_SNAPSHOT_ROOT. Give the folder: --rollback /path/to/pre-upgrade-..."
    if ! gg_is_complete "$ROLLBACK_DIR"; then
      if [[ "$phase" == "copy" ]]; then
        restore=0
      else
        die "$ROLLBACK_DIR is not a complete copy (it was never finished), so it cannot be restored."
      fi
    fi
    [[ "$phase" == "copy" ]] && restore=0
    GG_DIR="$ROLLBACK_DIR"
    GG_LOG="$GG_DIR/rollback.log"
    HELPER_IMAGE="$(gg_pick_helper_image)" || die "the helper image is missing, so the copy cannot be unpacked."
    local back_to made
    back_to="$(sed -n 's/^FROM_REF=//p' "$ROLLBACK_DIR/STATE")"
    made="$(sed -n 's/^CREATED=//p' "$ROLLBACK_DIR/STATE")"
    say "Going back to $back_to using the safety copy made $made in $ROLLBACK_DIR"
    if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
      say "Your database is outside this server, so this does NOT put it back. If the upgrade changed"
      say "its tables, the old version may not run on them. To undo that, restore the database"
      say "server to a point in time just before: $(sed -n 's/^DB_RESTORE_BEFORE=//p' "$ROLLBACK_DIR/STATE") UTC (when the site stopped)."
    fi
    if [[ "$restore" == "1" ]]; then
      say "Anything saved since that copy was made is lost, except the backup archives in Admin, Backup: those are kept."
    else
      say "That copy was never finished, so your data is left as it is and the old site is started again."
    fi
    local dbrc=0
    gg_rollback_db_choice "$ROLLBACK_DIR" || dbrc=$?
    [[ "$dbrc" -eq 0 ]] || exit "$dbrc"
    gg_confirm
    say ""
    say "Going back"
    GG_PHASE=manual
    gg_write_marker rollback
    local rrc=0
    gg_recover "$GG_DIR" "$restore" || rrc=$?
    if [[ "$rrc" -eq 0 ]]; then
      GG_PHASE=""
      rm -f "$GG_MARKER"
      [[ "$restore" == "0" ]] && rm -rf "$GG_DIR"
      say ""
      say "Done. The site is back on $back_to."
      exit 0
    fi
    if [[ "$rrc" -eq 4 ]]; then
      GG_PHASE=""
      rm -f "$GG_MARKER"
      exit 4
    fi
    exit 3
  fi

  # ---------------------------------------------------------------
  step 1 "Looking at this server"
  docker info >/dev/null 2>&1 || die "cannot talk to Docker. Run this as root or as a user in the docker group."
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing."
  [[ -f infra/.env.prod ]] || die "infra/.env.prod is missing, so this does not look like a finished install. Run ./infra/bootstrap.sh first."
  [[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$GG_PROJECT")" ]] \
    || die "GratisGIS is not running here (no containers in project $GG_PROJECT). Start it again with: ${COMPOSE[*]} start   and run this again."
  grep -q 'GG_DEPLOY_REEXEC' infra/deploy.sh \
    || die "this install is older than v1.6.0, whose deploy script this upgrade cannot work with. Move to v1.7.0 first: GG_REF=v1.7.0 ./infra/deploy.sh, then run this again."

  local from_desc from_ref from_commit
  from_desc="$(git describe --tags --match 'v[0-9]*' --always 2>/dev/null || echo unknown)"
  from_commit="$(git rev-parse HEAD)"
  from_ref="$(git describe --tags --match 'v[0-9]*' --exact-match HEAD 2>/dev/null || true)"
  [[ -n "$from_ref" ]] || from_ref="$from_commit"
  if [[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    say "  note: files in $ROOT were edited by hand. The upgrade replaces them with the release's copy."
  fi

  git fetch --quiet --tags origin || die "cannot reach the code repository (git fetch failed). Check this server's internet access."
  local to_ref
  if [[ -n "$TARGET_ARG" ]]; then
    if [[ "$TARGET_ARG" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then to_ref="v${TARGET_ARG#v}"; else to_ref="$TARGET_ARG"; fi
    if [[ -n "${GG_REF:-}" && "$GG_REF" != "$to_ref" ]]; then
      say "  note: GG_REF=$GG_REF is set in your environment and is ignored; using $to_ref."
    fi
  elif [[ -n "${GG_REF:-}" ]]; then
    to_ref="$GG_REF"
    say "  note: using GG_REF=$GG_REF from your environment."
  else
    to_ref="$(gg_newest_tag)"
    [[ -n "$to_ref" ]] || die "no release versions found in the repository."
  fi
  TARGET_COMMIT="$(gg_ref_commit "$to_ref")" || die "version '$to_ref' does not exist. Release versions look like 2.0.0."
  if [[ "$from_commit" == "$TARGET_COMMIT" ]]; then
    say "  Already on $to_ref. Nothing to do."
    exit 0
  fi
  if [[ "$from_ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$to_ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    if [[ "$(printf '%s\n%s\n' "$from_ref" "$to_ref" | sort -V | head -n 1)" != "$from_ref" ]]; then
      die "$to_ref is older than the $from_ref you run now. This script only moves forward. To go back to a safety copy use: ./infra/upgrade.sh --rollback"
    fi
  fi
  say "  Running now:  $from_desc"
  say "  Upgrading to: $to_ref"

  gg_load_lib
  HELPER_IMAGE="$(GG_HELPER_FRESH=1 gg_pick_helper_image)" \
    || die "the image used to copy volumes is not on this server, so a safety copy cannot be made. Run ./infra/deploy.sh once, then try again."
  # Moves the tag to the portal image that runs now; the image of the
  # previous upgrade is then free to be pruned.
  HELPER_IMAGE="$(gg_keep_helper_image "$HELPER_IMAGE")"
  if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
    say ""
    say "  Your database is outside this server. The safety copy covers files, backups and"
    say "  certificates, but NOT the database, and a rollback does not undo the upgrade's"
    say "  changes to it. Before going on, check that the database server's own point-in-time"
    say "  backups are on and recent."
    if [[ "${GG_EXTERNAL_DB_BACKUP_OK:-0}" != "1" ]]; then
      die "stopped. When the server's backups are confirmed, run this again as: GG_EXTERNAL_DB_BACKUP_OK=1 ./infra/upgrade.sh"
    fi
    say "  The time to restore the database server to is recorded when the site stops (step 3)."
  fi

  # 2.0 reads the credential key more strictly than 1.7 did. Say so now,
  # while nothing has changed. Never printed or changed here.
  local ckey
  ckey="$(sed -n 's/^CREDENTIAL_ENCRYPTION_KEY=//p' infra/.env.prod | head -n 1)"
  if [[ -n "$ckey" ]]; then
    if ! printf '%s' "$ckey" | grep -Eq '^[A-Za-z0-9+/_-]+={0,2}$' \
        || [[ "$(printf '%s' "$ckey" | base64 -d 2>/dev/null | wc -c)" -ne 32 ]]; then
      say "  WARNING: CREDENTIAL_ENCRYPTION_KEY in infra/.env.prod is not plain base64 of 32 bytes."
      say "  The upgrade works, but saved passwords and keys (email, AI, service connections)"
      say "  will not decrypt on 2.0. Do not replace the key; see docs/upgrades/1.7-to-2.0.md, section 1."
    fi
  fi

  # Doctor before, so a problem that was already there does not make a
  # good upgrade look bad.
  say "  Checking the site as it is now (doctor.sh)..."
  local doctor_before=0 doctor_tmp
  doctor_tmp="$(mktemp)"
  GG_TMP+=("$doctor_tmp")
  bash infra/doctor.sh > "$doctor_tmp" 2>&1 || doctor_before=$?
  if [[ "$doctor_before" -eq 0 ]]; then
    say "  The site is healthy now."
  else
    say "  doctor.sh already reports problems before the upgrade:"
    { grep '^FAIL' "$doctor_tmp" || true; } | sed 's/^/    /'
    say "  The upgrade can still go ahead. Only new problems afterwards count against it."
  fi

  # ---------------------------------------------------------------
  step 2 "Checking free disk space"
  local total_kb=0 key vol kb
  for key in "${GG_KEEP_VOLUMES[@]}"; do
    vol="$(gg_find_volume "$GG_PROJECT" "$key")"
    [[ -z "$vol" ]] && continue
    kb="$(gg_volume_kb "$HELPER_IMAGE" "$vol")"
    say "  $key: $((kb / 1024)) MB"
    total_kb=$((total_kb + kb))
  done
  mkdir -p "$GG_SNAPSHOT_ROOT" 2>/dev/null || die "cannot create $GG_SNAPSHOT_ROOT. Run as root or set GG_SNAPSHOT_DIR to a folder you can write."
  chmod 700 "$GG_SNAPSHOT_ROOT" 2>/dev/null || true
  local docker_root build_kb build_ok=0
  docker_root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  [[ -d "$docker_root" ]] || docker_root="$GG_SNAPSHOT_ROOT"
  build_kb="${GG_MIN_BUILD_KB:-$(( ${GG_MIN_BUILD_GB:-20} * 1024 * 1024 ))}"  # _KB is for tests
  # A normal install pulls the images instead of building them, so work
  # out what the pull really needs: the unpacked size of the new images
  # (read from the registry), other images that change, the database
  # image if it is rebuilt here, and a margin. The result is never under
  # the fixed figure below, which is also the figure when the sizes
  # cannot be read, and for building on this server (GG_BUILD_ON_BOX=1).
  if [[ -z "${GG_MIN_BUILD_KB:-}" && -z "${GG_MIN_BUILD_GB:-}" && "${GG_BUILD_ON_BOX:-0}" != "1" ]]; then
    local pull_kb=""
    pull_kb="$(gg_target_pull_need_kb "$to_ref" "$TARGET_COMMIT" 2>/dev/null)" || pull_kb=""
    if [[ "$pull_kb" =~ ^[0-9]+$ && "$pull_kb" -gt 0 ]]; then
      say "  The new version needs about $((pull_kb / 1024)) MB of disk (images unpacked, sizes read from the registry, plus a margin)."
      if (( pull_kb > build_kb )); then
        build_kb="$pull_kb"
      else
        say "  The standard $((build_kb / 1024 / 1024)) GB is the minimum, so that is what is wanted."
      fi
    else
      say "  WARNING: could not read the image sizes from the registry, so the standard $((build_kb / 1024 / 1024)) GB is wanted."
    fi
  fi
  if ! gg_disk_check "$GG_SNAPSHOT_ROOT" "$docker_root" "$total_kb" "$build_kb"; then
    # Old build cache is the usual reason a server that looks roomy is
    # not. Offer to clear it (safe) and look again.
    if [[ "$CHECK_ONLY" == "1" ]]; then
      say "  Docker's build cache and unused images may take a lot of this. Without --check,"
      say "  the upgrade offers to clear them (containers, volumes and your data are never touched)."
    elif gg_ask "Clear Docker's build cache and unused images to make room? Your site and data are not touched."; then
      say "  clearing the build cache..."
      gg_prune_build_cache
      say "  looking again:"
      if gg_disk_check "$GG_SNAPSHOT_ROOT" "$docker_root" "$total_kb" "$build_kb"; then
        build_ok=1
      fi
    fi
  else
    build_ok=1
  fi
  if [[ "$build_ok" != "1" ]]; then
    if compgen -G "$GG_SNAPSHOT_ROOT/pre-upgrade-*" >/dev/null; then
      say "  Older safety copies take space too. Delete the ones you no longer need:"
      du -sh "$GG_SNAPSHOT_ROOT"/pre-upgrade-* 2>/dev/null | sed 's/^/    /' || true
    fi
    say "  To see what takes the space: docker system df. To clear Docker's build cache: docker builder prune -af."
    die "free some disk space and run this again. Nothing was changed. (If you know the new version fits in less than $(( (build_kb + 1048575) / 1024 / 1024 )) GB, run again with GG_MIN_BUILD_GB set lower.)"
  fi
  if [[ "$(gg_device_of "$GG_SNAPSHOT_ROOT")" == "$(gg_device_of "$docker_root")" ]]; then
    say "  note: the safety copy goes on the same disk as the site. It protects you from a bad upgrade, not from losing the disk. Keep your off-site backup as well."
  fi

  if [[ "$CHECK_ONLY" == "1" ]]; then
    say ""
    say "Check finished. Nothing was changed. Run without --check to upgrade."
    exit 0
  fi

  say ""
  say "The site will be offline while the data is copied and the new version installs,"
  say "usually 10 to 20 minutes, longer on a big database. If anything goes wrong, or you"
  say "press Ctrl-C, the safety copy is put back and you are on $from_desc again."
  gg_confirm

  # ---------------------------------------------------------------
  step 3 "Stopping the site and copying your data"
  local stamp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  GG_DIR="$GG_SNAPSHOT_ROOT/pre-upgrade-$stamp"
  mkdir -p "$GG_DIR"
  chmod 700 "$GG_DIR"
  GG_LOG="$GG_DIR/upgrade.log"
  gg_running_services > "$GG_DIR/running-services"
  gg_container_ids > "$GG_DIR/containers-before"
  cp infra/.env.prod "$GG_DIR/env.prod"
  chmod 600 "$GG_DIR/env.prod"
  # Keep the script that made this copy next to it, so the way back
  # still works when the checkout is back on an older release that has
  # no upgrade.sh. Each file must really be there: an empty helper
  # would only fail later, at the worst moment.
  if [[ -n "$SCRIPT_SRC" ]]; then cp "$SCRIPT_SRC" "$GG_DIR/upgrade.sh"; else git show "$TARGET_COMMIT:infra/upgrade.sh" > "$GG_DIR/upgrade.sh"; fi
  cp "$GG_LIB_FILE" "$GG_DIR/lib-upgrade.sh"
  [[ -s "$GG_DIR/upgrade.sh" && -s "$GG_DIR/lib-upgrade.sh" ]] || { rm -rf "$GG_DIR"; die "could not save the rollback helper. Nothing was changed."; }
  {
    echo "FROM_REF=$from_ref"
    echo "FROM_COMMIT=$from_commit"
    echo "TO_REF=$to_ref"
    echo "PROJECT=$GG_PROJECT"
    echo "CREATED=$stamp"
  } > "$GG_DIR/STATE"

  # From here a failure or an interruption must put the site back.
  trap '' HUP
  gg_write_marker copy
  GG_PHASE=copy
  say "  stopping the site"
  "${COMPOSE[@]}" --profile '*' stop >> "$GG_LOG" 2>&1 || die "could not stop the site. Nothing was changed."
  if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
    # The moment nothing writes to the database any more. A point-in-time
    # restore to just before it loses nothing; a time taken earlier would
    # lose everything written while the checks were running.
    # The database's own time is what a point-in-time restore uses, so it
    # is preferred; this server's clock is the fallback.
    local snap db_time db_count
    snap="$(gg_db_stop_snapshot)"
    if [[ -n "$snap" ]]; then
      db_time="${snap%%|*}"; db_time="${db_time/T/ }"; db_count="${snap##*|}"
      DB_STOPPED_AT="$db_time"
      echo "DB_MIGRATIONS_AT_STOP=$db_count" >> "$GG_DIR/STATE"
    else
      DB_STOPPED_AT="$(date -u '+%Y-%m-%d %H:%M:%S')"
      say "  could not read the database's own clock; using this server's clock instead"
    fi
    echo "DB_RESTORE_BEFORE=$DB_STOPPED_AT" >> "$GG_DIR/STATE"
    say "  the site stopped at $DB_STOPPED_AT UTC. To undo this upgrade's database changes, restore the database server to just before this time."
    echo "DB_RESTORE_BEFORE=$DB_STOPPED_AT" >> "$GG_LOG"
  fi
  say "  copying (this can take several minutes on a big database)..."
  if ! gg_bg gg_snapshot_volumes "$HELPER_IMAGE" "$GG_PROJECT" "$GG_DIR" "${GG_KEEP_VOLUMES[@]}" >> "$GG_LOG" 2>&1; then
    # A half-written copy is worth nothing, and on a full disk it would
    # keep the disk full for the database.
    cat "$GG_LOG" 2>/dev/null | tail -n 5 | sed 's/^/    /' || true
    say "  the copy failed (is the disk full?). Removing it and starting the site again."
    GG_PHASE=""
    local failed_dir="$GG_DIR" keep_list
    keep_list="$(mktemp)"
    GG_TMP+=("$keep_list")
    cp "$failed_dir/running-services" "$keep_list"
    GG_DIR=""
    rm -rf "$failed_dir"
    gg_start_previous "$keep_list" >/dev/null 2>&1 || true
    rm -f "$GG_MARKER"
    die "could not make the safety copy. The upgrade was not started and your site is running as before."
  fi
  gg_mark_complete "$GG_DIR"
  say "  safety copy saved and checked: $GG_DIR"
  gg_make_reserve "$GG_DIR" "${GG_RESERVE_MB:-256}"
  # The copy used disk too. Look again before building, while the way
  # back is still the cheap one: nothing has changed yet.
  if [[ "$(gg_free_kb "$docker_root")" -lt "$build_kb" ]]; then
    say "  less room is left for the build than the check found; clearing the build cache"
    gg_prune_build_cache
    if [[ "$(gg_free_kb "$docker_root")" -lt "$build_kb" ]]; then
      say "  free disk: $(( $(gg_free_kb "$docker_root") / 1024 )) MB, wanted about $((build_kb / 1024)) MB."
      die "not enough disk left to build the new version. Free some space and run this again (or set GG_MIN_BUILD_GB lower if you know the build fits). Nothing was changed."
    fi
  fi

  # ---------------------------------------------------------------
  step 4 "Installing $to_ref (downloading, building, updating the database)"
  say "      This is the long part. Details go to $GG_DIR/deploy.log"
  GG_PHASE=deploy
  gg_write_marker deploy
  git reset --hard --quiet "$TARGET_COMMIT"
  gg_run_deploy "$GG_DIR/deploy.log" "$to_ref"
  local deploy_rc="$GG_RC" problem=""

  # ---------------------------------------------------------------
  step 5 "Checking that everything came up"
  if [[ "$deploy_rc" -ne 0 ]]; then
    problem="the install step failed (code $deploy_rc). Last lines of the log:
$(tail -n 15 "$GG_DIR/deploy.log" 2>/dev/null | cut -c1-400 | sed 's/^/        /')"
  else
    local probs
    probs="$(gg_stack_problems)"
    if [[ -n "$probs" ]]; then
      problem="some services are not healthy:
        ${probs//$'\n'/$'\n        '}"
    else
      say "  all services are running"
      local doctor_after=0 new_fails
      bash infra/doctor.sh > "$GG_DIR/doctor-after.txt" 2>&1 || doctor_after=$?
      new_fails="$(comm -13 <(gg_doctor_fails "$doctor_tmp") <(gg_doctor_fails "$GG_DIR/doctor-after.txt") || true)"
      if [[ "$doctor_after" -ne 0 && ( -n "$new_fails" || ( "$doctor_before" -eq 0 && -z "$(gg_doctor_fails "$GG_DIR/doctor-after.txt")" ) ) ]]; then
        # One quiet retry: some checks (a public address answering)
        # fail for a moment right after a restart.
        say "  doctor.sh reported a problem; checking once more in a moment..."
        sleep "${GG_DOCTOR_RETRY_SLEEP:-45}"
        doctor_after=0
        bash infra/doctor.sh > "$GG_DIR/doctor-after.txt" 2>&1 || doctor_after=$?
        new_fails="$(comm -13 <(gg_doctor_fails "$doctor_tmp") <(gg_doctor_fails "$GG_DIR/doctor-after.txt") || true)"
      fi
      if [[ "$doctor_after" -eq 0 ]]; then
        say "  doctor.sh passes"
      elif [[ -n "$new_fails" || ( "$doctor_before" -eq 0 && -z "$(gg_doctor_fails "$GG_DIR/doctor-after.txt")" ) ]]; then
        problem="doctor.sh reports problems that were not there before:
$({ grep '^FAIL' "$GG_DIR/doctor-after.txt" || true; } | sed 's/^/        /')"
      else
        say "  doctor.sh still reports the problems it reported before; see $GG_DIR/doctor-after.txt"
      fi
    fi
  fi

  if [[ -n "$problem" ]]; then
    say ""
    say "The upgrade did not work: $problem"
    gg_save_failure_logs
    step 6 "Going back to $from_desc"
    local rrc=0
    gg_recover "$GG_DIR" 1 || rrc=$?
    if [[ "$rrc" -eq 4 ]]; then
      GG_PHASE=""
      rm -f "$GG_MARKER"
      # Stopped on purpose for the database step above: nothing broke here, so
      # there is no bug report to ask for.
      exit 4
    fi
    if [[ "$rrc" -eq 0 ]]; then
      GG_PHASE=""
      rm -f "$GG_MARKER"
      local back_ok=0
      bash infra/doctor.sh > "$GG_DIR/doctor-rollback.txt" 2>&1 || back_ok=$?
      say ""
      if [[ "$back_ok" -eq 0 ]]; then
        if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
          say "You are back on $from_desc and the site is healthy. The database was not changed."
        else
          say "You are back on $from_desc and the site is healthy. Nothing was lost."
        fi
      else
        say "You are back on $from_desc, but doctor.sh reports problems; see $GG_DIR/doctor-rollback.txt."
      fi
      say "Please open an issue and attach $GG_DIR/upgrade.log and $GG_DIR/deploy.log so we can fix the upgrade."
      say "(Look through them for anything private, such as host names, before you attach them.)"
      exit 2
    fi
    GG_PHASE=manual
    exit 3
  fi

  # ---------------------------------------------------------------
  step 6 "Starting optional services that were running before"
  gg_restart_services "$GG_DIR/running-services"

  GG_PHASE=""
  rm -f "$GG_MARKER"
  gg_release_reserve "$GG_DIR"
  step 7 "Done"
  say "  You are now on $(git describe --tags --match 'v[0-9]*' --always 2>/dev/null || echo "$to_ref")."
  say "  The safety copy is kept in $GG_DIR"
  say "  ($(du -sh "$GG_DIR" 2>/dev/null | cut -f1)). Once you are happy with the new version,"
  say "  delete it to get the space back:  rm -rf $GG_DIR"
  say "  To undo the upgrade later:        $(gg_rollback_cmd "$GG_DIR")"
  say "  (anything saved since the upgrade would be lost, except backup archives)"
}

main "$@"
exit $?
