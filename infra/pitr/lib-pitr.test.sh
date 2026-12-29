#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Pure helpers behind the continuous backup scripts. No docker.
#
#   bash infra/pitr/lib-pitr.test.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=infra/pitr/lib-pitr.sh
. "$root/infra/pitr/lib-pitr.sh"
fails=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
yes() { if "${@:2}" >/dev/null; then ok "$1"; else bad "$1"; fi; }
no() { if "${@:2}" >/dev/null; then bad "$1"; else ok "$1"; fi; }
has() {
  if grep -qF -- "$3" <<<"$2"; then ok "$1"; else
    echo "FAIL $1: wanted [$3] in:"; printf '     %s\n' "$2"; fails=$((fails + 1))
  fi
}

# Versions.
yes "same version" pitr_version_ge 2.59.3 2.59.3
yes "newer patch" pitr_version_ge 2.60.1 2.59.3
yes "newer minor beats bigger patch" pitr_version_ge 2.60.0 2.59.9
no "older patch" pitr_version_ge 2.59.2 2.59.3
no "trixie package" pitr_version_ge 2.55.1 2.59.3
yes "two parts" pitr_version_ge 3.0 2.59.3
no "not a version" pitr_version_ge abc 2.59.3

# Target time format.
yes "seconds and +00" pitr_valid_target '2026-11-24 14:05:00+00'
yes "minutes and +00:00" pitr_valid_target '2026-11-24 14:05+00:00'
yes "fraction and -08" pitr_valid_target '2026-11-24 14:05:00.123-08'
no "no zone" pitr_valid_target '2026-11-24 14:05:00'
no "zone name" pitr_valid_target '2026-11-24 14:05:00 PST'
no "T separator" pitr_valid_target '2026-11-24T14:05:00Z'
no "shell text" pitr_valid_target "2026-11-24 14:05:00+00'; rm -rf /"
no "empty" pitr_valid_target ''

now="$(date -u -d '2026-11-24 15:00:00+00' +%s)"
out="$(pitr_target_problem '2026-11-24 14:05:00+00' "$now" 14 || true)"
if [[ -z "$out" ]]; then ok "an hour ago is fine"; else bad "an hour ago is fine: $out"; fi
out="$(pitr_target_problem '2026-11-24 16:05:00+00' "$now" 14 || true)"
has "future refused" "$out" "is in the future"
out="$(pitr_target_problem '2026-11-01 14:05:00+00' "$now" 14 || true)"
has "past the window refused" "$out" "more than 14 days ago"
out="$(pitr_target_problem '2026-02-30 14:05:00+00' "$now" 14 || true)"
has "impossible date refused" "$out" "not a real date"
out="$(pitr_target_problem '2026-11-24 14:05' "$now" 14 || true)"
has "missing zone explained" "$out" "with a time zone"
out="$(pitr_target_problem '2026-11-24 09:05:00-05' "$now" 14 || true)"
if [[ -z "$out" ]]; then ok "other zone is converted"; else bad "other zone is converted: $out"; fi

# Env file.
out="$(pitr_env_problems "$tmp/nope" || true)"
has "missing env file" "$out" "Copy infra/pitr/pitr.env.example"
cp "$root/infra/pitr/pitr.env.example" "$tmp/example"
out="$(pitr_env_problems "$tmp/example" || true)"
has "template placeholders refused" "$out" "PGBACKREST_REPO1_S3_BUCKET in $tmp/example is empty or still a placeholder."
has "template passphrase refused" "$out" "PGBACKREST_REPO1_CIPHER_PASS in $tmp/example is empty or still a placeholder."
cat >"$tmp/good" <<'EOF'
# comment
PGBACKREST_REPO1_S3_ENDPOINT=s3.us-west-004.backblazeb2.com
PGBACKREST_REPO1_S3_REGION=us-west-004
PGBACKREST_REPO1_S3_BUCKET="example-pg"
PGBACKREST_REPO1_S3_KEY=keyid
export PGBACKREST_REPO1_S3_KEY_SECRET='secret'
PGBACKREST_REPO1_CIPHER_PASS=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab
EOF
if out="$(pitr_env_problems "$tmp/good")"; then ok "complete env file passes"; else bad "complete env file passes: $out"; fi
sed 's/^PGBACKREST_REPO1_CIPHER_PASS=.*/PGBACKREST_REPO1_CIPHER_PASS=short/' "$tmp/good" >"$tmp/short"
out="$(pitr_env_problems "$tmp/short" || true)"
has "short passphrase refused" "$out" "shorter than 32 characters"
grep -v S3_KEY_SECRET "$tmp/good" >"$tmp/nosecret"
out="$(pitr_env_problems "$tmp/nosecret" || true)"
has "missing variable named" "$out" "PGBACKREST_REPO1_S3_KEY_SECRET is not set"

