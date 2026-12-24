#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Compare Key Vault with the env files, changing nothing. Prints the NAMES
# (never values) of variables that differ between the vault and
# infra/.env.prod or infra/.env.pitr, that only the vault has, or that only
# the file has. infra/doctor.sh runs it.
#
# Why: the vault values replace the files at every boot (gg-secrets-sync.sh),
# so a setting changed only in the file is undone by the next reboot.
#
# Exit codes: 0 they agree, 3 they differ, 2 it could not compare (the vault
# is unreachable, a secret could not be read, or the file is not readable,
# for example when run without sudo). Never 0 unless something was compared.
#
# This is a separate script on purpose: gg-secrets-sync.sh is part of the
# VM's custom data, and a change to it would stop the template from being
# redeployed over an existing VM.
set -euo pipefail

CONF="${GG_AZURE_CONF:-/etc/gratisgis/azure.env}"
if [ -f "$CONF" ]; then
  # shellcheck disable=SC1090
  . "$CONF"
fi
GRATIS_DIR="${GRATIS_DIR:-/opt/gratis-gis}"
KEY_VAULT_NAME="${KEY_VAULT_NAME:-}"
VAULT_URL="${GG_VAULT_URL:-https://${KEY_VAULT_NAME}.vault.azure.net}"
IMDS_URL="${GG_IMDS_URL:-http://169.254.169.254/metadata/identity/oauth2/token}"
API="api-version=7.4"

log() { printf 'gg-secrets-check: %s\n' "$*" >&2; }
cannot() { log "$* Nothing was compared."; exit 2; }

[ -n "$KEY_VAULT_NAME" ] || [ -n "${GG_VAULT_URL:-}" ] || cannot "KEY_VAULT_NAME is not set in $CONF."
for tool in curl jq; do command -v "$tool" >/dev/null 2>&1 || cannot "$tool is required."; done
for f in "$GRATIS_DIR/infra/.env.prod" "$GRATIS_DIR/infra/.env.pitr"; do
  if [ -f "$f" ] && [ ! -r "$f" ]; then cannot "Cannot read $f (it is root-only; run doctor.sh with sudo)."; fi
done
[ -f "$GRATIS_DIR/infra/.env.prod" ] || cannot "There is no $GRATIS_DIR/infra/.env.prod."

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

token=""
for attempt in 1 2 3; do
  if resp="$(curl -fsS --max-time 10 -H 'Metadata: true' \
      "${IMDS_URL}?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net" 2>/dev/null)"; then
    token="$(printf '%s' "$resp" | jq -r '.access_token // empty')"
    [ -n "$token" ] && break
  fi
  sleep "$attempt"
done
[ -n "$token" ] || cannot "Could not get a token from the metadata service."
printf 'Authorization: Bearer %s\n' "$token" >"$WORK/auth"
vault_get() { curl -fsS --max-time 20 -H "@$WORK/auth" "$1"; }

names="$WORK/names"
: >"$names"
url="${VAULT_URL}/secrets?${API}"
while [ -n "$url" ]; do
  page="$(vault_get "$url")" || cannot "Could not list the secrets in the vault."
  printf '%s' "$page" | jq -r '.value[]? | select(.attributes.enabled != false) | .id | split("/") | last' >>"$names"
  url="$(printf '%s' "$page" | jq -r '.nextLink // empty')"
done

diffs=0
compare() {
  local prefix="$1" file="$2" name var value want got seen="$WORK/seen.$1"
  : >"$seen"
  while IFS= read -r name; do
    case "$name" in "$prefix"-*) ;; *) continue ;; esac
    var="$(printf '%s' "${name#"$prefix"-}" | tr 'a-z-' 'A-Z_')"
    [[ "$var" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
    value="$(vault_get "${VAULT_URL}/secrets/${name}?${API}" | jq -r '.value')" || cannot "Could not read secret $name."
    [ "$value" = "__EMPTY__" ] && value=""
    want="$var=$value"
    got="$(grep -m 1 "^${var}=" "$file" 2>/dev/null || true)"
    echo "$var" >>"$seen"
    if [ -z "$got" ]; then
      log "$prefix: $var is in the vault but not in $(basename "$file")"
      diffs=$((diffs + 1))
    elif [ "$got" != "$want" ]; then
      log "$prefix: $var differs between the vault and $(basename "$file")"
      diffs=$((diffs + 1))
    fi
  done < <(sort "$names")
  if [ -f "$file" ]; then
    while IFS= read -r var; do
      grep -qx "$var" "$seen" && continue
      log "$prefix: $var is in $(basename "$file") but not in the vault"
      diffs=$((diffs + 1))
    done < <(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$file" | sort -u)
  fi
}
compare prod "$GRATIS_DIR/infra/.env.prod"
if [ -f "$GRATIS_DIR/infra/.env.pitr" ] || grep -q '^pitr-' "$names"; then
  compare pitr "$GRATIS_DIR/infra/.env.pitr"
fi

if [ "$diffs" -gt 0 ]; then
  log "$diffs difference(s). A boot or 'systemctl restart gratisgis-secrets' replaces the file with the vault values; change the vault too (infra/azure/scripts/gg-vault-update.sh NAME)."
  exit 3
fi
log "The vault and the env files agree."
exit 0
