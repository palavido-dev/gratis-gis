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
# whose name is kept but whose identity is new. It lists them and asks first
# (-y / --yes skips the question). A stopped (deallocated) VM
# stops billing for compute; disks, the public IP, backups and logs keep
# billing (docs/cloud/azure.md, "Cost").
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cmd="${1:-}"
[ $# -gt 0 ] && shift
RG="" LOC="" PARAMS="" ASSUME_YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    -g | --resource-group) RG="$2"; shift 2 ;;
    -l | --location) LOC="$2"; shift 2 ;;
    -p | --parameters) PARAMS="$2"; shift 2 ;;
    -y | --yes) ASSUME_YES=1; shift ;;
    -h | --help) sed -n '4,21p' "$0"; exit 0 ;;
    *) echo "gg-azure: unknown argument $1" >&2; exit 1 ;;
  esac
done

die() { echo "gg-azure: $*" >&2; exit 1; }

# Git Bash on Windows rewrites an argument that starts with / into a Windows
# path before az sees it, so /subscriptions/... reaches az as something else
# ("MissingSubscription"). Keep those arguments as they are, and keep any
# exclusion the person already set. Other arguments (-f, -p @file) convert
# as they always did. Has no effect on Linux or macOS.
case "${MSYS2_ARG_CONV_EXCL:-}" in
  "*") ;;
  "") export MSYS2_ARG_CONV_EXCL="/subscriptions" ;;
  *) export MSYS2_ARG_CONV_EXCL="${MSYS2_ARG_CONV_EXCL%;};/subscriptions" ;;
esac

# True or false, nothing else: any other answer (a banner, an error text)
# is an error, never "the group does not exist".
group_exists() {
  local r
  r="$(az group exists -n "$RG")" || die "Could not check whether $RG exists."
  r="$(printf '%s' "$r" | tr -d '[:space:]')"
  case "$r" in
    true) return 0 ;;
    false) return 1 ;;
    *) die "az group exists answered '${r:0:60}' instead of true or false. Check that az runs cleanly (az group exists -n $RG)." ;;
  esac
}
command -v az >/dev/null 2>&1 || die "The Azure CLI (az) is not installed. https://learn.microsoft.com/cli/azure/install-azure-cli"
[ -n "$RG" ] || die "Pass -g <resource group>."
az account show >/dev/null 2>&1 || die "Not signed in. Run: az login"
echo "Subscription: $(az account show --query '[name,id]' -o tsv | tr '\t' ' ')"

