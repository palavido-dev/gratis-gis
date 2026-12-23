#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Signs the host's Docker in to the Azure Container Registry with the VM's
# managed identity (role AcrPull), so images can be pulled from the
# registry without a password. Run it as root before a deploy:
#   sudo /opt/gratis-gis/infra/azure/scripts/gg-acr-login.sh [login-server]
# The login server comes from the argument, or from the VM's gg-registry tag
# (set by the template when createContainerRegistry is true, read through
# the metadata service). The token lasts a few hours, so run it again
# before each deploy.
set -euo pipefail
IMDS="${GG_IMDS_URL:-http://169.254.169.254}"
ACR="${1:-}"
if [[ -z "$ACR" ]]; then
  ACR="$(curl -fsS --max-time 10 -H 'Metadata: true' \
    "$IMDS/metadata/instance/compute/tagsList?api-version=2021-02-01&format=json" 2>/dev/null \
    | jq -r '[.[] | select(.name == "gg-registry") | .value][0] // empty' 2>/dev/null || true)"
fi
if [[ -z "$ACR" ]]; then
  echo "gg-acr-login: no registry. Pass its login server, or deploy the template with createContainerRegistry true (it sets the gg-registry tag)." >&2
  exit 2
fi
if [[ ! "$ACR" =~ ^[a-z0-9]+\.azurecr\.[a-z.]+$ ]]; then
  echo "gg-acr-login: '$ACR' does not look like an Azure Container Registry login server." >&2
  exit 2
fi
aad="$(curl -fsS --max-time 20 -H 'Metadata: true' \
  "$IMDS/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/" \
  | jq -r '.access_token // empty')"
[[ -n "$aad" ]] || { echo "gg-acr-login: no identity token from the metadata service." >&2; exit 1; }
refresh="$(curl -fsS --max-time 20 -X POST "https://$ACR/oauth2/exchange" \
  --data-urlencode grant_type=access_token \
  --data-urlencode "service=$ACR" \
  --data-urlencode "access_token=$aad" \
  | jq -r '.refresh_token // empty')"
[[ -n "$refresh" ]] || { echo "gg-acr-login: the registry refused the identity token (is the AcrPull role assigned?)." >&2; exit 1; }
printf '%s' "$refresh" | docker login "$ACR" -u 00000000-0000-0000-0000-000000000000 --password-stdin >/dev/null
echo "gg-acr-login: signed in to $ACR"
