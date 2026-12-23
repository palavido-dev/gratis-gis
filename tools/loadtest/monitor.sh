#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Samples the server's CPU, memory, disk and Postgres connections every few
# seconds into a CSV, until it is stopped. Run it ON the server being tested.
#
#   tools/loadtest/monitor.sh results/run1-server.csv [interval_seconds]
#
# Environment:
#   PG_CONTAINER   Postgres container name (default: the first running container with "postgres" in its name)
#   PG_USER, PG_DB database login (default gratisgis, gratisgis)
#   DISK_DEVICE    block device to watch, e.g. sda or nvme0n1 (default: the device holding /var/lib/docker, else all)
set -euo pipefail
out="${1:?usage: monitor.sh <out.csv> [interval]}"
every="${2:-5}"
mkdir -p "$(dirname "$out")"

pg="${PG_CONTAINER:-}"
if [ -z "$pg" ] && command -v docker >/dev/null 2>&1; then
  pg="$(docker ps --format '{{.Names}}' | grep -i postgres | head -1 || true)"
fi
pguser="${PG_USER:-gratisgis}"
pgdb="${PG_DB:-gratisgis}"

dev="${DISK_DEVICE:-}"
if [ -z "$dev" ] && [ -d /var/lib/docker ]; then
  dev="$(df --output=source /var/lib/docker 2>/dev/null | tail -1 | sed 's#/dev/##; s#[0-9]*$##; s#p$##' || true)"
fi

cpu_line() { awk '/^cpu /{print $2+$3+$4+$7+$8, $2+$3+$4+$5+$6+$7+$8}' /proc/stat; }
disk_sectors() {
  awk -v d="$dev" '$3 ~ /^(sd[a-z]+|vd[a-z]+|nvme[0-9]+n[0-9]+|xvd[a-z]+)$/ && (d=="" || $3==d) {r+=$6; w+=$10} END{print r+0, w+0}' /proc/diskstats
}

echo "time,cpu_pct,load1,mem_used_mb,mem_total_mb,swap_used_mb,disk_read_mbps,disk_write_mbps,pg_connections,pg_active,pg_lock_waiting,pg_idle_in_txn,top_container,top_container_cpu_pct" > "$out"
read -r b0 t0 < <(cpu_line)
read -r r0 w0 < <(disk_sectors)
trap 'exit 0' INT TERM
while true; do
  sleep "$every"
  read -r b1 t1 < <(cpu_line)
  read -r r1 w1 < <(disk_sectors)
  cpu=$(awk -v b0="$b0" -v b1="$b1" -v t0="$t0" -v t1="$t1" 'BEGIN{d=t1-t0; printf "%.1f", (d>0) ? 100*(b1-b0)/d : 0}')
  rd=$(awk -v a="$r0" -v b="$r1" -v s="$every" 'BEGIN{printf "%.2f", (b-a)*512/1048576/s}')
  wr=$(awk -v a="$w0" -v b="$w1" -v s="$every" 'BEGIN{printf "%.2f", (b-a)*512/1048576/s}')
  b0=$b1; t0=$t1; r0=$r1; w0=$w1
  load=$(cut -d' ' -f1 /proc/loadavg)
  mem=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /SwapTotal/{st=$2} /SwapFree/{sf=$2} END{printf "%d,%d,%d", (t-a)/1024, t/1024, (st-sf)/1024}' /proc/meminfo)
  conns=""; active=""; lockw=""; idletx=""
  if [ -n "$pg" ]; then
    # connections, active queries, sessions waiting on a lock, sessions idle inside a transaction
    row=$(docker exec "$pg" psql -U "$pguser" -d "$pgdb" -tA -F, -c "select count(*), count(*) filter (where state='active'), count(*) filter (where wait_event_type='Lock'), count(*) filter (where state like 'idle in transaction%') from pg_stat_activity where datname='$pgdb'" 2>/dev/null || true)
    IFS=, read -r conns active lockw idletx <<< "$row"
  fi
  topc=""; topcpu=""
  if command -v docker >/dev/null 2>&1; then
    line=$(docker stats --no-stream --format '{{.Name}},{{.CPUPerc}}' 2>/dev/null | sed 's/%//' | sort -t, -k2 -nr | head -1 || true)
    topc="${line%%,*}"; topcpu="${line##*,}"
  fi
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ),$cpu,$load,$mem,$rd,$wr,$conns,$active,$lockw,$idletx,$topc,$topcpu" >> "$out"
done
