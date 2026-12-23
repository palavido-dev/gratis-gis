#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Proof that the hourly file copy works end to end: the real
# infra/files-backup.sh and infra/files-restore.sh, a real file store
# (the Silo image the stack bundles) and an Azure Blob emulator
# (Azurite). Run in CI by .github/workflows/files-backup-azurite.yml.
#
#   bash infra/files-backup/azurite.files.test.sh
#
# Needs Docker and about 1 GB of disk. It starts two throwaway
# containers and removes them at the end. It never touches a stack that
# is running.
#
# What Azurite cannot prove (no Entra ID, no immutability policy, no
# soft delete, no versioning): managed identity sign-in and the storage
# account protections. Those are checked in a real subscription
# (docs/cloud/pitr-test-plan.md, part E).
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
expect() { # NAME ACTUAL EXPECTED
  if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1: got '$2', want '$3'"; fi
}

# The account name and key every Azurite instance has. They are public
# and only open the emulator.
ACCOUNT=devstoreaccount1
KEY=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw== # gitleaks:allow
AZURITE_IMAGE="${AZURITE_IMAGE:-mcr.microsoft.com/azure-storage/azurite@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec}"
SILO_IMAGE="${SILO_IMAGE:-pgsty/silo:RELEASE.2026-09-16T00-00-00Z@sha256:635197cb9f36d01bee221d34d1c7d7960f6a95c48b0b6c01d99cd13bdae51a46}"
AZURITE_PORT="${AZURITE_PORT:-10000}"
SILO=gg-files-test-silo
AZ=gg-files-test-azurite
BUCKET=gratisgis

export GFB_ENV_FILE="$tmp/env.files" GFB_PROD_ENV="$tmp/env.prod" GFB_STATE_DIR="$tmp/state" GFB_TMPDIR="$tmp"
export GFB_MINIO_CONTAINER="$SILO"
# shellcheck source=infra/files-backup/common.sh
. "$root/infra/files-backup/common.sh"

cleanup() {
  set +e
  docker rm -f -v "$SILO" "$AZ" >/dev/null 2>&1
  rm -rf "$tmp"
}
trap cleanup EXIT

docker rm -f -v "$SILO" "$AZ" >/dev/null 2>&1 || true

printf 'S3_BUCKET=%s\nMINIO_ROOT_USER=proofroot\nMINIO_ROOT_PASSWORD=proof-only-password-1\n' "$BUCKET" >"$GFB_PROD_ENV"
cat >"$GFB_ENV_FILE" <<ENVF
GG_FILES_AZURE_ACCOUNT=$ACCOUNT
GG_FILES_AZURE_CONTAINER=portalfiles
GG_FILES_AZURE_AUTH=key
GG_FILES_AZURE_SECRET=$KEY
GG_FILES_AZURE_ENDPOINT=http://127.0.0.1:$AZURITE_PORT/$ACCOUNT
ENVF

# 1. The two stores.
docker run -d --name "$SILO" \
  -e MINIO_ROOT_USER=proofroot -e MINIO_ROOT_PASSWORD=proof-only-password-1 \
  --entrypoint /usr/bin/silo "$SILO_IMAGE" server /data >/dev/null
docker run -d --name "$AZ" -p "127.0.0.1:${AZURITE_PORT}:10000" "$AZURITE_IMAGE" \
  azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck --disableTelemetry >/dev/null
silo_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$SILO" | awk '{print $1}')"
for _ in $(seq 1 60); do
  curl -fsS "http://$silo_ip:9000/minio/health/live" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://$silo_ip:9000/minio/health/live" >/dev/null || { echo "silo did not start"; docker logs "$SILO" | tail; exit 2; }
sleep 3

