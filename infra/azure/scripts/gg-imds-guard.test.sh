#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Tests gg-imds-guard.sh with fake iptables and docker commands.
#   bash infra/azure/scripts/gg-imds-guard.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
fail() { echo "FAIL: $*" >&2; exit 1; }

cat >"$T/bin/iptables" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
case "$*" in
  "-n -L DOCKER-USER") [ "${FAKE_NO_CHAIN:-0}" = "1" ] && exit 1; exit 0 ;;
  "-N GG-IMDS-GUARD") [ -f "$FAKE_LOG.chain" ] && exit 1; touch "$FAKE_LOG.chain"; exit 0 ;;
  "-C DOCKER-USER -j GG-IMDS-GUARD") [ -f "$FAKE_LOG.jump" ] && exit 0; exit 1 ;;
  "-I DOCKER-USER 1 -j GG-IMDS-GUARD") touch "$FAKE_LOG.jump"; exit 0 ;;
esac
exit 0
FAKE
cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
[ "${FAKE_PG:-}" = "none" ] && exit 1
echo "172.18.0.5 172.19.0.7 "
FAKE
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" FAKE_LOG="$T/log" GG_GUARD_TEST_ALLOW_NONROOT=1

bash "$HERE/gg-imds-guard.sh" >/dev/null
grep -qx -- '-A GG-IMDS-GUARD -s 172.18.0.5 -d 169.254.169.254 -j RETURN' "$T/log" || fail "postgres address 1 not allowed"
grep -qx -- '-A GG-IMDS-GUARD -s 172.19.0.7 -d 169.254.169.254 -j RETURN' "$T/log" || fail "postgres address 2 not allowed"
grep -qx -- '-A GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/log" || fail "no drop rule"
ret_line="$(grep -n -- '-j RETURN' "$T/log" | head -1 | cut -d: -f1)"
drop_line="$(grep -n -- '-j DROP' "$T/log" | cut -d: -f1)"
[ "$ret_line" -lt "$drop_line" ] || fail "RETURN must come before DROP"
grep -qx -- '-I DOCKER-USER 1 -j GG-IMDS-GUARD' "$T/log" || fail "chain not hooked in"
echo "  ok  drops the metadata address, postgres excepted, chain hooked in"

: >"$T/log"
bash "$HERE/gg-imds-guard.sh" >/dev/null
if grep -q -- '-I DOCKER-USER' "$T/log"; then fail "hooked in twice"; fi
grep -qx -- '-F GG-IMDS-GUARD' "$T/log" || fail "second run did not rebuild the chain"
echo "  ok  second run rebuilds the chain without a second hook"

: >"$T/log"
FAKE_PG=none bash "$HERE/gg-imds-guard.sh" >/dev/null
if grep -q -- '-j RETURN' "$T/log"; then fail "exception written without a postgres container"; fi
grep -qx -- '-A GG-IMDS-GUARD -d 169.254.169.254 -j DROP' "$T/log" || fail "no drop when postgres is down"
echo "  ok  no postgres container means no exception"

: >"$T/log"
FAKE_NO_CHAIN=1 bash "$HERE/gg-imds-guard.sh" >/dev/null || fail "should exit 0 before Docker runs"
if grep -q -- '-A ' "$T/log"; then fail "wrote rules without DOCKER-USER"; fi
echo "  ok  before Docker starts it does nothing and exits 0"
echo "guard checks passed"
