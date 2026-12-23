#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Tests for the hourly file copy: the helpers, and infra/files-backup.sh
# and infra/files-restore.sh run against a fake docker that records what
# it was asked to do. No docker, no network.
#
#   bash infra/files-backup/files-backup.test.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
yes() { if "${@:2}" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
no() { if "${@:2}" >/dev/null 2>&1; then bad "$1"; else ok "$1"; fi; }
has() {
  if grep -qF -- "$3" <<<"$2"; then ok "$1"; else
    echo "FAIL $1: wanted [$3] in:"; printf '     %s\n' "$2"; fails=$((fails + 1))
  fi
}
hasnt() {
  if grep -qF -- "$3" <<<"$2"; then
    echo "FAIL $1: did not want [$3] in:"; printf '     %s\n' "$2"; fails=$((fails + 1))
  else ok "$1"; fi
}

# shellcheck source=infra/files-backup/lib-files-backup.sh
. "$root/infra/files-backup/lib-files-backup.sh"

# --- settings file checks ---
f="$tmp/env"
out="$(gfb_env_problems "$tmp/none" || true)"
has "missing file" "$out" "Missing"
printf 'GG_FILES_AZURE_ACCOUNT=CHANGE_ME\nGG_FILES_AZURE_CONTAINER=files\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "placeholder refused" "$out" "GG_FILES_AZURE_ACCOUNT"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\n' >"$f"
yes "azure with msi needs no secret" gfb_env_problems "$f"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\nGG_FILES_AZURE_AUTH=key\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "key auth needs the secret" "$out" "GG_FILES_AZURE_SECRET"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\nGG_FILES_AZURE_AUTH=magic\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "unknown auth refused" "$out" "msi, key or sas"
printf 'GG_FILES_DEST_TYPE=ftp\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "unknown type refused" "$out" "azure or s3"
printf 'GG_FILES_DEST_TYPE=s3\nGG_FILES_S3_ENDPOINT=https://x\nGG_FILES_S3_BUCKET=b\nGG_FILES_S3_KEY=k\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "s3 needs the secret" "$out" "GG_FILES_S3_SECRET"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\nGG_FILES_MAX_AGE=forever\nGG_FILES_TRANSFERS=0\n' >"$f"
out="$(gfb_env_problems "$f" || true)"
has "bad max age refused" "$out" "GG_FILES_MAX_AGE"
has "zero transfers refused" "$out" "GG_FILES_TRANSFERS"

# --- destination settings ---
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\n' >"$f"
out="$(gfb_dest_env "$f")"
has "azure type" "$out" "RCLONE_CONFIG_DST_TYPE=azureblob"
has "msi on" "$out" "RCLONE_CONFIG_DST_USE_MSI=true"
has "container is not created" "$out" "RCLONE_CONFIG_DST_NO_CHECK_CONTAINER=true"
hasnt "no key with msi" "$out" "_KEY="
[[ "$(gfb_dest_path "$f")" == "DST:files" ]] && ok "azure path" || bad "azure path"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\nGG_FILES_DEST_PREFIX=/site1/\n' >"$f"
[[ "$(gfb_dest_path "$f")" == "DST:files/site1" ]] && ok "azure path with prefix" || bad "azure path with prefix: $(gfb_dest_path "$f")"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\nGG_FILES_AZURE_AUTH=sas\nGG_FILES_AZURE_SECRET=https://acct.blob.core.windows.net/files?sv=1&sig=abc\n' >"$f"
out="$(gfb_dest_env "$f")"
has "sas url" "$out" "RCLONE_CONFIG_DST_SAS_URL=https://acct.blob.core.windows.net/files?sv=1&sig=abc"
[[ "$(gfb_dest_path "$f")" == "DST:" ]] && ok "sas path has no container" || bad "sas path: $(gfb_dest_path "$f")"
printf 'GG_FILES_DEST_TYPE=s3\nGG_FILES_S3_ENDPOINT=https://x\nGG_FILES_S3_BUCKET=b\nGG_FILES_S3_KEY=k\nGG_FILES_S3_SECRET=s\n' >"$f"
out="$(gfb_dest_env "$f")"
has "s3 type" "$out" "RCLONE_CONFIG_DST_TYPE=s3"
[[ "$(gfb_dest_path "$f")" == "DST:b" ]] && ok "s3 path" || bad "s3 path"

# --- redaction ---
out="$(printf 'failed https://a.blob.core.windows.net/c?sv=2024&sig=SECRETSIG&se=x key=abc\n' | gfb_redact)"
hasnt "sas signature hidden" "$out" "SECRETSIG"
hasnt "key value hidden" "$out" "key=abc"

# --- when a full pass is due ---
yes "full pass due when never done" gfb_full_due 1000000 0 24
no "full pass not due after 2 hours" gfb_full_due 1000000 $((1000000 - 7200)) 24
yes "full pass due after 25 hours" gfb_full_due 1000000 $((1000000 - 90000)) 24

# --- verdict ---
now=1000000
out="$(gfb_verdict "$now" $((now - 600)) $((now - 3600)) $((now - 600)) 1 0 24 || true)"
[[ -z "$out" ]] && ok "healthy copy: no alert" || bad "healthy copy: $out"
out="$(gfb_verdict "$now" $((now - 20000)) $((now - 3600)) $((now - 20000)) 1 0 24 || true)"
has "stale copy alerts" "$out" "hours ago"
out="$(gfb_verdict "$now" $((now - 600)) $((now - 200000)) $((now - 600)) 1 0 24 || true)"
has "no full pass alerts" "$out" "no full pass"
out="$(gfb_verdict "$now" $((now - 600)) $((now - 3600)) $((now - 300)) 0 0 24 || true)"
has "failed run alerts" "$out" "last copy of the file store failed"
out="$(gfb_verdict "$now" 0 0 0 0 $((now - 100)) 24 || true)"
[[ -z "$out" ]] && ok "new install: grace period" || bad "new install: $out"
out="$(gfb_verdict "$now" 0 0 0 0 $((now - 50000)) 24 || true)"
has "never ran alerts after the grace period" "$out" "ever finished"

# --- the scripts, against a fake docker ---
mkdir -p "$tmp/bin"
cat >"$tmp/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# Records every call. `inspect` answers with an address; `run` copies the
# --env-file it was given, writes rclone-style log lines to stderr and
# exits with FAKE_RC. When FAKE_LIST is set, `lsf` prints that file.
echo "docker $*" >>"$FAKE_LOG"
case "$1" in
  inspect) echo "172.20.0.9 "; exit 0 ;;
  run)
    envf=""
    prev=""
    for a in "$@"; do [[ "$prev" == "--env-file" ]] && envf="$a"; prev="$a"; done
    [[ -n "$envf" ]] && cat "$envf" >>"$FAKE_ENVCAP"
    if [[ " $* " == *" lsf "* ]]; then
      [[ -n "${FAKE_LIST:-}" ]] && cat "$FAKE_LIST"
      exit 0
    fi
    for n in $(seq 1 "${FAKE_COPIED:-0}"); do
      echo '{"level":"info","msg":"Copied (new)","object":"feature-attachment/'"$n"'"}' >&2
    done
    if [[ "${FAKE_RC:-0}" != 0 ]]; then
      echo '{"level":"error","msg":"Failed to copy: https://a.blob.core.windows.net/c?sig=TOPSECRET denied"}' >&2
    fi
    exit "${FAKE_RC:-0}"
    ;;
