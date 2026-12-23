#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Docker helpers shared by infra/files-backup.sh and infra/files-restore.sh.
# Sourced, not run. Pure helpers live in lib-files-backup.sh.
#
# Why rclone runs on the host network. On Azure the identity that signs
# in to Blob storage is the VM's managed identity, and containers on the
# Docker networks are kept away from it on purpose (infra/azure/scripts/
# gg-imds-guard.sh drops their traffic to 169.254.169.254; only the
# postgres container is excepted). A container on a Docker network could
# not sign in, and an extra exception would give a third container the
# VM's identity. So the copy runs as a short-lived container with
# --network host, started by root from a systemd unit: its traffic never
# passes the guard's chain, the guard stays as it is, and nothing that
# runs in the stack can start such a container. The image is pinned by
# digest. The source store is reached by the address of its container on
# the Docker bridge, which the host can route to.

GFB_ROOT="${GFB_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
GFB_ENV_FILE="${GFB_ENV_FILE:-$GFB_ROOT/infra/.env.files-backup}"
GFB_PROD_ENV="${GFB_PROD_ENV:-$GFB_ROOT/infra/.env.prod}"
GFB_STATE_DIR="${GFB_STATE_DIR:-/var/lib/gratis-gis/files-backup}"
GFB_MINIO_CONTAINER="${GFB_MINIO_CONTAINER:-gratis-gis-prod-minio}"

# shellcheck source=infra/files-backup/lib-files-backup.sh
. "$GFB_ROOT/infra/files-backup/lib-files-backup.sh"

# gfb_src_bucket: the portal's file bucket.
gfb_src_bucket() {
  local b
  b="$(gfb_val "$GFB_PROD_ENV" S3_BUCKET)"
  printf '%s\n' "${b:-gratisgis}"
}

# gfb_src_env MODE: rclone settings for the remote SRC (the portal's
# file store) as KEY=VALUE lines. MODE is read (the hourly copy; a
# read-only key is enough and GG_FILES_SRC_KEY may name one) or write
# (a restore puts files back; GG_FILES_RESTORE_KEY may name a key).
gfb_src_env() {
  local mode="$1" ep key secret region external=0 ip prefix
  [[ "$(gfb_val "$GFB_PROD_ENV" STORAGE_MODE)" == external ]] && external=1
  if [[ "$mode" == write ]]; then prefix=GG_FILES_RESTORE; else prefix=GG_FILES_SRC; fi
  ep="$(gfb_val "$GFB_ENV_FILE" GG_FILES_SRC_ENDPOINT)"
  key="$(gfb_val "$GFB_ENV_FILE" "${prefix}_KEY")"
  secret="$(gfb_val "$GFB_ENV_FILE" "${prefix}_SECRET")"
  if [[ "$external" -eq 1 ]]; then
    [[ -z "$ep" ]] && ep="$(gfb_val "$GFB_PROD_ENV" S3_ENDPOINT)"
    [[ -z "$key" ]] && key="$(gfb_val "$GFB_PROD_ENV" S3_ACCESS_KEY)"
    [[ -z "$secret" ]] && secret="$(gfb_val "$GFB_PROD_ENV" S3_SECRET_KEY)"
    region="$(gfb_val "$GFB_PROD_ENV" S3_REGION)"
  else
    if [[ -z "$ep" ]]; then
      ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$GFB_MINIO_CONTAINER" 2>/dev/null | awk '{print $1}')"
      [[ -z "$ip" ]] && { echo "files-backup: container $GFB_MINIO_CONTAINER is not running, so there is no file store to copy." >&2; return 1; }
      ep="http://$ip:9000"
    fi
    [[ -z "$key" ]] && key="$(gfb_val "$GFB_PROD_ENV" MINIO_ROOT_USER)"
    [[ -z "$secret" ]] && secret="$(gfb_val "$GFB_PROD_ENV" MINIO_ROOT_PASSWORD)"
  fi
  if [[ -z "$ep" || -z "$key" || -z "$secret" ]]; then
    echo "files-backup: could not work out the file store address and key from $GFB_PROD_ENV. Set GG_FILES_SRC_ENDPOINT, GG_FILES_SRC_KEY and GG_FILES_SRC_SECRET in $GFB_ENV_FILE." >&2
    return 1
  fi
  echo "RCLONE_CONFIG_SRC_TYPE=s3"
  echo "RCLONE_CONFIG_SRC_PROVIDER=$([[ "$external" -eq 1 ]] && echo Other || echo Minio)"
  echo "RCLONE_CONFIG_SRC_ENV_AUTH=false"
  echo "RCLONE_CONFIG_SRC_ENDPOINT=$ep"
  echo "RCLONE_CONFIG_SRC_ACCESS_KEY_ID=$key"
  echo "RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY=$secret"
  [[ -n "${region:-}" ]] && echo "RCLONE_CONFIG_SRC_REGION=$region"
  echo "RCLONE_CONFIG_SRC_NO_CHECK_BUCKET=true"
  # A restore copies from Azure, whose blobs carry an access tier (Hot).
  # rclone would hand that to the store as its storage class, which a
  # MinIO-compatible store refuses (InvalidStorageClass). Say STANDARD.
  echo "RCLONE_CONFIG_SRC_STORAGE_CLASS=STANDARD"
  return 0
}

# gfb_tmpdir: a private directory for the settings handed to docker.
# Docker's --env-file keeps keys out of the process list and out of
# `docker inspect` of anything but this one short-lived container.
gfb_tmpdir() {
  local base="${GFB_TMPDIR:-/run}"
  [[ -d "$base" && -w "$base" ]] || base="${TMPDIR:-/tmp}"
  mktemp -d "$base/gg-files.XXXXXX"
}

# gfb_rclone ENVFILE [EXTRA docker args...] -- RCLONE_ARGS...
# One short-lived rclone container on the host network. Read-only root
# filesystem, no Linux capabilities, an unprivileged user.
gfb_rclone() {
  local envfile="$1"
  shift
  local -a extra=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    extra+=("$1")
    shift
  done
  [[ "${1:-}" == "--" ]] && shift
  docker run --rm --network host \
    --read-only --tmpfs /tmp:rw,size=128m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --user 65534:65534 -e HOME=/tmp \
    --env-file "$envfile" \
    "${extra[@]}" \
    "$GFB_RCLONE_IMAGE" "$@"
}
