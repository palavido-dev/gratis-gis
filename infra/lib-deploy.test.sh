#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Exercise infra/lib-deploy.sh with a fake `docker` on PATH. Nothing
# here talks to a real Docker daemon.
#
#   bash infra/lib-deploy.test.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin"
# The fake reads its answers from files in $FAKE and logs every call
# to $FAKE/calls.
#   services        what `compose ... config --services` prints
#   services_fail   when present, that call fails
#   ps              what `docker ps -a ...` prints (tab separated)
#   running         what `docker inspect` prints for .State.Running
#   inside          the Caddyfile digest the container sees; a
#                   `compose restart caddy` copies inside_after over it,
#                   and a recreate copies inside_after_recreate
#   recreate_stops  when present, a recreate leaves the container stopped
#   validate_fail   when present, `caddy validate` of the new file fails
#   health          what `docker inspect` prints for .State.Health.Status
#   stamp           the theme digest Keycloak recorded; absent = none
#   cache           present while Keycloak holds a gzip cache
cat > "$work/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case "$1" in
  compose)
    if [[ " $* " == *" config --services "* ]]; then
      [[ -f "$FAKE/services_fail" ]] && exit 1
      cat "$FAKE/services"
    elif [[ " $* " == *" config --images"* ]]; then
      cat "$FAKE/images" 2>/dev/null
    elif [[ " $* " == *" restart caddy"* ]]; then
      cp "$FAKE/inside_after" "$FAKE/inside"
    elif [[ " $* " == *" up -d --force-recreate --no-deps caddy"* ]]; then
      cp "${FAKE}/inside_after_recreate" "$FAKE/inside"
      [[ -f "$FAKE/recreate_stops" ]] && echo false > "$FAKE/running"
    fi
    ;;
  ps) cat "$FAKE/ps" ;;
  rm) ;;
  pull)
    if [[ -f "$FAKE/pull_nospace" ]]; then echo "failed to register layer: write /var/lib/docker/x: no space left on device" >&2; exit 1; fi
    if [[ -f "$FAKE/pull_flaky" ]]; then
      n=$(cat "$FAKE/pull_flaky"); if [[ "$n" -gt 0 ]]; then echo $((n - 1)) > "$FAKE/pull_flaky"; exit 1; fi
    fi
    [[ -f "$FAKE/pull_fail" ]] && [[ "$*" == *"$(cat "$FAKE/pull_fail")"* ]] && exit 1; exit 0 ;;
  buildx) [[ -f "$FAKE/buildx_fail" ]] && exit 1
    [[ -f "$FAKE/manifest_body" ]] && { cat "$FAKE/manifest_body"; exit 0; }; exit 1 ;;
  info)
    if [[ "$*" == *DriverStatus* ]]; then cat "$FAKE/driver" 2>/dev/null; exit 0; fi
    exit 1 ;;
  manifest) [[ -f "$FAKE/manifest_body" ]] && { cat "$FAKE/manifest_body"; exit 0; }
    [[ -f "$FAKE/manifest_missing" ]] && [[ "$*" == *"$(cat "$FAKE/manifest_missing")"* ]] && exit 1; exit 0 ;;
  run) [[ -f "$FAKE/cosign_fail" ]] && { echo "tuf: connection refused" >&2; exit 1; }; exit 0 ;;
  image)
    if [[ "$2" == inspect ]]; then
      [[ -f "$FAKE/image_absent" ]] && grep -qx "$3" "$FAKE/image_absent" && exit 1
      [[ "$*" == *pg-inputs* ]] && { cat "$FAKE/pg_label" 2>/dev/null; exit 0; }
    fi
    exit 0 ;;
  tag|rmi) ;;
  inspect)
    if [[ " $* " == *"Health.Status"* ]]; then cat "$FAKE/health"; else cat "$FAKE/running"; fi
    ;;
  exec)
    if [[ " $* " == *" caddy validate "* ]]; then
      cat > /dev/null
      [[ -f "$FAKE/validate_fail" ]] && { echo "Error: adapting config using caddyfile: unrecognized directive" >&2; exit 1; }
      exit 0
    fi
    case "$3" in
      sha256sum) [[ "$(cat "$FAKE/running")" == "true" ]] || exit 1; echo "$(cat "$FAKE/inside")  /etc/caddy/Caddyfile" ;;
      cat) [[ -f "$FAKE/stamp" ]] || exit 1; cat "$FAKE/stamp" ;;
      test) [[ -e "$FAKE/cache" ]] ;;
      rm) rm -f "$FAKE/cache" ;;
      sh) printf %s "$7" > "$FAKE/stamp" ;;
      *) echo "unexpected docker exec: $*" >&2; exit 2 ;;
    esac
    ;;
  *) echo "unexpected docker call: $*" >&2; exit 2 ;;
