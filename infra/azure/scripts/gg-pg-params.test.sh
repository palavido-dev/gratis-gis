#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests gg-pg-params.sh against the real template and a fake Azure CLI.
#   bash infra/azure/scripts/gg-pg-params.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

n="$(bash "$HERE/gg-pg-params.sh" --list | wc -l)"
[ "$n" -ge 20 ] || fail "expected at least 20 parameters from main.bicep, got $n"
bash "$HERE/gg-pg-params.sh" --list | grep -qx 'log_parameter_max_length=0' || fail "log_parameter_max_length is not in the list"
bash "$HERE/gg-pg-params.sh" --list | grep -qx 'require_secure_transport=on' || fail "transport settings are not in the list"

# A fake az that keeps parameter values in a file; the server starts with defaults.
mkdir -p "$T/bin"
cat >"$T/bin/az" <<'FAKE'
#!/usr/bin/env bash
store="$FAKE_STORE"
args=("$@")
name=""; value=""
for i in "${!args[@]}"; do
  [ "${args[$i]}" = "-n" ] && name="${args[$((i + 1))]}"
  [ "${args[$i]}" = "--value" ] && value="${args[$((i + 1))]}"
done
case "$4" in
  show) grep -m1 "^$name=" "$store" | cut -d= -f2- ;;
  set) sed -i "/^$name=/d" "$store"; echo "$name=$value" >>"$store" ;;
esac
FAKE
chmod +x "$T/bin/az"
export PATH="$T/bin:$PATH" FAKE_STORE="$T/store"
bash "$HERE/gg-pg-params.sh" --list | sed 's/=.*/=-1/' >"$T/store"

rc=0; bash "$HERE/gg-pg-params.sh" --check rg srv >"$T/out" 2>&1 || rc=$?
[ "$rc" = 3 ] || fail "--check should exit 3 on a server with defaults (got $rc)"
grep -q 'differs: log_parameter_max_length is -1, the template sets 0' "$T/out" || fail "--check did not name log_parameter_max_length"
bash "$HERE/gg-pg-params.sh" --apply rg srv >/dev/null
bash "$HERE/gg-pg-params.sh" --check rg srv >/dev/null || fail "--check still differs after --apply"
echo "ok: gg-pg-params lists the template's parameters, reports differences and applies them"

# A template that cannot be read, or lists too few parameters, must stop every mode
# instead of reporting "all parameters match" (az is not even reached).
head -c 600 "$HERE/../main.bicep" >"$T/short.bicep"
for mode in "--list" "--check rg srv" "--apply rg srv"; do
  read -r -a margs <<< "$mode"
  for b in "$T/short.bicep" "$T/missing.bicep"; do
    rc=0; GG_BICEP="$b" bash "$HERE/gg-pg-params.sh" "${margs[@]}" >"$T/out" 2>&1 || rc=$?
    [ "$rc" = 1 ] || fail "$mode with $(basename "$b") should exit 1 (got $rc)"
    grep -q 'all parameters match' "$T/out" && fail "$mode said all match on a bad template"
  done
done
awk '/^var pgTuning = \[/{on=1} on&&/name: /&&++c>3{next} {print}' "$HERE/../main.bicep" >"$T/three.bicep"
rc=0; GG_BICEP="$T/three.bicep" bash "$HERE/gg-pg-params.sh" --check rg srv >"$T/out" 2>&1 || rc=$?
[ "$rc" = 1 ] || fail "a template with only 3 parameters should exit 1 (got $rc)"
echo "gg-pg-params tests passed"
