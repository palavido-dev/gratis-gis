#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# After a database restore: list object keys the restored database
# refers to that the portal's file bucket (the S3-compatible store the
# portal keeps photos and uploads in, not the database backup
# repository) no longer has. Those are files deleted
# after the restore target. With bucket versioning they can be brought
# back (docs/cloud/restore-runbook.md, "Missing objects").
#
#   infra/pitr-missing-objects.sh --bucket-list keys.txt [--out missing.txt]
#
# keys.txt is every key in the portal's file bucket, one per line. The
# runbook shows how to make it with the aws CLI or rclone. This script
# reads the database only; it never writes to it or to the bucket.
#
# The key pattern is infra/pitr/lib-pitr.sh PITR_STORAGE_KEY_PATTERN. It
# must match STORAGE_KEY_REF_PATTERN in the portal (object-keys.ts); a
# test compares the two. A stale copy once matched none of the newer
# per-organisation keys and printed 0 referenced keys.
#
# Also every live key in storage_object, the table the portal keeps of the
# objects it stored (with the per-organisation layout), except the
# short-lived kinds nobody needs back: import uploads, data exports and the
# cached image embeddings.
#
# Covered: the prefixes the housekeeping orphan sweep manages
# (feature-attachment, item-file, item-tile-layer, item-point-cloud,
# map-icon, offline-package), found the same way that sweep finds them
# (apps/portal-api/src/admin/housekeeping.service.ts). Thumbnails,
# avatars and hero images are referenced as loose URLs and are not
# covered.
set -euo pipefail

# shellcheck source=infra/pitr/common.sh
. "$(cd "$(dirname "$0")" && pwd)/pitr/common.sh"

BUCKET_LIST="" OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bucket-list) BUCKET_LIST="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '4,20p' "$0"; exit 0 ;;
    *) echo "pitr-missing-objects: unknown argument $1" >&2; exit 1 ;;
  esac
done
if [[ ! -r "$BUCKET_LIST" ]]; then
  echo "pitr-missing-objects: pass --bucket-list FILE (every key in the bucket, one per line)." >&2
  exit 1
fi

referenced="$(mktemp)"
trap 'rm -f "$referenced"' EXIT

# Same sources and pattern as HousekeepingService.referencedStorageKeys.
# Every analysis_job is included here, not only unfinished ones: after
# a restore, being thorough costs nothing.
sql="$(cat <<'SQL'
SELECT storage_key FROM feature_attachment
UNION SELECT key FROM storage_object WHERE deleted_at IS NULL
  AND kind NOT IN ('ingest-upload', 'org-export', 'sam-embed')
UNION SELECT storage_key FROM feature_attachment_trash
UNION SELECT storage_key FROM map_icon_upload
UNION SELECT storage_ref FROM item WHERE storage_ref IS NOT NULL
UNION SELECT storage_key FROM offline_package WHERE storage_key IS NOT NULL
UNION SELECT k FROM (
  SELECT (regexp_matches(i.data_json::text, p, 'g'))[1] AS k FROM item i, pat
  UNION ALL
  SELECT (regexp_matches(s.data::text, p, 'g'))[1] FROM item_data_snapshot s, pat
  UNION ALL
  SELECT (regexp_matches(a.params::text, p, 'g'))[1] FROM analysis_job a, pat
  UNION ALL
  SELECT (regexp_matches(f.response::text, p, 'g'))[1] FROM form_submission f, pat
  UNION ALL
  SELECT (regexp_matches(o.attrs::text, p, 'g'))[1] FROM observation o, pat
    WHERE o.attrs IS NOT NULL AND o.attrs::text LIKE '%feature-attachment/%'
) u
SQL
)"
pattern="$PITR_STORAGE_KEY_PATTERN"

# Row-level security hides rows from a login without superuser or
# BYPASSRLS, and it does so silently: the answer would be 0 referenced
# files. The bundled database's login is a superuser, which skips it. Stop
# if this one is not, rather than report "nothing missing".
sees_all="$(docker exec -u postgres "$PITR_CONTAINER" sh -c 'psql -X -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user"' 2>/dev/null || true)"
if [[ "$sees_all" != "t" ]]; then
  echo "pitr-missing-objects: the database login cannot be shown to skip row-level security (superuser or BYPASSRLS)." >&2
  echo "  Its answer could be empty without any error. Run this against the bundled database as its own login." >&2
  exit 1
fi

docker exec -i -u postgres "$PITR_CONTAINER" sh -c 'psql -X -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  <<<"WITH pat AS (SELECT '$pattern'::text AS p) $sql;" >"$referenced"

if [[ -n "$OUT" ]]; then
  pitr_missing_keys "$referenced" "$BUCKET_LIST" >"$OUT"
  missing="$(wc -l <"$OUT")"
else
  missing_list="$(pitr_missing_keys "$referenced" "$BUCKET_LIST")"
  printf '%s\n' "$missing_list" | sed '/^$/d'
  missing="$(printf '%s\n' "$missing_list" | sed '/^$/d' | wc -l)"
fi
referenced_n="$(wc -l <"$referenced")"
bucket_n="$(sed '/^$/d' "$BUCKET_LIST" | wc -l)"
if [[ "$referenced_n" -eq 0 && "$bucket_n" -gt 0 ]]; then
  echo "pitr-missing-objects: WARNING: the database refers to 0 stored files but the bucket list has $bucket_n keys." >&2
  echo "  An empty 'missing' result does not mean nothing is missing here. Check that this is the restored database" >&2
  echo "  ($PITR_CONTAINER) and that it holds items and attachments before you trust it." >&2
fi
echo "pitr-missing-objects: import uploads, data exports and the embedding cache are not checked (short-lived, not worth restoring)." >&2
echo "pitr-missing-objects: $(wc -l <"$referenced") referenced keys, $missing missing from the bucket." >&2
