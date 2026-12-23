#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Azure Key Vault boot step. Reads the install's secrets from Key Vault
# with the VM's managed identity and writes infra/.env.prod and
# infra/.env.pitr (owner root, mode 0600) before the stack starts.
#
# Runs from the gratisgis-secrets systemd unit at every boot, and by
# hand after a secret changes (docs/cloud/azure.md, "Rotating a secret"):
#
#   sudo systemctl restart gratisgis-secrets
#
# Key Vault holds one secret per variable. A secret named
# prod-postgres-password becomes POSTGRES_PASSWORD in .env.prod, and
# pitr-pgbackrest-repo1-type becomes PGBACKREST_REPO1_TYPE in .env.pitr.
# A value of __EMPTY__ is written as an empty value (Compose needs a few
# variables to exist even when they are empty).
#
# Settings come from /etc/gratisgis/azure.env (written at first boot):
#   KEY_VAULT_NAME   name of the vault
#   GRATIS_DIR       install directory, default /opt/gratis-gis
#
# Never prints a secret value. If the vault cannot be reached and an env
# file already exists, it keeps that file and exits 0, so a vault outage
# does not stop a server that has booted before.
#
# For tests, GG_AZURE_CONF, GG_IMDS_URL and GG_VAULT_URL replace the
# config path, the metadata endpoint and the vault address.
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

log() { printf 'gg-secrets-sync: %s\n' "$*" >&2; }

if [ -z "$KEY_VAULT_NAME" ] && [ -z "${GG_VAULT_URL:-}" ]; then
  log "KEY_VAULT_NAME is not set in $CONF."
  exit 1
fi
if [ ! -d "$GRATIS_DIR/infra" ]; then
  log "$GRATIS_DIR/infra does not exist yet (GratisGIS is not installed). Nothing to do."
  exit 0
fi
for tool in curl jq; do
  command -v "$tool" >/dev/null 2>&1 || { log "$tool is required."; exit 1; }
done

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Existing files are kept when the vault is unreachable.
keep_existing_or_fail() {
  if [ -f "$GRATIS_DIR/infra/.env.prod" ]; then
    log "$1 Keeping the existing $GRATIS_DIR/infra/.env.prod."
    exit 0
  fi
  log "$1 There is no existing env file to fall back on."
  exit 1
}

# 1. A token for Key Vault from the instance metadata service.
token=""
for attempt in 1 2 3 4 5 6; do
  if resp="$(curl -fsS --max-time 10 -H 'Metadata: true' \
      "${IMDS_URL}?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net" 2>/dev/null)"; then
    token="$(printf '%s' "$resp" | jq -r '.access_token // empty')"
    [ -n "$token" ] && break
  fi
  sleep $((attempt * 2))
done
[ -n "$token" ] || keep_existing_or_fail "Could not get a token from the metadata service."
printf 'Authorization: Bearer %s\n' "$token" >"$WORK/auth"

vault_get() { curl -fsS --max-time 20 -H "@$WORK/auth" "$1"; }

# 2. The names of every enabled secret, following paging links.
names_file="$WORK/names"
: >"$names_file"
url="${VAULT_URL}/secrets?${API}"
while [ -n "$url" ]; do
  page="$(vault_get "$url")" || keep_existing_or_fail "Could not list the secrets in $KEY_VAULT_NAME."
  printf '%s' "$page" | jq -r '.value[]? | select(.attributes.enabled != false) | .id | split("/") | last' >>"$names_file"
  url="$(printf '%s' "$page" | jq -r '.nextLink // empty')"
done

# 3. One output file per prefix.
write_env() {
  local prefix="$1" out="$2" count=0 name var value tmp
  tmp="$WORK/$prefix.env"
  {
    printf '# Written by gg-secrets-sync from Key Vault %s at %s.\n' "$KEY_VAULT_NAME" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '# Do not edit here. Change the secret in Key Vault and run:\n'
    printf '#   sudo systemctl restart gratisgis-secrets\n'
  } >"$tmp"
  while IFS= read -r name; do
    case "$name" in "$prefix"-*) ;; *) continue ;; esac
    var="$(printf '%s' "${name#"$prefix"-}" | tr 'a-z-' 'A-Z_')"
    if ! [[ "$var" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
      log "Skipping secret $name: not a valid variable name."
      continue
    fi
    value="$(vault_get "${VAULT_URL}/secrets/${name}?${API}" | jq -r '.value')" ||
      keep_existing_or_fail "Could not read secret $name."
    [ "$value" = "__EMPTY__" ] && value=""
    case "$value" in *$'\n'*)
      log "Secret $name contains a newline. Not written."
      exit 1 ;;
    esac
    printf '%s=%s\n' "$var" "$value" >>"$tmp"
    count=$((count + 1))
  done < <(sort "$names_file")
  if [ "$count" -eq 0 ]; then
    log "No $prefix- secrets in $KEY_VAULT_NAME; leaving $out as it is."
    return 1
  fi
  # Say which variables the old file had that the vault does not. They
  # are about to disappear (names only, never values).
  if [ -f "$out" ]; then
    local dropped
    dropped="$(comm -23 \
      <(sed -n 's/^\(export \)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\2/p' "$out" | sort -u) \
      <(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$tmp" | sort -u) | tr '\n' ' ')"
    [ -z "$dropped" ] || log "Not in Key Vault, so removed from $out: $dropped(seed them first next time)."
  fi
  # Keep the owner of a file that is already there; a new file is root's.
  if [ -f "$out" ]; then
    chown --reference="$out" "$tmp" 2>/dev/null || true
  else
    chown root:root "$tmp" 2>/dev/null || true
  fi
  chmod 600 "$tmp"
  mv -f "$tmp" "$out"
  log "Wrote $out ($count values)."
}

wrote_prod=0
write_env prod "$GRATIS_DIR/infra/.env.prod" && wrote_prod=1
write_env pitr "$GRATIS_DIR/infra/.env.pitr" || true

if [ "$wrote_prod" -eq 0 ] && [ ! -f "$GRATIS_DIR/infra/.env.prod" ]; then
  log "Seed the vault first: infra/azure/scripts/gg-seed-keyvault.sh (docs/cloud/azure.md)."
  exit 1
fi
