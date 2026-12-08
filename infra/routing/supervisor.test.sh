#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# The routing supervisor builds tiles when asked, keeps the old tiles
# serving when a rebuild fails, and reports through status.json. Runs
# against fake Valhalla programs, so it needs no engine and no network.
#
#   bash infra/routing/supervisor.test.sh
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
sup_pid=""
cleanup() {
  [[ -n "$sup_pid" ]] && kill "$sup_pid" 2>/dev/null
  wait 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

bin="$work/bin"; data="$work/data"
mkdir -p "$bin" "$data/input"

# Fake engine. valhalla_build_tiles writes one tile file unless the
# input file says FAIL; valhalla_service just stays up and logs its start.
cat > "$bin/valhalla_build_config" <<'F'
#!/usr/bin/env bash
dir=""; admin=""; tar=""
while [[ $# -gt 0 ]]; do
  [[ "$1" == "--mjolnir-tile-dir" ]] && dir="$2"
  [[ "$1" == "--mjolnir-tile-extract" ]] && tar="$2"
  [[ "$1" == "--mjolnir-admin" ]] && admin="$2"
  shift
done
printf '{"mjolnir":{"tile_dir":"%s","tile_extract":"%s","admin":"%s"}}\n' "$dir" "$tar" "$admin"
F
cat > "$bin/valhalla_build_admins" <<'F'
#!/usr/bin/env bash
cfg="$2"; shift 2
for f in "$@"; do grep -q FAIL "$f" && { echo "bad extract $f" >&2; exit 1; }; done
admin="$(sed -n 's/.*"admin":"\([^"]*\)".*/\1/p' "$cfg")"
[[ -n "$admin" ]] && echo admins > "$admin"
F
cat > "$bin/valhalla_build_tiles" <<'F'
#!/usr/bin/env bash
cfg="$2"; shift 2
for f in "$@"; do grep -q FAIL "$f" && { echo "bad extract $f" >&2; exit 1; }; done
for f in "$@"; do
  grep -q KILL "$f" && { printf '\033[31mkilled\033[0m by the kernel\n' >&2; kill -9 $$; }
done
dir="$(sed -n 's/.*"tile_dir":"\([^"]*\)".*/\1/p' "$cfg")"
mkdir -p "$dir/2" && echo "tile for: $*" > "$dir/2/000.gph"
F
cat > "$bin/valhalla_build_extract" <<'F'
#!/usr/bin/env bash
cfg="$2"
tar="$(sed -n 's/.*"tile_extract":"\([^"]*\)".*/\1/p' "$cfg")"
dir="$(sed -n 's/.*"tile_dir":"\([^"]*\)".*/\1/p' "$cfg")"
cat "$dir"/2/000.gph > "$tar"
F
cat > "$bin/valhalla_service" <<'F'
#!/usr/bin/env bash
echo "service started with $1" >> "$ROUTING_DIR/service.log"
sleep 300
F
chmod +x "$bin"/*

ROUTING_DIR="$data" PATH="$bin:$PATH" bash "$root/infra/routing/supervisor.sh" > "$work/sup.log" 2>&1 &
sup_pid=$!
export ROUTING_DIR="$data"

fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; [[ -f "$work/sup.log" ]] && tail -n 5 "$work/sup.log"; fails=$((fails + 1)); }
wait_for() { # wait_for <seconds> <command...>
  local n="$1"; shift
  for _ in $(seq 1 $((n * 5))); do "$@" >/dev/null 2>&1 && return 0; sleep 0.2; done
  return 1
}
status_is() { grep -q "\"requestId\":\"$1\",\"state\":\"$2\"" "$data/status.json" 2>/dev/null; }

# A heartbeat shows the container is up.
wait_for 10 test -s "$data/heartbeat" && ok "writes a heartbeat" || bad "writes a heartbeat"

# 1. A request with a good extract builds, swaps in and serves.
echo "roads" > "$data/input/us_west-virginia.osm.pbf"
echo '{"id":"req-1","regions":["us/west-virginia"],"requestedAt":"2026-11-30T00:00:00Z"}' > "$data/request.json"
wait_for 20 status_is req-1 ready && ok "builds and reports ready" || bad "builds and reports ready"
grep -q '"tilesBytes":[0-9]' "$data/status.json" && ok "reports the tile size" || bad "reports the tile size"
grep -q '"builtAt":"20' "$data/status.json" && ok "reports when it was built" || bad "reports when it was built"
[[ ! -e "$data/tiles/2" && -d "$data/tiles" ]] && ok "keeps no second copy of the tiles, only an empty folder" || bad "keeps no second copy of the tiles, only an empty folder"
[[ -s "$data/tiles.tar" ]] && ok "serves from a packed extract" || bad "serves from a packed extract"
grep -q "tile_extract\":\"$data/tiles.tar" "$data/valhalla.json" && ok "serving config points at the extract" || bad "serving config points at the extract"
[[ -f "$data/admins.sqlite" ]] && ok "builds the admin database" || bad "builds the admin database"
wait_for 10 grep -q "service started" "$data/service.log" && ok "starts serving" || bad "starts serving"

# 2. A request with a bad extract fails and leaves the old tiles alone.
echo "FAIL" > "$data/input/bad.osm.pbf"
echo '{"id":"req-2","regions":["bad"],"requestedAt":"2026-11-30T01:00:00Z"}' > "$data/request.json"
wait_for 20 status_is req-2 failed && ok "reports a failed build" || bad "reports a failed build"
grep -q "bad extract" "$data/status.json" && ok "says why it failed" || bad "says why it failed"
[[ -s "$data/tiles.tar" ]] && ok "keeps the old tiles after a failed build" || bad "keeps the old tiles after a failed build"
[[ ! -d "$data/tiles-new" ]] && ok "cleans up the failed build" || bad "cleans up the failed build"

# 2b. A build killed for memory says so, and the status file stays valid JSON
# even though the build log carries colour codes.
rm -f "$data"/input/bad.osm.pbf
echo "KILL" > "$data/input/big.osm.pbf"
echo '{"id":"req-2b","regions":["big"],"requestedAt":"2026-11-30T01:30:00Z"}' > "$data/request.json"
wait_for 20 status_is req-2b failed && ok "reports a killed build as failed" || bad "reports a killed build as failed"
grep -q "ran out of memory" "$data/status.json" && ok "says it ran out of memory" || bad "says it ran out of memory"
if tr -d '\n' < "$data/status.json" | LC_ALL=C grep -q '[[:cntrl:]]'; then bad "status holds no control bytes"; else ok "status holds no control bytes"; fi
rm -f "$data/input/big.osm.pbf"

# 3. The same request id is not built twice.
before="$(wc -l < "$data/build.log")"
sleep 4
after="$(wc -l < "$data/build.log")"
[[ "$before" == "$after" ]] && ok "does not repeat a request it has handled" || bad "does not repeat a request it has handled"

# 4. No extract at all is a clear failure.
rm -f "$data"/input/*.osm.pbf
echo '{"id":"req-3","regions":[],"requestedAt":"2026-11-30T02:00:00Z"}' > "$data/request.json"
wait_for 20 status_is req-3 failed && ok "fails clearly with no map data" || bad "fails clearly with no map data"

# 5. A restart during a build is reported, not left as "building". A
# container restart takes every process with it, so stop the heartbeat
# too and let its last beat go stale.
pkill -P "$sup_pid" 2>/dev/null
kill "$sup_pid" 2>/dev/null; wait "$sup_pid" 2>/dev/null
echo $(( $(date -u +%s) - 3600 )) > "$data/heartbeat"
echo '{"requestId":"req-9","state":"building","message":"Building travel time data"}' > "$data/status.json"
ROUTING_DIR="$data" PATH="$bin:$PATH" bash "$root/infra/routing/supervisor.sh" > "$work/sup2.log" 2>&1 &
sup_pid=$!
wait_for 20 status_is req-9 failed && ok "reports a build cut short by a restart" || bad "reports a build cut short by a restart"
grep -q "restarted during the build" "$data/status.json" && ok "says the container restarted" || bad "says the container restarted"

# 6. A build that another live supervisor is running is not marked failed
# by a restarting one: its heartbeat keeps advancing.
pkill -P "$sup_pid" 2>/dev/null
kill "$sup_pid" 2>/dev/null; wait "$sup_pid" 2>/dev/null
echo '{"requestId":"req-10","state":"building","message":"Building travel time data"}' > "$data/status.json"
( while true; do date +%s%N > "$data/heartbeat"; sleep 0.5; done ) &
writer_pid=$!
ROUTING_DIR="$data" ROUTING_HEARTBEAT_WAIT_S=2 PATH="$bin:$PATH" bash "$root/infra/routing/supervisor.sh" > "$work/sup3.log" 2>&1 &
sup_pid=$!
sleep 6
kill "$writer_pid" 2>/dev/null
grep -q '"state":"building"' "$data/status.json" && grep -q req-10 "$data/status.json" \
  && ok "leaves a build alone while another supervisor's heartbeat advances" \
  || bad "leaves a build alone while another supervisor's heartbeat advances"

if [[ "$fails" -gt 0 ]]; then echo "$fails failed"; exit 1; fi
echo "all passed"
