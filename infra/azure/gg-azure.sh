#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Small helper around the Azure CLI for the reference template. Run it
# from your own computer after `az login`.
#
#   infra/azure/gg-azure.sh what-if -g gratisgis-test -l eastus2 -p my.parameters.json
#   infra/azure/gg-azure.sh deploy  -g gratisgis-test -l eastus2 -p my.parameters.json
#   infra/azure/gg-azure.sh stop    -g gratisgis-test     # deallocate the VM (stops compute billing)
#   infra/azure/gg-azure.sh start   -g gratisgis-test
#   infra/azure/gg-azure.sh status  -g gratisgis-test
#
# what-if shows what a deploy would create or change and changes nothing.
# deploy creates the resource group if it does not exist. Both run the
# template in main.bicep next to this script. When the VM is gone (a rebuild
# after losing it), deploy first removes the role assignments in the group
# that point at the old VM's identity: Azure refuses to update an assignment
# whose name is kept but whose identity is new. A stopped (deallocated) VM
# stops billing for compute; disks, the public IP, backups and logs keep
# billing (docs/cloud/azure.md, "Cost").
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cmd="${1:-}"
[ $# -gt 0 ] && shift
RG="" LOC="" PARAMS=""
while [ $# -gt 0 ]; do
  case "$1" in
    -g | --resource-group) RG="$2"; shift 2 ;;
    -l | --location) LOC="$2"; shift 2 ;;
    -p | --parameters) PARAMS="$2"; shift 2 ;;
    -h | --help) sed -n '4,17p' "$0"; exit 0 ;;
    *) echo "gg-azure: unknown argument $1" >&2; exit 1 ;;
  esac
done

die() { echo "gg-azure: $*" >&2; exit 1; }
command -v az >/dev/null 2>&1 || die "The Azure CLI (az) is not installed. https://learn.microsoft.com/cli/azure/install-azure-cli"
[ -n "$RG" ] || die "Pass -g <resource group>."
az account show >/dev/null 2>&1 || die "Not signed in. Run: az login"
echo "Subscription: $(az account show --query '[name,id]' -o tsv | tr '\t' ' ')"

# After the VM is lost, three role assignments (Key Vault, backup and files
# containers) keep their names but name the dead VM's identity, and a new
# deployment cannot change them (RoleAssignmentUpdateNotPermitted). Their
# principal no longer resolves, so they show no principal name. Only when
# no GratisGIS VM exists in the group, and only assignments inside the group.
remove_orphaned_role_assignments() {
  az group show -n "$RG" >/dev/null 2>&1 || return 0
  [ -z "$(vm_name)" ] || return 0
  local scope ids id
  scope="/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$RG"
  ids="$(az role assignment list --all --scope "$scope" \
    --query "[?(principalName=='' || principalName==null) && starts_with(scope, '$scope/')].id" -o tsv)" || return 0
  [ -n "$ids" ] || return 0
  echo "No VM in $RG. Removing role assignments left by the old VM's identity:"
  for id in $ids; do
    echo "  $id"
    az role assignment delete --ids "$id"
  done
}

vm_name() { az vm list -g "$RG" --query "[?tags.app=='gratisgis'].name | [0]" -o tsv; }

case "$cmd" in
  what-if | deploy)
    [ -n "$LOC" ] || die "Pass -l <location>, for example eastus2."
    [ -f "$PARAMS" ] || die "Pass -p <parameters file> (copy main.parameters.example.json and edit it)."
    if [ "$cmd" = "what-if" ]; then
      az group show -n "$RG" >/dev/null 2>&1 || die "Resource group $RG does not exist yet; what-if needs it. Create it with: az group create -n $RG -l $LOC"
      az deployment group what-if -g "$RG" -f "$HERE/main.bicep" -p "@$PARAMS"
    else
      remove_orphaned_role_assignments
      az group create -n "$RG" -l "$LOC" --tags app=gratisgis >/dev/null
      az deployment group create -g "$RG" -n gratisgis -f "$HERE/main.bicep" -p "@$PARAMS" \
        --query 'properties.outputs' -o json
      cat <<MSG

Next (docs/cloud/azure.md, "Install"):
  1. Point three DNS names at the public IP shown above.
  2. Connect to the VM with Bastion (Azure portal, VM, Connect, Bastion).
  3. Run the installer, seed Key Vault, restart gratisgis-secrets.
MSG
    fi
    ;;
  stop)
    vm="$(vm_name)"
    [ -n "$vm" ] || die "No GratisGIS VM found in $RG."
    az vm deallocate -g "$RG" -n "$vm"
    echo "$vm is deallocated. Compute billing has stopped; disks and the public IP still bill."
    ;;
  start)
    vm="$(vm_name)"
    [ -n "$vm" ] || die "No GratisGIS VM found in $RG."
    az vm start -g "$RG" -n "$vm"
    echo "$vm started. The stack restarts by itself; give it a few minutes."
    ;;
  status)
    az vm list -g "$RG" -d --query "[].{name:name, power:powerState, ip:publicIps}" -o table
    ;;
  *) sed -n '4,17p' "$0"; exit 1 ;;
esac
