#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Overwrite named secrets in Azure Key Vault with the values now in
# infra/.env.prod (and infra/.env.pitr), for settings you changed in the file.
# Vault values replace the files at every boot, so a setting changed only in
# the file is undone by the next reboot.
#
#   sudo infra/azure/scripts/gg-vault-update.sh POSTGRES_URL_PARAMS,POSTGRES_MIGRATE_URL_PARAMS
#   sudo infra/azure/scripts/gg-vault-update.sh --dry-run POSTGRES_URL_PARAMS
#   sudo infra/azure/scripts/gg-vault-update.sh --from NEWFILE POSTGRES_HOST,...
#
# With --from, the values come from NEWFILE (name=value lines, for infra/.env.prod
# only) instead of the live files. Use it to store a change in the vault BEFORE
# editing infra/.env.prod: a reboot in between would otherwise write the
# vault's old value back over the file.
#
# Only the named variables are written, and each must exist in a file; other
# secrets are left alone (gg-seed-keyvault.sh stores the ones that are new).
# Writing needs a token from a person with the Key Vault Secrets Officer role,
# as for gg-seed-keyvault.sh: put it in GG_KV_TOKEN, or sign in with the Azure
# CLI on this machine. Never prints a value.
#
# A separate script on purpose: gg-seed-keyvault.sh is part of the VM's custom
# data, and a change to it would stop the template from being redeployed over
# an existing VM.
set -euo pipefail

CONF="${GG_AZURE_CONF:-/etc/gratisgis/azure.env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
GRATIS_DIR="${GRATIS_DIR:-/opt/gratis-gis}"
KEY_VAULT_NAME="${KEY_VAULT_NAME:-}"
VAULT_URL="${GG_VAULT_URL:-https://${KEY_VAULT_NAME}.vault.azure.net}"
API="api-version=7.4"
DRY=0
FROM=""
NAMES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --from) [ $# -ge 2 ] || { echo "gg-vault-update: --from needs a file" >&2; exit 1; }; FROM="$2"; shift 2 ;;
    -h | --help) sed -n '4,26p' "$0"; exit 0 ;;
    -*) echo "gg-vault-update: unknown argument $1" >&2; exit 1 ;;
    *) NAMES="$1"; shift ;;
  esac
done

die() { echo "gg-vault-update: $*" >&2; exit 1; }
[ -z "$FROM" ] || [ -r "$FROM" ] || die "cannot read $FROM."
if [ -n "$FROM" ]; then
  mode="$(stat -c %a "$FROM")"
  [ $((8#$mode & 8#077)) -eq 0 ] || die "$FROM is readable by others (mode $mode). Run: chmod 600 $FROM"
fi
[ -n "$NAMES" ] || die "name the variables to update, comma separated (see --help)."
[ -n "$KEY_VAULT_NAME" ] || [ -n "${GG_VAULT_URL:-}" ] || die "KEY_VAULT_NAME is not set in $CONF."
for tool in curl jq; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required."; done

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
if [ "$DRY" -eq 0 ]; then
  token="${GG_KV_TOKEN:-}"
  if [ -z "$token" ] && command -v az >/dev/null 2>&1; then
    token="$(az account get-access-token --resource https://vault.azure.net --query accessToken -o tsv)"
  fi
  [ -n "$token" ] || die "Set GG_KV_TOKEN (see gg-seed-keyvault.sh)."
  printf 'Authorization: Bearer %s\n' "$token" >"$WORK/auth"
fi

secret_name() { printf '%s-%s' "$1" "$(printf '%s' "$2" | tr 'A-Z_' 'a-z-')"; }

IFS=',' read -r -a WANT <<<"$NAMES"

# Store the settings that name the server first, whatever order they were
# typed in: if this stops part way, the site then fails loudly on the new
# server instead of running quietly on the old one.
FIRST=(POSTGRES_HOST POSTGRES_PORT POSTGRES_URL_PARAMS POSTGRES_MIGRATE_URL_PARAMS POSTGRES_CA_FILE DATABASE_URL MIGRATE_DATABASE_URL APP_DATABASE_URL SYSTEM_DATABASE_URL)
ORDERED=()
for f in "${FIRST[@]}"; do
  for var in "${WANT[@]}"; do [ "$var" = "$f" ] && ORDERED+=("$var"); done
done
for var in "${WANT[@]}"; do
  skip=0
  for f in "${FIRST[@]}"; do [ "$var" = "$f" ] && skip=1; done
  [ "$skip" -eq 1 ] || ORDERED+=("$var")
done

# Pass 1: check every name and read every value before anything is stored,
# so a typo in a later name cannot leave the vault half changed. The request
# bodies are built here, from standard input, so no value is ever on a
# command line (where any local user could read it in the process list).
PLAN="$WORK/plan"
: >"$PLAN"
n=0
for var in "${ORDERED[@]}"; do
  [[ "$var" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "not a variable name: ${var:0:30}. Nothing was changed."
  found=0
  pairs=("prod:$GRATIS_DIR/infra/.env.prod" "pitr:$GRATIS_DIR/infra/.env.pitr")
  [ -z "$FROM" ] || pairs=("prod:$FROM")
  for pair in "${pairs[@]}"; do
    prefix="${pair%%:*}"; file="${pair#*:}"
    [ -f "$file" ] || continue
    line="$(grep -m 1 "^${var}=" "$file" || true)"
    [ -n "$line" ] || continue
    found=1
    value="${line#*=}"
    [ -n "$value" ] || value="__EMPTY__"
    n=$((n + 1))
    printf '%s' "$value" | jq -Rs '{value: ., contentType: "text/plain"}' >"$WORK/body.$n" || die "could not build the request for $var. Nothing was changed."
    printf '%s\n' "$(secret_name "$prefix" "$var") $n" >>"$PLAN"
  done
  [ "$found" -eq 1 ] || die "$var is not in ${FROM:-$GRATIS_DIR/infra/.env.prod or .env.pitr}. Nothing was changed."
done

# Pass 2: store, in that order.
while read -r name idx; do
  if [ "$DRY" -eq 1 ]; then echo "  would store $name"; continue; fi
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X PUT \
    -H "@$WORK/auth" -H 'Content-Type: application/json' --data "@$WORK/body.$idx" "${VAULT_URL}/secrets/${name}?${API}")"
  [ "$code" = "200" ] || die "Key Vault answered $code while storing $name (is the token valid, and does it have Key Vault Secrets Officer?). Some of the names before it may already be stored: run this again until it prints Done, before you edit infra/.env.prod. doctor.sh fails while the vault and the file differ."
  echo "  stored $name"
done <"$PLAN"
echo "Done. A reboot (or: sudo systemctl restart gratisgis-secrets) now keeps these values."
