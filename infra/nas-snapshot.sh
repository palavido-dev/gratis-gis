#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Safety copy and restore for a GratisGIS app that was pasted into
# TrueNAS or Dockge (the paste-only NAS stack). Run it in the NAS shell,
# next to the Docker engine. It does not update anything: it is the
# "take a copy first, put it back if the update goes wrong" part of an
# upgrade. See docs/truenas.md, "Upgrading".
#
#   0. This script is not on the NAS and not in the app's containers.
#      In the NAS shell, in a folder you can write to, download it and
#      its helper from the release you are installing (v2.0.0 here):
#        B=https://raw.githubusercontent.com/palavido-dev/gratis-gis/v2.0.0/infra
#        curl -fsSLO $B/nas-snapshot.sh && curl -fsSLO $B/lib-upgrade.sh
#   1. Stop the app in the TrueNAS or Dockge screen.
#   2. sudo bash nas-snapshot.sh backup  --dir /mnt/tank/gratis-backups
#   3. Update (paste the new compose file, start the app).
#   If the update goes wrong:
#   4. Stop the app.
#   5. sudo bash nas-snapshot.sh restore --dir /mnt/tank/gratis-backups/pre-update-<date>
#   6. Paste the old compose file with GG_IMAGE_TAG pinned to the old
#      version, and start the app.
#
# Options:
#   --dir DIR        folder for the copy (backup) or the copy to use
#                    (restore). Pick a folder on a different pool or
#                    dataset than the app when you can.
#   --project NAME   the Docker Compose project name, normally the app
#                    name you gave in TrueNAS (gratis-gis). Found
#                    automatically when only one GratisGIS is installed.
#
# The app has to be stopped for both commands: a copy of a running
# database may not start, and restoring under a running one corrupts it.
# The helper functions are shared with infra/upgrade.sh.
set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }

# A copy of this script run on its own (downloaded, not from a
# checkout) needs the helper next to it.
here="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" && pwd)"
[[ -f "$here/lib-upgrade.sh" ]] || die "lib-upgrade.sh must sit next to this script. Download both files from the same release."
# shellcheck source=infra/lib-upgrade.sh
. "$here/lib-upgrade.sh"

# Volumes worth keeping. boot holds the generated passwords and keys.
KEEP=(boot pgdata miniodata portal-api-backups caddy-data)

main() {
  local cmd="${1:-}" dir="" project=""
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir) dir="${2:?--dir needs a folder}"; shift ;;
      --project) project="${2:?--project needs a name}"; shift ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  [[ "$cmd" == "backup" || "$cmd" == "restore" ]] || die "usage: sudo bash nas-snapshot.sh backup|restore --dir FOLDER [--project NAME]"
  [[ -n "$dir" ]] || die "give a folder with --dir, for example --dir /mnt/tank/gratis-backups"
  command -v docker >/dev/null || die "docker was not found. Run this in the NAS shell, as root (sudo)."
  docker info >/dev/null 2>&1 || die "cannot talk to Docker. Use sudo."

  if [[ -z "$project" ]]; then
    local found
    found="$(docker volume ls --filter label=com.docker.compose.volume=pgdata \
      --format '{{.Label "com.docker.compose.project"}}' | sort -u | sed '/^$/d')"
    case "$(printf '%s\n' "$found" | sed '/^$/d' | wc -l)" in
      0) die "no GratisGIS volumes found. Is this the NAS shell? Name the app with --project." ;;
      1) project="$found" ;;
      *) die "more than one app has a pgdata volume ($(tr '\n' ' ' <<<"$found")). Pick one with --project." ;;
    esac
  fi
  say "GratisGIS app: $project"

  if [[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$project")" ]]; then
    die "the app is still running. Stop it in the TrueNAS or Dockge screen first, then run this again."
  fi

  local image
  image="$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '/gratis-gis/postgres:' | head -n 1 || true)"
  [[ -n "$image" ]] || image="$(gg_helper_image postgres:17 alpine || true)"
  [[ -n "$image" ]] || die "no database image found on this machine to do the copy with. Start the app once, stop it, and try again."

  if [[ "$cmd" == "backup" ]]; then
    local total_kb=0 key vol kb out
    for key in "${KEEP[@]}"; do
      vol="$(gg_find_volume "$project" "$key")"
      [[ -z "$vol" ]] && continue
      kb="$(gg_volume_kb "$image" "$vol")"
      say "  $key: $((kb / 1024)) MB"
      total_kb=$((total_kb + kb))
    done
    mkdir -p "$dir" || die "cannot create $dir"
    gg_disk_check "$dir" "$dir" "$total_kb" 0 || die "free some space or pick another folder."
    out="$dir/pre-update-$(date -u +%Y%m%dT%H%M%SZ)"
    mkdir -p "$out"
    chmod 700 "$out"
    say "Copying to $out"
    if ! gg_snapshot_volumes "$image" "$project" "$out" "${KEEP[@]}"; then
      # A half-written copy is worth nothing and would fill the disk.
      rm -rf "$out"
      die "the copy failed (is the disk full?) and was removed. Nothing was changed on the app."
    fi
    {
      echo "PROJECT=$project"
      echo "CREATED=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    } > "$out/STATE"
    gg_mark_complete "$out"
    say ""
    say "Done. The copy is checked and complete: $out"
    say "Now update the app. To undo it later: stop the app, then"
    say "  bash $0 restore --dir $out"
  else
    gg_is_complete "$dir" || die "$dir is not a complete copy (no COMPLETE file). Give the pre-update-... folder of a finished backup."
    say "This replaces the app's data with the copy in $dir, made $(cat "$dir/COMPLETE")."
    say "Anything saved since the copy was made is lost, except backup archives made in Admin, Backup."
    local ans=""
    if [[ -r /dev/tty ]]; then
      printf 'Type yes to continue: ' > /dev/tty
      read -r ans < /dev/tty || ans=""
    fi
    [[ "$ans" == "yes" ]] || die "nothing was changed."
    gg_restore_volumes "$image" "$dir" || die "the restore failed part way. Do not start the app. Run restore again, or ask for help."
    say ""
    say "Done. Now paste the compose file of the OLD version (with GG_IMAGE_TAG set to that"
    say "version), and start the app."
  fi
}

main "$@"
