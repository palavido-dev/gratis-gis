# SPDX-License-Identifier: AGPL-3.0-or-later
# shellcheck shell=bash
# Safety-copy helpers shared by infra/upgrade.sh (VPS stack) and
# infra/nas-snapshot.sh (TrueNAS and other paste-only stacks). Sourced,
# not run. Tested by infra/lib-upgrade.test.sh with a fake `docker`.
#
# A safety copy is one plain tar file per Docker volume, plus a
# MANIFEST that says which volume each file came from. Restoring wipes
# the volume and unpacks the tar into it, so the containers that use the
# volume do not have to be removed first. The stack must be stopped for
# both: copying a running database gives a copy that may not start.
#
# Every tar runs inside a throwaway container from an image already on
# the host (the database image), so nothing is pulled and nothing has to
# be installed on the host. It runs as root so file owners and modes
# survive the round trip.

# Print the first image in the argument list that exists on this host.
gg_helper_image() {
  local img
  for img in "$@"; do
    [[ -z "$img" ]] && continue
    if docker image inspect "$img" >/dev/null 2>&1; then
      printf '%s\n' "$img"
      return 0
    fi
  done
  return 1
}

# Name of the volume Compose made for a service volume, or nothing.
# The project name and the label are how Compose and Podman Compose
# record it, so this works whatever prefix the host gave the volume.
# Usage: gg_find_volume <project> <volume key, such as pgdata>
gg_find_volume() {
  docker volume ls -q \
    --filter "label=com.docker.compose.project=$1" \
    --filter "label=com.docker.compose.volume=$2" | head -n 1
}

# Size of a volume in KiB.
# Usage: gg_volume_kb <image> <volume>
gg_volume_kb() {
  docker run --rm --user 0:0 --entrypoint du -v "$2":/data:ro "$1" -sk /data \
    | awk '{print $1}'
}

# Free space in KiB where a path lives. Creates nothing.
gg_free_kb() {
  df -Pk "$1" | awk 'NR==2 {print $4}'
}

# The device a path lives on, so two paths on one disk can be added up.
gg_device_of() {
  df -P "$1" | awk 'NR==2 {print $1}'
}

# Keep a little disk back so the way back can always write its logs and
# start. The file is deleted first thing when something goes wrong.
# Best effort: on a disk that is already nearly full it is simply
# smaller or missing. Usage: gg_make_reserve <dir> <MB>
gg_make_reserve() {
  local dir="$1" mb="${2:-256}"
  [[ -d "$dir" ]] || return 0
  fallocate -l "${mb}M" "$dir/.reserve" 2>/dev/null \
    || dd if=/dev/urandom of="$dir/.reserve" bs=1M count="$mb" 2>/dev/null \
    || true
  return 0
}

gg_release_reserve() {
  [[ -n "${1:-}" ]] && rm -f "$1/.reserve" 2>/dev/null
  return 0
}

# Clear Docker's build cache and untagged images. Safe: it never touches
# containers, volumes, or images that are tagged or in use; the next
# build is only slower. Failures are ignored (Podman has no builder).
gg_prune_build_cache() {
  docker builder prune -af >/dev/null 2>&1 || true
  docker image prune -f >/dev/null 2>&1 || true
  return 0
}

# Run a command and append everything it prints to a log file, without
# ever failing because the log cannot be written (a full disk). The
# command's own exit code is the result.
# Usage: gg_logged <log> <command...>
gg_logged() {
  local log="$1"
  shift
  "$@" 2>&1 | gg_sink "$log"
}

gg_sink() {
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '%s\n' "$line" >> "$1" 2>/dev/null || true
  done
  return 0
}

# Check there is room for the safety copy and for the image builds.
# Prints what it found in plain words and returns 1 when short.
# The build figure has to cover more than the finished images: a layer
# is downloaded, unpacked, written to the build cache and exported, so
# the peak is a few times the final size (the point-cloud image alone
# peaks above 10 GB).
# Usage: gg_disk_check <backup dir> <docker root dir> <copy KiB> <build KiB>
gg_disk_check() {
  local backup_dir="$1" docker_root="$2" copy_kb="$3" build_kb="$4"
  local need_backup need_docker free_backup free_docker ok=0
  # A tar of a database is about as big as the volume. Ten percent on
  # top covers tar headers and a volume that grows while we work.
  need_backup=$((copy_kb + copy_kb / 10))
  need_docker="$build_kb"
  if [[ "$(gg_device_of "$backup_dir")" == "$(gg_device_of "$docker_root")" ]]; then
    need_backup=$((need_backup + need_docker))
    need_docker="$need_backup"
  fi
  free_backup="$(gg_free_kb "$backup_dir")"
  free_docker="$(gg_free_kb "$docker_root")"
  if (( free_backup < need_backup )); then
    echo "Not enough free disk for the safety copy in $backup_dir:"
    echo "  free $((free_backup / 1024)) MB, needed about $((need_backup / 1024)) MB."
    echo "  Free some space there, or point GG_SNAPSHOT_DIR at a bigger disk."
    ok=1
  fi
  if (( free_docker < need_docker )); then
    echo "Not enough free disk for building the new version in $docker_root:"
    echo "  free $((free_docker / 1024)) MB, needed about $((need_docker / 1024)) MB."
    ok=1
  fi
  if [[ "$ok" -eq 0 ]]; then
    if [[ "$(gg_device_of "$backup_dir")" == "$(gg_device_of "$docker_root")" ]]; then
      echo "Disk space is fine: $((free_backup / 1024)) MB free, about $((need_backup / 1024)) MB needed for the safety copy and the new images together."
    else
      echo "Disk space is fine: $((free_backup / 1024)) MB free for the safety copy (about $((need_backup / 1024)) MB needed), $((free_docker / 1024)) MB free for the new images (about $((need_docker / 1024)) MB needed)."
    fi
  fi
  return "$ok"
}