esac
DOCKER
chmod +x "$work/bin/docker"
export PATH="$work/bin:$PATH"

# shellcheck source=infra/lib-deploy.sh
. "$root/infra/lib-deploy.sh"

pass=0
fail=0
check() {
  if [[ "$2" == "$3" ]]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: $1"
    echo "  want: $3"
    echo "  got:  $2"
  fi
}
fresh() {
  export FAKE="$work/case$((pass + fail))"
  rm -rf "$FAKE"
  mkdir -p "$FAKE"
  : > "$FAKE/calls"
}
removed() { grep '^rm ' "$FAKE/calls" | sed 's/^rm -f //' | sort | tr '\n' ' ' | sed 's/ $//'; }
export GG_CADDY_WAIT_SLEEP=0 GG_CADDY_WAIT_TRIES=3
COMPOSE=(docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod)
T=$'\t'

# --- gg_sweep_orphans ---------------------------------------------

export GG_PULL_RETRY_DELAY=0
fresh
printf 'caddy\nportal-api\nscript-executor\n' > "$FAKE/services"
printf '%s\n' \
  "gratis-gis-prod-caddy${T}caddy${T}False" \
  "gratis-gis-prod-portal-api-1${T}portal-api${T}False" \
  "gratis-gis-prod-pg_tileserv${T}pg_tileserv${T}False" > "$FAKE/ps"
out="$(gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}")"
check "a retired service's container is removed" "$(removed)" "gratis-gis-prod-pg_tileserv"
check "the removal is reported" "$(grep -c 'Removing retired container gratis-gis-prod-pg_tileserv' <<<"$out")" "1"

fresh
printf 'caddy\nscript-executor\n' > "$FAKE/services"
printf '%s\n' "gratis-gis-prod-script-executor${T}script-executor${T}False" > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null
check "a profile service is kept" "$(removed)" ""
check "the service list asks for every profile" \
  "$(grep -c -- "--profile \* config --services" "$FAKE/calls")" "1"

fresh
printf 'caddy\n' > "$FAKE/services"
printf '%s\n' "gratis-gis-prod-run-abc${T}portal-migrate-old${T}True" > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null
check "a one-off run container is skipped" "$(removed)" ""

fresh
touch "$FAKE/services_fail"
printf '%s\n' "gratis-gis-prod-caddy${T}caddy${T}False" > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null 2>&1
check "nothing is removed when compose config fails" "$(removed)" ""

fresh
: > "$FAKE/services"
printf '%s\n' "gratis-gis-prod-caddy${T}caddy${T}False" > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null 2>&1
check "nothing is removed when the service list is empty" "$(removed)" ""

fresh
printf 'portal-api-v2\n' > "$FAKE/services"
printf '%s\n' "gratis-gis-prod-portal-api-1${T}portal-api${T}False" > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null
check "service names match whole lines only" "$(removed)" "gratis-gis-prod-portal-api-1"

fresh
printf 'caddy\n' > "$FAKE/services"
: > "$FAKE/ps"
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}" >/dev/null
check "the project label scopes the listing" \
  "$(grep -c 'label=com.docker.compose.project=gratis-gis-prod' "$FAKE/calls")" "1"

# --- gg_sync_caddyfile ----------------------------------------------

caddyfile="$work/Caddyfile"
echo 'max_size 51GiB' > "$caddyfile"
want="$(sha256sum "$caddyfile" | cut -d' ' -f1)"

fresh
echo true > "$FAKE/running"
echo "$want" > "$FAKE/inside"
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null
check "a current Caddyfile needs no restart" "$(grep -c 'restart caddy' "$FAKE/calls")" "0"

fresh
echo true > "$FAKE/running"
echo stale > "$FAKE/inside"
echo "$want" > "$FAKE/inside_after"
rc=0
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null || rc=$?
check "a stale Caddyfile restarts Caddy" "$(grep -c 'restart caddy' "$FAKE/calls")" "1"
check "the restart goes through compose" \
  "$(grep -c '^compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod restart caddy$' "$FAKE/calls")" "1"
