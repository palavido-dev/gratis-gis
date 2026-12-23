#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# deploy.sh in external-database mode must not start the portal on an empty
# server while the bundled database volume still holds the install's data.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# The guard block, taken from the script itself.
awk '/# Switching an install that has data/{p=1} /# The database server keeps its own backups/{p=0} p' "$here/deploy.sh" > "$tmp/block.sh"
grep -q GG_EXTERNAL_DB_EMPTY_OK "$tmp/block.sh" || fail "could not read the guard out of deploy.sh"

mkdir -p "$tmp/bin"
cat > "$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
case "$1 $2" in
  "volume ls") [[ "${FAKE_VOLUME:-}" == "1" ]] && echo "gratis-gis-prod_pgdata" ;;
esac
SH
chmod +x "$tmp/bin/docker"
cat > "$tmp/bin/compose" <<'SH'
#!/usr/bin/env bash
[[ -z "${FAKE_COUNT+x}" ]] || printf '%s\n' "$FAKE_COUNT"
SH
chmod +x "$tmp/bin/compose"

run() {  # prints the exit code of the guard; $1 volume, $2 count, $3 ack
  ( export PATH="$tmp/bin:$PATH" FAKE_VOLUME="$1" GG_EXTERNAL_DB_EMPTY_OK="${3:-0}"
    COMPOSE=("$tmp/bin/compose")
    if [[ "$2" == "unreadable" ]]; then unset FAKE_COUNT; else export FAKE_COUNT="$2"; fi
    set -e
    # shellcheck disable=SC1090
    . "$tmp/block.sh" >"$tmp/out" 2>&1 ) && echo 0 || echo $?
}

[[ "$(run 1 0)" == 1 ]] || fail "an empty server with old data must stop the deploy"
grep -q "Moving an existing install" "$tmp/out" || fail "the message must point to the docs"
[[ "$(run 1 150)" == 0 ]] || fail "a server that holds the data must be allowed"
[[ "$(run 0 0)" == 0 ]] || fail "a new install with no old volume must be allowed"
[[ "$(run 1 0 1)" == 0 ]] || fail "GG_EXTERNAL_DB_EMPTY_OK=1 must allow a deliberate fresh start"
[[ "$(run 1 unreadable)" == 1 ]] || fail "an unreadable server with old data must stop the deploy"
echo "deploy-external: ok"
