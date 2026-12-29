#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Runs infra/pitr-missing-objects.sh against a real Postgres through a fake
# docker, with the key shapes a current install stores (per-organisation
# keys in item.data_json and in storage_object, no rows in the direct
# columns). The first version printed 0 referenced keys for exactly that.
#
#   ADMIN_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:5432/postgres \
#     bash infra/pitr-missing-objects.pg.test.sh
set -euo pipefail
: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
DB=gg_missing_test
base="${ADMIN_DATABASE_URL%%\?*}"; server="${base%/*}"
adm() { psql "${server}/postgres" -X -v ON_ERROR_STOP=1 -At "$@"; }
trap 'adm -c "DROP DATABASE IF EXISTS $DB" >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
adm -c "DROP DATABASE IF EXISTS $DB" >/dev/null
adm -c "CREATE DATABASE $DB" >/dev/null
db() { psql "${server}/${DB}" -X -v ON_ERROR_STOP=1 -At "$@"; }
O=11111111-1111-4111-8111-111111111111
A=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
B=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
C=cccccccc-cccc-4ccc-8ccc-cccccccccccc
db -q <<SQL
CREATE TABLE feature_attachment(storage_key text);
CREATE TABLE feature_attachment_trash(storage_key text);
CREATE TABLE map_icon_upload(storage_key text);
CREATE TABLE item(storage_ref text, data_json jsonb);
CREATE TABLE offline_package(storage_key text);
CREATE TABLE item_data_snapshot(data jsonb);
CREATE TABLE analysis_job(params jsonb);
CREATE TABLE form_submission(response jsonb);
CREATE TABLE observation(attrs jsonb);
CREATE TABLE storage_object(key text, kind text, deleted_at timestamptz);
INSERT INTO item VALUES (NULL, '{"tiles":"item-tile-layer/o/$O/$A"}');
INSERT INTO storage_object VALUES ('item-tile-layer/o/$O/$A', 'item-tile-layer', NULL), ('item-file/o/$O/$B', 'item-file', NULL), ('item-file/o/$O/$C', 'item-file', now()),
  ('ingest-upload/o/$O/$C', 'ingest-upload', NULL), ('org-export/o/$O/$C', 'org-export', NULL), ('sam-embed/o/$O/$C/1.bin', 'sam-embed', NULL);
SQL
mkdir "$T/bin"
cat >"$T/bin/docker" <<FAKE
#!/usr/bin/env bash
# docker exec [-i] -u postgres NAME sh -c '...': run the same SQL here.
if [[ "\$*" == *rolsuper* ]]; then exec psql "${server}/${DB}" -X -At -c "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user"; fi
exec psql "${server}/${DB}" -X -v ON_ERROR_STOP=1 -At
FAKE
chmod +x "$T/bin/docker"
export PATH="$T/bin:$PATH"
printf 'item-tile-layer/o/%s/%s\n' "$O" "$A" >"$T/bucket"   # only the first one is still there
out="$("$HERE/pitr-missing-objects.sh" --bucket-list "$T/bucket" 2>"$T/err")"
[ "$out" = "item-file/o/$O/$B" ] || { cat "$T/err"; fail "expected only the live, missing key, got: $out"; }
grep -q '2 referenced keys, 1 missing' "$T/err" || { cat "$T/err"; fail "wrong counts"; }
echo "  ok  per-organisation keys from data_json and storage_object are found; a deleted ledger row and the short-lived kinds are not"
: >"$T/empty"
printf 'unrelated/x\n' >"$T/b2"
db -c "TRUNCATE item, storage_object"
"$HERE/pitr-missing-objects.sh" --bucket-list "$T/b2" 2>"$T/err" >/dev/null
grep -q 'WARNING: the database refers to 0 stored files' "$T/err" || fail "no warning on a zero count"
echo "  ok  a zero count with a non-empty bucket warns"
echo "pitr-missing-objects checks passed"