check "a restart that fixes it succeeds" "$rc" "0"

fresh
echo true > "$FAKE/running"
echo stale > "$FAKE/inside"
echo stale > "$FAKE/inside_after"
echo stale > "$FAKE/inside_after_recreate"
rc=0
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null 2>&1 || rc=$?
check "a restart that does not fix it fails" "$rc" "1"
check "it then recreates Caddy through compose" \
  "$(grep -c '^compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod up -d --force-recreate --no-deps caddy$' "$FAKE/calls")" "1"

# A single-file bind mount keeps the old inode through a restart; only a
# new container sees the new file.
fresh
echo true > "$FAKE/running"
echo stale > "$FAKE/inside"
echo stale > "$FAKE/inside_after"
echo "$want" > "$FAKE/inside_after_recreate"
rc=0
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null 2>&1 || rc=$?
check "a restart that keeps the old file is followed by a recreate" "$(grep -c 'force-recreate' "$FAKE/calls")" "1"
check "a recreate that fixes it succeeds" "$rc" "0"

# A Caddyfile that does not validate must not reach Caddy: the old one
# keeps serving and nothing is restarted or recreated.
fresh
echo true > "$FAKE/running"
echo stale > "$FAKE/inside"
echo "$want" > "$FAKE/inside_after"
touch "$FAKE/validate_fail"
rc=0
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null 2>&1 || rc=$?
check "a Caddyfile that does not validate fails the sync" "$rc" "1"
check "a Caddyfile that does not validate is never restarted or recreated" \
  "$(grep -c -e 'restart caddy' -e 'force-recreate' "$FAKE/calls")" "0"

# A recreate that leaves Caddy stopped is reported, not misread as a mount problem.
fresh
echo true > "$FAKE/running"
echo stale > "$FAKE/inside"
echo stale > "$FAKE/inside_after"
echo "$want" > "$FAKE/inside_after_recreate"
touch "$FAKE/recreate_stops"
rc=0
out="$(gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" 2>&1)" || rc=$?
check "a recreate that leaves Caddy stopped fails" "$rc" "1"
check "the failure points at Caddy's logs" "$([[ "$out" == *"docker logs"* ]] && echo yes)" "yes"

fresh
echo false > "$FAKE/running"
gg_sync_caddyfile gratis-gis-prod-caddy "$caddyfile" "${COMPOSE[@]}" >/dev/null
check "a stopped Caddy is left alone" "$(grep -c -e 'exec' -e 'restart' "$FAKE/calls")" "0"

# --- gg_sync_keycloak_themes ----------------------------------------

themes="$work/themes"
mkdir -p "$themes/portal/login/resources/img"
echo '<svg>teal</svg>' > "$themes/portal/login/resources/img/logo.v2.svg"
echo 'parent=keycloak.v2' > "$themes/portal/login/theme.properties"
theme_digest="$(cd "$themes" && find . -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1)"
export GG_CADDY_WAIT_SLEEP=0 GG_CADDY_WAIT_TRIES=3
export GG_KC_HEALTH_SLEEP=0 GG_KC_HEALTH_TRIES=3
kc_restarts() { grep -c 'restart keycloak' "$FAKE/calls" || true; }

fresh
echo true > "$FAKE/running"
printf %s "$theme_digest" > "$FAKE/stamp"
touch "$FAKE/cache"
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null
check "a current theme needs no restart" "$(kc_restarts)" "0"
check "a current theme keeps the gzip cache" "$([[ -e "$FAKE/cache" ]] && echo kept)" "kept"

fresh
echo true > "$FAKE/running"
echo healthy > "$FAKE/health"
printf %s olddigest > "$FAKE/stamp"
touch "$FAKE/cache"
rc=0
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null || rc=$?
check "a changed theme restarts Keycloak" "$(kc_restarts)" "1"
check "the restart goes through compose" \
  "$(grep -c '^compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod restart keycloak$' "$FAKE/calls")" "1"
check "a changed theme drops the gzip cache" "$([[ -e "$FAKE/cache" ]] && echo kept || echo gone)" "gone"
check "the cache is dropped before the restart" \
  "$(grep -n -e '^exec .* rm -rf' -e 'restart keycloak' "$FAKE/calls" | cut -d: -f2 | cut -c1-4 | paste -sd' ' -)" "exec comp"
