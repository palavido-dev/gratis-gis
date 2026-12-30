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
  image) [[ "$2" == "inspect" && ( "$3" == "gratis-gis-postgres:prod" || "$3" == img || -f "$FAKE/have_$3" ) ]] ;;
  images) echo "ghcr.io/palavido-dev/gratis-gis/postgres:v1" ;;
  volume)
    all="$*"; key="${all#*com.docker.compose.volume=}"; key="${key%% *}"
    awk -v k="$key" '$1==k {print $2}' "$FAKE/volkeys" ;;
  ps)
    if [[ " $* " == *" -aq "* ]]; then cat "$FAKE/ids"
    elif [[ " $* " == *" -q "* ]]; then [[ -f "$FAKE/running" ]] && echo abc123 || true
    else cat "$FAKE/services"; fi ;;
  inspect) [[ "$2" == "-f" ]] && cat "$FAKE/ctr_image_$4" 2>/dev/null || echo 0 ;;
  compose)
    case " $* " in
      *" version"*) echo v2 ;;
      *" stop"*)
        rm -f "$FAKE/running"
        # something else uses disk between the check and the build
        if [[ -f "$FAKE/eat_mb" ]]; then
          dd if=/dev/zero of="$FAKE/dockerroot/eaten" bs=1M count="$(cat "$FAKE/eat_mb")" 2>/dev/null || true
        fi ;;
      *" start"*)
        # a profile-wide start fails on a service that was never created
        if [[ -f "$FAKE/never_created" && "$*" == *" start" ]]; then
          echo "no container for service scripts-runner" >&2; exit 1
        fi
        echo "start $*" >> "$FAKE/starts"; touch "$FAKE/running" ;;
      *" logs "*) echo "migration 20261201_x failed: division by zero" ;;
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
    if [[ "$ent" == tar && " ${args[*]} " == *" -cpf "* ]]; then
      [[ -f "$FAKE/slow_copy" ]] && exec sleep 30
      [[ -f "$FAKE/fail_copy" ]] && { echo partial > "${args[${#args[@]}-2]}" 2>/dev/null || true; exit 1; }
    fi
    exec "$ent" "${args[@]}" ;;
  tag) [[ -f "$FAKE/tag_fails" ]] && exit 1; touch "$FAKE/have_$3" 2>/dev/null || { mkdir -p "$(dirname "$FAKE/have_$3")"; touch "$FAKE/have_$3"; } ;;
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

# gg_pick_helper_image in external mode: the kept tag first, then the
# portal's image, then an image of any container, then compose's images.
eval "$(sed -n '/^GG_HELPER_TAG=/p;/^gg_pick_helper_image()/,/^}/p' "$root/infra/upgrade.sh")"
cat > "$work/bin/fake-compose" <<'FC'
#!/usr/bin/env bash
case " $* " in
  *" ps -q portal-api"*) [[ -f "$FAKE/portal_running" ]] && echo ctr-portal || true ;;
  *" ps -aq"*) [[ -f "$FAKE/stopped_ctr" ]] && echo ctr-old || true ;;
  *" config --images"*) cat "$FAKE/compose_images" 2>/dev/null || true ;;
