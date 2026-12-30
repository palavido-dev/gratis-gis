# SPDX-License-Identifier: AGPL-3.0-or-later
# shellcheck shell=bash
# Post-rollout checks for infra/deploy.sh. Sourced, not run. Every
# function takes the compose command as its trailing arguments, so the
# test (infra/lib-deploy.test.sh) can drive them with a fake `docker`.

# Remove containers of this compose project whose service is no longer
# in the compose file, in any profile.
#
# `docker compose up -d --remove-orphans` should already do this, but
# Docker Compose v5.3.1 on the demo host only warned about the retired
# pg_tileserv container ("Found orphan containers") and left it running
# through the 1.4.0 deploy. So the deploy checks for itself.
#
# Safe by construction:
#   - the service list comes from `compose config` with every profile
#     enabled, so a profile service that is merely off (scripts) is
#     never touched;
#   - one-off `compose run` containers are skipped;
#   - if the service list is empty (config failed), nothing is removed.
#
# Usage: gg_sweep_orphans <project> <compose command...>
gg_sweep_orphans() {
  local project="$1"
  shift
  local services
  if ! services="$("$@" --profile '*' config --services)" || [[ -z "$services" ]]; then
    echo "WARN: could not list compose services; skipping the orphan check." >&2
    return 0
  fi
  local name service oneoff removed=0
  while IFS=$'\t' read -r name service oneoff; do
    [[ -z "$name" ]] && continue
    [[ "$oneoff" == "True" ]] && continue
    if ! grep -qxF -- "$service" <<<"$services"; then
      echo "Removing retired container $name (service '$service' is no longer in the compose file)"
      docker rm -f "$name" >/dev/null
      removed=$((removed + 1))
    fi
  done < <(docker ps -a \
    --filter "label=com.docker.compose.project=${project}" \
    --format '{{.Names}}	{{.Label "com.docker.compose.service"}}	{{.Label "com.docker.compose.oneoff"}}')
  if [[ "$removed" -eq 0 ]]; then
    echo "No retired containers."
  fi
}

