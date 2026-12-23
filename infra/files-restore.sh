#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Put photos and files back from the hourly copy
# (infra/files-backup.sh). Restores only. It never deletes anything and
# never overwrites a file that is already in the portal's store.
#
#   infra/files-restore.sh --list-store OUT.txt
#       Write every key in the portal's store, one per line. This is the
#       list infra/pitr-missing-objects.sh needs after a database restore.
#   infra/files-restore.sh --missing MISSING.txt [--dry-run]
#       MISSING.txt is the output of pitr-missing-objects.sh: keys the
#       restored database refers to that the store does not have. Each key
#       found in the copy is copied back. Keys the copy does not have
#       either (files uploaded in the last hour before the failure, or
#       older than the copy's start) are written to MISSING.txt.lost
#       and listed at the end.
#   infra/files-restore.sh --all [--dry-run]
#       Copy back everything the copy holds. For a new, empty store after
#       the disk was lost. Start the stack first so the bucket exists.
#   infra/files-restore.sh --list-copy OUT.txt
#       Write every key in the copy.
#
# Steps in order, and how this lines up with a database restore to a
# time: docs/cloud/file-backup.md, "Restore".
#
# Writing into the store needs a key that may write. With the bundled
# store that is the root key from infra/.env.prod; set GG_FILES_RESTORE_KEY
# and GG_FILES_RESTORE_SECRET in infra/.env.files-backup to use another.
set -euo pipefail

# shellcheck source=infra/files-backup/common.sh
. "$(cd "$(dirname "$0")" && pwd)/files-backup/common.sh"

ACTION="" ARG="" DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --list-store | --list-copy | --missing) ACTION="${1#--}"; ARG="${2:-}"; shift 2 ;;
    --all) ACTION=all; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '4,32p' "$0"; exit 0 ;;
    *) echo "files-restore: unknown argument $1" >&2; exit 2 ;;
  esac
done
if [[ -z "$ACTION" ]]; then
  echo "files-restore: pass --list-store, --list-copy, --missing or --all (see --help)." >&2
  exit 2
fi
if [[ "$ACTION" =~ ^(list-store|list-copy|missing)$ && -z "$ARG" ]]; then
  echo "files-restore: --$ACTION needs a file name." >&2
  exit 2
fi
if ! problems="$(gfb_env_problems "$GFB_ENV_FILE")"; then
  printf 'files-restore: %s\n' "$problems" >&2
  exit 2
fi
if [[ "$ACTION" == missing && ! -r "$ARG" ]]; then
  echo "files-restore: cannot read $ARG." >&2
  exit 2
fi

tmp="$(gfb_tmpdir)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
mode="read"
if [[ "$ACTION" == missing || "$ACTION" == all ]]; then mode="write"; fi
gfb_src_env "$mode" >"$tmp/env"
gfb_dest_env "$GFB_ENV_FILE" >>"$tmp/env"
chmod 600 "$tmp/env"
bucket="$(gfb_src_bucket)"
transfers="$(gfb_val "$GFB_ENV_FILE" GG_FILES_TRANSFERS)"
transfers="${transfers:-8}"
dest="$(gfb_dest_path "$GFB_ENV_FILE")"

# Keys under the copy's prefix, relative to it, one per line.
list_remote() { gfb_rclone "$tmp/env" -- lsf -R --files-only "$1" 2>"$tmp/list.err" || {
  gfb_redact <"$tmp/list.err" >&2
  return 1
}; }

case "$ACTION" in
  list-store)
    list_remote "SRC:$bucket" >"$ARG"
    echo "files-restore: $(wc -l <"$ARG") key(s) in the store, written to $ARG." >&2
    ;;
  list-copy)
    list_remote "$dest" >"$ARG"
    echo "files-restore: $(wc -l <"$ARG") key(s) in the copy, written to $ARG." >&2
    ;;
  missing)
    list_remote "$dest" >"$tmp/copy.txt"
    sed '/^$/d' "$ARG" | LC_ALL=C sort -u >"$tmp/want.txt"
    LC_ALL=C sort -u "$tmp/copy.txt" >"$tmp/have.txt"
    LC_ALL=C comm -12 "$tmp/want.txt" "$tmp/have.txt" >"$tmp/found.txt"
    LC_ALL=C comm -23 "$tmp/want.txt" "$tmp/have.txt" >"$ARG.lost"
    found="$(wc -l <"$tmp/found.txt")" lost="$(wc -l <"$ARG.lost")"
    echo "files-restore: $(wc -l <"$tmp/want.txt") key(s) wanted, $found in the copy, $lost not in the copy." >&2
    if [[ "$found" -gt 0 ]]; then
      flags=()
      [[ "$DRY" -eq 1 ]] && flags+=(--dry-run)
      gfb_rclone "$tmp/env" -v "$tmp/found.txt:/in/found.txt:ro" -- \
        copy "$dest" "SRC:$bucket" --files-from /in/found.txt --ignore-existing \
        --transfers "$transfers" \
        "${flags[@]}" 2>&1 | gfb_redact | tail -5 >&2
    fi
    if [[ "$lost" -gt 0 ]]; then
      echo "files-restore: these $lost key(s) are in neither place (listed in $ARG.lost). The first 20:" >&2
      head -20 "$ARG.lost" >&2
      exit 3
    fi
    ;;
  all)
    flags=()
    [[ "$DRY" -eq 1 ]] && flags+=(--dry-run)
    gfb_rclone "$tmp/env" -- copy "$dest" "SRC:$bucket" --ignore-existing \
      --transfers "$transfers" --stats-one-line -v "${flags[@]}" 2>&1 | gfb_redact | tail -5 >&2
    ;;
esac