# A plain rclone for seeding and looking. Same image as the script uses.
cat >"$tmp/rc.env" <<RCENV
RCLONE_CONFIG_SRC_TYPE=s3
RCLONE_CONFIG_SRC_PROVIDER=Minio
RCLONE_CONFIG_SRC_ENV_AUTH=false
RCLONE_CONFIG_SRC_ENDPOINT=http://$silo_ip:9000
RCLONE_CONFIG_SRC_ACCESS_KEY_ID=proofroot
RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=proof-only-password-1
RCLONE_CONFIG_DST_TYPE=azureblob
RCLONE_CONFIG_DST_ACCOUNT=$ACCOUNT
RCLONE_CONFIG_DST_KEY=$KEY
RCLONE_CONFIG_DST_ENDPOINT=http://127.0.0.1:$AZURITE_PORT/$ACCOUNT
RCENV
chmod 600 "$tmp/rc.env"
rc() { gfb_rclone "$tmp/rc.env" -- "$@"; }
put() { # KEY CONTENT: write an object into the store
  printf '%s' "$2" | gfb_rclone "$tmp/rc.env" -i -- rcat "SRC:$BUCKET/$1"
}
store_keys() { rc lsf -R --files-only "SRC:$BUCKET" | LC_ALL=C sort | paste -sd, -; }
copy_keys() { rc lsf -R --files-only "DST:portalfiles" | LC_ALL=C sort | paste -sd, -; }

rc mkdir "SRC:$BUCKET"
rc mkdir "DST:portalfiles"

put feature-attachment/aaaaaaaa-0000-0000-0000-000000000001 "photo one"
put feature-attachment/aaaaaaaa-0000-0000-0000-000000000002 "photo two"
put item-file/bbbbbbbb-0000-0000-0000-000000000003 "a file"
expect "store has 3 objects" "$(store_keys | tr ',' '\n' | wc -l | tr -d ' ')" 3

# 1b. Setup makes a reader that can read the bucket and cannot change it.
bash "$root/infra/files-backup-setup.sh" >"$tmp/setup.out" 2>&1 && ok "setup made the read-only user" || { bad "setup"; cat "$tmp/setup.out"; }
reader_key="$(pitr_env_value "$GFB_ENV_FILE" GG_FILES_SRC_KEY)"
reader_secret="$(pitr_env_value "$GFB_ENV_FILE" GG_FILES_SRC_SECRET)"
expect "reader name stored" "$reader_key" "gg-files-reader"
sed -e "s/^RCLONE_CONFIG_SRC_ACCESS_KEY_ID=.*/RCLONE_CONFIG_SRC_ACCESS_KEY_ID=$reader_key/" \
  -e "s/^RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=.*/RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=$reader_secret/" "$tmp/rc.env" >"$tmp/reader.env"
chmod 600 "$tmp/reader.env"
reader() { gfb_rclone "$tmp/reader.env" "$@"; }
expect "reader can list" "$(reader -- lsf -R --files-only "SRC:$BUCKET" | wc -l | tr -d ' ')" 3
if printf x | reader -i -- rcat "SRC:$BUCKET/should-not-exist" >/dev/null 2>&1; then bad "reader can write"; else ok "reader cannot write"; fi
if reader -- deletefile "SRC:$BUCKET/item-file/bbbbbbbb-0000-0000-0000-000000000003" >/dev/null 2>&1; then bad "reader can delete"; else ok "reader cannot delete"; fi
expect "object survived the delete attempt" "$(rc cat "SRC:$BUCKET/item-file/bbbbbbbb-0000-0000-0000-000000000003")" "a file"

# 2. First run is a full pass and copies everything.
bash "$root/infra/files-backup.sh" >"$tmp/run1.out" 2>&1 || { bad "first run"; cat "$tmp/run1.out"; }
expect "all 3 copied" "$(copy_keys | tr ',' '\n' | wc -l | tr -d ' ')" 3
grep -q 'full pass' "$tmp/run1.out" && ok "first run was a full pass" || bad "first run was not a full pass"
grep -q '3 new file' "$tmp/run1.out" && ok "run counted 3 new files" || { bad "run counted wrong"; cat "$tmp/run1.out"; }
bash "$root/infra/files-backup.sh" --status --textfile "$tmp/status.prom" >"$tmp/st.out" 2>&1 && ok "status ok after a copy" || { bad "status after a copy"; cat "$tmp/st.out"; }
grep -q '^gg_files_backup_alert 0' "$tmp/status.prom" && ok "metrics: no alert" || bad "metrics: alert set"

# The copy ran with the reader key (the root key is not in the settings file).
grep -q proof-only-password "$GFB_ENV_FILE" && bad "root key in settings file" || ok "root key not in the settings file"

