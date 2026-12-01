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
# An install that is older than this script can fetch it and run it:
#
#   curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/upgrade.sh | bash
#   curl -fsSL .../infra/upgrade.sh | bash -s -- 2.0.0
#
# What it does, in order:
#   1. Looks at the server: Docker, the current and the new version.
#   2. Checks there is enough free disk for a safety copy and a build.
#   3. Stops the site and copies the database and the stored files.
#   4. Installs the new version (this is what ./infra/deploy.sh does).
#   5. Checks that everything came up (doctor.sh, migrations, restarts).
#   6. Starts any optional services that were running before.
#   7. Says what happened and where the safety copy is.
# If step 4 or 5 fails after the database could have been changed, it
# puts the safety copy back and reinstalls the old version by itself.
#
# Options (environment):
#   GRATIS_DIR=/opt/gratis-gis    where the install is (when run via curl)
#   GG_SNAPSHOT_DIR=/var/backups/gratisgis   where safety copies go
#   GG_MIN_BUILD_GB=6             free disk wanted for building images
#   GG_COMPOSE_PROJECT=gratis-gis-prod
#
# Flags: --yes (do not ask), --check, --rollback [dir],
#        --snapshot-dir DIR, --help.
#
# Everything runs inside main() so a partly downloaded copy of this
# script cannot run half of it, and so the script can safely replace
# the files it was started from while it works.
set -euo pipefail

GG_STEPS=7
GG_PROJECT="${GG_COMPOSE_PROJECT:-gratis-gis-prod}"
GG_SNAPSHOT_ROOT="${GG_SNAPSHOT_DIR:-/var/backups/gratisgis}"
# Volumes that hold things that cannot be rebuilt. The tile cache,
# geocoder, travel-time data, upload staging and point-cloud scratch
# volumes are skipped on purpose: deleting them only costs a rebuild.
GG_KEEP_VOLUMES=(pgdata miniodata portal-api-backups caddy-data)

# Absolute path of this file, taken before anything changes directory.
# Empty when the script is piped in from curl.
SCRIPT_SRC="$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)"
[[ -f "$SCRIPT_SRC" ]] || SCRIPT_SRC=""

say() { printf '%s\n' "$*"; }
step() { printf '\n[%s/%s] %s\n' "$1" "$GG_STEPS" "$2"; }
die() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOT'
Usage: upgrade.sh [version] [--check] [--yes] [--snapshot-dir DIR]
       upgrade.sh --rollback [safety copy folder]

  (no version)   upgrade to the newest release
  2.0.0          upgrade to that release
  --check        look at this server and change nothing
  --yes          do not ask before starting
  --rollback     put the last safety copy and the old version back
EOT
  exit 0
}

