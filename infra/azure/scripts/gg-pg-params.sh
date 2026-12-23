#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# The database server settings (parameters) that infra/azure/main.bicep sets on
# the managed server, read from the template so there is one list.
#
#   gg-pg-params.sh --list                       name=value, one per line
#   gg-pg-params.sh --check RESOURCE_GROUP SERVER  compare a server (Azure CLI)
#   gg-pg-params.sh --apply RESOURCE_GROUP SERVER  set every value (Azure CLI)
#
# Why: a point-in-time restore creates a NEW server that is outside the
# template, and it comes back with Azure's defaults for many of these (in the
# trial, 10 of 20, including log_parameter_max_length, which decides whether
# logged statements carry people's data). Run --check, then --apply, before the
# portal is pointed at a restored server. Run it where the Azure CLI is signed
# in (not necessarily the VM). Prints names and values of settings only.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BICEP="${GG_BICEP:-$here/../main.bicep}"

list() {
  awk '
    /^var pgTuning = \[/ { on = 1; next }
    on && /^\]/ { exit }
    on && match($0, /name: \x27[^\x27]+\x27, value: \x27[^\x27]*\x27/) {
      line = substr($0, RSTART, RLENGTH)
      split(line, a, "\x27")
      print a[2] "=" a[4]
    }' "$BICEP"
}

mode="${1:-}"
case "$mode" in
  --list)
    out="$(list)"
    [ -n "$out" ] || { echo "gg-pg-params: no parameters found in $BICEP" >&2; exit 1; }
    printf '%s\n' "$out"
    ;;
  --check | --apply)
    rg="${2:-}"; server="${3:-}"
    [ -n "$rg" ] && [ -n "$server" ] || { echo "usage: gg-pg-params.sh $mode RESOURCE_GROUP SERVER" >&2; exit 1; }
    command -v az >/dev/null 2>&1 || { echo "gg-pg-params: the Azure CLI (az) is required" >&2; exit 1; }
    bad=0
    while IFS='=' read -r name want; do
      got="$(az postgres flexible-server parameter show -g "$rg" -s "$server" -n "$name" --query value -o tsv)"
      if [ "$got" = "$want" ]; then
        continue
      fi
      if [ "$mode" = "--check" ]; then
        echo "differs: $name is $got, the template sets $want"
        bad=$((bad + 1))
      else
        az postgres flexible-server parameter set -g "$rg" -s "$server" -n "$name" --value "$want" >/dev/null
        echo "set: $name = $want (was $got)"
      fi
    done < <(list)
    if [ "$mode" = "--check" ]; then
      [ "$bad" -eq 0 ] || { echo "$bad parameter(s) differ. Run: gg-pg-params.sh --apply $rg $server" >&2; exit 3; }
      echo "all parameters match the template"
    fi
    ;;
  *)
    sed -n '4,17p' "$0"
    exit 1
    ;;
esac