esac
FAKE
chmod +x "$tmp/bin/docker"

export PATH="$tmp/bin:$PATH"
export FAKE_LOG="$tmp/docker.log" FAKE_ENVCAP="$tmp/envcap"
export GFB_ENV_FILE="$tmp/e.files" GFB_PROD_ENV="$tmp/e.prod" GFB_STATE_DIR="$tmp/state" GFB_TMPDIR="$tmp"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\n' >"$GFB_ENV_FILE"
printf 'S3_BUCKET=gratisgis\nMINIO_ROOT_USER=root\nMINIO_ROOT_PASSWORD=rootpw\n' >"$GFB_PROD_ENV"

: >"$FAKE_LOG"; : >"$FAKE_ENVCAP"
FAKE_COPIED=3 bash "$root/infra/files-backup.sh" >"$tmp/run1.out" 2>&1 && ok "first run succeeds" || { bad "first run succeeds"; cat "$tmp/run1.out"; }
run="$(grep '^docker run' "$FAKE_LOG" | tail -1)"
has "first run is a full pass" "$(cat "$tmp/run1.out")" "full pass"
has "host network" "$run" "--network host"
has "no capabilities" "$run" "--cap-drop ALL"
has "read-only root filesystem" "$run" "--read-only"
has "image pinned by digest" "$run" "@sha256:"
has "copies the bucket" "$run" "copy SRC:gratisgis DST:files"
has "never rewrites a stored file" "$run" "--ignore-existing"
has "regenerable cache left out" "$run" "--exclude sam-embed/**"
hasnt "never deletes at the destination" "$run" "delete"
hasnt "never syncs" "$run" " sync "
hasnt "full pass looks at everything" "$run" "--max-age"
hasnt "no key on the command line" "$run" "rootpw"
has "key goes in the env file" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=rootpw"
has "source is the container address" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_SRC_ENDPOINT=http://172.20.0.9:9000"
has "restore does not pass the Azure tier on" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_SRC_STORAGE_CLASS=STANDARD"
has "destination uses the identity" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_DST_USE_MSI=true"
has "counts the copied files" "$(cat "$tmp/run1.out")" "3 new file(s)"
leftover=0
for d in "$tmp"/gg-files.*; do [[ -e "$d" ]] && leftover=1; done
if [[ "$leftover" -eq 0 ]]; then ok "temp settings removed"; else bad "temp settings left behind"; fi