# Where the install lives: next to this script when it is inside a
# checkout, otherwise GRATIS_DIR, /opt/gratis-gis, or the current dir.
gg_find_root() {
  local src="$SCRIPT_SRC" d
  if [[ -n "$src" ]]; then
    d="$(cd "$(dirname "$src")/.." 2>/dev/null && pwd || true)"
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

# Run a command with its output going to a log file, and show only the
# "=== step ===" headers deploy.sh prints, so progress is readable.
# Sets GG_RC to the command's exit status.
gg_run_logged() {
  local log="$1" rcfile
  shift
  rcfile="$(mktemp)"
  { "$@" 2>&1 && echo 0 > "$rcfile" || echo "$?" > "$rcfile"; } \
    | tee -a "$log" \
    | grep --line-buffered -E '^=== ' | sed -u 's/^=== \(.*\) ===$/      \1/' || true
  GG_RC="$(cat "$rcfile")"
  rm -f "$rcfile"
}

# Services that were running, so optional ones (travel time) can be
# started again after the stack is rolled.
gg_running_services() {
  docker ps --filter "label=com.docker.compose.project=$GG_PROJECT" \
    --format '{{.Label "com.docker.compose.service"}}' | sort -u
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
        || say "      could not start $svc; start it with: docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod --profile '*' up -d $svc"
    fi
  done < "$listfile"
}

# Wait for the stack to settle, then report problems, one per line.
# Empty output means healthy.
gg_stack_problems() {
  local tries="${GG_HEALTH_TRIES:-24}" bad="" code
  while (( tries-- > 0 )); do
    bad="$("${COMPOSE[@]}" ps --all --format '{{.Service}} {{.State}}' 2>/dev/null \
      | awk '$2=="restarting" || $2=="dead" {print $1 " is " $2}' || true)"
    [[ -z "$bad" ]] && break
    sleep "${GG_HEALTH_SLEEP:-5}"
  done
  [[ -n "$bad" ]] && printf '%s\n' "$bad"
  code="$(docker inspect -f '{{.State.ExitCode}}' "${GG_PROJECT}-portal-migrate" 2>/dev/null || echo missing)"
  if [[ "$code" != "0" && "$code" != "missing" ]]; then
    echo "the database update (portal-migrate) failed with code $code"
  fi
  return 0
}

gg_load_lib() {
  local cand tmp
  for cand in "${SCRIPT_SRC:+$(dirname "$SCRIPT_SRC")/lib-upgrade.sh}" "$ROOT/infra/lib-upgrade.sh"; do
    [[ -n "$cand" ]] || continue
    if [[ -f "$cand" ]]; then
      # shellcheck source=infra/lib-upgrade.sh
      . "$cand"
      return 0
    fi
  done
  # Run from curl on an install that has no copy yet: take it from the
  # release being installed.
  tmp="$(mktemp)"
  if git show "$TARGET_COMMIT:infra/lib-upgrade.sh" > "$tmp" 2>/dev/null; then
    # shellcheck source=/dev/null
    . "$tmp"
    cp "$tmp" "$LIB_COPY_SRC"
    rm -f "$tmp"
    return 0
  fi
  rm -f "$tmp"
  die "this release does not contain the upgrade helper (infra/lib-upgrade.sh). Pick a newer release."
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

# Put the safety copy and the old version back. Used after a failed
# upgrade and by --rollback.
#   $1 snapshot dir   $2 1 when the database may have been changed
gg_rollback() {
  local dir="$1" restore_data="$2" prev_ref prev_commit log="$1/rollback.log"
  prev_ref="$(sed -n 's/^FROM_REF=//p' "$dir/STATE")"
  prev_commit="$(sed -n 's/^FROM_COMMIT=//p' "$dir/STATE")"
  [[ -n "$prev_ref" && -n "$prev_commit" ]] || { say "STATE file in $dir is incomplete."; return 1; }

  say "      stopping the site"
  "${COMPOSE[@]}" --profile '*' stop >> "$log" 2>&1 || true
  if [[ "$restore_data" == "1" ]]; then
    say "      putting your data back from the safety copy"
    gg_restore_volumes "$HELPER_IMAGE" "$dir" >> "$log" 2>&1 \
      || { say "      the restore failed; see $log"; return 1; }
  else
    say "      your data was not touched, so nothing to restore"
  fi
  cp "$dir/env.prod" infra/.env.prod
  chmod 600 infra/.env.prod
  say "      reinstalling $prev_ref"
  git reset --hard --quiet "$prev_commit"
  gg_run_logged "$log" env GG_DEPLOY_REEXEC=1 GG_REF="$prev_ref" bash infra/deploy.sh
  if [[ "$GG_RC" -ne 0 ]]; then
    say "      reinstalling $prev_ref failed (code $GG_RC); see $log"
    return 1
  fi
  gg_restart_services "$dir/running-services"
  return 0
}

manual_help() {
  local dir="$1"
  cat <<EOF

The automatic way back did not finish. Your safety copy is intact:
  $dir
Nothing in it has been changed or deleted. To try again by hand:
  1. Stop the site:   docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod --profile '*' stop
  2. Put the data back and reinstall the old version:
       bash $dir/upgrade.sh --rollback $dir
  3. If that fails too, open an issue and attach $dir/rollback.log
     and the output of ./infra/doctor.sh.
EOF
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

  ROOT="$(gg_find_root)" || die "cannot find a GratisGIS install. Run this from the install folder, or set GRATIS_DIR=/path/to/gratis-gis."
  cd "$ROOT"
  COMPOSE=(docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod)
  LIB_COPY_SRC="$(mktemp)"
  TARGET_COMMIT=""

  # --- single-runner lock, shared with deploy.sh ---
  # deploy.sh sees GG_DEPLOY_REEXEC plus an open fd 9 and does not try
  # to take the lock a second time.
  local lock="${GRATISGIS_LOCK_FILE:-/var/lock/gratisgis-deploy.lock}"
  mkdir -p "$(dirname "$lock")"
  exec 9>"$lock"
  flock -n 9 || die "another deploy or upgrade is running (lock $lock). Wait for it to finish."
  export GG_DEPLOY_REEXEC=1

  if [[ "$ROLLBACK" == "1" ]]; then
    gg_load_lib
    command -v docker >/dev/null || die "docker is not installed."
    [[ -z "$ROLLBACK_DIR" ]] && ROLLBACK_DIR="$(find "$GG_SNAPSHOT_ROOT" -maxdepth 1 -type d -name 'pre-upgrade-*' 2>/dev/null | sort | tail -n 1 || true)"
    [[ -n "$ROLLBACK_DIR" && -f "$ROLLBACK_DIR/STATE" ]] || die "no safety copy found in $GG_SNAPSHOT_ROOT. Give the folder: --rollback /path/to/pre-upgrade-..."
    HELPER_IMAGE="$(gg_helper_image gratis-gis-postgres:prod)" || die "the database image is missing, so the copy cannot be unpacked."
    say "Going back to $(sed -n 's/^FROM_REF=//p' "$ROLLBACK_DIR/STATE") using the safety copy in $ROLLBACK_DIR"
    say "Anything saved since that copy was made is lost."
    gg_confirm
    step 1 "Restoring"
    gg_rollback "$ROLLBACK_DIR" 1 || { manual_help "$ROLLBACK_DIR"; exit 3; }
    say ""
    say "Done. The site is back on the old version with the old data."
    exit 0
  fi

  # ---------------------------------------------------------------
  step 1 "Looking at this server"
  for bin in docker git flock; do
    command -v "$bin" >/dev/null || die "$bin is not installed."
  done
  docker info >/dev/null 2>&1 || die "cannot talk to Docker. Run this as root or as a user in the docker group."
  docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing."
  [[ -f infra/.env.prod ]] || die "infra/.env.prod is missing, so this does not look like a finished install. Run ./infra/bootstrap.sh first."
  [[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$GG_PROJECT")" ]] \
    || die "GratisGIS is not running here (no containers in project $GG_PROJECT). Start it with ./infra/deploy.sh first, then upgrade."

  local from_desc from_ref from_commit
  from_desc="$(git describe --tags --always 2>/dev/null || echo unknown)"
  from_commit="$(git rev-parse HEAD)"
  from_ref="$(git describe --tags --exact-match HEAD 2>/dev/null || true)"
  [[ -n "$from_ref" ]] || from_ref="$from_commit"
  if [[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    say "  note: files in $ROOT were edited by hand. The upgrade replaces them with the release's copy."
  fi

  git fetch --quiet --tags origin || die "cannot reach the code repository (git fetch failed). Check this server's internet access."
  local to_ref
  if [[ -n "${GG_REF:-}" ]]; then
    to_ref="$GG_REF"
  elif [[ -n "$TARGET_ARG" ]]; then
    if [[ "$TARGET_ARG" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then to_ref="v${TARGET_ARG#v}"; else to_ref="$TARGET_ARG"; fi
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
  HELPER_IMAGE="$(gg_helper_image gratis-gis-postgres:prod)" \
    || die "the database image (gratis-gis-postgres:prod) is not on this server, so a safety copy cannot be made. Run ./infra/deploy.sh once, then try again."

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
  bash infra/doctor.sh > "$doctor_tmp" 2>&1 || doctor_before=$?
  if [[ "$doctor_before" -eq 0 ]]; then
    say "  The site is healthy now."
  else
    say "  doctor.sh already reports problems before the upgrade:"
    grep '^FAIL' "$doctor_tmp" | sed 's/^/    /' || true
    say "  The upgrade can still go ahead, but a failed health check afterwards will not undo it."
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
  local docker_root build_kb
  docker_root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  [[ -d "$docker_root" ]] || docker_root="$GG_SNAPSHOT_ROOT"
  build_kb=$(( ${GG_MIN_BUILD_GB:-6} * 1024 * 1024 ))
  gg_disk_check "$GG_SNAPSHOT_ROOT" "$docker_root" "$total_kb" "$build_kb" \
    || die "free some disk space and run this again. Nothing was changed."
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
  say "usually 10 to 20 minutes, longer on a big database. If anything goes wrong the"
  say "safety copy is put back automatically and you are on $from_desc again."
  gg_confirm

  # ---------------------------------------------------------------
  step 3 "Stopping the site and copying your data"
  local stamp dir
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$GG_SNAPSHOT_ROOT/pre-upgrade-$stamp"
  mkdir -p "$dir"
  chmod 700 "$dir"
  gg_running_services > "$dir/running-services"
  cp infra/.env.prod "$dir/env.prod"
  chmod 600 "$dir/env.prod"
  # Keep the script that made this copy next to it, so the way back
  # still works when the checkout is back on an older release that has
  # no upgrade.sh.
  [[ -z "$SCRIPT_SRC" ]] || cp "$SCRIPT_SRC" "$dir/upgrade.sh"
  [[ -s "$dir/upgrade.sh" ]] || git show "$TARGET_COMMIT:infra/upgrade.sh" > "$dir/upgrade.sh"
  if [[ -n "$SCRIPT_SRC" && -f "$(dirname "$SCRIPT_SRC")/lib-upgrade.sh" ]]; then
    cp "$(dirname "$SCRIPT_SRC")/lib-upgrade.sh" "$dir/lib-upgrade.sh"
  else
    cp "$LIB_COPY_SRC" "$dir/lib-upgrade.sh" 2>/dev/null || git show "$TARGET_COMMIT:infra/lib-upgrade.sh" > "$dir/lib-upgrade.sh"
  fi
  {
    echo "FROM_REF=$from_ref"
    echo "FROM_COMMIT=$from_commit"
    echo "TO_REF=$to_ref"
    echo "PROJECT=$GG_PROJECT"
    echo "CREATED=$stamp"
  } > "$dir/STATE"

  say "  stopping the site"
  "${COMPOSE[@]}" --profile '*' stop >> "$dir/upgrade.log" 2>&1 \
    || die "could not stop the site. Nothing was changed."
  if ! gg_snapshot_volumes "$HELPER_IMAGE" "$GG_PROJECT" "$dir" "${GG_KEEP_VOLUMES[@]}"; then
    say "  the copy failed. Starting the site again; nothing was changed."
    "${COMPOSE[@]}" --profile '*' start >> "$dir/upgrade.log" 2>&1 || true
    gg_restart_services "$dir/running-services"
    die "could not make the safety copy ($dir). The upgrade was not started."
  fi
  say "  safety copy saved and checked: $dir"

  # ---------------------------------------------------------------
  step 4 "Installing $to_ref (downloading, building, updating the database)"
  say "      This is the long part. Details go to $dir/upgrade.log"
  git reset --hard --quiet "$TARGET_COMMIT"
  gg_run_logged "$dir/upgrade.log" env GG_REF="$to_ref" bash infra/deploy.sh
  local deploy_rc="$GG_RC" reached_up=0 problem=""
  grep -q '^=== Bringing up stack ===' "$dir/upgrade.log" && reached_up=1

  # ---------------------------------------------------------------
  step 5 "Checking that everything came up"
  if [[ "$deploy_rc" -ne 0 ]]; then
    problem="the install step failed (code $deploy_rc). Last lines of the log:
$(tail -n 15 "$dir/upgrade.log" | sed 's/^/        /')"
  else
    local probs
    probs="$(gg_stack_problems)"
    if [[ -n "$probs" ]]; then
      problem="some services are not healthy:
        ${probs//$'\n'/$'\n        '}"
    else
      say "  all services are running"
      local doctor_after=0
      bash infra/doctor.sh > "$dir/doctor-after.txt" 2>&1 || doctor_after=$?
      if [[ "$doctor_after" -eq 0 ]]; then
        say "  doctor.sh passes"
      elif [[ "$doctor_before" -eq 0 ]]; then
        problem="doctor.sh reports problems that were not there before:
$(grep '^FAIL' "$dir/doctor-after.txt" | sed 's/^/        /')"
      else
        say "  doctor.sh still reports problems (it did before too); see $dir/doctor-after.txt"
      fi
    fi
  fi

  if [[ -n "$problem" ]]; then
    printf '\nThe upgrade did not work: %s\n' "$problem"
    step 6 "Going back to $from_desc"
    if gg_rollback "$dir" "$reached_up"; then
      local back_ok=0
      bash infra/doctor.sh > "$dir/doctor-rollback.txt" 2>&1 || back_ok=$?
      say ""
      if [[ "$back_ok" -eq 0 ]]; then
        say "You are back on $from_desc and the site is healthy. Nothing was lost."
      else
        say "You are back on $from_desc, but doctor.sh reports problems; see $dir/doctor-rollback.txt."
      fi
      say "Please open an issue and attach $dir/upgrade.log so we can fix the upgrade."
      exit 2
    fi
    manual_help "$dir"
    exit 3
  fi

  # ---------------------------------------------------------------
  step 6 "Starting optional services that were running before"
  gg_restart_services "$dir/running-services"

  step 7 "Done"
  say "  You are now on $(git describe --tags --always 2>/dev/null || echo "$to_ref")."
  say "  The safety copy is kept in $dir"
  say "  ($(du -sh "$dir" 2>/dev/null | cut -f1)). Once you are happy with the new version,"
  say "  delete it to get the space back:  rm -rf $dir"
  say "  To undo the upgrade later:        bash $dir/upgrade.sh --rollback $dir"
  say "  (anything saved since the upgrade would be lost)"
}

main "$@"
exit $?
