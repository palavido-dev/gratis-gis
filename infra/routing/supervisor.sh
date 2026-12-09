#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Travel time engine supervisor (#857). Runs inside the routing
# container, which is a stock Valhalla image started with this script as
# its entrypoint (see the `routing` service in the compose files).
#
# It does two jobs and nothing else:
#
#   1. Builds routing tiles when portal-worker asks. The worker puts the
#      downloaded OpenStreetMap extracts in $ROUTING_DIR/input/ and writes
#      $ROUTING_DIR/request.json with a fresh "id". This script builds
#      the tiles from every extract in input/, appends to build.log and
#      keeps status.json current. The worker only reads those two files.
#   2. Serves the tiles it last built, on $ROUTING_PORT. A rebuild is
#      built beside the live tiles and swapped in only when it works, so
#      a failed build leaves the old data answering.
#
# It writes $ROUTING_DIR/heartbeat every few seconds, so the worker can
# tell the difference between "building" and "this container is not
# running".
#
# Nothing here reaches the network: the extracts are already on disk.
set -u
# Files in the shared folder are group writable: portal-worker (another
# user in the same group) reads and replaces what is written here.
umask 002

DIR="${ROUTING_DIR:-/data}"
PORT="${ROUTING_PORT:-8002}"
THREADS="${ROUTING_THREADS:-2}"
TILES="$DIR/tiles"
LIVE_CONFIG="$DIR/valhalla.json"
TAR="$DIR/tiles.tar"
BUILD_CONFIG="$DIR/valhalla-build.json"
LOG="$DIR/build.log"
STATUS="$DIR/status.json"
SERVE_PID=""

mkdir -p "$DIR/input"

# Compact JSON by hand: the image is not guaranteed to have jq.
json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  s="${s//$'\t'/ }"
  # Build logs carry colour codes and other control bytes (ESC is 0x1B).
  # JSON does not allow them raw in a string, so drop them.
  s="$(printf '%s' "$s" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | tr -d '\000-\037\177')"
  printf '%s' "$s"
}

# write_status <requestId> <building|ready|failed> [message] [builtAt] [tilesBytes]
write_status() {
  local id="$1" state="$2" message="${3:-}" built="${4:-}" bytes="${5:-}"
  {
    printf '{"requestId":"%s","state":"%s"' "$(json_escape "$id")" "$state"
    [ -n "$message" ] && printf ',"message":"%s"' "$(json_escape "$message")"
    [ -n "$built" ] && printf ',"builtAt":"%s"' "$built"
    [ -n "$bytes" ] && printf ',"tilesBytes":%s' "$bytes"
    printf '}\n'
  } > "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
}

heartbeat() {
  while true; do
    date -u +%s > "$DIR/heartbeat.tmp" && mv "$DIR/heartbeat.tmp" "$DIR/heartbeat"
    sleep 5
  done
}

make_config() {
  # make_config <tile dir> <config file> <tile extract (tar)> [with-admin]
  # The admin database (country borders, for driving rules) is named in
  # the build config so it can be created, and in the serving config
  # only once it exists. Time zones and elevation are not built.
  # The tiles are served from one tar extract, which the engine maps
  # into memory once for every thread (the way the measurements were
  # taken), and each thread's own tile cache is kept small.
  local args=(--mjolnir-tile-dir "$1" --mjolnir-tile-extract "$3"
    --mjolnir-concurrency "${ROUTING_BUILD_THREADS:-2}"
    --mjolnir-max-cache-size "${ROUTING_CACHE_BYTES:-268435456}"
    --httpd-service-listen "tcp://*:$PORT")
  if [ "${4:-}" = "with-admin" ] || [ -f "$DIR/admins.sqlite" ]; then
    args+=(--mjolnir-admin "$DIR/admins.sqlite")
  fi
  valhalla_build_config "${args[@]}" > "$2"
}

stop_service() {
  if [ -n "$SERVE_PID" ] && kill -0 "$SERVE_PID" 2>/dev/null; then
    kill "$SERVE_PID" 2>/dev/null
    wait "$SERVE_PID" 2>/dev/null
  fi
  SERVE_PID=""
}

start_service() {
  [ -f "$TAR" ] || return 0
  [ -f "$LIVE_CONFIG" ] || make_config "$TILES" "$LIVE_CONFIG" "$TAR"
  valhalla_service "$LIVE_CONFIG" "$THREADS" &
  SERVE_PID=$!
  echo "routing: serving $TILES on port $PORT (pid $SERVE_PID)"
}

request_id() {
  # The worker writes {"id":"<uuid>",...}; the uuid has no characters
  # that need unescaping.
  sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DIR/request.json" 2>/dev/null | head -n 1
}