# Copy volumes into <dir>, one tar each, and write <dir>/MANIFEST.
# Volumes that do not exist are skipped (a fresh install has none of
# the optional ones); the list that was copied is what MANIFEST says.
# Every tar is read back before this returns, so a half-written copy is
# never mistaken for a good one. A copy is only usable once the caller
# has also run gg_mark_complete on the folder.
# Usage: gg_snapshot_volumes <image> <project> <dir> <volume key...>
gg_snapshot_volumes() {
  local image="$1" project="$2" dir="$3"
  shift 3
  local key vol copied=0
  : > "$dir/MANIFEST"
  for key in "$@"; do
    vol="$(gg_find_volume "$project" "$key")"
    if [[ -z "$vol" ]]; then
      echo "  $key: no such volume, skipped."
      continue
    fi
    echo "  $key: copying..."
    docker run --rm --user 0:0 --entrypoint tar \
      -v "$vol":/data:ro -v "$dir":/out "$image" \
      -C /data --numeric-owner -cpf "/out/$key.tar" . || return 1
    docker run --rm --user 0:0 --entrypoint tar \
      -v "$dir":/in:ro "$image" -tf "/in/$key.tar" >/dev/null || {
      echo "  $key: the copy cannot be read back." >&2
      return 1
    }
    printf '%s\t%s\n' "$key" "$vol" >> "$dir/MANIFEST"
    copied=$((copied + 1))
  done
  [[ "$copied" -gt 0 ]]
}

# A copy is complete only after it was fully written and read back.
# Restores and --rollback look for this file and ignore folders without.
gg_mark_complete() {
  date -u +%Y-%m-%dT%H:%M:%SZ > "$1/COMPLETE"
}

gg_is_complete() {
  [[ -f "$1/COMPLETE" && -s "$1/MANIFEST" ]]
}

# The newest complete copy under <root>, matching <glob>, or nothing.
# Usage: gg_latest_complete <root> <name glob>
gg_latest_complete() {
  local d latest=""
  while IFS= read -r d; do
    gg_is_complete "$d" && latest="$d"
  done < <(find "$1" -maxdepth 1 -type d -name "$2" 2>/dev/null | sort)
  [[ -n "$latest" ]] && printf '%s\n' "$latest"
  return 0
}

# Put every volume in <dir>/MANIFEST back the way it was copied.
#
# Nothing is changed until every archive has been read through once, so
# a moved, truncated or deleted tar can never leave an emptied volume.
# Each volume is then emptied and the tar unpacked into it, except the
# volumes named in GG_MERGE_VOLUMES (default portal-api-backups): those
# are only unpacked over, so backup archives made after the copy was
# taken are kept.
# Usage: gg_restore_volumes <image> <dir>
gg_restore_volumes() {
  local image="$1" dir="$2" key vol mode
  local merge=" ${GG_MERGE_VOLUMES-portal-api-backups} "
  [[ -s "$dir/MANIFEST" ]] || { echo "No MANIFEST in $dir." >&2; return 1; }
  # The image comes first: without it nothing can be unpacked, and that says
  # nothing about the copy.
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "  The helper image ($image) that unpacks the copy is not on this server. The copy itself was not checked." >&2
    echo "  Nothing was changed. Load or pull any image that has tar and sh, then run the rollback again with it set:" >&2
    echo "  GG_HELPER_IMAGE=<image> (the portal's own image works)." >&2
    return 1
  fi
  local out
  while IFS=$'\t' read -r key vol; do
    [[ -z "$key" ]] && continue
    if [[ ! -s "$dir/$key.tar" ]]; then
      echo "  $key: the saved copy ($dir/$key.tar) is missing or empty. Nothing was changed." >&2
      return 1
    fi
    out="$(docker run --rm --user 0:0 --entrypoint tar \
      -v "$dir":/in:ro "$image" -tf "/in/$key.tar" 2>&1 >/dev/null)" || {
      echo "  $key: the saved copy ($dir/$key.tar) cannot be read: ${out%%$'\n'*}. Nothing was changed." >&2
      return 1
    }
  done < "$dir/MANIFEST"
  while IFS=$'\t' read -r key vol; do
    [[ -z "$key" ]] && continue
    mode=replace
    [[ "$merge" == *" $key "* ]] && mode=merge
    echo "  $key: restoring..."
    docker run --rm --user 0:0 --entrypoint sh \
      -v "$vol":/data -v "$dir":/in:ro "$image" \
      -c 'tar -tf "/in/$0.tar" >/dev/null || exit 1
          if [ "$1" != merge ]; then find /data -mindepth 1 -delete || exit 1; fi
          tar -C /data --numeric-owner -xpf "/in/$0.tar"' \
      "$key" "$mode" || return 1
  done < "$dir/MANIFEST"
}