esac
FC
chmod +x "$work/bin/fake-compose"
COMPOSE=("$work/bin/fake-compose")
export GG_DB_EXTERNAL=1
# nothing here at all
if gg_pick_helper_image >/dev/null; then fail "no helper image exists, one was picked"; fi
# the portal's image was replaced by an upgrade: its ID is gone, its container too
echo sha256:oldid > "$FAKE/ctr_image_ctr-portal"; touch "$FAKE/portal_running"
if gg_pick_helper_image >/dev/null; then fail "an image ID that is gone was picked"; fi
# an image of a stopped container of the stack still works
echo sha256:stoppedid > "$FAKE/ctr_image_ctr-old"; touch "$FAKE/stopped_ctr" "$FAKE/have_sha256:stoppedid"
rm -f "$FAKE/portal_running"
eq "$(gg_pick_helper_image)" sha256:stoppedid "image of a stopped container"
# an image the compose files name that is already here
rm -f "$FAKE/stopped_ctr"; echo "ghcr.io/x/portal-api:v2" > "$FAKE/compose_images"; touch "$FAKE/have_ghcr.io/x/portal-api:v2" 2>/dev/null || { mkdir -p "$FAKE/have_ghcr.io/x"; touch "$FAKE/have_ghcr.io/x/portal-api:v2"; }
eq "$(gg_pick_helper_image)" "ghcr.io/x/portal-api:v2" "compose image on this server"
# the kept tag wins over all of them
touch "$FAKE/have_$GG_HELPER_TAG" 2>/dev/null || { mkdir -p "$(dirname "$FAKE/have_$GG_HELPER_TAG")"; touch "$FAKE/have_$GG_HELPER_TAG"; }
eq "$(gg_pick_helper_image)" "$GG_HELPER_TAG" "kept helper tag"
# a named image wins when it is here
touch "$FAKE/have_mine"
eq "$(GG_HELPER_IMAGE=mine gg_pick_helper_image)" mine "image named by the person"
# bundled database: the postgres tag, never the portal image
eq "$(GG_DB_EXTERNAL=0 gg_pick_helper_image)" gratis-gis-postgres:prod "bundled helper"
# The helper image is kept under a tag in external mode only.
eval "$(sed -n '/^gg_keep_helper_image()/,/^}/p' "$root/infra/upgrade.sh")"
: > "$FAKE/calls"
eq "$(GG_DB_EXTERNAL=1 gg_keep_helper_image sha256:portalid)" "$GG_HELPER_TAG" "name used after tagging"
grep -q "^tag sha256:portalid $GG_HELPER_TAG" "$FAKE/calls" || fail "the helper image was not tagged to keep it"
# a tag that did not take is not used
rm -f "$FAKE/have_$GG_HELPER_TAG"; touch "$FAKE/tag_fails"
eq "$(GG_DB_EXTERNAL=1 gg_keep_helper_image sha256:portalid)" sha256:portalid "image kept when tagging failed"
rm -f "$FAKE/tag_fails"
# at the start of an upgrade the tag moves to the portal image that runs now;
# in a rollback the kept tag wins
touch "$FAKE/have_$GG_HELPER_TAG" "$FAKE/have_sha256:runningid" "$FAKE/portal_running"
echo sha256:runningid > "$FAKE/ctr_image_ctr-portal"
(
  GG_DB_EXTERNAL=1; COMPOSE=("$work/bin/fake-compose")
  eq "$(GG_HELPER_FRESH=1 gg_pick_helper_image)" sha256:runningid "upgrade start uses the running portal image"
  eq "$(gg_pick_helper_image)" "$GG_HELPER_TAG" "rollback keeps the tag"
)
rm -f "$FAKE/portal_running" "$FAKE/have_sha256:runningid" "$FAKE/ctr_image_ctr-portal"
: > "$FAKE/calls"
GG_DB_EXTERNAL=0 gg_keep_helper_image gratis-gis-postgres:prod
! grep -q '^tag' "$FAKE/calls" || fail "bundled mode must not tag anything"
unset GG_DB_EXTERNAL
rm -rf "$FAKE"/have_* "$FAKE"/ctr_image_* "$FAKE/compose_images"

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

# A missing helper image is reported as that, not as a damaged copy, and
# nothing is touched.
snapx="$work/snapx"; mkdir -p "$snapx"
gg_snapshot_volumes img proj "$snapx" pgdata >/dev/null
echo keep > "$FAKE/vols/gg_pgdata/keepme"
out="$(gg_restore_volumes img-gone "$snapx" 2>&1)" && fail "restore with a missing helper image succeeded"
[[ "$out" == *"helper image (img-gone)"* ]] || fail "the message must name the missing helper image: $out"
[[ "$out" != *damaged* ]] || fail "a missing helper image must not be reported as a damaged copy: $out"
eq "$(cat "$FAKE/vols/gg_pgdata/keepme")" keep "volume untouched when the helper image is missing"
rm "$FAKE/vols/gg_pgdata/keepme"

# restore without a manifest fails
if gg_restore_volumes img "$work/empty" >/dev/null 2>&1; then fail "restore without manifest"; fi