build() {
  local id="$1" new="$DIR/tiles-new" old="$DIR/tiles-old" new_tar="$DIR/tiles-new.tar" inputs
  : > "$LOG"
  write_status "$id" building "Building travel time data"
  rm -rf "$new" "$old" "$new_tar"
  mkdir -p "$new"
  shopt -s nullglob
  inputs=("$DIR"/input/*.osm.pbf)
  shopt -u nullglob
  if [ "${#inputs[@]}" -eq 0 ]; then
    echo "no map data in $DIR/input" >> "$LOG"
    write_status "$id" failed "No map data was downloaded to build from."
    return 1
  fi
  if ! make_config "$new" "$BUILD_CONFIG" "$new_tar" with-admin 2>> "$LOG"; then
    write_status "$id" failed "Could not write the routing configuration."
    return 1
  fi
  echo "building from ${#inputs[@]} extract(s)" >> "$LOG"
  if ! valhalla_build_admins -c "$BUILD_CONFIG" "${inputs[@]}" >> "$LOG" 2>&1; then
    rm -rf "$new"
    write_status "$id" failed "$(tail -n 3 "$LOG" | tr '\n' ' ')"
    return 1
  fi
  valhalla_build_tiles -c "$BUILD_CONFIG" "${inputs[@]}" >> "$LOG" 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    rm -rf "$new"
    if [ "$rc" -eq 137 ]; then
      # SIGKILL: the container ran out of memory (the kernel's OOM killer).
      echo "the build was killed (exit 137), most likely out of memory" >> "$LOG"
      write_status "$id" failed "The build ran out of memory. Pick fewer or smaller regions, or ask the server owner to raise ROUTING_MEM_LIMIT."
    else
      write_status "$id" failed "$(tail -n 3 "$LOG" | tr '\n' ' ')"
    fi
    return 1
  fi
  if [ -z "$(ls -A "$new" 2>/dev/null)" ]; then
    rm -rf "$new"
    write_status "$id" failed "The build produced no tiles."
    return 1
  fi
  if ! valhalla_build_extract -c "$BUILD_CONFIG" -v >> "$LOG" 2>&1 || [ ! -s "$new_tar" ]; then
    rm -rf "$new" "$new_tar"
    write_status "$id" failed "Could not pack the tiles for serving. $(tail -n 2 "$LOG" | tr '\n' ' ')"
    return 1
  fi
  # Swap the new tiles in. The service reads them at start, so it is
  # stopped for the moment the folders change.
  stop_service
  mv -f "$new_tar" "$TAR"
  # The service reads only the packed tar, and every build starts from
  # the map extracts, never from earlier tiles, so the extracted folder
  # is a second copy of the same data (about the size of the tar, #946).
  # Drop it and leave an empty folder, since the serving config still
  # names it.
  rm -rf "$new" "$old" "$TILES"
  mkdir -p "$TILES"
  rm -f "$LIVE_CONFIG"
  start_service
  local bytes
  bytes=$(stat -c %s "$TAR" 2>/dev/null || echo 0)
  write_status "$id" ready "" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${bytes:-0}"
  echo "build finished" >> "$LOG"
}

trap 'stop_service; exit 0' TERM INT

# A restart in the middle of a build leaves status.json saying "building"
# for a request that will not be retried (it is already in last-request).
# Say so now, so the worker does not wait hours for it. But only when the
# build is really dead. A crashed builder is restarted by Docker within a
# second, so the heartbeat its previous life wrote is still fresh and its
# age cannot tell a live peer from that; what can is whether the beat
# advances. Read it, wait longer than the 5 s beat, read it again: a
# changed beat means another supervisor on this volume is alive and may be
# mid-build, so its build is left alone (#946).
HEARTBEAT_WAIT_S="${ROUTING_HEARTBEAT_WAIT_S:-12}"
peer_is_alive() {
  local first second
  first="$(cat "$DIR/heartbeat" 2>/dev/null || true)"
  sleep "$HEARTBEAT_WAIT_S"
  second="$(cat "$DIR/heartbeat" 2>/dev/null || true)"
  [ -n "$second" ] && [ "$second" != "$first" ]
}
if grep -q '"state":"building"' "$STATUS" 2>/dev/null && ! peer_is_alive; then
  stale_id="$(sed -n 's/.*"requestId":"\([^"]*\)".*/\1/p' "$STATUS" | head -n 1)"
  rm -rf "$DIR/tiles-new" "$DIR/tiles-new.tar"
  write_status "$stale_id" failed "The routing container restarted during the build. Build again."
fi

heartbeat &
start_service

last="$(cat "$DIR/last-request" 2>/dev/null || true)"
while true; do
  id="$(request_id)"
  if [ -n "$id" ] && [ "$id" != "$last" ]; then
    last="$id"
    echo "$id" > "$DIR/last-request"
    build "$id"
  fi
  # A crashed service is brought back; wait returns at once for a dead pid.
  if [ -n "$SERVE_PID" ] && ! kill -0 "$SERVE_PID" 2>/dev/null; then
    echo "routing: the service stopped; restarting"
    SERVE_PID=""
    start_service
  fi
  sleep 3 &
  wait $! 2>/dev/null
done