# Repository type. No variable means s3, so a file from before Azure
# support is judged by the S3 rules.
if [[ "$(pitr_repo_type "$tmp/good")" == "s3" ]]; then ok "no type means s3"; else bad "no type means s3"; fi
out="$(pitr_repo_type "$tmp/nope")"
if [[ "$out" == "s3" ]]; then ok "missing file reads as s3"; else bad "missing file reads as s3: $out"; fi
{ cat "$tmp/good"; echo "PGBACKREST_REPO1_TYPE=gcs"; } >"$tmp/badtype"
out="$(pitr_env_problems "$tmp/badtype" || true)"
has "unknown type refused" "$out" "PGBACKREST_REPO1_TYPE in $tmp/badtype is 'gcs'. Use s3 or azure"
{ cat "$tmp/good"; echo "PGBACKREST_REPO1_TYPE=s3"; } >"$tmp/explicit"
if out="$(pitr_env_problems "$tmp/explicit")"; then ok "explicit s3 passes"; else bad "explicit s3 passes: $out"; fi

# Azure. The template is refused until it is filled in.
cp "$root/infra/pitr/pitr.env.azure.example" "$tmp/azexample"
if [[ "$(pitr_repo_type "$tmp/azexample")" == "azure" ]]; then ok "azure example reads as azure"; else bad "azure example reads as azure"; fi
out="$(pitr_env_problems "$tmp/azexample" || true)"
has "azure template account refused" "$out" "PGBACKREST_REPO1_AZURE_ACCOUNT in $tmp/azexample is empty or still a placeholder."
has "azure template passphrase refused" "$out" "PGBACKREST_REPO1_CIPHER_PASS in $tmp/azexample is empty or still a placeholder."
case "$out" in *S3_BUCKET*) bad "azure does not ask for S3 variables" ;; *) ok "azure does not ask for S3 variables" ;; esac
case "$out" in *AZURE_KEY\ *) bad "managed identity needs no key: $out" ;; *) ok "managed identity needs no key" ;; esac
cat >"$tmp/azgood" <<'EOF'
PGBACKREST_REPO1_TYPE=azure
PGBACKREST_REPO1_AZURE_ACCOUNT=ggbackups
PGBACKREST_REPO1_AZURE_CONTAINER=pgbackrest
PGBACKREST_REPO1_AZURE_KEY_TYPE=auto
PGBACKREST_REPO1_CIPHER_PASS=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab
EOF
if out="$(pitr_env_problems "$tmp/azgood")"; then ok "azure managed identity file passes"; else bad "azure managed identity file passes: $out"; fi
sed 's/KEY_TYPE=auto/KEY_TYPE=sas/' "$tmp/azgood" >"$tmp/azsas"
out="$(pitr_env_problems "$tmp/azsas" || true)"
has "sas needs a key" "$out" "PGBACKREST_REPO1_AZURE_KEY is not set"
echo "PGBACKREST_REPO1_AZURE_KEY='sv=2025&sig=abc'" >>"$tmp/azsas"
if out="$(pitr_env_problems "$tmp/azsas")"; then ok "sas with a key passes"; else bad "sas with a key passes: $out"; fi
grep -v KEY_TYPE "$tmp/azgood" >"$tmp/azdefault"
out="$(pitr_env_problems "$tmp/azdefault" || true)"
has "default key type is shared and needs a key" "$out" "PGBACKREST_REPO1_AZURE_KEY is not set"
sed 's/KEY_TYPE=auto/KEY_TYPE=token/' "$tmp/azgood" >"$tmp/azwrong"
out="$(pitr_env_problems "$tmp/azwrong" || true)"
has "unknown key type refused" "$out" "is 'token'. Use shared, sas or auto."
sed 's/^PGBACKREST_REPO1_CIPHER_PASS=.*/PGBACKREST_REPO1_CIPHER_PASS=short/' "$tmp/azgood" >"$tmp/azshort"
out="$(pitr_env_problems "$tmp/azshort" || true)"
has "azure short passphrase refused" "$out" "shorter than 32 characters"
if [[ "$(pitr_repo_label azure)" == "the Azure container" && "$(pitr_repo_label s3)" == "the bucket" ]]; then ok "repository labels"; else bad "repository labels"; fi

# Verdict. now=1000000; every input healthy first.
n=1000000
if out="$(pitr_verdict $n on 0 $n $((n - 30)) 0 $((n - 86400)) $((n - 3600)) false)"; then
  ok "healthy is quiet"
else
  bad "healthy is quiet: $out"
