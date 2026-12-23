#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# One-time setup for the file copy with the bundled file store: make a
# user that can only list and read the portal's bucket, and put its key in
# infra/.env.files-backup as GG_FILES_SRC_KEY and GG_FILES_SRC_SECRET.
#
#   sudo infra/files-backup-setup.sh
#
# Without it the hourly copy would read the store with the root key from
# infra/.env.prod, and a rclone container with that key could delete the
# live files. With it, the copy cannot change the store at all. A restore
# still uses the root key (it has to write).
#
# Run it again to make a new key; the old one stops working. Not for an
# external S3 store (STORAGE_MODE=external): make a read-only key there
# with your provider and set GG_FILES_SRC_KEY and GG_FILES_SRC_SECRET.
set -euo pipefail

# shellcheck source=infra/files-backup/common.sh
. "$(cd "$(dirname "$0")" && pwd)/files-backup/common.sh"

if [[ ! -f "$GFB_ENV_FILE" ]]; then
  echo "files-backup-setup: create $GFB_ENV_FILE first (infra/files-backup/files-backup.env.example)." >&2
  exit 2
fi
if [[ "$(gfb_val "$GFB_PROD_ENV" STORAGE_MODE)" == external ]]; then
  echo "files-backup-setup: this install uses an external S3 store. Make a read-only key there and set GG_FILES_SRC_KEY and GG_FILES_SRC_SECRET." >&2
  exit 2
fi

root_user="$(gfb_val "$GFB_PROD_ENV" MINIO_ROOT_USER)"
root_pass="$(gfb_val "$GFB_PROD_ENV" MINIO_ROOT_PASSWORD)"
if [[ -z "$root_user" || -z "$root_pass" ]]; then
  echo "files-backup-setup: MINIO_ROOT_USER and MINIO_ROOT_PASSWORD are not set in $GFB_PROD_ENV." >&2
  exit 2
fi
# The key goes into an mc address, so characters that end a user name or
# password in a URL would break it. bootstrap.sh makes values without them.
if [[ "$root_user$root_pass" =~ [@/:\?#%\ ] ]]; then
  echo "files-backup-setup: the file store key in $GFB_PROD_ENV contains one of @ / : ? # % or a space, which setup cannot pass to mc. Set GG_FILES_SRC_KEY and GG_FILES_SRC_SECRET by hand with a read-only user you make yourself." >&2
  exit 2
fi
ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$GFB_MINIO_CONTAINER" 2>/dev/null | awk '{print $1}')"
if [[ -z "$ip" ]]; then
  echo "files-backup-setup: container $GFB_MINIO_CONTAINER is not running." >&2
  exit 1
fi

tmp="$(gfb_tmpdir)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
bucket="$(gfb_src_bucket)"
gfb_reader_policy "$bucket" >"$tmp/policy.json"
chmod 644 "$tmp/policy.json"
# mc reads the admin address and key from MC_HOST_<alias>, so no config
# file is written anywhere.
printf 'MC_HOST_gg=http://%s:%s@%s:9000\n' "$root_user" "$root_pass" "$ip" >"$tmp/mc.env"
chmod 600 "$tmp/mc.env"
secret="$(head -c 48 /dev/urandom | base64 | tr -d '/+=\n' | head -c 40)"

mc() {
  docker run --rm --network host --read-only --tmpfs /tmp:rw,size=32m \
    --cap-drop ALL --security-opt no-new-privileges:true --user 65534:65534 -e HOME=/tmp \
    --env-file "$tmp/mc.env" -v "$tmp/policy.json:/in/policy.json:ro" \
    --entrypoint mc "$GFB_MC_IMAGE" "$@"
}

# Write the new key to the settings file first. If a step below fails,
# the file and the store disagree until you run this script again, and the
# copy's status will say so; the other order leaves a store user whose key
# is nowhere. The secret is on mc's command line for a moment: only root
# on this host can see it.
gfb_set_var "$GFB_ENV_FILE" GG_FILES_SRC_KEY "$GFB_READER_USER"
gfb_set_var "$GFB_ENV_FILE" GG_FILES_SRC_SECRET "$secret"
trap 'rm -rf "$tmp"; echo "files-backup-setup: failed part way. Run it again; until then the copy may report a problem." >&2' ERR

# `policy create` is the newer spelling of `policy add`; `attach` of
# `policy set`. Try the new one first.
mc admin policy create gg "$GFB_READER_POLICY" /in/policy.json >/dev/null 2>&1 \
  || mc admin policy add gg "$GFB_READER_POLICY" /in/policy.json >/dev/null
mc admin user add gg "$GFB_READER_USER" "$secret" >/dev/null
mc admin policy attach gg "$GFB_READER_POLICY" --user "$GFB_READER_USER" >/dev/null 2>&1 \
  || mc admin policy set gg "$GFB_READER_POLICY" user="$GFB_READER_USER" >/dev/null
trap 'rm -rf "$tmp"' EXIT
trap - ERR

echo "files-backup-setup: user $GFB_READER_USER can now only read bucket $bucket. Its key is in $GFB_ENV_FILE (mode 600)."
echo "files-backup-setup: run infra/files-backup.sh --full to check it. Restores still use the root key."
