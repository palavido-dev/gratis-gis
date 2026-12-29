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
  "group exists") [ -n "${FAKE_EXISTS_OUT:-}" ] && { printf '%b\n' "$FAKE_EXISTS_OUT"; exit 0; }
    [ "${FAKE_GROUP:-ok}" = "ok" ] && echo true || echo false; exit 0 ;;
  "rest --method")
    [ "${FAKE_BUDGET:-}" = "fail" ] && { echo "ERROR: AuthorizationFailed budgets" >&2; exit 1; }
    printf '%s\n' "${FAKE_BUDGET:-}"; exit 0 ;;
  "deployment group") echo "ARGCONV=${MSYS2_ARG_CONV_EXCL:-}" >>"$FAKE_LOG"
    case "${FAKE_DEPLOY:-ok}" in
      ok) echo '{"publicIp":{"type":"String","value":"1.2.3.4"}}'; exit 0 ;;
      banner) echo "Welcome to the wrapper"; exit 0 ;;
      empty) echo '{}'; exit 0 ;;
      none) exit 0 ;;
      fail) echo "ERROR: CloudInternalError" >&2; exit 1 ;;
    esac ;;
  "resource list") printf '%s\n' "$FAKE_RES_KV" "$FAKE_RES_ST" "$FAKE_RES_ACR"; exit 0 ;;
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
        # The real --query keeps ServicePrincipal rows with no principal name.
        printf '%s\n' "$line" | awk -F'\t' -v sc="$sc" '$4==sc && $5=="ServicePrincipal" && $6=="" {print $1"\t"$2"\t"$3"\t"$4}'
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
export FAKE_RES_ACR="$S/providers/Microsoft.ContainerRegistry/registries/acr1"
row() { printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$@" >>"$FAKE_ROWS"; }
: >"$FAKE_ROWS"
KV="$S/providers/Microsoft.KeyVault/vaults/kv"
ST="$S/providers/Microsoft.Storage/storageAccounts/st/blobServices/default/containers"
row /a1 p1 "Key Vault Secrets User" "$KV" ServicePrincipal ""
row /a3 p3 "gg backup writer (u1)" "$ST/pgbackrest" ServicePrincipal ""
row /a4 p4 "gg files copy writer (u1)" "$ST/portalfiles" ServicePrincipal ""
# Must stay: the person who deployed (a User), a live principal's name shown, other roles.
row /a5 p5 "Key Vault Secrets Officer" "$KV" User ""
row /a6 p6 "Key Vault Secrets User" "$KV" ServicePrincipal "some-app"
row /a7 p7 "AcrPull" "$S/providers/Microsoft.ContainerRegistry/registries/acr1" ServicePrincipal ""
row /a2 p2 "Owner" "$S" ServicePrincipal ""
RGNAME=rg1
run() { : >"$T/log"; bash "$HERE/gg-azure.sh" deploy -g "$RGNAME" -l eastus2 -p "$HERE/main.parameters.example.json" "$@" 2>&1 </dev/null || true; }
deleted() { grep -c 'role assignment delete' "$T/log" || true; }

FAKE_SP=gone FAKE_VM='' run >/dev/null
[ "$(deleted)" = 0 ] || fail "deleted without being able to ask"
FAKE_SP=gone FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 4 ] || fail "expected the four template assignments to go, got $(deleted)"
grep -q -- '--ids /a7' "$T/log" || fail "registry pull assignment kept"
grep -q -- '--ids /a4' "$T/log" || fail "files container assignment kept"
grep -q -- '--ids /a1' "$T/log" || fail "first assignment kept"
grep -q -- '--ids /a3' "$T/log" || fail "third assignment kept"
for keep in a2 a5 a6; do grep -q -- "--ids /$keep" "$T/log" && fail "deleted /$keep, which is not a dead template assignment"; done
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

# A group typed in another case than Azure stores it still gets cleaned.
RGNAME=RG1 FAKE_SP=gone FAKE_VM='' run --yes >/dev/null
[ "$(deleted)" = 4 ] || fail "a different case of the group name skipped the clean-up (got $(deleted))"
echo "  ok  the group name's case does not matter"
RGNAME=rg1

# A failed listing stops the deploy with az's own message; it is not "nothing to do".
out="$(FAKE_LIST=fail FAKE_SP=gone FAKE_VM='' run --yes)"
grep -q 'AuthorizationFailed' <<<"$out" || fail "az's error was hidden"
grep -q 'Could not list the role assignments' <<<"$out" || fail "no clear stop"
grep -q 'group create\|deployment group create' "$T/log" && fail "went on to deploy after a failed listing"
echo "  ok  a failed listing stops with az's error and does not deploy"
grep -q -- ' --all' "$T/log" && fail "used --all"
echo "  ok  the fake az would refuse --all with --scope, and the script does not use it"