check "the new digest is recorded" "$(cat "$FAKE/stamp")" "$theme_digest"
check "a restart that comes back healthy succeeds" "$rc" "0"

fresh
echo true > "$FAKE/running"
echo healthy > "$FAKE/health"
touch "$FAKE/cache"
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null
check "no record but a gzip cache counts as stale" "$(kc_restarts)" "1"

fresh
echo true > "$FAKE/running"
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null
check "a fresh container is not restarted" "$(kc_restarts)" "0"
check "a fresh container gets the record" "$(cat "$FAKE/stamp")" "$theme_digest"

fresh
echo true > "$FAKE/running"
echo starting > "$FAKE/health"
printf %s olddigest > "$FAKE/stamp"
rc=0
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null 2>&1 || rc=$?
check "an unhealthy restart fails" "$rc" "1"
check "an unhealthy restart records nothing" "$(cat "$FAKE/stamp")" "olddigest"

fresh
echo false > "$FAKE/running"
gg_sync_keycloak_themes gratis-gis-prod-keycloak "$themes" "${COMPOSE[@]}" >/dev/null
check "a stopped Keycloak is left alone" "$(grep -c -e 'exec' -e 'restart' "$FAKE/calls")" "0"

envf="$work/env"
chk() { gg_check_tenant_hosts "$envf" >/dev/null 2>&1 && echo ok || echo refused; }
printf 'A=1\n' > "$envf"
check "tenant preflight ignores a stock Caddyfile" "$(chk)" "ok"
printf 'CADDYFILE=Caddyfile.tenants\nCLOUD_BASE_DOMAIN=stage1.example.com\n' > "$envf"
check "tenant preflight refuses default hosts" "$(chk)" "refused"
printf 'CADDYFILE=Caddyfile.tenants\nCLOUD_BASE_DOMAIN=stage1.example.com\nSTORAGE_DOMAIN=storage.stage1.example.com\nAUTH_DOMAIN=auth.stage1.example.com\nKEYCLOAK_HOSTNAME=auth.stage1.example.com\n' > "$envf"
check "tenant preflight accepts hosts under the base" "$(chk)" "ok"
printf 'CADDYFILE="Caddyfile.tenants"\nCLOUD_BASE_DOMAIN=stage1.example.com\nSTORAGE_DOMAIN=storage.gratisgis.org\nAUTH_DOMAIN=auth.stage1.example.com\nKEYCLOAK_HOSTNAME=auth.stage1.example.com\n' > "$envf"
check "tenant preflight refuses a host outside the base" "$(chk)" "refused"

check "a release tag is the image tag" "$(gg_image_tag v2.1.2 0123456789abcdef)" "v2.1.2"
check "a branch uses the commit sha tag" "$(gg_image_tag main 0123456789abcdef)" "sha-0123456789ab"
check "a sha uses the commit sha tag" "$(gg_image_tag 0123456789abcdef 0123456789abcdef)" "sha-0123456789ab"

webimg() {
  local f="$work/webenv"
  printf '%s' "$1" > "$f"
  ( unset PROJECT_LANDING NEXT_PUBLIC_PROJECT_LANDING PUBLIC_TESTING PUBLIC_URL GITHUB_REPO; gg_web_image "$f" 2>/dev/null || echo build )
}
check "plain install uses portal-web" "$(webimg $'A=1\n')" "portal-web"
check "demo settings use portal-web-demo" "$(webimg $'NEXT_PUBLIC_PROJECT_LANDING=1\nPUBLIC_TESTING=1\nPUBLIC_URL=https://demo.gratisgis.org\n')" "portal-web-demo"
check "demo settings with no URL use portal-web-demo" "$(webimg $'PROJECT_LANDING=1\nPUBLIC_TESTING=1\n')" "portal-web-demo"
check "demo settings on another URL match nothing" "$(webimg $'PROJECT_LANDING=1\nPUBLIC_TESTING=1\nPUBLIC_URL=https://x.example.com\n')" "build"
check "landing alone matches nothing" "$(webimg $'PROJECT_LANDING=1\n')" "build"
check "a fork repo matches nothing" "$(webimg $'GITHUB_REPO=someone/fork\n')" "build"