: >"$FAKE_LOG"
bash "$root/infra/files-backup.sh" >"$tmp/run2.out" 2>&1 && ok "second run succeeds" || bad "second run succeeds"
run="$(grep '^docker run' "$FAKE_LOG" | tail -1)"
has "second run only looks at recent files" "$run" "--max-age 48h"
has "second run is quick" "$(cat "$tmp/run2.out")" "recent files"

: >"$FAKE_LOG"
bash "$root/infra/files-backup.sh" --full >/dev/null 2>&1
run="$(grep '^docker run' "$FAKE_LOG" | tail -1)"
hasnt "--full ignores the age limit" "$run" "--max-age"

out="$(bash "$root/infra/files-backup.sh" --status --textfile "$tmp/status.prom" 2>&1 || true)"
has "status ok" "$out" "OK"
has "metrics written" "$(cat "$tmp/status.prom")" "gg_files_backup_alert 0"
has "metrics have the last success" "$(cat "$tmp/status.prom")" "gg_files_backup_last_success_timestamp_seconds"

# A failing run: status turns into an alert, no secret is printed.
set +e
FAKE_RC=1 bash "$root/infra/files-backup.sh" >"$tmp/run3.out" 2>&1
rc=$?
set -e
[[ "$rc" -eq 1 ]] && ok "failing copy exits 1" || bad "failing copy exits $rc"
hasnt "signature not printed" "$(cat "$tmp/run3.out")" "TOPSECRET"
has "failure said" "$(cat "$tmp/run3.out")" "FAILED"
set +e
out="$(bash "$root/infra/files-backup.sh" --status --textfile "$tmp/status.prom" 2>&1)"
rc=$?
set -e
[[ "$rc" -eq 1 ]] && ok "status exits 1 after a failure" || bad "status exits $rc after a failure"
has "status alert" "$out" "failed"
has "metrics show the alert" "$(cat "$tmp/status.prom")" "gg_files_backup_alert 1"
has "last_success is kept" "$(cat "$tmp/status.prom")" "gg_files_backup_last_run_ok 0"

# Bad settings: refused before docker is touched.
: >"$FAKE_LOG"
printf 'GG_FILES_AZURE_ACCOUNT=CHANGE_ME\n' >"$GFB_ENV_FILE"
set +e
bash "$root/infra/files-backup.sh" >"$tmp/run4.out" 2>&1
rc=$?
set -e
[[ "$rc" -eq 2 ]] && ok "bad settings exit 2" || bad "bad settings exit $rc"
[[ ! -s "$FAKE_LOG" ]] && ok "docker untouched on bad settings" || bad "docker called on bad settings"
printf 'GG_FILES_AZURE_ACCOUNT=acct\nGG_FILES_AZURE_CONTAINER=files\n' >"$GFB_ENV_FILE"