# A damaged archive is found before anything is emptied.
snap3="$work/snap3"; mkdir -p "$snap3"
gg_snapshot_volumes img proj "$snap3" pgdata miniodata >/dev/null
echo precious > "$FAKE/vols/gg_pgdata/precious"
: > "$snap3/miniodata.tar"
if gg_restore_volumes img "$snap3" >/dev/null 2>&1; then fail "damaged archive accepted"; fi
eq "$(cat "$FAKE/vols/gg_pgdata/precious")" precious "volume untouched by a refused restore"
rm "$FAKE/vols/gg_pgdata/precious"

# Backup archives made after the copy survive a restore.
mkvol portal-api-backups gg_bk
echo old > "$FAKE/vols/gg_bk/a.zip"
snap4="$work/snap4"; mkdir -p "$snap4"
gg_snapshot_volumes img proj "$snap4" portal-api-backups pgdata >/dev/null
echo newer > "$FAKE/vols/gg_bk/b.zip"; rm "$FAKE/vols/gg_bk/a.zip"
gg_restore_volumes img "$snap4" >/dev/null
eq "$(cat "$FAKE/vols/gg_bk/a.zip")" old "archive from the copy is back"
eq "$(cat "$FAKE/vols/gg_bk/b.zip")" newer "newer archive kept"

# Only complete copies are picked.
mkdir -p "$work/cp/pre-upgrade-1" "$work/cp/pre-upgrade-2"
echo x > "$work/cp/pre-upgrade-1/MANIFEST"; echo x > "$work/cp/pre-upgrade-2/MANIFEST"
gg_mark_complete "$work/cp/pre-upgrade-1"
eq "$(gg_latest_complete "$work/cp" 'pre-upgrade-*')" "$work/cp/pre-upgrade-1" "newest complete copy"

# printed paths are quoted so they survive a copy and paste
ROOT="/opt/my site"
eq "$(source <(sed -n '/^gg_rollback_cmd()/,/^}/p' "$root/infra/upgrade.sh"); gg_rollback_cmd "/var/b ackups/x")" "sudo GRATIS_DIR=/opt/my\\ site bash /var/b\\ ackups/x/upgrade.sh --rollback /var/b\\ ackups/x" "quoted rollback command"

# --- disk check ------------------------------------------------------
gg_disk_check "$work" "$work" 1024 1024 >/dev/null || fail "small copy should fit"
if gg_disk_check "$work" "$work" 999999999999 1024 >/dev/null; then fail "huge copy should not fit"; fi
msg="$(gg_disk_check "$work" "$work" 1024 1024)"
[[ "$msg" == *"for the safety copy and the new images together"* ]] || fail "one-disk message should name both needs: $msg"

# the reserve, the build-cache prune and the log sink
mkdir -p "$work/res"
gg_make_reserve "$work/res" 2
[[ -s "$work/res/.reserve" ]] || fail "reserve not made"
gg_release_reserve "$work/res"
[[ ! -e "$work/res/.reserve" ]] || fail "reserve not released"
gg_release_reserve ""
: > "$FAKE/calls"
gg_prune_build_cache
grep -q '^builder prune' "$FAKE/calls" || fail "build cache not pruned"
grep -q '^image prune' "$FAKE/calls" || fail "images not pruned"
# a log that cannot be written must not stop a command, or change its result
gg_logged /dev/full echo hello || fail "unwritable log failed the command"
if gg_logged /dev/full false; then fail "gg_logged hid a failure"; fi
gg_logged "$work/logged.txt" echo hello
eq "$(cat "$work/logged.txt")" hello "gg_logged writes the log"

