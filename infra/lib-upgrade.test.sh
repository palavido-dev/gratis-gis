#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Exercise infra/lib-upgrade.sh, infra/upgrade.sh and
# infra/nas-snapshot.sh with a fake `docker` on PATH. The fake
# runs the real tar commands against plain folders that stand in for
# volumes, so the copy and restore round trip is real. Nothing here
# talks to a Docker daemon.
#
#   bash infra/lib-upgrade.test.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export FAKE="$work/fake"
mkdir -p "$work/bin" "$FAKE/vols" "$FAKE/dockerroot"

# Fake state, all under $FAKE:
#   vols/<name>/      a volume's files
#   volkeys           "<key> <volume name>" per line (the compose label)
#   running           present while the site "runs"; stop removes it
#   services          running service names
#   unhealthy         what `compose ps` reports as bad (service state)
cat > "$work/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case "$1" in
  info)
    if [[ "${2:-}" == "-f" ]]; then echo "$FAKE/dockerroot"; fi ;;
  image) [[ "$2" == "inspect" && "$3" == "gratis-gis-postgres:prod" ]] ;;
  images) echo "ghcr.io/palavido-dev/gratis-gis/postgres:v1" ;;
  volume)
    all="$*"; key="${all#*com.docker.compose.volume=}"; key="${key%% *}"
    awk -v k="$key" '$1==k {print $2}' "$FAKE/volkeys" ;;
  ps)
    if [[ " $* " == *" -q "* ]]; then [[ -f "$FAKE/running" ]] && echo abc123 || true
    else cat "$FAKE/services"; fi ;;
  inspect) echo 0 ;;
  compose)
    case " $* " in
      *" version"*) echo v2 ;;
      *" stop"*) rm -f "$FAKE/running" ;;
      *" start"*) touch "$FAKE/running" ;;
      *" config --services"*) echo portal-api; echo routing ;;
      *" ps "*) [[ -f "$FAKE/unhealthy" ]] && cat "$FAKE/unhealthy" || true ;;
      *" up "*) ;;
    esac ;;
  run)
    shift
    ent="" ; maps=()
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --rm) shift ;;
        --user|--entrypoint) [[ "$1" == "--entrypoint" ]] && ent="$2"; shift 2 ;;
        -v) m="$2"; src="${m%%:*}"; rest="${m#*:}"; dst="${rest%%:*}"
            [[ -d "$FAKE/vols/$src" ]] && src="$FAKE/vols/$src"
            maps+=("$dst=$src"); shift 2 ;;
        *) break ;;
      esac
    done
    shift   # the image
    args=()
    for a in "$@"; do
      for m in "${maps[@]}"; do a="${a//${m%%=*}/${m#*=}}"; done
      args+=("$a")
    done
    exec "$ent" "${args[@]}" ;;
  *) echo "unexpected docker call: $*" >&2; exit 2 ;;
esac
DOCKER
chmod +x "$work/bin/docker"
export PATH="$work/bin:$PATH"

