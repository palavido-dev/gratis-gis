#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Helpers for the hourly copy of the portal's file store
# (infra/files-backup.sh, infra/files-restore.sh). Functions only: nothing
# here calls docker or the network, so infra/files-backup/files-backup.test.sh
# can run them anywhere. Sourced, not run.
#
# The design is in docs/cloud/file-backup.md.

# shellcheck source=infra/pitr/lib-pitr.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../pitr" && pwd)/lib-pitr.sh"

# rclone, pinned by tag and digest. Bump both together.
GFB_RCLONE_IMAGE="${GFB_RCLONE_IMAGE:-rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134}"

# Alert thresholds, in seconds.
GFB_STALE_AFTER="${GFB_STALE_AFTER:-10800}" # no finished copy for 3 hours
# shellcheck disable=SC2034 # used by infra/files-backup.sh
GFB_FULL_EVERY_HOURS_DEFAULT=24

# gfb_val FILE VAR: the value of VAR in a settings file, read as text.
gfb_val() { pitr_env_value "$1" "$2"; }

# gfb_dest_type FILE: azure (the default) or s3.
gfb_dest_type() {
  local v
  v="$(gfb_val "$1" GG_FILES_DEST_TYPE)"
  printf '%s\n' "${v:-azure}"
}

# gfb_azure_auth FILE: msi (the default), key or sas.
gfb_azure_auth() {
  local v
  v="$(gfb_val "$1" GG_FILES_AZURE_AUTH)"
  printf '%s\n' "${v:-msi}"
}

# gfb_env_problems FILE: one line per problem in the settings file.
# Returns 1 when there is any.
gfb_env_problems() {
  local file="$1" bad=0 type auth var value v
  local -a required=()
  if [[ ! -f "$file" ]]; then
    echo "Missing $file. Copy infra/files-backup/files-backup.env.example to it and fill it in."
    return 1
  fi
  type="$(gfb_dest_type "$file")"
  case "$type" in
    azure)
      required=(GG_FILES_AZURE_ACCOUNT GG_FILES_AZURE_CONTAINER)
      auth="$(gfb_azure_auth "$file")"
      case "$auth" in
        msi) ;;
        key | sas) required+=(GG_FILES_AZURE_SECRET) ;;
        *)
          echo "GG_FILES_AZURE_AUTH in $file is '$auth'. Use msi, key or sas."
          bad=1
          ;;
      esac
      ;;
    s3) required=(GG_FILES_S3_ENDPOINT GG_FILES_S3_BUCKET GG_FILES_S3_KEY GG_FILES_S3_SECRET) ;;
    *)
      echo "GG_FILES_DEST_TYPE in $file is '$type'. Use azure or s3."
      return 1
      ;;
  esac
  for var in "${required[@]}"; do
    value="$(gfb_val "$file" "$var")"
    if [[ -z "$value" || "$value" == *CHANGE_ME* ]]; then
      echo "$var in $file is empty, missing or still a placeholder."
      bad=1
    fi
  done
  for var in GG_FILES_MAX_AGE GG_FILES_FULL_EVERY_HOURS GG_FILES_TRANSFERS; do
    v="$(gfb_val "$file" "$var")"
    [[ -z "$v" ]] && continue
    case "$var" in
      GG_FILES_MAX_AGE)
        [[ "$v" =~ ^[0-9]+[smhdwMy]$ ]] || { echo "$var in $file is '$v'. Use a number and a unit, such as 48h."; bad=1; }
        ;;
      *)
        [[ "$v" =~ ^[1-9][0-9]*$ ]] || { echo "$var in $file is '$v'. Use a whole number above zero."; bad=1; }
        ;;
    esac
  done
  return "$bad"
}

# gfb_dest_env FILE: the rclone settings for the remote named DST, as
# KEY=VALUE lines for docker's --env-file. Prints no secret anywhere
# else. With managed identity sign-in nothing secret exists.
gfb_dest_env() {
  local file="$1" type auth v
  type="$(gfb_dest_type "$file")"
  if [[ "$type" == azure ]]; then
    auth="$(gfb_azure_auth "$file")"
    echo "RCLONE_CONFIG_DST_TYPE=azureblob"
    echo "RCLONE_CONFIG_DST_ACCOUNT=$(gfb_val "$file" GG_FILES_AZURE_ACCOUNT)"
    # The copy writes blobs only. Without this rclone tries to create
    # the container first, which the identity may not (and need not) do.
    echo "RCLONE_CONFIG_DST_NO_CHECK_CONTAINER=true"
    case "$auth" in
      msi)
        echo "RCLONE_CONFIG_DST_USE_MSI=true"
        v="$(gfb_val "$file" GG_FILES_AZURE_MSI_CLIENT_ID)"
        [[ -n "$v" ]] && echo "RCLONE_CONFIG_DST_MSI_CLIENT_ID=$v"
        ;;
      key) echo "RCLONE_CONFIG_DST_KEY=$(gfb_val "$file" GG_FILES_AZURE_SECRET)" ;;
      sas) echo "RCLONE_CONFIG_DST_SAS_URL=$(gfb_val "$file" GG_FILES_AZURE_SECRET)" ;;
    esac
    v="$(gfb_val "$file" GG_FILES_AZURE_ENDPOINT)"
    [[ -n "$v" ]] && echo "RCLONE_CONFIG_DST_ENDPOINT=$v"
  else
    echo "RCLONE_CONFIG_DST_TYPE=s3"
    echo "RCLONE_CONFIG_DST_PROVIDER=$(gfb_val "$file" GG_FILES_S3_PROVIDER || true)"
    echo "RCLONE_CONFIG_DST_ENDPOINT=$(gfb_val "$file" GG_FILES_S3_ENDPOINT)"
    echo "RCLONE_CONFIG_DST_ACCESS_KEY_ID=$(gfb_val "$file" GG_FILES_S3_KEY)"
    echo "RCLONE_CONFIG_DST_SECRET_ACCESS_KEY=$(gfb_val "$file" GG_FILES_S3_SECRET)"
    v="$(gfb_val "$file" GG_FILES_S3_REGION)"
    [[ -n "$v" ]] && echo "RCLONE_CONFIG_DST_REGION=$v"
    echo "RCLONE_CONFIG_DST_NO_CHECK_BUCKET=true"
  fi
  return 0
}