fresh
rc=0; gg_check_images ghcr.io/o/gratis-gis sha-abc portal-web-demo 1 >/dev/null 2>&1 || rc=$?
check "check passes when every image exists" "$rc" "0"
check "check looks at five images" "$(grep -c '^manifest' "$FAKE/calls")" "5"
fresh
echo pointcloud-worker > "$FAKE/manifest_missing"
rc=0; gg_check_images ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "check fails when one image is missing" "$rc" "1"

fresh
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web-demo 1 >/dev/null
check "pull fetches api, web, pointcloud, chromium and script-runner" "$(grep -c '^pull' "$FAKE/calls")" "5"
check "pull tags web for compose" "$(grep -c 'tag ghcr.io/o/gratis-gis/portal-web-demo:sha-abc gratis-gis/portal-web:latest' "$FAKE/calls")" "1"
fresh
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null
check "pull without scripts fetches four images" "$(grep -c '^pull' "$FAKE/calls")" "4"
fresh
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 1 >/dev/null
check "pull with routing fetches five images" "$(grep -c '^pull' "$FAKE/calls")" "5"
check "pull tags routing for compose" "$(grep -c 'tag ghcr.io/o/gratis-gis/routing:sha-abc gratis-gis/routing:latest' "$FAKE/calls")" "1"
fresh
rc=0; gg_check_images ghcr.io/o/gratis-gis sha-abc portal-web 0 1 >/dev/null 2>&1 || rc=$?
check "check with routing looks at five images" "$(grep -c '^manifest' "$FAKE/calls")" "5"
fresh
echo portal-api > "$FAKE/pull_fail"
rc=0
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "a missing image fails the pull" "$rc" "1"
check "a failed pull retags nothing" "$(grep -c '^tag' "$FAKE/calls")" "0"
fresh
echo portal-web-demo > "$FAKE/pull_fail"
rc=0
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web-demo 0 >/dev/null 2>&1 || rc=$?
check "a late pull failure retags nothing either" "$(grep -c '^tag' "$FAKE/calls")" "0"

fresh
echo 2 > "$FAKE/pull_flaky"
rc=0
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "a pull that fails twice then works succeeds" "$rc" "0"
fresh
echo 3 > "$FAKE/pull_flaky"
rc=0
gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "a pull that keeps failing gives up after three tries" "$rc" "1"

# --- signed release manifest -------------------------------------

D1="sha256:$(printf 'a%.0s' $(seq 64))"
D2="sha256:$(printf 'b%.0s' $(seq 64))"
COMMIT="$(printf 'c%.0s' $(seq 40))"
mkdir -p "$work/fakecosign"
cat > "$work/fakecosign/cosign" <<'COSIGN'
#!/usr/bin/env bash
echo "cosign $*" >> "$FAKE/calls"
[[ -f "$FAKE/cosign_fail" ]] && exit 1
exit 0
COSIGN
chmod +x "$work/fakecosign/cosign"
write_manifest() { # <dir> <tag> <commit>
  mkdir -p "$1"
  jq -n --arg t "$2" --arg c "$3" --arg a "ghcr.io/o/gratis-gis/portal-api@${D1}" \
    '{schema:1, version:($t|ltrimstr("v")), tag:$t, commit:$c,
      images:{"portal-api":$a, "portal-web":("ghcr.io/o/gratis-gis/portal-web@'"$D2"'"),
              "pointcloud-worker":("ghcr.io/o/gratis-gis/pointcloud-worker@'"$D2"'"),
              "chromium":("ghcr.io/o/gratis-gis/chromium@'"$D2"'")}}' > "$1/release-manifest.json"
  echo '{}' > "$1/release-manifest.json.sigstore.json"
}
verify() { # <tag> <commit> <manifest dir>; prints exit code
  local rc=0
  GG_MANIFEST_DIR="$3" PATH="$work/fakecosign:$PATH" gg_verify_release_manifest "$1" "$2" "$work/out" >/dev/null 2>&1 || rc=$?
  echo "$rc"
}