fail() { echo "FAIL: $*" >&2; exit 1; }
eq() { [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"; }

# shellcheck source=infra/lib-upgrade.sh
. "$root/infra/lib-upgrade.sh"

# --- volumes ---------------------------------------------------------
mkvol() { mkdir -p "$FAKE/vols/$2"; echo "$1 $2" >> "$FAKE/volkeys"; }
mkvol pgdata gg_pgdata
mkvol miniodata gg_miniodata
mkvol caddy-data gg_caddy
mkdir -p "$FAKE/vols/gg_pgdata/base"
echo "row1" > "$FAKE/vols/gg_pgdata/base/1"
echo "hidden" > "$FAKE/vols/gg_pgdata/.hidden"
chmod 700 "$FAKE/vols/gg_pgdata"
echo "object" > "$FAKE/vols/gg_miniodata/o"

eq "$(gg_find_volume proj pgdata)" gg_pgdata "find volume"
eq "$(gg_find_volume proj nothing)" "" "missing volume"
eq "$(gg_helper_image nope gratis-gis-postgres:prod)" gratis-gis-postgres:prod "helper image"
gg_helper_image nope >/dev/null && fail "helper image should be missing"

snap="$work/snap"; mkdir -p "$snap"
gg_snapshot_volumes img proj "$snap" pgdata miniodata routing-data caddy-data >/dev/null
eq "$(cut -f1 "$snap/MANIFEST" | tr '\n' ' ')" "pgdata miniodata caddy-data " "manifest keys"
[[ -s "$snap/pgdata.tar" ]] || fail "pgdata.tar missing"
[[ ! -e "$snap/routing-data.tar" ]] || fail "missing volume must be skipped"

# Damage the volumes, then restore.
echo "new" > "$FAKE/vols/gg_pgdata/base/2"
rm "$FAKE/vols/gg_pgdata/base/1" "$FAKE/vols/gg_pgdata/.hidden"
rm -rf "$FAKE/vols/gg_miniodata"/*
gg_restore_volumes img "$snap" >/dev/null
eq "$(cat "$FAKE/vols/gg_pgdata/base/1")" row1 "restored file"
eq "$(cat "$FAKE/vols/gg_pgdata/.hidden")" hidden "restored dotfile"
[[ ! -e "$FAKE/vols/gg_pgdata/base/2" ]] || fail "restore must remove files added later"
eq "$(cat "$FAKE/vols/gg_miniodata/o")" object "restored second volume"
eq "$(stat -c %a "$FAKE/vols/gg_pgdata")" 700 "mode kept"

# A copy that cannot be read back is not accepted.
cat > "$work/bin/tar" <<'TAR'
#!/usr/bin/env bash
case " $* " in *" -tf "*) exit 1 ;; esac
exec /usr/bin/tar "$@"
TAR
chmod +x "$work/bin/tar"
if gg_snapshot_volumes img proj "$work/snap2" pgdata >/dev/null 2>&1; then fail "unreadable copy accepted"; fi
rm "$work/bin/tar"

# restore without a manifest fails
if gg_restore_volumes img "$work/empty" >/dev/null 2>&1; then fail "restore without manifest"; fi

# --- disk check ------------------------------------------------------
gg_disk_check "$work" "$work" 1024 1024 >/dev/null || fail "small copy should fit"
if gg_disk_check "$work" "$work" 999999999999 1024 >/dev/null; then fail "huge copy should not fit"; fi

# --- upgrade.sh end to end -------------------------------------------
# A tiny repo with two releases. deploy.sh and doctor.sh are stubs that
# read their behaviour from queues in $FAKE.
origin="$work/origin"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.org GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.org
git init -q "$origin"
mkdir -p "$origin/infra"
cat > "$origin/infra/deploy.sh" <<'STUB'
#!/usr/bin/env bash
mode="$(head -n 1 "$FAKE/deploy_queue" 2>/dev/null || true)"; sed -i 1d "$FAKE/deploy_queue" 2>/dev/null || true
echo "=== Syncing repo to ${GG_REF} ==="
[[ "$mode" == "fail_before_up" ]] && { echo "build exploded"; exit 1; }
echo "=== Bringing up stack ==="
touch "$FAKE/running"
case "$mode" in
  fail_after_up) echo "UPGRADED" > "$FAKE/vols/gg_pgdata/marker"; echo "migrate exploded"; exit 1 ;;
  unhealthy) echo "UPGRADED" > "$FAKE/vols/gg_pgdata/marker"; echo "portal-api restarting" > "$FAKE/unhealthy" ;;
esac
echo "deployed ${GG_REF}" >> "$FAKE/deployed"
STUB
cat > "$origin/infra/doctor.sh" <<'STUB'
#!/usr/bin/env bash
mode="$(head -n 1 "$FAKE/doctor_queue" 2>/dev/null || true)"; sed -i 1d "$FAKE/doctor_queue" 2>/dev/null || true
[[ "$mode" == "fail" ]] && { echo "FAIL  caddy not answering"; exit 1; }
echo "PASS  fine"
STUB
echo "services: {}" > "$origin/infra/docker-compose.prod.yml"
cp "$root/infra/upgrade.sh" "$root/infra/lib-upgrade.sh" "$origin/infra/"
git -C "$origin" add -A && git -C "$origin" commit -qm one
git -C "$origin" branch -M main
git -C "$origin" tag v1.0.0
echo "# two" >> "$origin/infra/deploy.sh"
git -C "$origin" commit -qam two && git -C "$origin" tag v2.0.0

reset_site() {
  : # fresh site
  rm -rf "$work/site" "$work/snaps"
  git clone -q "$origin" "$work/site"
  git -C "$work/site" checkout -q v1.0.0
  echo "KEY=1" > "$work/site/infra/.env.prod"
  touch "$FAKE/running"
  echo "portal-api" > "$FAKE/services"; echo "routing" >> "$FAKE/services"
  rm -f "$FAKE/unhealthy" "$FAKE/deployed" "$FAKE/calls"
  rm -rf "$FAKE/vols/gg_pgdata" "$FAKE/vols/gg_miniodata" "$FAKE/vols/gg_caddy"
  mkdir -p "$FAKE/vols/gg_pgdata" "$FAKE/vols/gg_miniodata" "$FAKE/vols/gg_caddy"
  echo orig > "$FAKE/vols/gg_pgdata/data"
}
run_upgrade() {
  GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" GG_SNAPSHOT_DIR="$work/snaps" \
    GG_HEALTH_TRIES=1 GG_HEALTH_SLEEP=0 \
    bash ${DEBUGX:+-x} "$work/site/infra/upgrade.sh" "$@" > "$work/out.txt" 2>&1
}
head_tag() { git -C "$work/site" describe --tags --exact-match; }

# --check changes nothing
reset_site
run_upgrade 2.0.0 --check || { cat "$work/out.txt"; fail "--check"; }
eq "$(head_tag)" v1.0.0 "check leaves version"
for d in "$work"/snaps/pre-upgrade-*; do [[ ! -e "$d" ]] || fail "--check made a copy"; done

# a bad credential key is reported before anything changes
reset_site
echo "CREDENTIAL_ENCRYPTION_KEY=not base64!" >> "$work/site/infra/.env.prod"
run_upgrade 2.0.0 --check || fail "--check with bad key"
grep -q "WARNING: CREDENTIAL_ENCRYPTION_KEY" "$work/out.txt" || fail "key warning"
reset_site
echo "CREDENTIAL_ENCRYPTION_KEY=$(head -c 32 /dev/zero | base64)" >> "$work/site/infra/.env.prod"
run_upgrade 2.0.0 --check || fail "--check with good key"
grep -q "WARNING" "$work/out.txt" && fail "good key warned"

# success
reset_site
: > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
run_upgrade 2.0.0 --yes || { cat "$work/out.txt"; fail "success run"; }
eq "$(head_tag)" v2.0.0 "upgraded"
grep -q "You are now on" "$work/out.txt" || fail "success message"
dir="$(ls -d "$work/snaps"/pre-upgrade-*)"
[[ -s "$dir/pgdata.tar" && -s "$dir/env.prod" && -s "$dir/upgrade.sh" && -s "$dir/lib-upgrade.sh" ]] || fail "copy contents"
eq "$(stat -c %a "$dir")" 700 "snapshot dir mode"
[[ "$(wc -l < "$FAKE/vols/../deployed")" -ge 1 ]] || fail "deploy ran"

# already on target, and downgrade refused
run_upgrade 2.0.0 --yes || fail "already on"
grep -q "Already on" "$work/out.txt" || fail "already-on message"
if run_upgrade 1.0.0 --yes; then fail "downgrade accepted"; fi
grep -q "only moves forward" "$work/out.txt" || fail "downgrade message"

# fails after the database may have changed: data restored, old version back
reset_site
printf 'fail_after_up\nok\n' > "$FAKE/deploy_queue"; printf 'ok\nok\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code after rollback"
eq "$(head_tag)" v1.0.0 "rolled back version"
[[ ! -e "$FAKE/vols/gg_pgdata/marker" ]] || fail "data not restored"
eq "$(cat "$FAKE/vols/gg_pgdata/data")" orig "data intact"
grep -q "back on v1.0.0" "$work/out.txt" || fail "rollback message"
grep -q "deployed v1.0.0" "$FAKE/deployed" || fail "old version redeployed"

# fails before the stack was touched: no restore
reset_site
printf 'fail_before_up\nok\n' > "$FAKE/deploy_queue"; printf 'ok\nok\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code early failure"
grep -q "nothing to restore" "$work/out.txt" || fail "early failure should skip restore"
eq "$(head_tag)" v1.0.0 "early failure version"

# unhealthy services after a clean deploy
reset_site
printf 'unhealthy\nok\n' > "$FAKE/deploy_queue"; printf 'ok\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code unhealthy"
grep -q "portal-api is restarting" "$work/out.txt" || fail "unhealthy reported"
[[ ! -e "$FAKE/vols/gg_pgdata/marker" ]] || fail "unhealthy: data not restored"

# doctor fails only after the upgrade: roll back
reset_site
printf 'ok\nok\n' > "$FAKE/deploy_queue"; printf 'ok\nfail\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code doctor"
grep -q "not there before" "$work/out.txt" || fail "doctor message"

# doctor already failing before: not a reason to roll back
reset_site
printf 'ok\n' > "$FAKE/deploy_queue"; printf 'fail\nfail\n' > "$FAKE/doctor_queue"
run_upgrade 2.0.0 --yes || { cat "$work/out.txt"; fail "pre-existing doctor failure"; }
eq "$(head_tag)" v2.0.0 "kept upgrade"

# manual rollback from the saved copy, run from the copy's own script
reset_site
: > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
run_upgrade 2.0.0 --yes
dir="$(ls -d "$work/snaps"/pre-upgrade-*)"
echo changed > "$FAKE/vols/gg_pgdata/data"
GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" bash "$dir/upgrade.sh" --rollback "$dir" --yes > "$work/out.txt" 2>&1 \
  || { cat "$work/out.txt"; fail "manual rollback"; }
eq "$(head_tag)" v1.0.0 "manual rollback version"
eq "$(cat "$FAKE/vols/gg_pgdata/data")" orig "manual rollback data"

# --- nas-snapshot.sh -------------------------------------------------
mkvol boot gg_boot
echo secret > "$FAKE/vols/gg_boot/pw"
rm -f "$FAKE/running"
nas="$work/nas"; mkdir -p "$nas"
cp "$root/infra/nas-snapshot.sh" "$root/infra/lib-upgrade.sh" "$nas/"
out="$(bash "$nas/nas-snapshot.sh" backup --project proj --dir "$work/nasbk" 2>&1)" || { echo "$out"; fail "nas backup"; }
nd="$(ls -d "$work/nasbk"/pre-update-*)"
[[ -s "$nd/boot.tar" && -s "$nd/pgdata.tar" ]] || fail "nas copy contents"
touch "$FAKE/running"
if bash "$nas/nas-snapshot.sh" backup --project proj --dir "$work/nasbk2" >/dev/null 2>&1; then fail "nas backup must refuse while running"; fi
rm -f "$FAKE/running"

echo "lib-upgrade tests passed"
