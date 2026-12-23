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
# Safe to run again. The gg-imds-guard timer runs it every minute, so the
# rules come back by themselves after `systemctl restart docker`, and
# follow the postgres container when it is recreated at a new address.
#
# For tests, GG_PG_CONTAINER, and fake iptables and docker on PATH.
set -euo pipefail

CHAIN="GG-IMDS-GUARD"
IMDS="169.254.169.254"
PG="${GG_PG_CONTAINER:-gratis-gis-prod-postgres}"

if [ "$(id -u)" != "0" ] && [ "${GG_GUARD_TEST_ALLOW_NONROOT:-}" != "1" ]; then
  echo "gg-imds-guard: must run as root." >&2
  exit 1
fi

# Docker creates DOCKER-USER when it starts. Before that there are no
# containers to fence, and the timer will try again.
if ! iptables -n -L DOCKER-USER >/dev/null 2>&1; then
  echo "gg-imds-guard: DOCKER-USER chain not present (Docker is not running). Nothing to do."
  exit 0
fi

iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"

# The postgres container's address on each network it is attached to.
pg_ips="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$PG" 2>/dev/null || true)"
for ip in $pg_ips; do
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
  iptables -A "$CHAIN" -s "$ip" -d "$IMDS" -j RETURN
done
iptables -A "$CHAIN" -d "$IMDS" -j DROP

iptables -C DOCKER-USER -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER 1 -j "$CHAIN"
echo "gg-imds-guard: containers cannot reach $IMDS (postgres excepted: ${pg_ips:-not running})."