# Wait until a container reports Running (a recreate returns before the
# new container has started). GG_CADDY_WAIT_TRIES and GG_CADDY_WAIT_SLEEP
# tune it for tests.
gg_wait_container_running() {
  local container="$1" i
  for ((i = 0; i < ${GG_CADDY_WAIT_TRIES:-15}; i++)); do
    [[ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" == "true" ]] && return 0
    sleep "${GG_CADDY_WAIT_SLEEP:-1}"
  done
  return 1
}

# Make the running Caddy read the Caddyfile that is on disk.
#
# The compose file bind-mounts the single file ./Caddyfile. A git
# checkout replaces that file with a new inode, and a single-file bind
# mount keeps pointing at the old one, so Caddy keeps serving the old
# config: after the 1.4.0 deploy the demo still capped uploads at 1 GB
# although the repo said 51GiB. `compose up` does not notice because
# the compose file itself did not change. Compare what the container
# sees with the host file and restart Caddy when they differ. A restart
# re-resolves the bind mount; `caddy reload` would not, it would read
# the same stale file.
#
# Usage: gg_sync_caddyfile <container> <host Caddyfile> <compose command...>
gg_sync_caddyfile() {
  local container="$1" host_file="$2"
  shift 2
  if [[ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" != "true" ]]; then
    echo "Caddy is not running; nothing to sync."
    return 0
  fi
  local want have
  want="$(sha256sum "$host_file" | cut -d' ' -f1)"
  have="$(docker exec "$container" sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1)"
  if [[ "$have" == "$want" ]]; then
    echo "Caddy is serving the current Caddyfile."
    return 0
  fi
  # A Caddyfile that does not parse would leave Caddy crash-looping and
  # every site on the box down. Check the new file with the running
  # container's own environment (the {$PORTAL_DOMAIN} placeholders and
  # certificate paths) before touching it; the old Caddy keeps serving.
  if ! docker exec -i "$container" caddy validate --adapter caddyfile --config /dev/stdin < "$host_file" >/dev/null 2>&1; then
    echo "WARN: the new Caddyfile ($host_file) does not validate; Caddy keeps serving the old one." >&2
    docker exec -i "$container" caddy validate --adapter caddyfile --config /dev/stdin < "$host_file" 2>&1 | tail -5 >&2 || true
    return 1
  fi
  echo "Caddy is serving an older Caddyfile; restarting it to pick up the new one."
  "$@" restart caddy
  gg_wait_container_running "$container"
  have="$(docker exec "$container" sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1)"
  if [[ "$have" != "$want" ]]; then
    # The Caddyfile is a single-file bind mount. When a checkout replaces
    # the file (a new inode), the container keeps the old one for as long
    # as it lives, and a restart or `caddy reload` does not change that.
    # Only a new container mounts the new file.
    echo "Caddy still sees the old Caddyfile after a restart; recreating the container."
    "$@" up -d --force-recreate --no-deps caddy
    gg_wait_container_running "$container"
    have="$(docker exec "$container" sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1)"
  fi
  if [[ "$have" != "$want" ]]; then
    echo "WARN: Caddy still sees a different Caddyfile after recreating it (or is not running). Check the bind mount and 'docker logs $container'." >&2
    return 1
  fi
  echo "Caddy now serves the current Caddyfile."
}

# Make the running Keycloak serve the login theme that is on disk.
#
# The theme directories are bind-mounted, so a checkout changes the
# files Keycloak can see, but Keycloak does not serve them: it caches
# themes in memory until a restart, and it keeps a gzip copy of every
# static resource under data/tmp/kc-gzip-cache, which a restart does
# not clear. After the 1.6.0 deploy the sign-in page kept the old logo
# even after a restart, because logo.svg.gz from July was still being
# served. `compose up` does not notice either, since the compose file
# did not change.
#
# The container records a digest of the theme files it last loaded in
# data/tmp. When that differs from the host files, drop the gzip cache
# and restart Keycloak so both caches start from the current files. A
# container with no record and no gzip cache was just created and has
# read nothing stale, so it only gets the record. Restarting is a short
# sign-in outage; sessions live in the database and survive it.
#
# Usage: gg_sync_keycloak_themes <container> <host themes dir> <compose command...>
gg_sync_keycloak_themes() {
  local container="$1" themes_dir="$2"
  shift 2
  local stamp=/opt/keycloak/data/tmp/gg-theme-digest
  local cache=/opt/keycloak/data/tmp/kc-gzip-cache
  if [[ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" != "true" ]]; then
    echo "Keycloak is not running; nothing to sync."
    return 0
  fi
  local want have
  want="$(cd "$themes_dir" && find . -type f -print0 | LC_ALL=C sort -z \
    | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1)"
  have="$(docker exec "$container" cat "$stamp" 2>/dev/null || true)"
  if [[ "$have" == "$want" ]]; then
    echo "Keycloak is serving the current login theme."
    return 0
  fi
  if [[ -z "$have" ]] && ! docker exec "$container" test -d "$cache"; then
    docker exec "$container" sh -c 'printf %s "$1" > "$2"' _ "$want" "$stamp"
    echo "Keycloak has cached no theme files yet; recorded the current theme."
    return 0
  fi
  echo "Keycloak may be serving an older login theme; clearing its cache and restarting it."
  docker exec "$container" rm -rf "$cache"
  "$@" restart keycloak
  local tries="${GG_KC_HEALTH_TRIES:-36}" status=""
  while (( tries-- > 0 )); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || true)"
    [[ "$status" == "healthy" ]] && break
    sleep "${GG_KC_HEALTH_SLEEP:-5}"
  done
  if [[ "$status" != "healthy" ]]; then
    echo "WARN: Keycloak is not healthy after the restart (status: ${status:-unknown})." >&2
    return 1
  fi
  docker exec "$container" sh -c 'printf %s "$1" > "$2"' _ "$want" "$stamp"
  echo "Keycloak now serves the current login theme."
}

# Value of KEY in an env file (last assignment wins, quotes removed).
# The shell's own value of KEY wins, as it does for compose.
gg_env_value() {
  local file="$1" key="$2" v
  v="${!key:-}"
  if [[ -z "$v" ]]; then
    v="$(sed -n "s/^${key}=//p" "$file" | tail -1 | tr -d "\"'")"
  fi
  printf '%s' "$v"
}

# Refuse to roll an address-routed (Caddyfile.tenants) stack whose host
# names are still the compose defaults. STORAGE_DOMAIN and AUTH_DOMAIN
# default to the demo's gratisgis.org hosts, and Caddy would then ask
# for certificates for names this box does not own. Prints the problems
# and returns 1; does nothing for any other CADDYFILE.
gg_check_tenant_hosts() {
  local file="$1" caddyfile base name val bad=0
  caddyfile="$(gg_env_value "$file" CADDYFILE)"
  [[ "${caddyfile##*/}" == "Caddyfile.tenants" ]] || return 0
  base="$(gg_env_value "$file" CLOUD_BASE_DOMAIN | tr 'A-Z' 'a-z')"
  if [[ -z "$base" ]]; then
    echo "FATAL: CADDYFILE=Caddyfile.tenants needs CLOUD_BASE_DOMAIN in infra/.env.prod." >&2
    return 1
  fi
  for name in STORAGE_DOMAIN AUTH_DOMAIN KEYCLOAK_HOSTNAME; do
    val="$(gg_env_value "$file" "$name" | tr 'A-Z' 'a-z')"
    if [[ -z "$val" ]]; then
      echo "FATAL: $name is not set; it must be a name under $base (the default is the demo's)." >&2
      bad=1
    elif [[ "$val" != *".$base" ]]; then
      echo "FATAL: $name=$val is not under $base." >&2
      bad=1
    fi
  done
  return "$bad"
}

# ---------------------------------------------------------------
# Pull published images instead of building them on the server.
#
# Compiling the images on the demo box (Next.js above all) starved it
# on 2026-12-13: https and SSH stopped answering for several minutes.
# CI already builds every main commit and release tag and publishes
# them to GHCR (.github/workflows/publish-images.yml), so deploy.sh
# pulls those and tags them with the names the compose file expects.
# GG_BUILD_ON_BOX=1 keeps the old build-on-the-server path.
# ---------------------------------------------------------------

# The tag CI published for a deploy: the release tag itself, or
# sha-<first 12 of the commit>. A branch name has no tag of its own,
# so the commit is what counts. Usage: gg_image_tag <ref> <commit>
gg_image_tag() {
  local ref="$1" commit="$2"
  if [[ "$ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s\n' "$ref"
  else
    printf 'sha-%s\n' "${commit:0:12}"
  fi
}

# Which published portal-web image matches this install, or fails when
# none does.
#
# NEXT_PUBLIC_* values are inlined into the web bundle at build time.
# CI publishes two flavours: "portal-web" (landing section off, banner
# off, nothing about a portal URL baked) and "portal-web-demo" (both on,
# URL https://demo.gratisgis.org). Matching needs, in the env file (or
# the shell, which wins):
#   plain: PROJECT_LANDING (or NEXT_PUBLIC_PROJECT_LANDING) and
#          PUBLIC_TESTING both unset;
#   demo:  PROJECT_LANDING (or NEXT_PUBLIC_PROJECT_LANDING)=1,
#          PUBLIC_TESTING=1, and PUBLIC_URL unset or
#          https://demo.gratisgis.org;
# and GITHUB_REPO unset (or the default) in both cases.
# Usage: gg_web_image <env file>
gg_web_image() {
  local file="$1" landing testing url repo
  landing="$(gg_env_value "$file" PROJECT_LANDING)"
  [[ -n "$landing" ]] || landing="$(gg_env_value "$file" NEXT_PUBLIC_PROJECT_LANDING)"
  testing="$(gg_env_value "$file" PUBLIC_TESTING)"
  url="$(gg_env_value "$file" PUBLIC_URL)"
  repo="$(gg_env_value "$file" GITHUB_REPO)"
  [[ -z "$repo" || "$repo" == "palavido-dev/gratis-gis" ]] || return 1
  if [[ -z "$landing" && -z "$testing" ]]; then
    printf 'portal-web\n'
    return 0
  fi
  if [[ "$landing" == "1" && "$testing" == "1" \
        && ( -z "$url" || "$url" == "https://demo.gratisgis.org" ) ]]; then
    printf 'portal-web-demo\n'
    return 0
  fi
  return 1
}

# The cosign image used when the host has no cosign of its own. Pinned
# by digest, so what checks the signatures is itself fixed. Docker is
# always present on a deploy host, which is why this is the fallback
# and not a requirement to install cosign.
GG_COSIGN_IMAGE_DEFAULT="ghcr.io/sigstore/cosign/cosign:v3.1.7@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d"

# Verify the signed release manifest of a release tag and leave a copy
# of it in <dest dir>. publish-images.yml signs release-manifest.json
# (cosign, keyless) and attaches it, with its bundle, to the GitHub
# release. This runs the same check the workflow runs after signing:
# the signature must come from this repository's publish workflow run
# for exactly this tag and commit, and the manifest must name the same
# tag and commit. Once it passes, the digests inside are trustworthy,
# and gg_image_ref pulls by them. The postgres image is built on the
# server and is not covered.
#
# Needs python3 (the installer already requires it), curl, and either
# cosign on PATH or Docker, which runs the pinned cosign image. The
# check reaches github.com (the release files) and, for the signature,
# tuf-repo-cdn.sigstore.dev and rekor.sigstore.dev.
#
# Environment:
#   GG_MANIFEST_DIR   a directory holding release-manifest.json and
#                     release-manifest.json.sigstore.json, instead of
#                     downloading them (offline or mirrored installs)
#   GG_RELEASE_REPO   owner/name of the repository that published the
#                     release (default palavido-dev/gratis-gis)
#   GG_COSIGN_IMAGE   cosign image to run when there is no cosign on PATH
#
# Usage: gg_verify_release_manifest <tag> <commit> <dest dir>
gg_verify_release_manifest() {
  local tag="$1" commit="$2" dest="$3"
  local repo="${GG_RELEASE_REPO:-palavido-dev/gratis-gis}"
  local src="${GG_MANIFEST_DIR:-}" m b err
  if ! command -v python3 >/dev/null 2>&1; then
    echo "FATAL: python3 is needed to verify the signed release ${tag} and is not installed." >&2
    echo "  Install it, or skip the check with GG_VERIFY_RELEASE=0 and pull by tag as before." >&2
    return 1
  fi
  if ! command -v cosign >/dev/null 2>&1 && ! command -v docker >/dev/null 2>&1; then
    echo "FATAL: neither cosign nor docker is available to verify the signed release ${tag}." >&2
    echo "  Skip the check with GG_VERIFY_RELEASE=0 and pull by tag as before." >&2
    return 1
  fi
  mkdir -p "$dest"
  # World-readable on purpose: the cosign container runs as another user.
  chmod 755 "$dest"
  m="${dest}/release-manifest.json"
  b="${dest}/release-manifest.json.sigstore.json"
  if [[ -n "$src" ]]; then
    cp "${src}/release-manifest.json" "$m" 2>/dev/null \
      && cp "${src}/release-manifest.json.sigstore.json" "$b" 2>/dev/null \
      || { echo "FATAL: no release manifest and bundle in GG_MANIFEST_DIR=${src}." >&2; return 1; }
  else
    local base="https://github.com/${repo}/releases/download/${tag}"
    if ! { curl -fsSL --retry 3 -o "$m" "${base}/release-manifest.json" \
        && curl -fsSL --retry 3 -o "$b" "${base}/release-manifest.json.sigstore.json"; }; then
      echo "FATAL: could not download the signed release manifest for ${tag} from ${base}/." >&2
      echo "  Releases before the signed manifest was introduced have none. Check the network," >&2
      echo "  or skip the check with GG_VERIFY_RELEASE=0 and pull by tag as before." >&2
      return 1
    fi
  fi
  chmod 644 "$m" "$b"
  local identity="^https://github\\.com/${repo//./\\.}/\\.github/workflows/publish-images\\.yml@refs/tags/v[0-9]+\\.[0-9]+\\.[0-9]+\$"
  local -a args=(verify-blob
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
    --certificate-identity-regexp "$identity"
    --certificate-github-workflow-repository "$repo"
    --certificate-github-workflow-ref "refs/tags/${tag}"
    --certificate-github-workflow-sha "$commit")
  local rc=0
  if command -v cosign >/dev/null 2>&1; then
    err="$(cosign "${args[@]}" --bundle "$b" "$m" 2>&1 >/dev/null)" || rc=$?
  else
    err="$(docker run --rm -v "${dest}:/gg-manifest:ro" "${GG_COSIGN_IMAGE:-$GG_COSIGN_IMAGE_DEFAULT}" \
      "${args[@]}" --bundle /gg-manifest/release-manifest.json.sigstore.json \
      /gg-manifest/release-manifest.json 2>&1 >/dev/null)" || rc=$?
  fi
  if [[ "$rc" -ne 0 ]]; then
    echo "FATAL: the signature on the release manifest for ${tag} did not verify." >&2
    echo "  It must come from ${repo}'s publish workflow for this tag and commit (${commit:0:12})." >&2
    echo "  A forged manifest fails this way, and so does a server that cannot reach" >&2
    echo "  tuf-repo-cdn.sigstore.dev or rekor.sigstore.dev, or cannot pull the cosign image." >&2
    echo "  What cosign said:" >&2
    printf '%s\n' "$err" | tail -n 5 | sed 's/^/    /' >&2
    return 1
  fi
  if ! python3 -I - "$m" "$tag" "$commit" <<'PY'
import json, sys
path, tag, commit = sys.argv[1:4]
try:
    d = json.load(open(path))
    ok = (d.get("schema") == 1 and d.get("tag") == tag
          and d.get("version") == tag.lstrip("v") and d.get("commit") == commit
          and isinstance(d.get("images"), dict) and len(d["images"]) > 0)
except Exception:
    ok = False
sys.exit(0 if ok else 1)
PY
  then
    echo "FATAL: the release manifest does not describe ${tag} at commit ${commit:0:12}." >&2
    return 1
  fi
}

# The image reference one deploy pulls for an image name. Without a
# manifest it is the registry tag, as before. With GG_RELEASE_MANIFEST
# set (a manifest gg_verify_release_manifest accepted), it is the
# registry path plus the digest the signed manifest lists, so the bytes
# are the ones that were signed even if the tag moves. A mirror that
# keeps digests (skopeo copy, registry replication) works with the same
# digests, because only the registry prefix is replaced.
# Prints nothing and fails when the manifest has no usable digest.
# Usage: gg_image_ref <registry path> <image name> <tag>
gg_image_ref() {
  local registry="$1" name="$2" tag="$3" digest
  if [[ -z "${GG_RELEASE_MANIFEST:-}" ]]; then
    printf '%s/%s:%s\n' "$registry" "$name" "$tag"
    return 0
  fi
  digest="$(python3 -I - "$GG_RELEASE_MANIFEST" "$name" <<'PY'
import json, re, sys
try:
    ref = json.load(open(sys.argv[1]))["images"].get(sys.argv[2], "")
    d = ref.rsplit("@", 1)[1] if "@" in ref else ""
    print(d if re.fullmatch(r"sha256:[0-9a-f]{64}", d) else "")
except Exception:
    print("")
PY
)"
  if [[ -z "$digest" ]]; then
    echo "FATAL: the signed release manifest has no digest for ${name}." >&2
    return 1
  fi
  printf '%s/%s@%s\n' "$registry" "$name" "$digest"
}

# The "<image name>:<local name>" pairs one deploy needs.
# Usage: gg_image_pairs <web image> <with scripts 0|1> [with routing 0|1]
gg_image_pairs() {
  local web="$1" scripts="$2" routing="${3:-0}"
  printf '%s\n' "portal-api:portal-api" "pointcloud-worker:pointcloud-worker" "chromium:chromium" "${web}:portal-web"
  [[ "$scripts" == "1" ]] && printf '%s\n' "script-runner:script-runner"
  [[ "$routing" == "1" ]] && printf '%s\n' "routing:routing"
  return 0
}

# Check that every image of a deploy is in the registry, before the
# checkout moves or anything is pulled. Needs no local state, so it can
# run ahead of `git reset --hard`.
# Usage: gg_check_images <registry path> <tag> <web image> <with scripts> [with routing]
gg_check_images() {
  local registry="$1" tag="$2" web="$3" scripts="$4" routing="${5:-0}" pair missing=0 ref
  while IFS= read -r pair; do
    ref="$(gg_image_ref "$registry" "${pair%%:*}" "$tag")" || return 1
    if ! docker manifest inspect "$ref" >/dev/null 2>&1; then
      echo "FATAL: ${ref} is not in the registry." >&2
      missing=1
    fi
  done < <(gg_image_pairs "$web" "$scripts" "$routing")
  if [[ "$missing" == 1 ]]; then
    echo "  CI publishes an image for each green main commit and for each release tag." >&2
    echo "  Wait for the 'Publish images' run on this commit, deploy a tag, or build on" >&2
    echo "  this server with GG_BUILD_ON_BOX=1. Nothing on this server was changed." >&2
    return 1
  fi
}

# Free KiB on the disk that holds Docker's images, which is where a pull
# lands. Prints nothing when it cannot be read.
gg_docker_root_free_kb() {
  local root
  root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
  [[ -d "$root" ]] || root=/var/lib/docker
  [[ -d "$root" ]] || return 0
  df -Pk "$root" 2>/dev/null | awk 'NR==2 {print $4}'
}

# What to tell a person whose pull ran out of disk. Nothing here deletes
# anything: these are the commands they run themselves.
gg_disk_full_hint() {
  echo "The disk that holds Docker's images has no room left. Free some space and run this again:"
  echo "  - See what takes it: docker system df"
  echo "  - Clear Docker's build cache (safe, it only slows the next build): docker builder prune -af"
  echo "  - Remove images no container uses: docker image prune -a"
  echo "  - Delete safety copies you no longer need from the upgrade folder (/var/backups/gratisgis)"
  echo "Your site and its data are not touched by any of these. Nothing was changed by this run."
}

# How much disk a pull of these images needs, in KiB, worked out from
# the compressed layer sizes in the registry. Unpacked layers take about
# GG_PULL_FACTOR (default 4) times their download size, and the old
# images stay until the new ones are in place. Prints the number, or
# fails (printing nothing) when the registry cannot be asked.
# Usage: gg_pull_need_kb <registry path> <tag> <web image> <with scripts> [with routing]
gg_pull_need_kb() {
  local registry="$1" tag="$2" web="$3" scripts="$4" routing="${5:-0}" pair ref raw out digest total=0 n
  local factor="${GG_PULL_FACTOR:-4}"
  case "$factor" in ''|*[!0-9]*|0) factor=4 ;; esac
  while IFS= read -r pair; do
    ref="$(GG_RELEASE_MANIFEST= gg_image_ref "$registry" "${pair%%:*}" "$tag")" || return 1
    raw="$(docker manifest inspect "$ref" 2>/dev/null)" || return 1
    out="$(printf '%s' "$raw" | python3 -I -c '
import json, platform, sys
d = json.load(sys.stdin)
if "layers" in d:
    print("SIZE", sum(int(l.get("size", 0)) for l in d["layers"]) + int(d.get("config", {}).get("size", 0)))
else:
    want = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine(), "amd64")
    for m in d.get("manifests", []):
        p = m.get("platform", {})
        if p.get("architecture") == want and p.get("os", "linux") == "linux":
            print("DIGEST", m["digest"]); break
' 2>/dev/null)" || return 1
    case "$out" in
      "SIZE "*) n="${out#SIZE }" ;;
      "DIGEST "*)
        digest="${out#DIGEST }"
        raw="$(docker manifest inspect "${ref%:*}@${digest}" 2>/dev/null)" || return 1
        n="$(printf '%s' "$raw" | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
print(sum(int(l.get("size", 0)) for l in d["layers"]) + int(d.get("config", {}).get("size", 0)))
' 2>/dev/null)" || return 1
        ;;
      *) return 1 ;;
    esac
    [[ "$n" =~ ^[0-9]+$ ]] || return 1
    total=$((total + n))
  done < <(gg_image_pairs "$web" "$scripts" "$routing")
  printf '%s\n' $(( total / 1024 * factor ))
}

# Stop before anything changes when the pull will not fit. Says how much
# the new images need and how much is free; when the registry cannot be
# asked it says so and goes on, as it did before this check existed.
# GG_SKIP_DISK_CHECK=1 skips it. Returns 1 when short.
# Usage: gg_check_pull_room <registry path> <tag> <web image> <with scripts> [with routing]
gg_check_pull_room() {
  local need free
  [[ "${GG_SKIP_DISK_CHECK:-0}" == "1" ]] && return 0
  if ! need="$(gg_pull_need_kb "$@")" || [[ -z "$need" ]]; then
    echo "  Could not read the image sizes from the registry, so the disk check is skipped."
    return 0
  fi
  free="$(gg_docker_root_free_kb)"
  [[ "$free" =~ ^[0-9]+$ ]] || return 0
  if (( free < need )); then
    echo "Not enough free disk to pull the new images:"
    echo "  free $((free / 1024)) MB, needed about $((need / 1024)) MB (the unpacked size of the images)."
    gg_disk_full_hint
    return 1
  fi
  echo "  Disk for the new images: $((free / 1024)) MB free, about $((need / 1024)) MB needed."
}

# Pull every image of a deploy first, and only when all of them are
# here tag them for compose, so a failed pull never leaves :latest
# half new. Then untag the GHCR names and drop dangling layers, so the
# old release's layers do not pile up on a small disk.
# Usage: gg_pull_images <registry path> <tag> <web image> <with scripts 0|1> [with routing 0|1]
gg_pull_images() {
  local registry="$1" tag="$2" web="$3" scripts="$4" routing="${5:-0}" pair remote
  while IFS= read -r pair; do
    remote="$(gg_image_ref "$registry" "${pair%%:*}" "$tag")" || return 1
    # A dropped connection to the registry is the usual cause of a
    # failed pull, so try again a couple of times before giving up.
    # A full disk is the other cause, and trying again cannot help it.
    local attempt=1 max="${GG_PULL_ATTEMPTS:-3}" err
    case "$max" in ''|*[!0-9]*|0) max=3 ;; esac
    err="$(mktemp)"
    until docker pull --quiet "$remote" >/dev/null 2>"$err"; do
      if grep -qi 'no space left on device' "$err"; then
        cat "$err" >&2
        rm -f "$err"
        echo "FATAL: could not pull ${remote}: the disk is full. No image was retagged; the stack is as it was." >&2
        gg_disk_full_hint >&2
        return 1
      fi
      if [ "$attempt" -ge "$max" ]; then
        cat "$err" >&2
        rm -f "$err"
        echo "FATAL: could not pull ${remote} after ${max} tries. No image was retagged; the stack is as it was." >&2
        echo "This is usually a network hiccup. Running the installer or deploy again is safe: it picks up where it stopped." >&2
        return 1
      fi
      echo "  Pull of ${remote} failed (try ${attempt} of ${max}); trying again..." >&2
      attempt=$((attempt + 1))
      sleep "${GG_PULL_RETRY_DELAY:-5}"
    done
    rm -f "$err"
  done < <(gg_image_pairs "$web" "$scripts" "$routing")
  while IFS= read -r pair; do
    remote="$(gg_image_ref "$registry" "${pair%%:*}" "$tag")" || return 1
    docker tag "$remote" "gratis-gis/${pair##*:}:latest"
    docker rmi "$remote" >/dev/null 2>&1 || true
    echo "  ${pair%%:*} ${tag} -> gratis-gis/${pair##*:}:latest"
  done < <(gg_image_pairs "$web" "$scripts" "$routing")
  docker image prune -f >/dev/null 2>&1 || true
}
