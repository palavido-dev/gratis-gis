#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Copy the portal's photos and files to a second place, hourly. Opt-in:
# nothing happens until infra/.env.files-backup exists.
#
#   infra/files-backup.sh                  # one copy now (what the timer runs)
#   infra/files-backup.sh --full           # look at every file, not just recent ones
#   infra/files-backup.sh --status         # print health, exit 1 on any ALERT
#   infra/files-backup.sh --status --textfile /var/lib/gratis-gis/files-backup/status.prom
#
# It COPIES. It never deletes anything at the destination, so a file
# removed from the portal (or by someone who has taken over the server)
# stays in the copy. The destination is meant to be an Azure Blob
# container with a time-based immutability policy; any S3 store works
# too. Design, setup and restore: docs/cloud/file-backup.md.
#
# A normal run only looks at files changed in the last GG_FILES_MAX_AGE
# (48h by default), so it stays quick on a large store. A full pass,
# which lists everything on both sides, runs by itself every
# GG_FILES_FULL_EVERY_HOURS (24 by default) and catches anything the
# quick runs missed.
#
# Exit codes: 0 ok, 1 the copy failed or status has an ALERT, 2 bad
# settings or could not start.
set -euo pipefail

# shellcheck source=infra/files-backup/common.sh
. "$(cd "$(dirname "$0")" && pwd)/files-backup/common.sh"

MODE=run FORCE_FULL=0 TEXTFILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --full) FORCE_FULL=1; shift ;;
    --status) MODE=status; shift ;;
    --textfile) TEXTFILE="${2:-}"; shift 2 ;;
    -h|--help) sed -n '4,26p' "$0"; exit 0 ;;
    *) echo "files-backup: unknown argument $1" >&2; exit 2 ;;
  esac
done

STATE="$GFB_STATE_DIR/state"
EVERY="$(gfb_val "$GFB_ENV_FILE" GG_FILES_FULL_EVERY_HOURS)"
EVERY="${EVERY:-$GFB_FULL_EVERY_HOURS_DEFAULT}"

write_state() { # KEY=VALUE ... : merge into the state file
  local k v tmp
  mkdir -p "$GFB_STATE_DIR"
  tmp="$(mktemp "$GFB_STATE_DIR/state.XXXXXX")"
  [[ -f "$STATE" ]] && cp "$STATE" "$tmp"
  for kv in "$@"; do
    k="${kv%%=*}"
    v="${kv#*=}"
    sed -i "/^$k=/d" "$tmp"
    printf '%s=%s\n' "$k" "$v" >>"$tmp"
  done
  chmod 644 "$tmp"
  mv "$tmp" "$STATE"
}

write_textfile() { # NOW STATUS
  [[ -n "$TEXTFILE" ]] || return 0
  mkdir -p "$(dirname "$TEXTFILE")"
  {
    pitr_metric gg_files_backup_status_timestamp_seconds "$1"
    pitr_metric gg_files_backup_last_success_timestamp_seconds "$(gfb_state_get "$STATE" last_success)"
    pitr_metric gg_files_backup_last_full_timestamp_seconds "$(gfb_state_get "$STATE" last_full)"
    pitr_metric gg_files_backup_last_run_timestamp_seconds "$(gfb_state_get "$STATE" last_run)"
    pitr_metric gg_files_backup_last_run_ok "$(gfb_state_get "$STATE" last_ok)"
    pitr_metric gg_files_backup_last_objects_copied "$(gfb_state_get "$STATE" copied)"
    pitr_metric gg_files_backup_last_errors "$(gfb_state_get "$STATE" errors)"
    pitr_metric gg_files_backup_last_duration_seconds "$(gfb_state_get "$STATE" duration)"
    pitr_metric gg_files_backup_alert "$2"
  } >"$TEXTFILE.tmp"
  mv "$TEXTFILE.tmp" "$TEXTFILE"
}