fresh
write_manifest "$work/m1" v2.6.0 "$COMMIT"
check "a verified manifest for the tag and commit is accepted" "$(verify v2.6.0 "$COMMIT" "$work/m1")" "0"
check "cosign is asked for this tag's workflow ref" "$(grep -c -- "--certificate-github-workflow-ref refs/tags/v2.6.0" "$FAKE/calls")" "1"
check "cosign is asked for this commit" "$(grep -c -- "--certificate-github-workflow-sha ${COMMIT}" "$FAKE/calls")" "1"
check "cosign is pinned to the publish workflow" "$(grep -c -- 'publish-images' "$FAKE/calls")" "1"

fresh
touch "$FAKE/cosign_fail"
check "a bad signature is refused" "$(verify v2.6.0 "$COMMIT" "$work/m1")" "1"

fresh
check "a manifest for another tag is refused" "$(verify v2.7.0 "$COMMIT" "$work/m1")" "1"
check "a manifest for another commit is refused" "$(verify v2.6.0 "$(printf 'd%.0s' $(seq 40))" "$work/m1")" "1"
check "a missing manifest is refused" "$(verify v2.6.0 "$COMMIT" "$work/nope")" "1"

# No cosign on PATH: the pinned cosign image runs under Docker instead.
fresh
rc=0
GG_MANIFEST_DIR="$work/m1" gg_verify_release_manifest v2.6.0 "$COMMIT" "$work/out3" >/dev/null 2>&1 || rc=$?
check "without host cosign the pinned container verifies" "$rc" "0"
check "the container is pinned by digest" "$(grep -c '^run --rm .*cosign:v[0-9.]*@sha256:[0-9a-f]\{64\} verify-blob' "$FAKE/calls")" "1"
check "the container is asked for this tag and commit" "$(grep '^run' "$FAKE/calls" | grep -c "refs/tags/v2.6.0 --certificate-github-workflow-sha ${COMMIT}")" "1"
fresh
touch "$FAKE/cosign_fail"
rc=0
out="$(GG_MANIFEST_DIR="$work/m1" gg_verify_release_manifest v2.6.0 "$COMMIT" "$work/out4" 2>&1)" || rc=$?
check "a failing container check is refused" "$rc" "1"
check "cosign's own error is shown" "$(grep -c 'tuf: connection refused' <<<"$out")" "1"
check "a network block is named as a possible cause" "$(grep -c 'tuf-repo-cdn' <<<"$out")" "1"

fresh
rc=0
( PATH="/usr/bin:/bin" GG_MANIFEST_DIR="$work/m1" gg_verify_release_manifest v2.6.0 "$COMMIT" "$work/out2" ) >/dev/null 2>&1 || rc=$?
check "neither cosign nor docker is refused, not skipped" "$rc" "1"

# Pull by digest from the verified manifest.
export GG_RELEASE_MANIFEST="$work/m1/release-manifest.json"
check "an image ref uses the manifest digest" "$(gg_image_ref ghcr.io/o/gratis-gis portal-api v2.6.0)" "ghcr.io/o/gratis-gis/portal-api@${D1}"
check "a mirror keeps the digest" "$(gg_image_ref registry.example/mirror portal-web v2.6.0)" "registry.example/mirror/portal-web@${D2}"
rc=0; gg_image_ref ghcr.io/o/gratis-gis routing v2.6.0 >/dev/null 2>&1 || rc=$?
check "an image missing from the manifest fails" "$rc" "1"
fresh
rc=0; gg_pull_images ghcr.io/o/gratis-gis v2.6.0 portal-web 0 >/dev/null 2>&1 || rc=$?
check "pull by digest works" "$rc" "0"
check "pull uses the digest, not the tag" "$(grep -c "^pull --quiet ghcr.io/o/gratis-gis/portal-api@${D1}" "$FAKE/calls")" "1"
check "no pull uses the tag" "$(grep '^pull' "$FAKE/calls" | grep -c ':v2.6.0')" "0"
check "the digest pull is tagged for compose" "$(grep -c "tag ghcr.io/o/gratis-gis/portal-api@${D1} gratis-gis/portal-api:latest" "$FAKE/calls")" "1"
fresh
rc=0; gg_check_images ghcr.io/o/gratis-gis v2.6.0 portal-web 0 1 >/dev/null 2>&1 || rc=$?
check "an image the manifest lacks stops the check" "$rc" "1"
unset GG_RELEASE_MANIFEST
check "without a manifest the ref is the tag" "$(gg_image_ref ghcr.io/o/gratis-gis portal-api sha-abc)" "ghcr.io/o/gratis-gis/portal-api:sha-abc"