# The deploy prints and succeeds only when az returned outputs.
out="$(FAKE_VM=x FAKE_DEPLOY=ok run)"
grep -q '"publicIp"' <<<"$out" || fail "outputs were not printed"
grep -q 'Next (docs/cloud/azure.md' <<<"$out" || fail "no next steps after a good deploy"
for bad in banner empty none; do
  out="$(FAKE_VM=x FAKE_DEPLOY=$bad run)"
  grep -q 'Next (docs/cloud/azure.md' <<<"$out" && fail "$bad: said next steps after a deploy that returned nothing"
  grep -q 'nothing is known to be deployed' <<<"$out" || fail "$bad: no clear error"
done
out="$(FAKE_VM=x FAKE_DEPLOY=fail run)"
grep -q 'same deploy again is safe' <<<"$out" || fail "no hint after a failed deployment"
echo "  ok  deploy succeeds only when az returned outputs, and a failure says it is safe to run again"
# Reaching the script's own exit code, not only its text.
FAKE_VM=x FAKE_DEPLOY=banner bash "$HERE/gg-azure.sh" deploy -g rg1 -l eastus2 -p "$HERE/main.parameters.example.json" >/dev/null 2>&1 </dev/null && fail "exit 0 without outputs"
echo "  ok  and the exit status is not 0 when it did not"

# az group exists must answer true or false.
out="$(FAKE_EXISTS_OUT='Welcome banner' run)"
grep -q "answered 'Welcomebanner' instead of true or false" <<<"$out" || fail "a banner was read as an answer: $out"
out="$(FAKE_EXISTS_OUT='true\r' FAKE_VM=x run)"
grep -q 'answered' <<<"$out" && fail "a Windows line ending broke the answer"
echo "  ok  group exists must say true or false (a trailing carriage return is fine)"

# Git Bash on Windows must not rewrite /subscriptions arguments.
FAKE_VM=x run >/dev/null
grep -q '^ARGCONV=/subscriptions$' "$T/log" || fail "MSYS2_ARG_CONV_EXCL not set: $(grep ARGCONV "$T/log")"
MSYS2_ARG_CONV_EXCL='--foo' FAKE_VM=x run >/dev/null
grep -q '^ARGCONV=--foo;/subscriptions$' "$T/log" || fail "an existing exclusion was not kept"
MSYS2_ARG_CONV_EXCL='--foo;' FAKE_VM=x run >/dev/null
grep -q '^ARGCONV=--foo;/subscriptions$' "$T/log" || fail "a value ending in ; was doubled"
MSYS2_ARG_CONV_EXCL='*' FAKE_VM=x run >/dev/null
grep -q '^ARGCONV=\*$' "$T/log" || fail "an exclude-all setting was changed"
echo "  ok  /subscriptions arguments are excluded from Windows path conversion, other settings kept"

# An existing budget keeps its start date (Azure cannot change it).
FAKE_VM=x FAKE_BUDGET='2026-11-01T00:00:00Z' run >/dev/null
grep -q 'deployment group create .* budgetStartDate=2026-11-01' "$T/log" || fail "the existing start date was not passed to deploy"
: >"$T/log"
FAKE_VM=x FAKE_BUDGET='2026-11-01T00:00:00Z' bash "$HERE/gg-azure.sh" what-if -g rg1 -l eastus2 -p "$HERE/main.parameters.example.json" >/dev/null 2>&1 </dev/null || true
grep -q 'deployment group what-if .*budgetStartDate=2026-11-01' "$T/log" || fail "what-if did not get the existing start date"
echo "  ok  an existing budget's start date (time part dropped) is passed to deploy"
FAKE_VM=x FAKE_BUDGET='' run >/dev/null
grep -q 'budgetStartDate' "$T/log" && fail "passed a date although there is no budget"
FAKE_GROUP=none FAKE_BUDGET='2026-11-01' run >/dev/null
grep -q 'budgetStartDate' "$T/log" && fail "passed a date for a group that does not exist"
echo "  ok  no budget, or no group: nothing is added"
FAKE_VM=x FAKE_BUDGET=fail run >"$T/o" 2>&1
grep -q 'could not look up an existing budget' "$T/o" || fail "no warning when the lookup failed"
grep -q 'deployment group create' "$T/log" || fail "the deploy stopped on a failed budget lookup"
echo "  ok  a failed budget lookup warns and the deploy goes on"
cat >"$T/dated.json" <<'JSON'
{ "parameters": { "namePrefix": { "value": "gratisgis" }, "budgetStartDate": { "value": "2026-12-01" } } }
JSON
: >"$T/log"
out="$(FAKE_VM=x FAKE_BUDGET='2026-11-01T00:00:00Z' bash "$HERE/gg-azure.sh" deploy -g rg1 -l eastus2 -p "$T/dated.json" 2>&1 </dev/null || true)"
grep -q 'already starts 2026-11-01' <<<"$out" || fail "a different date in the file was not refused: $out"
grep -q 'deployment group create' "$T/log" && fail "deployed with a conflicting date"
: >"$T/log"
FAKE_VM=x FAKE_BUDGET='2026-12-01T00:00:00Z' bash "$HERE/gg-azure.sh" deploy -g rg1 -l eastus2 -p "$T/dated.json" >/dev/null 2>&1 </dev/null || true
grep -q 'deployment group create' "$T/log" || fail "the same date in the file was refused"
echo "  ok  a date in the file must match the existing budget"
echo "gg-azure checks passed"