# gfb_dest_path FILE: where on the DST remote the copy lives, as
# "DST:container/prefix". With a SAS URL the container is part of the
# URL, so only the prefix follows.
gfb_dest_path() {
  local file="$1" type prefix container
  type="$(gfb_dest_type "$file")"
  prefix="$(gfb_val "$file" GG_FILES_DEST_PREFIX)"
  prefix="${prefix#/}"
  prefix="${prefix%/}"
  if [[ "$type" == azure ]]; then
    if [[ "$(gfb_azure_auth "$file")" == sas ]]; then
      container=""
    else
      container="$(gfb_val "$file" GG_FILES_AZURE_CONTAINER)"
    fi
  else
    container="$(gfb_val "$file" GG_FILES_S3_BUCKET)"
  fi
  if [[ -n "$container" && -n "$prefix" ]]; then
    printf 'DST:%s/%s\n' "$container" "$prefix"
  else
    printf 'DST:%s%s\n' "$container" "$prefix"
  fi
}

# gfb_redact: hide anything that looks like a SAS signature or a key in
# text that is about to be printed (rclone errors can repeat a URL).
gfb_redact() {
  sed -E 's/(sig|sv|se|sp|key|secret)=[^&" ]+/\1=REDACTED/gI'
}

# gfb_state_get FILE KEY: a value from the state file (KEY=VALUE lines).
gfb_state_get() {
  local f="$1" k="$2" v=""
  [[ -f "$f" ]] && v="$(sed -n "s/^$k=//p" "$f" | tail -1)"
  printf '%s\n' "${v:-0}"
}

# gfb_full_due NOW LAST_FULL_SUCCESS EVERY_HOURS: succeed when a full
# pass is due. A partial pass only looks at recent files; the full pass
# is what catches anything it missed.
gfb_full_due() {
  local now="$1" last="$2" every="$3"
  ((last == 0 || now - last >= every * 3600))
}

# gfb_verdict NOW LAST_SUCCESS LAST_FULL LAST_RUN LAST_OK ENV_MTIME FULL_EVERY_HOURS
# One "ALERT ..." line per problem; returns 1 when any.
gfb_verdict() {
  local now="$1" last_success="$2" last_full="$3" last_run="$4" last_ok="$5" env_mtime="$6" every="$7"
  local status=0 full_limit=$((every * 3600 * 2 + 3600))
  if ((last_success == 0)); then
    # A new install has had no time for a first run.
    if ((now - env_mtime > GFB_STALE_AFTER)); then
      echo "ALERT no copy of the file store has ever finished. Run: sudo infra/files-backup.sh"
      status=1
    fi
  else
    if ((now - last_success > GFB_STALE_AFTER)); then
      echo "ALERT the last finished copy of the file store was $(((now - last_success) / 3600)) hours ago."
      status=1
    fi
    if ((last_full == 0 || now - last_full > full_limit)); then
      echo "ALERT no full pass of the file store has finished in $((full_limit / 3600)) hours. Only recent files are being checked."
      status=1
    fi
  fi
  if ((last_run > 0 && last_ok == 0)); then
    echo "ALERT the last copy of the file store failed. See: journalctl -u gg-files-backup.service -n 50"
    status=1
  fi
  return "$status"
}

# gfb_count PATTERN FILE: how many lines of FILE contain PATTERN (a
# fixed string). Always prints a number.
gfb_count() {
  local n
  n="$(grep -cF -- "$1" "$2" 2>/dev/null || true)"
  printf '%s\n' "${n:-0}"
}

# mc (the MinIO client), pinned by tag and digest. Used once, by
# infra/files-backup-setup.sh, to make the read-only user.
GFB_MC_IMAGE="${GFB_MC_IMAGE:-pgsty/mc:RELEASE.2026-08-04T00-00-00Z@sha256:b57234d21057175b6c3358509733128e35da330094aaacf37bf33348b11d1f92}"
GFB_READER_USER="${GFB_READER_USER:-gg-files-reader}"
GFB_READER_POLICY="${GFB_READER_POLICY:-gg-files-read}"

# gfb_reader_policy BUCKET: an S3 policy that can list and read one
# bucket and nothing else.
gfb_reader_policy() {
  cat <<POLICY
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::$1"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::$1/*"]
    }
  ]
}
POLICY
}

# gfb_set_var FILE VAR VALUE: set VAR=VALUE in a settings file, replacing
# an earlier line for VAR (commented or not) or adding one at the end.
gfb_set_var() {
  local file="$1" var="$2" value="$3" tmp
  tmp="$(mktemp "$file.XXXXXX")"
  grep -v -E "^#? ?${var}=" "$file" >"$tmp" || true
  printf '%s=%s\n' "$var" "$value" >>"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}