# --- upgrade.sh end to end -------------------------------------------
# A tiny repo with two releases. deploy.sh and doctor.sh are stubs that
# read their behaviour from queues in $FAKE.
origin="$work/origin"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.org GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.org
git init -q "$origin"
mkdir -p "$origin/infra"
cat > "$origin/infra/deploy.sh" <<'STUB'
#!/usr/bin/env bash
set -e
mode="$(head -n 1 "$FAKE/deploy_queue" 2>/dev/null || true)"; sed -i 1d "$FAKE/deploy_queue" 2>/dev/null || true
# stub knows GG_DEPLOY_REEXEC like real deploy.sh since v1.6.0
echo "=== Syncing repo to ${GG_REF} ==="
[[ "$mode" == "slow" ]] && sleep 30
[[ "$mode" == "fail_before_up" ]] && { echo "build exploded"; exit 1; }
if [[ "$mode" == "fill_before_up" ]]; then
  # a build that runs out of space before any container is replaced
  dd if=/dev/zero of="$GG_SNAPSHOT_DIR/fill" bs=1M 2>/dev/null || true
  echo "no space left on device"; exit 1
fi
echo "=== Bringing up stack ==="
touch "$FAKE/running"
echo "new$RANDOM" > "$FAKE/ids"
case "$mode" in
  fill_after_up)
    # the disk fills up completely after the containers were replaced
    dd if=/dev/zero of="$GG_SNAPSHOT_DIR/fill" bs=1M 2>/dev/null || true
    echo "no space left on device"; exit 1 ;;
  fail_after_up) echo "UPGRADED" > "$FAKE/vols/gg_pgdata/marker"; echo "migrate exploded"; exit 1 ;;
  unhealthy) echo "UPGRADED" > "$FAKE/vols/gg_pgdata/marker"; echo "portal-api restarting 0" > "$FAKE/unhealthy" ;;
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
  rm -f "$FAKE/unhealthy" "$FAKE/deployed" "$FAKE/calls" "$FAKE/starts" "$FAKE/slow_copy" "$FAKE/fail_copy"
  echo old1 > "$FAKE/ids"; touch "$FAKE/never_created"
  rm -rf "$FAKE/vols/gg_pgdata" "$FAKE/vols/gg_miniodata" "$FAKE/vols/gg_caddy"
  mkdir -p "$FAKE/vols/gg_pgdata" "$FAKE/vols/gg_miniodata" "$FAKE/vols/gg_caddy"
  echo orig > "$FAKE/vols/gg_pgdata/data"
}
run_upgrade() {
  GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" GG_SNAPSHOT_DIR="$work/snaps" \
    GG_MIN_BUILD_GB="${TEST_BUILD_GB:-0}" GG_HEALTH_TRIES=1 GG_HEALTH_SLEEP=0 GG_POLL=0.2 GG_DOCTOR_RETRY_SLEEP=0 \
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
grep -qF "sudo GRATIS_DIR=$work/site bash $dir/upgrade.sh --rollback $dir" "$work/out.txt" || fail "rollback command not printed in full"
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
grep -q "division by zero" "$work"/snaps/pre-upgrade-*/upgrade.log || fail "migration error missing from upgrade.log"
grep -q "deployed v1.0.0" "$FAKE/deployed" || fail "old version redeployed"

# fails before any container was replaced: the old site is started again
# with no rebuild, and the data is restored anyway
reset_site
printf 'fail_before_up\n' > "$FAKE/deploy_queue"; printf 'ok\nok\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code early failure"
grep -q "starting the old site again" "$work/out.txt" || fail "early failure should start the old site"
[[ ! -e "$FAKE/deployed" ]] || fail "early failure must not rebuild the old version"
eq "$(cat "$FAKE/vols/gg_pgdata/data")" orig "early failure data"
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
printf 'ok\nok\n' > "$FAKE/deploy_queue"; printf 'ok\nfail\nfail\nok\n' > "$FAKE/doctor_queue"
set +e; run_upgrade 2.0.0 --yes; rc=$?; set -e
eq "$rc" 2 "exit code doctor"
grep -q "not there before" "$work/out.txt" || fail "doctor message"

# a doctor failure that goes away on the retry is not a reason to roll back
reset_site
printf 'ok\n' > "$FAKE/deploy_queue"; printf 'ok\nfail\nok\n' > "$FAKE/doctor_queue"
run_upgrade 2.0.0 --yes || { cat "$work/out.txt"; fail "doctor retry"; }
eq "$(head_tag)" v2.0.0 "doctor retry kept upgrade"
grep -q "checking once more" "$work/out.txt" || fail "retry message"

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


# --- interrupted runs ------------------------------------------------
start_upgrade() {
  GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" GG_SNAPSHOT_DIR="$work/snaps" \
    GG_HEALTH_TRIES=1 GG_HEALTH_SLEEP=0 GG_POLL=0.2 GG_DOCTOR_RETRY_SLEEP=0 \
    bash "$work/site/infra/upgrade.sh" 2.0.0 --yes > "$work/out.txt" 2>&1 &
  UPID=$!
}
wait_for_phase() {
  for _ in $(seq 1 100); do
    grep -q "PHASE=$1" "$work/site/.git/gratisgis-upgrade-in-progress" 2>/dev/null && { sleep 1; return 0; }
    sleep 0.2
  done
  fail "never reached phase $1"
}

# Terminated during the copy: partial copy removed, old site started
reset_site
: > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
touch "$FAKE/slow_copy"
start_upgrade; wait_for_phase copy
kill -TERM "$UPID"; set +e; wait "$UPID"; rc=$?; set -e
eq "$rc" 130 "exit code after interrupt in copy"
grep -q "Stopped while copying your data" "$work/out.txt" || fail "no message after an interrupted copy"
[[ -f "$FAKE/running" ]] || fail "site not started again after an interrupted copy"
grep -q "start .*portal-api" "$FAKE/starts" || fail "only the previously running services should be started"
grep -q "routing" "$FAKE/starts" || fail "previously running routing not started"
[[ ! -e "$work/site/.git/gratisgis-upgrade-in-progress" ]] || fail "marker left after an interrupted copy"
for d in "$work"/snaps/pre-upgrade-*; do [[ ! -e "$d" ]] || fail "partial copy left behind"; done
eq "$(head_tag)" v1.0.0 "version after interrupted copy"
rm -f "$FAKE/slow_copy"
# and a second run works
run_upgrade 2.0.0 --yes || { cat "$work/out.txt"; fail "run after interrupted copy"; }
eq "$(head_tag)" v2.0.0 "upgrade after interrupted copy"

# Terminated during the install: rolled back by itself
reset_site
printf 'slow\n' > "$FAKE/deploy_queue"; printf 'ok\nok\n' > "$FAKE/doctor_queue"
sed -i 's|^\[\[ "\$mode" == "slow" \]\] && sleep 30|[[ "$mode" == "slow" ]] \&\& { echo UPGRADED > "$FAKE/vols/gg_pgdata/marker"; sleep 30; }|' "$origin/infra/deploy.sh"
git -C "$origin" commit -qam "slow marker" && git -C "$origin" tag -f v2.0.0 >/dev/null
git -C "$work/site" fetch -q --tags -f origin
start_upgrade; wait_for_phase deploy
kill -TERM "$UPID"; set +e; wait "$UPID"; rc=$?; set -e
eq "$rc" 2 "exit code after interrupt in install"
eq "$(head_tag)" v1.0.0 "version after interrupted install"
[[ ! -e "$FAKE/vols/gg_pgdata/marker" ]] || fail "data not restored after interrupted install"
[[ ! -e "$work/site/.git/gratisgis-upgrade-in-progress" ]] || fail "marker left after recovery"
[[ -f "$FAKE/running" ]] || fail "site not running after recovery"

# A run that was killed hard leaves a marker: the next run refuses and says what to do
reset_site
mkdir -p "$work/snaps/pre-upgrade-x"
printf 'DIR=%s\nPHASE=deploy\n' "$work/snaps/pre-upgrade-x" > "$work/site/.git/gratisgis-upgrade-in-progress"
if run_upgrade 2.0.0 --yes; then fail "ran over an unfinished upgrade"; fi
grep -q -- "--rollback" "$work/out.txt" || fail "marker message"
grep -q "Do not run ./infra/deploy.sh" "$work/out.txt" || fail "marker warning"
grep -qF "sudo GRATIS_DIR=$work/site bash $work/snaps/pre-upgrade-x/upgrade.sh --rollback" "$work/out.txt" || fail "marker message lacks the full command"
eq "$(head_tag)" v1.0.0 "refused run changed nothing"

# the copy itself fails (disk full): partial copy removed, site running, marker gone
reset_site
touch "$FAKE/fail_copy"
if run_upgrade 2.0.0 --yes; then fail "copy failure accepted"; fi
for d in "$work"/snaps/pre-upgrade-*; do [[ ! -e "$d" ]] || fail "failed copy left behind"; done
[[ ! -e "$work/site/.git/gratisgis-upgrade-in-progress" ]] || fail "marker after failed copy"
[[ -f "$FAKE/running" ]] || fail "site down after failed copy"
eq "$(head_tag)" v1.0.0 "version after failed copy"
rm -f "$FAKE/fail_copy"

# the build needs more disk than there is: the cache is cleared, then the
# upgrade stops before anything is changed
reset_site
: > "$FAKE/calls"
if TEST_BUILD_GB=99999999 run_upgrade 2.0.0 --yes; then fail "no room accepted"; fi
grep -q '^builder prune' "$FAKE/calls" || fail "cache not cleared when short"
grep -q "free some disk space" "$work/out.txt" || fail "no-room message"
eq "$(head_tag)" v1.0.0 "version after no-room"
[[ -f "$FAKE/running" ]] || fail "site down after no-room"
# --check reports but clears nothing
: > "$FAKE/calls"
if TEST_BUILD_GB=99999999 run_upgrade 2.0.0 --check; then fail "no room accepted by --check"; fi
if grep -q '^builder prune' "$FAKE/calls"; then fail "--check cleared the cache"; fi

# Real full disks: small tmpfs mounts (needs root; skipped without).
tmpfs_ok=0
mkdir -p "$work/probe"
if mount -t tmpfs -o size=8m tmpfs "$work/probe" 2>/dev/null; then umount "$work/probe"; tmpfs_ok=1; fi
if [[ "$tmpfs_ok" == 1 ]]; then
  mounted=()
  cleanup_mounts() { local m; for m in "${mounted[@]:-}"; do [[ -n "$m" ]] && umount "$m" 2>/dev/null || true; done; }
  trap 'cleanup_mounts; rm -rf "$work"' EXIT
  mount_small() { mkdir -p "$2"; mount -t tmpfs -o "size=$1" tmpfs "$2"; mounted+=("$2"); }

  # the disk fills while building and the safety copy folder is full
  # too. The way back must still work, on both paths: the containers
  # were not replaced (the old ones start again), or they were (the old
  # version is reinstalled by deploy.sh, which stops on its first failed
  # write). No reserve, so nothing else frees space for the logs.
  for mode in fill_before_up fill_after_up; do
    reset_site
    mount_small 40m "$work/snaps"
    echo "$mode" > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
    if GG_RESERVE_MB=0 run_upgrade 2.0.0 --yes; then fail "$mode: full disk run accepted"; fi
    eq "$(head_tag)" v1.0.0 "$mode: version"
    eq "$(cat "$FAKE/vols/gg_pgdata/data")" orig "$mode: data"
    grep -q "You are back on" "$work/out.txt" || fail "$mode: not back on the old version"
    grep -q "Going back to" "$work/out.txt" || fail "$mode: way back not run"
    umount "$work/snaps"
  done

  # the reserve gives the logs room on a full disk
  reset_site
  mount_small 40m "$work/snaps"
  echo fill_after_up > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
  GG_RESERVE_MB=4 run_upgrade 2.0.0 --yes && fail "reserve run accepted"
  d="$(ls -d "$work"/snaps/pre-upgrade-*)"
  [[ ! -e "$d/.reserve" ]] || fail "reserve kept during the way back"
  [[ -s "$d/rollback.log" ]] || fail "rollback.log empty with a reserve"
  umount "$work/snaps"

  # the build cache is cleared in recovery only when Docker's disk is low
  reset_site
  : > "$FAKE/calls"; echo fail_before_up > "$FAKE/deploy_queue"
  run_upgrade 2.0.0 --yes && fail "fail_before_up accepted"
  if grep -q '^builder prune' "$FAKE/calls"; then fail "cache cleared in recovery with room to spare"; fi
  reset_site
  : > "$FAKE/calls"; echo fail_before_up > "$FAKE/deploy_queue"
  GG_RECOVER_MIN_FREE_MB=999999999 run_upgrade 2.0.0 --yes && fail "low-disk run accepted"
  grep -q '^builder prune' "$FAKE/calls" || fail "cache not cleared in recovery on a low disk"

  # something uses the Docker disk after the check and before the build:
  # the second look stops the upgrade with nothing changed
  reset_site
  mount_small 100m "$FAKE/dockerroot"
  echo 80 > "$FAKE/eat_mb"
  if GG_MIN_BUILD_KB=51200 run_upgrade 2.0.0 --yes; then fail "post-copy shortage accepted"; fi
  rm -f "$FAKE/eat_mb"
  grep -q "not enough disk left to build" "$work/out.txt" || fail "post-copy message"
  eq "$(head_tag)" v1.0.0 "version after post-copy stop"
  [[ -f "$FAKE/running" ]] || fail "site down after post-copy stop"
  for d in "$work"/snaps/pre-upgrade-*; do [[ ! -e "$d" ]] || fail "copy left after post-copy stop"; done
  umount "$FAKE/dockerroot"
else
  [[ -z "${GG_REQUIRE_TMPFS:-}" ]] || fail "tmpfs mounts are required here but not allowed"
  echo "note: tmpfs mounts not allowed here; full disk cases skipped"
fi

# an install older than v1.6.0 (deploy.sh without the lock guard) is refused
reset_site
sed -i '/GG_DEPLOY_REEXEC/d' "$work/site/infra/deploy.sh"
git -C "$work/site" -c user.name=t -c user.email=t@example.org commit -qam "old deploy"
if run_upgrade 2.0.0 --yes; then fail "old deploy.sh accepted"; fi
grep -q "older than v1.6.0" "$work/out.txt" || fail "old install message"

# --rollback ignores an incomplete newer copy and uses the complete one
reset_site
: > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
run_upgrade 2.0.0 --yes
mkdir -p "$work/snaps/pre-upgrade-99999999T999999Z"
printf 'FROM_REF=v1.0.0\nFROM_COMMIT=x\n' > "$work/snaps/pre-upgrade-99999999T999999Z/STATE"
echo "x	y" > "$work/snaps/pre-upgrade-99999999T999999Z/MANIFEST"
echo changed > "$FAKE/vols/gg_pgdata/data"
GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" GG_SNAPSHOT_DIR="$work/snaps" \
  bash "$(ls -d "$work"/snaps/pre-upgrade-2*/ | head -n 1)upgrade.sh" --rollback --yes > "$work/out.txt" 2>&1 \
  || { cat "$work/out.txt"; fail "rollback with newer incomplete copy"; }
eq "$(cat "$FAKE/vols/gg_pgdata/data")" orig "rolled back to the complete copy"

# curl mode (script read from stdin) on an install that already has the
# helper: the saved helper is not empty and --rollback works from it
reset_site
git -C "$work/site" checkout -q v2.0.0
git -C "$work/site" tag -f v0.9.0 >/dev/null 2>&1 || true
reset_site
git -C "$work/site" checkout -q v1.0.0
cp "$root/infra/lib-upgrade.sh" "$work/site/infra/lib-upgrade.sh"
: > "$FAKE/deploy_queue"; : > "$FAKE/doctor_queue"
GRATIS_DIR="$work/site" GRATISGIS_LOCK_FILE="$work/lock" GG_SNAPSHOT_DIR="$work/snaps" \
  GG_HEALTH_TRIES=1 GG_HEALTH_SLEEP=0 GG_POLL=0.2 GG_DOCTOR_RETRY_SLEEP=0 \
  bash -s -- 2.0.0 --yes < "$root/infra/upgrade.sh" > "$work/out.txt" 2>&1 \
  || { cat "$work/out.txt"; fail "curl mode"; }
dir="$(ls -d "$work"/snaps/pre-upgrade-*)"
[[ -s "$dir/lib-upgrade.sh" && -s "$dir/upgrade.sh" ]] || fail "saved helper empty in curl mode"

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

[[ "$tmpfs_ok" == 1 ]] && echo "full disk cases ran (tmpfs)"
echo "lib-upgrade tests passed"