# 3. A new file and a deleted file: the new one is copied, the deleted
#    one stays in the copy.
put feature-attachment/aaaaaaaa-0000-0000-0000-000000000004 "photo four"
rc deletefile "SRC:$BUCKET/feature-attachment/aaaaaaaa-0000-0000-0000-000000000002"  # root key, as the portal would
bash "$root/infra/files-backup.sh" >"$tmp/run2.out" 2>&1 || { bad "second run"; cat "$tmp/run2.out"; }
grep -q 'recent files' "$tmp/run2.out" && ok "second run only looked at recent files" || bad "second run was not a quick run"
grep -q '1 new file' "$tmp/run2.out" && ok "second run copied only the new file" || { bad "second run count"; cat "$tmp/run2.out"; }
expect "deleted file is still in the copy" "$(copy_keys | grep -c 000000000002 || true)" 1
expect "new file is in the copy" "$(copy_keys | grep -c 000000000004 || true)" 1

# 4. A file already copied is not rewritten, even when the source changes.
put item-file/bbbbbbbb-0000-0000-0000-000000000003 "changed on the portal side"
bash "$root/infra/files-backup.sh" --full >/dev/null 2>&1 || bad "full run"
expect "copy keeps the first version" "$(rc cat "DST:portalfiles/item-file/bbbbbbbb-0000-0000-0000-000000000003")" "a file"

# 5. Restore after a database restore. The store lost the deleted photo;
#    the restored database still refers to it, and to one more key the copy never had.
printf 'feature-attachment/aaaaaaaa-0000-0000-0000-000000000002\nfeature-attachment/aaaaaaaa-0000-0000-0000-000000000009\n' >"$tmp/missing.txt"
set +e
bash "$root/infra/files-restore.sh" --missing "$tmp/missing.txt" --dry-run >"$tmp/r0.out" 2>&1
rc0=$?
set -e
expect "dry run exits 3 (one key is lost)" "$rc0" 3
expect "dry run restores nothing" "$(store_keys | grep -c 000000000002 || true)" 0
set +e
bash "$root/infra/files-restore.sh" --missing "$tmp/missing.txt" >"$tmp/r1.out" 2>&1
rc1=$?
set -e
expect "restore exits 3 (one key is lost)" "$rc1" 3
expect "deleted photo is back in the store" "$(rc cat "SRC:$BUCKET/feature-attachment/aaaaaaaa-0000-0000-0000-000000000002")" "photo two"
expect "the lost key is listed" "$(cat "$tmp/missing.txt.lost")" "feature-attachment/aaaaaaaa-0000-0000-0000-000000000009"

# 6. A restore never overwrites a live file.
expect "live file untouched by restore" "$(rc cat "SRC:$BUCKET/item-file/bbbbbbbb-0000-0000-0000-000000000003")" "changed on the portal side"

# 7. A total loss: wipe the store, restore everything.
rc delete "SRC:$BUCKET" --rmdirs >/dev/null 2>&1 || true
rc mkdir "SRC:$BUCKET"
bash "$root/infra/files-restore.sh" --all >"$tmp/r2.out" 2>&1 || { bad "restore --all"; cat "$tmp/r2.out"; }
expect "everything is back" "$(store_keys | tr ',' '\n' | wc -l | tr -d ' ')" 4

# 8. A broken destination fails the run and raises the alert.
sed -i 's/^GG_FILES_AZURE_SECRET=.*/GG_FILES_AZURE_SECRET=bm90LWEtcmVhbC1rZXk=/' "$GFB_ENV_FILE"
put feature-attachment/aaaaaaaa-0000-0000-0000-000000000005 "photo five"
if bash "$root/infra/files-backup.sh" >"$tmp/run3.out" 2>&1; then bad "run with a wrong key should fail"; else ok "run with a wrong key fails"; fi
if bash "$root/infra/files-backup.sh" --status --textfile "$tmp/status.prom" >"$tmp/st2.out" 2>&1; then bad "status should alert"; else ok "status alerts after a failed run"; fi
grep -q '^gg_files_backup_alert 1' "$tmp/status.prom" && ok "metrics: alert set" || bad "metrics: no alert"
grep -q 'not-a-real-key\|bm90LWEtcmVhbC1rZXk' "$tmp/run3.out" && bad "key printed" || ok "key not printed"

if [[ "$fails" -eq 0 ]]; then echo "all passed"; else echo "$fails failed"; exit 1; fi
