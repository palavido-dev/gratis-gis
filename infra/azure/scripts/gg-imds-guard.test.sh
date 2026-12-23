#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests gg-imds-guard.sh with a small stateful fake of iptables and docker.
#   bash infra/azure/scripts/gg-imds-guard.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
fail() { echo "FAIL: $*" >&2; exit 1; }

# The fake keeps one rule per line in $FAKE_RULES as "<chain> <rule text>",
# the chains that exist in $FAKE_CHAINS, and a log of every call.
cat >"$T/bin/iptables" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
touch "$FAKE_RULES" "$FAKE_CHAINS"
has_chain() { grep -qx "$1" "$FAKE_CHAINS"; }
case "$1" in
  -n) has_chain "$3" && exit 0 || exit 1 ;;
  -N) has_chain "$2" && exit 1; echo "$2" >>"$FAKE_CHAINS"; exit 0 ;;
  -F) has_chain "$2" || exit 1; sed -i "/^$2 /d" "$FAKE_RULES"; exit 0 ;;
  -C) c="$2"; shift 2; grep -qxF "$c $*" "$FAKE_RULES" && exit 0 || exit 1 ;;
  -A) c="$2"; shift 2; echo "$c $*" >>"$FAKE_RULES"; exit 0 ;;
  -I) c="$2"; shift 3; { echo "$c $*"; cat "$FAKE_RULES"; } >"$FAKE_RULES.new"; mv "$FAKE_RULES.new" "$FAKE_RULES"; exit 0 ;;
  -D) c="$2"; shift 2; grep -vxF "$c $*" "$FAKE_RULES" >"$FAKE_RULES.new" || true; mv "$FAKE_RULES.new" "$FAKE_RULES"; exit 0 ;;
  -S) grep "^$2 " "$FAKE_RULES" | sed -E 's#^([^ ]+) (.*)$#-A \1 \2#; s#-s ([0-9.]+) #-s \1/32 #; s#-d ([0-9.]+) #-d \1/32 #' ; exit 0 ;;
esac
exit 0
FAKE
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
if [ "$1" = "events" ]; then printf 'start\nstart\n'; exit 0; fi
[ "${FAKE_PG:-}" = "none" ] && exit 1
echo "${FAKE_PG_IPS:-172.18.0.5 172.19.0.7} "
FAKE
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" FAKE_LOG="$T/log" FAKE_RULES="$T/rules" FAKE_CHAINS="$T/chains" GG_GUARD_TEST_ALLOW_NONROOT=1
reset() { : >"$T/log"; : >"$T/rules"; : >"$T/chains"; }
guard() { bash "$HERE/gg-imds-guard.sh" "$@" >/dev/null; }

# 1. Docker is up: DROP, postgres exceptions above it, hooked in.
reset; echo DOCKER-USER >"$T/chains"
guard
grep -qxF 'GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/rules" || fail "no drop rule"
grep -qxF 'GG-IMDS-GUARD -s 172.18.0.5 -d 169.254.169.254 -j RETURN' "$T/rules" || fail "postgres address 1"
grep -qxF 'GG-IMDS-GUARD -s 172.19.0.7 -d 169.254.169.254 -j RETURN' "$T/rules" || fail "postgres address 2"
ret="$(grep -n 'GG-IMDS-GUARD.*RETURN' "$T/rules" | tail -1 | cut -d: -f1)"
drop="$(grep -n 'GG-IMDS-GUARD.*DROP' "$T/rules" | cut -d: -f1)"
[ "$ret" -lt "$drop" ] || fail "RETURN must come before DROP"
grep -qxF 'DOCKER-USER -j GG-IMDS-GUARD' "$T/rules" || fail "not hooked in"
echo "  ok  drops the metadata address, postgres excepted, chain hooked in"

# 2. A refresh never empties the chain and never hooks in twice.
: >"$T/log"
guard
if grep -qE '^-F |^-X ' "$T/log"; then fail "the chain was flushed"; fi
[ "$(grep -c 'DOCKER-USER -j GG-IMDS-GUARD' "$T/rules")" = "1" ] || fail "hooked in twice"
[ "$(grep -c RETURN "$T/rules")" = "2" ] || { cat "$T/rules" "$T/log" >&2; fail "exceptions duplicated"; }
echo "  ok  a refresh keeps the chain in place and changes nothing when nothing moved"

# 3. Postgres moves: new address added, old one removed, DROP stays.
FAKE_PG_IPS="172.18.0.9" guard
grep -qxF 'GG-IMDS-GUARD -s 172.18.0.9 -d 169.254.169.254 -j RETURN' "$T/rules" || fail "new address missing"
if grep -q '172.18.0.5' "$T/rules"; then fail "old address still exempt"; fi
grep -qxF 'GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/rules" || fail "drop lost"
echo "  ok  a recreated postgres container gets the exception, the old address loses it"

# 4. No postgres: no exceptions.
FAKE_PG=none guard
if grep -q 'RETURN' "$T/rules"; then fail "exception left without postgres"; fi
grep -qxF 'GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/rules" || fail "no drop when postgres is down"
echo "  ok  no postgres container means no exception"

# 5. Boot: before Docker exists the early mode creates everything, drop only.
reset
guard --early
grep -qx 'DOCKER-USER' "$T/chains" || fail "DOCKER-USER not created"
grep -qxF 'GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/rules" || fail "no early drop"
grep -qxF 'DOCKER-USER -j GG-IMDS-GUARD' "$T/rules" || fail "early hook missing"
if grep -q 'RETURN' "$T/rules"; then fail "early mode added an exception"; fi
guard
grep -qxF 'GG-IMDS-GUARD -s 172.18.0.5 -d 169.254.169.254 -j RETURN' "$T/rules" || fail "exception not added after Docker started"
echo "  ok  boot rule closes the gap before Docker, the next run adds the exception"

# 6. Default mode before Docker runs does nothing.
reset
guard
[ ! -s "$T/rules" ] || fail "wrote rules without DOCKER-USER"
echo "  ok  without --early, nothing happens before Docker starts"

# 7. Watch mode runs the guard at start and on each postgres start.
reset; echo DOCKER-USER >"$T/chains"
guard --watch
[ "$(grep -c 'RETURN' "$T/rules")" = "2" ] || fail "watch mode did not apply the exception"
echo "guard checks passed"