# Azure refuses to change the start date of a budget that exists ("Start date
# of budgets cannot be updated"), and the template's budgetStartDate defaults
# to the current month. So from the month after a budget was made, every
# deploy would fail, rebuild or plain update. When the budget "<namePrefix>-monthly"
# already exists in the group and the parameters file sets no date, pass the
# date it already has. A file that sets a different date stops here, before
# anything is deployed. No group, no budget, or no right to read budgets:
# nothing changes (the last one with a warning).
BUDGET_ARGS=()
budget_start_args() {
  BUDGET_ARGS=()
  group_exists || return 0
  local flat prefix filedate existing errf out scope
  flat="$(tr -d '\r\n' <"$PARAMS")"
  prefix="$(printf '%s' "$flat" | sed -n 's/.*"namePrefix"[[:space:]]*:[[:space:]]*{[^}]*"value"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  prefix="${prefix:-gratisgis}"
  filedate="$(printf '%s' "$flat" | sed -n 's/.*"budgetStartDate"[[:space:]]*:[[:space:]]*{[^}]*"value"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  scope="/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$RG"
  errf="$(mktemp)"
  if ! out="$(az rest --method get --url "$scope/providers/Microsoft.Consumption/budgets?api-version=2023-11-01" \
      --query "value[?name=='${prefix}-monthly'].properties.timePeriod.startDate | [0]" -o tsv 2>"$errf")"; then
    echo "gg-azure: warning: could not look up an existing budget ($(head -c 200 "$errf" | tr '\n' ' ')). If you are not allowed to read budgets, this is expected. If a budget already exists and the deploy fails with 'Start date of budgets cannot be updated', pass budgetStartDate=<its start date> yourself." >&2
    rm -f "$errf"
    return 0
  fi
  rm -f "$errf"
  existing="$(printf '%s' "$out" | tr -d '\r[:space:]')"
  [ -n "$existing" ] && [ "$existing" != "None" ] || return 0
  existing="${existing:0:10}"
  [[ "$existing" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "gg-azure: warning: the existing budget's start date '$existing' is not a date; leaving budgetStartDate alone." >&2; return 0; }
  if [ -n "$filedate" ]; then
    [ "${filedate:0:10}" = "$existing" ] ||
      die "The parameters file sets budgetStartDate $filedate, but the budget ${prefix}-monthly already starts $existing and Azure cannot change that. Set budgetStartDate to $existing, remove it from the file, or delete the budget first."
    return 0
  fi
  echo "Budget ${prefix}-monthly already exists; keeping its start date $existing."
  BUDGET_ARGS=("budgetStartDate=$existing")
}

# After the VM is lost, three role assignments (Key Vault, backup and files
# containers) keep their names but name the dead VM's identity, and a new
# deployment cannot change them (RoleAssignmentUpdateNotPermitted). This
# removes only those, and only when all of these hold:
#   - the VM lookup succeeded and found no GratisGIS VM in the group;
#   - the assignment is for a ServicePrincipal, sits on a Key Vault, a
#     storage resource or a container registry inside this group, has one
#     of the template's role names, and shows no principal name;
#   - Entra confirms that service principal no longer exists ("az ad sp
#     show" says so; any other error leaves the assignment alone);
#   - the person says yes (or passed --yes).
# An unreadable directory also shows no principal names, which is why the
# last check is made one by one and not on the listing.
remove_orphaned_role_assignments() {
  local vm scope scopes rows="" part id pid role ascope found=() err res
  # A failed lookup stops the deploy with az's own message; it is never
  # read as "nothing to clean up".
  group_exists || return 0
  vm="$(vm_name)" || die "Could not list the VMs in $RG, so not touching role assignments."
  [ -z "$vm" ] || return 0
  scope="/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$RG"
  # az refuses --all together with --scope, and --scope may list only the
  # assignments made at exactly that scope. So ask at each place the
  # template makes one: the group, the vault, the container registry if there
  # is one, and the two backup containers of each storage account (names
  # fixed in main.bicep).
  res="$(az resource list -g "$RG" \
    --query "[?type=='Microsoft.KeyVault/vaults' || type=='Microsoft.Storage/storageAccounts' || type=='Microsoft.ContainerRegistry/registries'].id" -o tsv)" ||
    die "Could not list the resources in $RG."
  scopes=("$scope")
  for part in $res; do
    scopes+=("$part")
    case "$part" in
      */Microsoft.Storage/storageAccounts/*)
        scopes+=("$part/blobServices/default/containers/pgbackrest" "$part/blobServices/default/containers/portalfiles") ;;
    esac
  done
  for part in "${scopes[@]}"; do
    rows+="$(az role assignment list --scope "$part" \
      --query "[?principalType=='ServicePrincipal' && (principalName=='' || principalName==null)].[id,principalId,roleDefinitionName,scope]" -o tsv)" ||
      die "Could not list the role assignments at $part."
    rows+=$'\n'
  done
  rows="$(printf '%s\n' "$rows" | sed '/^$/d' | sort -u)"
  [ -n "$rows" ] || return 0
  shopt -s nocasematch   # Azure and -g may differ in case
  while IFS=$'\t' read -r id pid role ascope; do
    [ -n "$id" ] && [ -n "$pid" ] || continue
    # Only what this template creates: the VM's roles on the vault, the
    # two storage containers and the optional registry inside this group.
    case "$ascope" in
      "$scope/providers/Microsoft.KeyVault/"* | "$scope/providers/Microsoft.Storage/"* | "$scope/providers/Microsoft.ContainerRegistry/"*) ;;
      *) continue ;;
    esac
    case "$role" in
      "Key Vault Secrets User" | "AcrPull" | *" backup writer ("* | *" files copy writer ("*) ;;
      *) continue ;;
    esac
    if err="$(az ad sp show --id "$pid" 2>&1 >/dev/null)"; then continue; fi
    case "$err" in
      *"does not exist"* | *"ResourceNotFound"*) found+=("$id|$role") ;;
      *) echo "gg-azure: could not confirm that $pid is gone; leaving $role alone." >&2 ;;
    esac
  done <<<"$rows"
  shopt -u nocasematch
  [ "${#found[@]}" -gt 0 ] || return 0
  echo "No VM in $RG. These role assignments name an identity that no longer exists:"
  printf '  %s\n' "${found[@]//|/  (}" | sed 's/$/)/'
  if [ "$ASSUME_YES" -ne 1 ]; then
    [ -t 0 ] || die "Run with --yes to remove them, or remove them by hand, then deploy again."
    read -r -p "Remove them? [y/N] " ans
    [ "$ans" = "y" ] || die "Not removed. The deploy would fail on them."
  fi
  for id in "${found[@]%%|*}"; do az role assignment delete --ids "$id"; done
}

vm_name() { az vm list -g "$RG" --query "[?tags.app=='gratisgis'].name | [0]" -o tsv; }

case "$cmd" in
  what-if | deploy)
    [ -n "$LOC" ] || die "Pass -l <location>, for example eastus2."
    [ -f "$PARAMS" ] || die "Pass -p <parameters file> (copy main.parameters.example.json and edit it)."
    if [ "$cmd" = "what-if" ]; then
      group_exists || die "Resource group $RG does not exist yet; what-if needs it. Create it with: az group create -n $RG -l $LOC"
      budget_start_args
      az deployment group what-if -g "$RG" -f "$HERE/main.bicep" -p "@$PARAMS" ${BUDGET_ARGS[@]+"${BUDGET_ARGS[@]}"}
    else
      remove_orphaned_role_assignments
      budget_start_args
      az group create -n "$RG" -l "$LOC" --tags app=gratisgis >/dev/null
      local_out=""
      local_out="$(az deployment group create -g "$RG" -n gratisgis -f "$HERE/main.bicep" -p "@$PARAMS" ${BUDGET_ARGS[@]+"${BUDGET_ARGS[@]}"} \
        --query 'properties.outputs' -o json)" ||
        die "The deployment failed. Running the same deploy again is safe, and usually clears a CloudInternalError on the Recovery Services backup policy (a known one-off on the first run)."
      # Success means the deployment returned its outputs. Anything else
      # (nothing, a banner from a wrapper) is not a deployment.
      local_trim="$(printf '%s' "$local_out" | tr -d '\r')"
      case "$local_trim" in
        "{"*"}") ;;
        *) die "az exited without returning deployment outputs, so nothing is known to be deployed. It printed: ${local_trim:0:200}" ;;
      esac
      [ "$(printf '%s' "$local_trim" | tr -d '[:space:]')" != "{}" ] ||
        die "The deployment returned no outputs, so nothing is known to be deployed."
      printf '%s\n' "$local_trim"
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
  *) sed -n '4,21p' "$0"; exit 1 ;;
esac
