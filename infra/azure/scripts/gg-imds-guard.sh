#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Keep containers away from the Azure instance metadata service.
#
# On Azure, 169.254.169.254 hands the VM's managed identity tokens to
# any caller on the VM. Here that identity can read every secret in Key
# Vault and write the database backups. A Docker container can reach that
# address through the bridge network, so code execution inside one
# container (a dependency, the render service) would become vault and
# backup access.
#
# This drops traffic from every Docker network to the metadata address,
# except from the postgres container, which pgBackRest needs for its
# managed identity sign-in to the backup container. Host processes
# (gg-secrets-sync, the Azure agents) are not affected: the rule is in
# DOCKER-USER, which sees forwarded container traffic only.
#
# Modes:
#   (none)    make sure the DROP rule is there and the postgres exception
#             matches the container's current address. Never empties the
#             chain, so there is no moment when it is open.
#   --early   boot only, before Docker starts: create DOCKER-USER and the
#             chain with the DROP rule, so containers that Docker restarts
#             at boot never see an open path. Docker keeps an existing
#             DOCKER-USER chain.
#   --watch   run in the background, and re-run the default mode whenever
#             the postgres container starts (a new address).
# The timer also runs the default mode every minute, as a backstop.
#
# Residual risk: the exception is by address. Containers that keep the
# NET_RAW capability (keycloak, minio, caddy) share a bridge with
# postgres and could in theory forge its address. Closing that means
# dropping NET_RAW from those services in the Compose files.
#
# For tests, GG_PG_CONTAINER, and fake iptables and docker on PATH.
set -euo pipefail

CHAIN="GG-IMDS-GUARD"
IMDS="169.254.169.254"
PG="${GG_PG_CONTAINER:-gratis-gis-prod-postgres}"
MODE="${1:-}"

if [ "$(id -u)" != "0" ] && [ "${GG_GUARD_TEST_ALLOW_NONROOT:-}" != "1" ]; then
  echo "gg-imds-guard: must run as root." >&2
  exit 1
fi

# The chain with its DROP rule, hooked in at the top of DOCKER-USER.
# Nothing here ever flushes the chain.
ensure_base() {
  iptables -N "$CHAIN" 2>/dev/null || true
  iptables -C "$CHAIN" -d "$IMDS" -j DROP 2>/dev/null || iptables -A "$CHAIN" -d "$IMDS" -j DROP
  iptables -C DOCKER-USER -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER 1 -j "$CHAIN"
}

case "$MODE" in
  --early)
    iptables -N DOCKER-USER 2>/dev/null || true
    ensure_base
    echo "gg-imds-guard: boot rule in place; containers cannot reach $IMDS."
    exit 0
    ;;
  --watch)
    # One line per postgres container start. Run once first, in case it
    # started before the watcher did.
    "$0" || true
    docker events --filter type=container --filter event=start --filter "container=$PG" |
      while read -r _; do "$0" || true; done
    exit 0
    ;;
  "") ;;
  *) echo "gg-imds-guard: unknown argument $MODE" >&2; exit 1 ;;
esac

# Docker creates DOCKER-USER when it starts. Before that there are no
# containers to fence, and the timer will try again.
if ! iptables -n -L DOCKER-USER >/dev/null 2>&1; then
  echo "gg-imds-guard: DOCKER-USER chain not present (Docker is not running). Nothing to do."
  exit 0
fi

ensure_base

# The postgres container's address on each network it is attached to.
pg_ips="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$PG" 2>/dev/null || true)"
want=""
for ip in $pg_ips; do
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && want="$want $ip"
done

# Exceptions already in the chain.
have="$(iptables -S "$CHAIN" 2>/dev/null | sed -n "s#^-A $CHAIN -s \([0-9.]*\)/32 -d $IMDS/32 -j RETURN\$#\1#p" | tr "\n" " ")"

# Add the new ones at the top (before the DROP), then remove stale ones.
for ip in $want; do
  case " $have " in *" $ip "*) ;; *) iptables -I "$CHAIN" 1 -s "$ip" -d "$IMDS" -j RETURN ;; esac
done
for ip in $have; do
  case " $want " in *" $ip "*) ;; *) iptables -D "$CHAIN" -s "$ip" -d "$IMDS" -j RETURN ;; esac
done
echo "gg-imds-guard: containers cannot reach $IMDS (postgres excepted:${want:- not running})."