# --- disk needed for a pull ---------------------------------------

export GG_PULL_MARGIN_MB=2048
fresh
# 1 GiB of layers plus a 1 KiB config per image, four images
cat > "$FAKE/manifest_body" <<'JSON'
{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json",
 "config":{"size":1024},
 "layers":[{"size":536870912},{"size":536870912}]}
JSON
need="$(gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0)"
check "the pull need is the layer sizes times four (classic store)" "$need" "$(( (4 * (1048576 + 1)) * 4 ))"
echo "[[driver-type io.containerd.snapshotter.v1]]" > "$FAKE/driver"
need5="$(gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0)"
check "with the containerd store the factor is five" "$need5" "$(( (4 * (1048576 + 1)) * 5 ))"
need2="$(GG_PULL_FACTOR=2 gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0)"
check "the factor can be changed" "$need2" "$(( (4 * (1048576 + 1)) * 2 ))"
# the sizes are read with buildx, and with manifest inspect when buildx fails
touch "$FAKE/buildx_fail"
need3="$(gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0)"
check "manifest inspect is the fallback when buildx fails" "$need3" "$need5"
rm -f "$FAKE/buildx_fail"
: > "$FAKE/calls"; gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null
check "buildx was tried first" "$(grep -c '^buildx imagetools inspect --raw' "$FAKE/calls")" "4"
# a multi-arch index is followed to the digest for this machine
fresh
case "$(uname -m)" in aarch64|arm64) arch=arm64 ;; *) arch=amd64 ;; esac
cat > "$FAKE/manifest_body" <<JSON
{"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[
 {"digest":"sha256:other","platform":{"architecture":"s390x","os":"linux"}},
 {"digest":"sha256:mine","platform":{"architecture":"$arch","os":"linux"}}]}
JSON
# the stub answers every call with the index, so the second lookup has
# no layers and the estimate must fail rather than guess
rc=0; gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "an estimate that cannot be read fails instead of guessing" "$rc" "1"
check "the index is followed to this machine's digest" "$(grep -c "^buildx imagetools inspect --raw ghcr.io/o/gratis-gis/portal-api@sha256:mine" "$FAKE/calls")" "1"
fresh
echo '{ not json' > "$FAKE/manifest_body"
rc=0; gg_pull_need_kb ghcr.io/o/gratis-gis sha-abc portal-web 0 >/dev/null 2>&1 || rc=$?
check "an unreadable manifest fails the estimate" "$rc" "1"

# other images and the database image, from a real repo and compose file
repo="$work/extra-repo"; rm -rf "$repo"; mkdir -p "$repo/infra/postgres"
( cd "$repo" && git init -q && echo "FROM x" > infra/postgres/Dockerfile && echo s > infra/init-prod-db.sql \
    && echo h > infra/init-prod-db.sh && echo "services: {}" > infra/docker-compose.prod.yml && touch infra/.env.prod \
    && git add -A && git -c user.email=a@b -c user.name=t commit -q -m c )
XC="$(cd "$repo" && git rev-parse HEAD)"
inputs="$(cd "$repo" && { git show "$XC:infra/postgres/Dockerfile"; git show "$XC:infra/init-prod-db.sql"; git show "$XC:infra/init-prod-db.sh"; } | sha256sum | cut -c1-16)"
fresh
cat > "$FAKE/manifest_body" <<'JSON'
{"config":{"size":0},"layers":[{"size":1073741824}]}
JSON
printf '%s\n' quay.io/keycloak/keycloak:26.8.4 gratis-gis-postgres:prod gratis-gis/portal-api:latest > "$FAKE/images"
echo quay.io/keycloak/keycloak:26.8.4 > "$FAKE/image_absent"
echo "$inputs" > "$FAKE/pg_label"
extra="$(cd "$repo" && gg_extra_need_kb "$XC" 2>/dev/null)"
check "a third-party image that is not here counts, unpacked, and our own names do not" "$extra" "$(( 1048576 * 4 ))"
echo wrong > "$FAKE/pg_label"
extra="$(cd "$repo" && gg_extra_need_kb "$XC" 2>/dev/null)"
check "a database image that will be rebuilt adds 2 GB" "$extra" "$(( 1048576 * 4 + 2 * 1024 * 1024 ))"
echo "$inputs" > "$FAKE/pg_label"; : > "$FAKE/image_absent"
extra="$(cd "$repo" && gg_extra_need_kb "$XC" 2>/dev/null)"
check "an image that is already here costs nothing" "$extra" "0"
echo quay.io/keycloak/keycloak:26.8.4 > "$FAKE/image_absent"; echo '{ not json' > "$FAKE/manifest_body"
out="$(cd "$repo" && gg_extra_need_kb "$XC" 2>&1)"
check "an unreadable third-party size counts 1 GB and says so" "$(tail -1 <<<"$out")" "1048576"
check "and the warning is shown" "$(grep -c 'counting 1 GB' <<<"$out")" "1"