if [[ "$MODE" == status ]]; then
  now="$(date -u +%s)"
  env_mtime="$(stat -c %Y "$GFB_ENV_FILE" 2>/dev/null || echo "$now")"
  status=0
  alerts="$(gfb_verdict "$now" "$(gfb_state_get "$STATE" last_success)" "$(gfb_state_get "$STATE" last_full)" \
    "$(gfb_state_get "$STATE" last_run)" "$(gfb_state_get "$STATE" last_ok)" "$env_mtime" "$EVERY")" || status=1
  age() { if (("$1" == 0)); then echo never; else echo "$(((now - $1) / 60)) min ago"; fi; }
  echo "last finished copy:  $(age "$(gfb_state_get "$STATE" last_success)")"
  echo "last full pass:      $(age "$(gfb_state_get "$STATE" last_full)")"
  echo "last run:            $(age "$(gfb_state_get "$STATE" last_run)"), $([[ "$(gfb_state_get "$STATE" last_ok)" == 1 ]] && echo ok || echo "not ok")"
  echo "files copied (last): $(gfb_state_get "$STATE" copied)"
  if [[ "$status" -eq 0 ]]; then echo OK; else printf '%s\n' "$alerts"; fi
  write_textfile "$now" "$status"
  exit "$status"
fi

# ---- one copy ----

if ! problems="$(gfb_env_problems "$GFB_ENV_FILE")"; then
  printf 'files-backup: %s\n' "$problems" >&2
  exit 2
fi
command -v docker >/dev/null 2>&1 || { echo "files-backup: docker is not installed." >&2; exit 2; }

mkdir -p "$GFB_STATE_DIR"
exec 9>"$GFB_STATE_DIR/lock"
if ! flock -n 9; then
  echo "files-backup: another copy is still running; skipping this one." >&2
  exit 0
fi

tmp="$(gfb_tmpdir)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"

start="$(date -u +%s)"
if ! gfb_src_env read >"$tmp/env" 2>"$tmp/src.err"; then
  cat "$tmp/src.err" >&2
  write_state "last_run=$start" "last_ok=0" "errors=1" "duration=0"
  exit 1
fi
gfb_dest_env "$GFB_ENV_FILE" >>"$tmp/env"
chmod 600 "$tmp/env"

full=0
if [[ "$FORCE_FULL" -eq 1 ]] || gfb_full_due "$start" "$(gfb_state_get "$STATE" last_full)" "$EVERY"; then
  full=1
fi
max_age="$(gfb_val "$GFB_ENV_FILE" GG_FILES_MAX_AGE)"
max_age="${max_age:-48h}"
transfers="$(gfb_val "$GFB_ENV_FILE" GG_FILES_TRANSFERS)"
transfers="${transfers:-8}"

# copy, never sync: nothing here removes anything at the destination.
# --ignore-existing: a stored file is never rewritten, so the copy of a
# file stays as it was first written (the destination may refuse
# rewrites outright).
args=(copy "SRC:$(gfb_src_bucket)" "$(gfb_dest_path "$GFB_ENV_FILE")"
  --ignore-existing --exclude 'sam-embed/**' --transfers "$transfers" --checkers 16
  --retries 3 --low-level-retries 5
  --use-json-log -v --stats 0)
if [[ "$full" -eq 0 ]]; then
  args+=(--max-age "$max_age" --no-traverse)
fi

echo "files-backup: $([[ "$full" -eq 1 ]] && echo "full pass" || echo "recent files (changed in the last $max_age)") ..."
rc=0
gfb_rclone "$tmp/env" -- "${args[@]}" >"$tmp/out" 2>"$tmp/log" || rc=$?
end="$(date -u +%s)"
copied="$(gfb_count '"msg":"Copied (new)"' "$tmp/log")"
errors="$(gfb_count '"level":"error"' "$tmp/log")"

if [[ "$rc" -eq 0 ]]; then
  upd=("last_run=$end" "last_ok=1" "last_success=$end" "copied=$copied" "errors=0" "duration=$((end - start))")
  [[ "$full" -eq 1 ]] && upd+=("last_full=$end")
  write_state "${upd[@]}"
  echo "files-backup: ok. $copied new file(s) copied in $((end - start)) s."
  exit 0
fi

write_state "last_run=$end" "last_ok=0" "copied=$copied" "errors=$((errors > 0 ? errors : 1))" "duration=$((end - start))"
echo "files-backup: FAILED (rclone exit $rc, $errors error line(s), $copied copied before it stopped). Last messages:" >&2
grep -F '"level":"error"' "$tmp/log" | tail -5 | sed -E 's/.*"msg":"([^"]*)".*/  \1/' | gfb_redact >&2 || true
tail -3 "$tmp/out" 2>/dev/null | gfb_redact >&2 || true
exit 1
