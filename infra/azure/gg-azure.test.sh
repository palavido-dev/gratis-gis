#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests the role assignment clean-up in gg-azure.sh with a fake az.
#   bash infra/azure/gg-azure.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
fail() { echo "FAIL: $*" >&2; exit 1; }
S=/subscriptions/sub1/resourceGroups/rg1
cat >"$T/bin/az" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
case "$1 $2" in
  "account show") [[ "$*" == *"--query id"* ]] && echo sub1 || echo "n id"; exit 0 ;;
  "group exists") [ "${FAKE_GROUP:-ok}" = "ok" ] && echo true || echo false; exit 0 ;;
  "resource list") printf '%s\n' "$FAKE_RES_KV" "$FAKE_RES_ST"; exit 0 ;;
  "vm list") [ "${FAKE_VMLIST:-}" = "fail" ] && exit 1; echo "${FAKE_VM:-}"; exit 0 ;;
  "role assignment")
    if [ "$3" = "list" ]; then
      # The real az refuses --all with --scope or a group.
      case " $* " in *" --all "*) case " $* " in *" --scope "* | *" --resource-group "* | *" -g "*)
        echo "ERROR: group or scope are not required when --all is used" >&2; exit 2 ;; esac ;; esac
      [ "${FAKE_LIST:-}" = "fail" ] && { echo "ERROR: AuthorizationFailed" >&2; exit 1; }
      # Each row's fourth column is the scope it was made at.
      sc=""; while [ $# -gt 0 ]; do [ "$1" = "--scope" ] && sc="$2"; shift; done
      while IFS= read -r line; do
        # Pessimistic: only assignments made at exactly this scope.
        [ "$(printf '%s' "$line" | awk -F'\t' '{print $4}')" = "$sc" ] && printf '%s\n' "$line"
      done <"$FAKE_ROWS"; exit 0
    fi
    if [ "$3" = "delete" ]; then exit 0; fi ;;
  "ad sp") case "$FAKE_SP" in
      gone) echo "ERROR: Resource 'x' does not exist or one of its queried reference-property objects are not present." >&2; exit 1 ;;
      denied) echo "ERROR: Insufficient privileges" >&2; exit 1 ;;
      *) echo '{}'; exit 0 ;; esac ;;
esac
exit 0
FAKE
chmod +x "$T/bin/az"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/log" FAKE_ROWS="$T/rows"
export FAKE_RES_KV="$S/providers/Microsoft.KeyVault/vaults/kv" FAKE_RES_ST="$S/providers/Microsoft.Storage/storageAccounts/st"
tab=$'\t'
printf '/a1%sp1%sKey Vault Secrets User%s%s/providers/Microsoft.KeyVault/vaults/kv\n' "$tab" "$tab" "$tab" "$S" >"$FAKE_ROWS"
printf '/a2%sp2%sOwner%s%s\n' "$tab" "$tab" "$tab" "$S" >>"$FAKE_ROWS"
printf '/a3%sp3%sx backup writer (u)%s%s/providers/Microsoft.Storage/storageAccounts/st/blobServices/default/containers/pgbackrest\n' "$tab" "$tab" "$tab" "$S" >>"$FAKE_ROWS"
printf '/a4%sp4%sy files copy writer (u)%s%s/providers/Microsoft.Storage/storageAccounts/st/blobServices/default/containers/portalfiles\n' "$tab" "$tab" "$tab" "$S" >>"$FAKE_ROWS"
run() { : >"$T/log"; bash "$HERE/gg-azure.sh" deploy -g rg1 -l eastus2 -p "$HERE/main.parameters.example.json" "$@" 2>&1 </dev/null || true; }
deleted() { grep -c 'role assignment delete' "$T/log" || true; }

FAKE_SP=gone FAKE_VM='' run >/dev/null
[ "$(deleted)" = 0 ] || fail "deleted without being able to ask"
FAKE_SP=gone FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 3 ] || fail "expected the three template assignments to go, got $(deleted)"
grep -q -- '--ids /a4' "$T/log" || fail "files container assignment kept"
grep -q -- '--ids /a1' "$T/log" || fail "first assignment kept"
grep -q -- '--ids /a3' "$T/log" || fail "third assignment kept"
grep -q -- '--ids /a2' "$T/log" && fail "deleted an assignment that is not the template's"
echo "  ok  only the template's own, dead-identity assignments go, and only with --yes"

FAKE_SP=gone FAKE_VMLIST=fail run --yes >/dev/null
[ "$(deleted)" = 0 ] || fail "a failed VM lookup was treated as no VM"
echo "  ok  a failed VM lookup stops it"

FAKE_SP=gone FAKE_VM=gratisgis-vm run --yes >/dev/null
[ "$(deleted)" = 0 ] || fail "deleted while a VM exists"
echo "  ok  nothing is removed while a VM exists"

FAKE_SP=alive FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 0 ] || fail "deleted an assignment whose principal still exists"
FAKE_SP=denied FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 0 ] || fail "deleted when Entra could not be read"
echo "  ok  a live principal, or one that cannot be checked, is left alone"

FAKE_GROUP=none FAKE_SP=gone FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 0 ] || fail "acted on a group that does not exist"
echo "  ok  a wrong group name removes nothing"

# A failed listing stops the deploy with az's own message; it is not "nothing to do".
out="$(FAKE_LIST=fail FAKE_SP=gone FAKE_VM='' run --yes)"
grep -q 'AuthorizationFailed' <<<"$out" || fail "az's error was hidden"
grep -q 'Could not list the role assignments' <<<"$out" || fail "no clear stop"
grep -q 'group create\|deployment group create' "$T/log" && fail "went on to deploy after a failed listing"
echo "  ok  a failed listing stops with az's error and does not deploy"
grep -q -- ' --all' "$T/log" && fail "used --all"
echo "  ok  the fake az would refuse --all with --scope, and the script does not use it"
echo "gg-azure checks passed (2)"