# gg_check_pull_room: stop when short, go on when it fits or cannot be read
fresh
cat > "$FAKE/manifest_body" <<'JSON'
{"config":{"size":0},"layers":[{"size":1073741824}]}
JSON
gg_extra_need_kb() { echo 0; }
# four images x 1 GiB x 4 = 16 GiB, plus the 2 GiB margin = 18 GiB
export GG_MIN_BUILD_GB=1
gg_docker_root_free_kb() { echo $((10 * 1024 * 1024)); }
rc=0; out="$(gg_check_pull_room ghcr.io/o/gratis-gis sha-abc portal-web 0 0 deadbeef 2>&1)" || rc=$?
check "10 GB free is not enough for 18 GB" "$rc" "1"
check "the short message says what is needed" "$(grep -c 'needed about 18432 MB' <<<"$out")" "1"
check "the short message says what to clear" "$(grep -c 'docker builder prune' <<<"$out")" "1"
gg_docker_root_free_kb() { echo $((20 * 1024 * 1024)); }
rc=0; out="$(gg_check_pull_room ghcr.io/o/gratis-gis sha-abc portal-web 0 0 deadbeef 2>&1)" || rc=$?
check "20 GB free is enough for 18 GB" "$rc" "0"
check "the fit message gives both numbers" "$(grep -c '20480 MB free, about 18432 MB needed' <<<"$out")" "1"
# the floor: a small estimate never goes under 20 GB
unset GG_MIN_BUILD_GB
cat > "$FAKE/manifest_body" <<'JSON'
{"config":{"size":0},"layers":[{"size":1048576}]}
JSON
gg_docker_root_free_kb() { echo $((17 * 1024 * 1024)); }
rc=0; out="$(gg_check_pull_room ghcr.io/o/gratis-gis sha-abc portal-web 0 0 deadbeef 2>&1)" || rc=$?
check "17 GB free is short of the 20 GB floor however small the estimate" "$rc" "1"
check "and the floor is what is asked for" "$(grep -c 'needed about 20480 MB' <<<"$out")" "1"
gg_docker_root_free_kb() { echo $((1 * 1024 * 1024)); }
rc=0; GG_SKIP_DISK_CHECK=1 gg_check_pull_room ghcr.io/o/gratis-gis sha-abc portal-web 0 0 deadbeef >/dev/null 2>&1 || rc=$?
check "the check can be skipped" "$rc" "0"
echo '{ not json' > "$FAKE/manifest_body"
rc=0; out="$(gg_check_pull_room ghcr.io/o/gratis-gis sha-abc portal-web 0 0 deadbeef 2>&1)" || rc=$?
check "an unreadable registry does not block the deploy" "$rc" "0"
check "and a clear warning says the check was skipped" "$(grep -c 'WARNING: could not read the image sizes.*check is skipped' <<<"$out")" "1"
unset -f gg_extra_need_kb
. "$root/infra/lib-deploy.sh"

# a pull that runs out of disk says so, and is not retried
fresh
touch "$FAKE/pull_nospace"
rc=0; out="$(gg_pull_images ghcr.io/o/gratis-gis sha-abc portal-web 0 2>&1)" || rc=$?
check "a full disk fails the pull" "$rc" "1"
check "it says the disk is full" "$(grep -c 'the disk is full' <<<"$out")" "1"
check "it does not blame the network" "$(grep -c 'network hiccup' <<<"$out")" "0"
check "it says what to clear" "$(grep -c 'docker builder prune' <<<"$out")" "1"
check "it does not try again" "$(grep -c '^pull' "$FAKE/calls")" "1"
check "nothing is retagged" "$(grep -c '^tag' "$FAKE/calls")" "0"

echo "lib-deploy: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
