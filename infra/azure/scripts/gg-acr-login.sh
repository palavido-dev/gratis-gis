#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Signs the host's Docker in to the Azure Container Registry with the VM's
# managed identity (role AcrPull), so images can be pulled from the
# registry without a password. Run it as root before a deploy:
#   sudo gg-acr-login [registry-login-server]
# The registry name comes from the argument or ACR_LOGIN_SERVER in
# /etc/gratisgis/azure.env. The token lasts a few hours, so run it again
# before each deploy.
set -euo pipefail
ENV_FILE="${GG_AZURE_ENV:-/etc/gratisgis/azure.env}"
IMDS="${GG_IMDS_URL:-http://169.254.169.254}"
ACR="${1:-}"
if [[ -z "$ACR" && -r "$ENV_FILE" ]]; then
  ACR="$(sed -n 's/^ACR_LOGIN_SERVER=//p' "$ENV_FILE" | head -n 1)"
fi
if [[ -z "$ACR" ]]; then
  echo "gg-acr-login: no registry. Pass its login server, or deploy the template with createContainerRegistry true." >&2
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
