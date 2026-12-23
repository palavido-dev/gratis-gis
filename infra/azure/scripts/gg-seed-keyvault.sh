#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Copy the secrets of a fresh install into Azure Key Vault, one secret
# per variable. Run once on the VM after infra/bootstrap.sh has written
# infra/.env.prod (and after infra/.env.pitr exists, if you use it):
#
#   sudo infra/azure/scripts/gg-seed-keyvault.sh --dry-run
#   sudo infra/azure/scripts/gg-seed-keyvault.sh
#
# The VM's own identity can only READ secrets, on purpose. Writing needs
# a token from a person who has the Key Vault Secrets Officer role. Get
# one on your own computer and put it in GG_KV_TOKEN in this session:
#
#   az account get-access-token --resource https://vault.azure.net \
#       --query accessToken -o tsv
#
# (On a machine that has the Azure CLI signed in, the script runs that
# command itself when GG_KV_TOKEN is not set.) The token lasts about an
# hour and is not stored.
#
# A secret that already exists is left alone. To change one that is
# already stored (a setting you edited in infra/.env.prod), name it:
#
#   sudo infra/azure/scripts/gg-seed-keyvault.sh --update POSTGRES_URL_PARAMS,POSTGRES_MIGRATE_URL_PARAMS
#
# That overwrites only the named variables, from the env files. --force
# overwrites every secret. Vault values replace the files at each boot, so
# a setting changed only in the file is undone by the next reboot.
# Empty values are stored as __EMPTY__. Never prints a value.
set -euo pipefail

GRATIS_DIR="${GRATIS_DIR:-/opt/gratis-gis}"
CONF="${GG_AZURE_CONF:-/etc/gratisgis/azure.env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
GRATIS_DIR="${GRATIS_DIR:-/opt/gratis-gis}"
KEY_VAULT_NAME="${KEY_VAULT_NAME:-}"
VAULT_URL="${GG_VAULT_URL:-https://${KEY_VAULT_NAME}.vault.azure.net}"
API="api-version=7.4"
DRY=0
FORCE=0
UPDATE=","
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --force) FORCE=1; shift ;;
    --update)
      [ -n "${2:-}" ] || { echo "gg-seed-keyvault: --update needs variable names, comma separated" >&2; exit 1; }
      UPDATE=",$2,"; shift 2 ;;
    -h | --help) sed -n '4,32p' "$0"; exit 0 ;;
    *) echo "gg-seed-keyvault: unknown argument $1" >&2; exit 1 ;;
  esac
done

die() { echo "gg-seed-keyvault: $*" >&2; exit 1; }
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
  [ -n "$token" ] || die "Set GG_KV_TOKEN (see the top of this script)."
  printf 'Authorization: Bearer %s\n' "$token" >"$WORK/auth"
fi

# prod-postgres-password from POSTGRES_PASSWORD.
secret_name() { printf '%s-%s' "$1" "$(printf '%s' "$2" | tr 'A-Z_' 'a-z-')"; }

seed_file() {
  local prefix="$1" file="$2" line var value name code body n_new=0 n_skip=0
  [ -f "$file" ] || { echo "No $file; skipping $prefix."; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    var="${line%%=*}"
    value="${line#*=}"
    [[ "$var" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "$file: cannot store the line starting '${var:0:20}'."
    if [ "$UPDATE" != "," ]; then
      case "$UPDATE" in *",$var,"*) ;; *) continue ;; esac
    fi
    [ -n "$value" ] || value="__EMPTY__"
    name="$(secret_name "$prefix" "$var")"
    if [ "$DRY" -eq 1 ]; then
      echo "  would store $name"
      n_new=$((n_new + 1))
      continue
    fi
    if [ "$FORCE" -eq 0 ] && [ "$UPDATE" = "," ]; then
      code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H "@$WORK/auth" "${VAULT_URL}/secrets/${name}?${API}")"
      if [ "$code" = "200" ]; then n_skip=$((n_skip + 1)); continue; fi
      [ "$code" = "404" ] || die "Key Vault answered $code while checking $name (is the token valid, and does it have Key Vault Secrets Officer?)."
    fi
    body="$(jq -n --arg v "$value" '{value: $v, contentType: "text/plain"}')"
    code="$(printf '%s' "$body" | curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X PUT \
      -H "@$WORK/auth" -H 'Content-Type: application/json' --data @- "${VAULT_URL}/secrets/${name}?${API}")"
    [ "$code" = "200" ] || die "Key Vault answered $code while storing $name."
    n_new=$((n_new + 1))
  done <"$file"
  echo "$prefix: $n_new stored, $n_skip already there."
}

seed_file prod "$GRATIS_DIR/infra/.env.prod"
seed_file pitr "$GRATIS_DIR/infra/.env.pitr"
echo "Done. Next: sudo systemctl restart gratisgis-secrets, then check infra/.env.prod is unchanged."