fi
out="$(pitr_verdict $n on 1 $((n - 30)) $((n - 30)) 0 $((n - 86400)) $((n - 3600)) false || true)"
if [[ -z "$out" ]]; then ok "one fresh waiting file is fine"; else bad "one fresh waiting file is fine: $out"; fi
out="$(pitr_verdict $n on 3 $((n - 700)) $((n - 700)) 0 $((n - 86400)) $((n - 3600)) false || true)"
has "stuck archive after 10 minutes" "$out" "3 WAL file(s) waiting; the oldest for 11 minutes"
out="$(pitr_verdict $n on 0 $n 0 0 $((n - 86400)) $((n - 3600)) false || true)"
if [[ -z "$out" ]]; then ok "quiet database with no waiting WAL does not alert"; else bad "quiet database: $out"; fi
out="$(pitr_verdict $n on 130 $((n - 120)) $((n - 120)) 0 $((n - 86400)) $((n - 3600)) false || true)"
has "big queue alerts before the time limit" "$out" "130 WAL files (2080 MiB) are waiting. pgBackRest starts dropping WAL at 8192 MiB"
out="$(pitr_verdict $n on 127 $((n - 120)) $((n - 120)) 0 $((n - 86400)) $((n - 3600)) false || true)"
if [[ -z "$out" ]]; then ok "queue under a quarter of the limit is quiet"; else bad "queue under limit: $out"; fi
out="$(pitr_verdict $n off 0 $n 0 0 $((n - 86400)) $((n - 3600)) false || true)"
has "archive_mode off" "$out" "archive_mode is 'off'"
out="$(pitr_verdict $n on 0 $n $((n - 600)) $((n - 10)) $((n - 86400)) $((n - 3600)) false || true)"
has "last attempt failed" "$out" "last archive attempt failed"
out="$(pitr_verdict $n on 0 $n $((n - 5)) $((n - 10)) $((n - 86400)) $((n - 3600)) false || true)"
if [[ -z "$out" ]]; then ok "failure followed by success is fine"; else bad "failure then success: $out"; fi
out="$(pitr_verdict $n on 0 $n $n 0 0 0 false || true)"
has "no full backup" "$out" "no full backup in the repository"
out="$(pitr_verdict $n on 0 $n $n 0 $((n - 9 * 86400)) $((n - 3600)) false || true)"
has "old full backup" "$out" "the last full backup is 216 hours old"
out="$(pitr_verdict $n on 0 $n $n 0 $((n - 86400)) $((n - 31 * 3600)) false || true)"
has "missed daily backup" "$out" "the last backup of any kind is 31 hours old"
out="$(pitr_verdict $n on 0 $n $n 0 $((n - 86400)) $((n - 3600)) true || true)"
has "backup errors" "$out" "page checksum or copy errors"

# Size jump.
yes "steady size" pitr_size_jump 5368709120 5905580032
yes "small database doubling is not news" pitr_size_jump 104857600 314572800
no "big jump" pitr_size_jump 2147483648 6442450944
yes "first full has nothing to compare" pitr_size_jump 0 6442450944

# Metrics.
has "metric with labels" "$(pitr_metric gg_x 3 'type="full"')" 'gg_x{type="full"} 3'
has "metric without labels" "$(pitr_metric gg_y 0)" 'gg_y 0'

# Missing objects.
printf 'item-file/b\nfeature-attachment/a\nmap-icon/c.png\nitem-file/b\n' >"$tmp/ref"
printf 'feature-attachment/a\nunrelated/x\n' >"$tmp/bucket"
out="$(pitr_missing_keys "$tmp/ref" "$tmp/bucket")"
if [[ "$out" == $'item-file/b\nmap-icon/c.png' ]]; then ok "missing keys listed once, sorted"; else bad "missing keys: [$out]"; fi
: >"$tmp/empty"
out="$(pitr_missing_keys "$tmp/empty" "$tmp/bucket")"
if [[ -z "$out" ]]; then ok "nothing referenced, nothing missing"; else bad "empty reference list: [$out]"; fi

# Pinned networks.
out="$(pitr_pinned_networks <<<'{"networks":{"gratis-net":{"name":"p_gratis-net","driver":"bridge"},"gg-script-net":{"name":"p_gg-script-net","ipam":{"config":[{"subnet":"172.19.0.0/16","gateway":"172.19.0.1","ip_range":"172.19.128.0/17"}]}},"x":{"name":"p_x","ipam":{"config":[{"subnet":"10.9.0.0/24"}]}}}}')"
if [[ "$out" == $'p_gg-script-net 172.19.0.0/16 172.19.0.1 172.19.128.0/17\np_x 10.9.0.0/24 - -' ]]; then ok "only networks with a pinned subnet are listed"; else bad "pinned networks: [$out]"; fi

# The key pattern must not drift from the portal's.
ts_pat="$(grep -A1 'export const STORAGE_KEY_REF_PATTERN' "$(dirname "$0")/../../apps/portal-api/src/storage/object-keys.ts" | sed -n '2p' | sed -E "s/^ *'//; s/';\$//; s/\\\\\\\\/\\\\/g")"
if [[ "$ts_pat" == "$PITR_STORAGE_KEY_PATTERN" ]]; then ok "key pattern matches the portal's"; else bad "key pattern drifted: [$ts_pat] vs [$PITR_STORAGE_KEY_PATTERN]"; fi

if [[ "$fails" -gt 0 ]]; then
  echo "$fails failure(s)"
  exit 1
fi
echo "all passed"