printf 'feature-attachment/a\nfeature-attachment/b\nitem-file/c\n' >"$tmp/copy.list"
# --- setup makes a read-only user and the copy then uses it ---
: >"$FAKE_LOG"; : >"$FAKE_ENVCAP"
bash "$root/infra/files-backup-setup.sh" >"$tmp/setup.out" 2>&1 && ok "setup runs" || { bad "setup runs"; cat "$tmp/setup.out"; }
has "setup makes the user" "$(cat "$FAKE_LOG")" "admin user add gg gg-files-reader"
has "setup attaches the policy" "$(cat "$FAKE_LOG")" "admin policy attach gg gg-files-read --user gg-files-reader"
has "setup key goes in the env file, not the command line of the run" "$(cat "$FAKE_ENVCAP")" "MC_HOST_gg=http://root:rootpw@172.20.0.9:9000"
has "reader key stored" "$(cat "$GFB_ENV_FILE")" "GG_FILES_SRC_KEY=gg-files-reader"
[[ "$(stat -c %a "$GFB_ENV_FILE")" == 600 ]] && ok "settings file is private" || bad "settings file mode $(stat -c %a "$GFB_ENV_FILE")"
policy="$(gfb_reader_policy gratisgis)"
has "policy can read" "$policy" "s3:GetObject"
hasnt "policy cannot write" "$policy" "s3:PutObject"
hasnt "policy cannot delete" "$policy" "s3:DeleteObject"
: >"$FAKE_ENVCAP"
bash "$root/infra/files-backup.sh" --full >/dev/null 2>&1
has "copy now reads with the reader key" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_SRC_ACCESS_KEY_ID=gg-files-reader"
hasnt "copy no longer holds the root key" "$(cat "$FAKE_ENVCAP")" "rootpw"
: >"$FAKE_ENVCAP"
printf 'feature-attachment/b\n' >"$tmp/m2.txt"
FAKE_LIST="$tmp/copy.list" bash "$root/infra/files-restore.sh" --missing "$tmp/m2.txt" >/dev/null 2>&1
has "restore writes with the root key" "$(cat "$FAKE_ENVCAP")" "RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=rootpw"

# --- restore ---
printf 'feature-attachment/b\nitem-file/c\nitem-file/zzz\n' >"$tmp/missing.txt"
: >"$FAKE_LOG"
set +e
FAKE_LIST="$tmp/copy.list" bash "$root/infra/files-restore.sh" --missing "$tmp/missing.txt" >"$tmp/r1.out" 2>&1
rc=$?
set -e
[[ "$rc" -eq 3 ]] && ok "restore exits 3 when some keys are in neither place" || bad "restore exit $rc"
has "restore counts" "$(cat "$tmp/r1.out")" "3 key(s) wanted, 2 in the copy, 1 not in the copy"
[[ "$(cat "$tmp/missing.txt.lost")" == "item-file/zzz" ]] && ok "lost keys listed" || bad "lost keys: $(cat "$tmp/missing.txt.lost")"
run="$(grep '^docker run' "$FAKE_LOG" | grep ' copy ' | tail -1)"
has "restore copies from the copy into the store" "$run" "copy DST:files SRC:gratisgis"
has "restore only the listed keys" "$run" "--files-from /in/found.txt"
has "restore never overwrites" "$run" "--ignore-existing"
hasnt "restore never deletes" "$run" "delete"
: >"$FAKE_LOG"
FAKE_LIST="$tmp/copy.list" bash "$root/infra/files-restore.sh" --all --dry-run >/dev/null 2>&1
run="$(grep '^docker run' "$FAKE_LOG" | tail -1)"
has "--all with --dry-run" "$run" "--dry-run"
has "--all restores everything" "$run" "copy DST:files SRC:gratisgis"
FAKE_LIST="$tmp/copy.list" bash "$root/infra/files-restore.sh" --list-store "$tmp/store.txt" >/dev/null 2>&1 && ok "list-store" || bad "list-store"
no "restore refuses no action" bash "$root/infra/files-restore.sh"

if [[ "$fails" -eq 0 ]]; then echo "all passed"; else echo "$fails failed"; exit 1; fi
