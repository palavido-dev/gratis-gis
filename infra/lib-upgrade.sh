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

# Check there is room for the safety copy and for the image builds.
# Prints what it found in plain words and returns 1 when short.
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
    echo "Disk space is fine: $((free_backup / 1024)) MB free for the copy, about $((need_backup / 1024)) MB needed."
  fi
  return "$ok"
}

# Copy volumes into <dir>, one tar each, and write <dir>/MANIFEST.
# Volumes that do not exist are skipped (a fresh install has none of
# the optional ones); the list that was copied is what MANIFEST says.
# Every tar is read back before this returns, so a half-written copy is
# never mistaken for a good one.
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

# Put every volume in <dir>/MANIFEST back the way it was copied: empty
# the volume, then unpack the tar into it.
# Usage: gg_restore_volumes <image> <dir>
gg_restore_volumes() {
  local image="$1" dir="$2" key vol
  [[ -s "$dir/MANIFEST" ]] || { echo "No MANIFEST in $dir." >&2; return 1; }
  while IFS=$'\t' read -r key vol; do
    [[ -z "$key" ]] && continue
    echo "  $key: restoring..."
    docker run --rm --user 0:0 --entrypoint sh \
      -v "$vol":/data -v "$dir":/in:ro "$image" \
      -c 'find /data -mindepth 1 -delete && tar -C /data --numeric-owner -xpf "/in/$0.tar"' \
      "$key" || return 1
  done < "$dir/MANIFEST"
}
