#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# One-shot deploy of the gratisgis.org production stack. Idempotent:
# safe to re-run any time. Run from the repo root on the deploy host.
#
#   ./infra/deploy.sh                  deploy the newest release tag
#   GG_REF=v0.9.0 ./infra/deploy.sh    deploy a specific tag, branch, or sha
#   GG_BUILD_ON_BOX=1 ./infra/deploy.sh   build the images here, not pull
#   GG_VERIFY_RELEASE=0 ./infra/deploy.sh   skip the signature check of a
#                                      release tag and pull by tag
#                                      (see docs/UPGRADING.md)
#
# What it does:
#   1. Sanity-checks that infra/.env.prod exists.
#   1b. Syncs the checkout to the release ref (see gg_resolve_ref).
#   2. Pulls the portal-api + portal-web images CI published for the
#      ref (GG_BUILD_ON_BOX=1 builds them from source on this host).
#   3. Rolls the stack with `docker compose up -d --remove-orphans`.
#      Containers whose image / config didn't change keep running.
#      Services behind a profile (scripts) are built and started only
#      when COMPOSE_PROFILES in infra/.env.prod names that profile.
#   3b. Removes containers whose service left the compose file
#      (pg_tileserv), since --remove-orphans alone did not on Compose
#      v5.3.1, restarts Caddy (and recreates it if a restart is not
#      enough) if it still serves an older Caddyfile,
#      and restarts Keycloak (dropping its gzip cache) when the login
#      theme files changed (see infra/lib-deploy.sh).
#   4. Tails recent logs so you can see whether the boot was clean.
#
# Migrations: the portal-migrate one-shot service runs `prisma migrate
# deploy` once per `up`, and the long-lived services wait for it to
# finish. They set SKIP_MIGRATE, so N replicas never race for the
# migration lock.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Single-runner mutex (#72).  Two concurrent invocations of this
# script race over docker buildx + `docker compose up`, and the
# second one can kill the first's containers mid-bootup.  Hold an
# flock on a file in /var/lock; if another deploy is already
# running, exit cleanly rather than racing.  Adjust the flock path
# only if /var/lock is missing (some minimal images).
#
# This is the SHARED stack-mutation lock: snapshot-golden.sh and
# restore-golden.sh take the same flock, and the gg-reset-demo
# systemd unit checks it via ExecCondition, so a deploy, a snapshot,
# a restore, and the nightly reset can never run over each other.
# Override with GRATISGIS_LOCK_FILE in every script together or not
# at all; a per-script override would re-split the mutex.
LOCK_FILE="${GRATISGIS_LOCK_FILE:-/var/lock/gratisgis-deploy.lock}"
mkdir -p "$(dirname "$LOCK_FILE")"
if [[ -n "${GG_DEPLOY_REEXEC:-}" ]] && { : >&9; } 2>/dev/null; then
  # Restarted from the new checkout (see "Syncing repo" below). The
  # first run still holds the lock on fd 9, which exec kept open.
  :
else
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "Another deploy is in progress (lock=$LOCK_FILE)." >&2
    echo "Tail /tmp/deploy.log if you started one in the background, or wait for it to finish before re-running." >&2
    exit 1
  fi
fi
# The lock auto-releases when fd 9 closes (process exit).

if [[ ! -f infra/.env.prod ]]; then
  echo "FATAL: infra/.env.prod is missing." >&2
  echo "Run ./infra/bootstrap.sh to generate it (./infra/setup.sh is the same script)." >&2
  exit 1
fi

# Resolve which ref to deploy. GG_REF (a tag, branch, or commit sha)
# wins when set; otherwise the newest release tag (vX.Y.Z only, so a
# pre-release like v1.0.0-rc.1 is never auto-picked); when the remote
# has no release tags yet, fall back to main with a warning so
# pre-release checkouts keep deploying. Failing to LIST tags is fatal
# rather than a silent fallback: a transient network error must not
# flip a release-pinned deploy back onto main.
#
# Keep this function in sync with the copy in infra/install.sh.
gg_resolve_ref() {
  local remote="$1"
  if [[ -n "${GG_REF:-}" ]]; then
    printf '%s\n' "$GG_REF"
    return 0
  fi
  local tags latest
  if ! tags="$(git ls-remote --tags --refs "$remote" 'v[0-9]*')"; then
    echo "FATAL: could not list release tags on ${remote}." >&2
    return 1
  fi
  latest="$(printf '%s\n' "$tags" \
    | awk '{print $2}' \
    | sed 's|^refs/tags/||' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
    | sort -V \
    | tail -n 1)" || true
  if [[ -n "$latest" ]]; then
    printf '%s\n' "$latest"
  else
    echo "WARN: no release tags found on ${remote}; falling back to main." >&2
    printf '%s\n' "main"
  fi
}

# Sync the checkout to the resolved ref before building. Without this,
# deploy.sh happily rebuilds whatever stale checkout already lives at
# REPO_ROOT, which is exactly what bit us on 2026-05-09: ada310c was
# on origin but prod was still at eddcaf2, so the new admin-users
# overflow fix never landed in the rebuilt portal-web image and the
# user reported "I logged out, hard refresh, still no changes."
# Resetting hard is safe here because the deploy host has no real
# local work; .env.prod and any state are outside the worktree.
GG_DEPLOY_REF="$(gg_resolve_ref origin)"
echo "=== Syncing repo to ${GG_DEPLOY_REF} ==="
git fetch --quiet --tags origin
# Turn the ref into a commit, preferring a tag, then a branch on
# origin (so "main" means the freshly fetched origin/main and never a
# stale local branch), then anything rev-parse understands (a sha).
GG_DEPLOY_COMMIT="$(
  git rev-parse --verify --quiet "refs/tags/${GG_DEPLOY_REF}^{commit}" \
    || git rev-parse --verify --quiet "refs/remotes/origin/${GG_DEPLOY_REF}^{commit}" \
    || git rev-parse --verify --quiet "${GG_DEPLOY_REF}^{commit}"
)" || {
  echo "FATAL: cannot resolve '${GG_DEPLOY_REF}' to a commit. Check GG_REF." >&2
  exit 1
}
# Stop a deploy that cannot go on before any image is pulled. On a
# first pass nothing has moved. On the restarted pass (GG_DEPLOY_REEXEC)
# an older deploy.sh has already reset the checkout to the new ref, which
# would leave the compose files, Caddyfile and realm ahead of the
# running images; put the checkout back on the commit the running
# portal-api was started from, so a failed check leaves the server as it
# was. The failure text was already printed by the caller.
gg_abort_before_pull() {
  if [[ -n "${GG_DEPLOY_REEXEC:-}" ]]; then
    local cid prev=""
    cid="$(docker ps -q --filter label=com.docker.compose.project=gratis-gis-prod \
      --filter label=com.docker.compose.service=portal-api 2>/dev/null | head -n 1)"
    if [[ -n "$cid" ]]; then
      prev="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null \
        | sed -n 's/^GIT_SHA=//p' | head -n 1)"
    fi
    if [[ -n "$prev" ]] && git cat-file -e "${prev}^{commit}" 2>/dev/null \
        && git reset --hard "$prev" >/dev/null 2>&1; then
      echo "The checkout is back on ${prev:0:12}, the commit the running stack came from. Nothing else was changed." >&2
    else
      echo "NOTE: the checkout was already moved to ${GG_DEPLOY_REF}. The running containers were not touched." >&2
      echo "  To put the checkout back, run: git reset --hard <the commit you were running before>" >&2
    fi
  else
    echo "Nothing on this server was changed." >&2
  fi
  exit 1
}

# Check that the images exist before anything moves: the checkout and
# the realm file must never get ahead of the images. The helpers come
# from the target commit's own lib-deploy.sh, since this checkout may
# be older. Skipped with GG_BUILD_ON_BOX=1.
GG_BUILD_ON_BOX="${GG_BUILD_ON_BOX:-0}"
if [[ "$GG_BUILD_ON_BOX" != "1" ]]; then
  GG_PRE_LIB="$(mktemp)"
  git show "${GG_DEPLOY_COMMIT}:infra/lib-deploy.sh" > "$GG_PRE_LIB"
  # shellcheck disable=SC1090
  . "$GG_PRE_LIB"
  rm -f "$GG_PRE_LIB"
  if ! declare -F gg_check_images >/dev/null; then
    echo "FATAL: ${GG_DEPLOY_REF} predates pulled-image deploys; use GG_BUILD_ON_BOX=1 for it." >&2
    exit 1
  fi
  GG_IMAGE_TAG="$(gg_image_tag "$GG_DEPLOY_REF" "$GG_DEPLOY_COMMIT")"
  GG_IMAGE_REGISTRY="${GG_IMAGE_REGISTRY:-ghcr.io/palavido-dev/gratis-gis}"
  GG_WITH_SCRIPTS=0
  GG_PRE_PROFILES="$(gg_env_value infra/.env.prod COMPOSE_PROFILES)"
  [[ ",${GG_PRE_PROFILES}," == *",scripts,"* ]] && GG_WITH_SCRIPTS=1
  # Travel time (routing profile): pull the published routing image too,
  # which is the one CI scans and patches, instead of the stock Valhalla.
  GG_WITH_ROUTING=0
  [[ ",${GG_PRE_PROFILES}," == *",routing,"* ]] && GG_WITH_ROUTING=1
  if ! GG_WEB_IMAGE="$(gg_web_image infra/.env.prod)"; then
    echo "FATAL: infra/.env.prod's web settings match no published portal-web image." >&2
    echo "  Plain install: PROJECT_LANDING and PUBLIC_TESTING unset." >&2
    echo "  Demo: PROJECT_LANDING=1 (or NEXT_PUBLIC_PROJECT_LANDING=1), PUBLIC_TESTING=1," >&2
    echo "        PUBLIC_URL unset or https://demo.gratisgis.org. GITHUB_REPO unset in both." >&2
    echo "  Fix .env.prod, or build everything here with GG_BUILD_ON_BOX=1." >&2
    exit 1
  fi
  # A release tag has a signed manifest of image digests. Verify it and
  # pull by those digests, so the images are the ones CI signed. A
  # commit that is not a release (the demo deploys main this way) has
  # none and is pulled by its sha tag as before. GG_VERIFY_RELEASE=0
  # skips the check, for a mirrored registry or an offline install that
  # cannot reach the signature services.
  unset GG_RELEASE_MANIFEST
  GG_MANIFEST_TMP=""
  if [[ "$GG_DEPLOY_REF" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    if [[ "${GG_VERIFY_RELEASE:-1}" == "0" ]]; then
      echo "WARN: GG_VERIFY_RELEASE=0, so the signature of ${GG_DEPLOY_REF} is not checked and images are pulled by tag." >&2
    elif declare -F gg_verify_release_manifest >/dev/null; then
      echo "=== Verifying the signed release manifest for ${GG_DEPLOY_REF} ==="
      GG_MANIFEST_TMP="$(mktemp -d)"
      trap '[[ -z "${GG_MANIFEST_TMP:-}" ]] || rm -rf "$GG_MANIFEST_TMP"' EXIT
      gg_verify_release_manifest "$GG_DEPLOY_REF" "$GG_DEPLOY_COMMIT" "$GG_MANIFEST_TMP" || gg_abort_before_pull
      export GG_RELEASE_MANIFEST="${GG_MANIFEST_TMP}/release-manifest.json"
      echo "Signature verified. Images will be pulled by the digests in the manifest."
    else
      echo "WARN: ${GG_DEPLOY_REF} predates signature checks in deploy.sh; images are pulled by tag." >&2
    fi
  else
    echo "Not a release tag (${GG_DEPLOY_REF}): images are pulled by their sha tag, not signature-checked."
  fi
  echo "=== Checking images ${GG_IMAGE_TAG} (${GG_WEB_IMAGE}) exist ==="
  gg_check_images "$GG_IMAGE_REGISTRY" "$GG_IMAGE_TAG" "$GG_WEB_IMAGE" "$GG_WITH_SCRIPTS" "$GG_WITH_ROUTING" || gg_abort_before_pull
  # A pull that runs out of disk half way is the worst time to find out.
  if declare -F gg_check_pull_room >/dev/null; then
    echo "=== Checking free disk for the new images ==="
    gg_check_pull_room "$GG_IMAGE_REGISTRY" "$GG_IMAGE_TAG" "$GG_WEB_IMAGE" "$GG_WITH_SCRIPTS" "$GG_WITH_ROUTING" "$GG_DEPLOY_COMMIT" || gg_abort_before_pull
  fi
fi

GG_SELF_BEFORE="$(git hash-object infra/deploy.sh)"
git reset --hard "$GG_DEPLOY_COMMIT"
# Bash keeps reading the copy of this script it opened before the
# reset, so without a restart every deploy ran the previous release's
# steps after this point. Restart once from the new copy, pinned to the
# ref just resolved.
if [[ -z "${GG_DEPLOY_REEXEC:-}" ]] \
    && [[ "$(git hash-object infra/deploy.sh)" != "$GG_SELF_BEFORE" ]]; then
  echo "deploy.sh changed in ${GG_DEPLOY_REF}; restarting with the new copy."
  [[ -z "${GG_MANIFEST_TMP:-}" ]] || rm -rf "$GG_MANIFEST_TMP"
  unset GG_RELEASE_MANIFEST
  GG_DEPLOY_REEXEC=1 GG_REF="$GG_DEPLOY_REF" exec bash infra/deploy.sh
fi
echo "Deploying ref ${GG_DEPLOY_REF} at commit:"
git log --oneline -1

# Stamp the deployed version for the UI badge and /api/portal-info.
# `git describe` reads "v0.9.1" on a release tag and
# "v0.9.1-3-gabc1234" between releases, which is honest about exactly
# what is running. Exported so compose interpolates it into the
# portal-web build arg and the api runtime env below.
GG_VERSION="$(git describe --tags --match 'v[0-9]*' --always 2>/dev/null || echo "")"
export GG_VERSION
export GIT_SHA="$(git rev-parse HEAD 2>/dev/null || echo "")"
export INSTALL_TYPE="${INSTALL_TYPE:-vps}"
if [[ "${GG_DEPLOY_REF}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  export GG_CHANNEL="${GG_DEPLOY_REF}"
elif [[ "${GG_DEPLOY_REF}" == "main" ]]; then
  export GG_CHANNEL=edge
else
  export GG_CHANNEL="${GG_CHANNEL:-latest}"
fi
echo "Version stamp: ${GG_VERSION:-'(none)'} channel ${GG_CHANNEL} (${INSTALL_TYPE})"

# shellcheck source=infra/lib-env.sh
. infra/lib-env.sh

# Secrets added after an install was set up are generated here, so an
# upgrade needs no manual step. GRATIS_SIGNING_SECRET signs ArcGIS Pro
# and QGIS sign-ins; older files do not have it. See lib-env.sh.
gg_ensure_signing_secret infra/.env.prod

# All the GENERATE placeholders have to be replaced before deploy or
# Keycloak / Postgres / NextAuth will refuse to start.
if grep -q '^[A-Z_]*=GENERATE$' infra/.env.prod; then
  echo "FATAL: infra/.env.prod still contains GENERATE placeholders:" >&2
  grep '^[A-Z_]*=GENERATE$' infra/.env.prod >&2
  echo "Run ./infra/bootstrap.sh --force, or replace each GENERATE with a real secret." >&2
  echo "CHROMIUM_TOKEN and SCRIPT_EXECUTOR_TOKEN are required even if you do not print or enable user scripts." >&2
  exit 1
fi

# Materialize the Keycloak realm import before keycloak starts.
# Parsed, not sourced. `. infra/.env.prod` lets bash expand the
# values: a bcrypt hash like STATS_HASH turns its $$ into the deploy
# shell's PID, Caddy then rejects the basic-auth config, and the site
# stays down until someone reads the container log. See
# infra/lib-env.sh. Substitution itself is Python (no envsubst) so
# the same path works on a TrueNAS shell.
echo "=== Materializing Keycloak realm import ==="
gg_load_env_file infra/.env.prod
gg_require_prod_env
gg_normalize_keycloak_features
# The env file of an older install still carries the GG_VERSION that
# bootstrap.sh wrote at setup time, and loading it just replaced the
# stamp computed above. The stamp from git wins.
GG_VERSION="$(git describe --tags --match 'v[0-9]*' --always 2>/dev/null || echo "")"
export GG_VERSION
# Derived AUTH_URL the realm template uses for the realm-level
# frontendUrl. Keep this separate from PUBLIC_URL: the realm has to
# advertise itself as the AUTH subdomain (otherwise discovery
# returns the wrong issuer and OAuth breaks).
export AUTH_URL="https://${AUTH_DOMAIN:-auth.gratisgis.org}"
# Mode 640 and root:root when we are root. Keycloak runs as uid 1000
# with gid 0 and reads this through the bind mount; the group-read
# bit for gid 0 is what keeps --import-realm working while other
# host users still get nothing.
gg_render_realm_import \
  infra/keycloak/realm-gratis-gis.prod.json.tmpl \
  infra/keycloak/import/realm-gratis-gis.json
echo "Wrote infra/keycloak/import/realm-gratis-gis.json"

COMPOSE=(docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod)
# Continuous backups are opt-in (docs/cloud/backup-design.md). Once
# infra/.env.pitr exists, every deploy must keep the archive settings,
# or the next `up` would restart postgres without them and archiving
# would stop with no error.
if [[ -f infra/.env.pitr ]]; then
  COMPOSE=(docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml --env-file infra/.env.prod)
  echo "Continuous backups: on (infra/.env.pitr found)."
fi

# A database outside this stack (docs/cloud/external-database.md): the
# bundled postgres service is left out, and the continuous backup overlay
# (which belongs to that container) cannot be used.
# shellcheck source=infra/lib-db-mode.sh
. infra/lib-db-mode.sh
GG_DB_EXTERNAL=0
if gg_db_external_in infra/.env.prod; then
  GG_DB_EXTERNAL=1
  if [[ -f infra/.env.pitr ]]; then
    echo "FATAL: infra/.env.pitr is set, but POSTGRES_HOST points at a database outside this stack." >&2
    echo "  The continuous backup overlay only works with the bundled database. Use the" >&2
    echo "  database server's own point-in-time backups, and remove infra/.env.pitr." >&2
    exit 1
  fi
  COMPOSE=(docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.external-db.yml --env-file infra/.env.prod)
  GG_DB_HOST="$(gg_env_file_value infra/.env.prod POSTGRES_HOST)"
  GG_DB_PORT="$(gg_env_file_value infra/.env.prod POSTGRES_PORT)"; GG_DB_PORT="${GG_DB_PORT:-5432}"
  echo "Database: external, ${GG_DB_HOST}:${GG_DB_PORT} (the bundled postgres service is not started)."
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    case "$line" in
      FAIL*) echo "FATAL: ${line#FAIL }" >&2; GG_DB_TLS_FATAL=1 ;;
      WARN*) echo "WARNING: ${line#WARN }" >&2 ;;
    esac
  done < <(gg_db_tls_problems infra/.env.prod)
  [[ "${GG_DB_TLS_FATAL:-0}" == "0" ]] || exit 1
  # Fail now, with a clear message, rather than after the stack is half up.
  if ! timeout 10 bash -c "exec 3<>/dev/tcp/${GG_DB_HOST}/${GG_DB_PORT}" 2>/dev/null; then
    echo "FATAL: this server cannot reach the database at ${GG_DB_HOST}:${GG_DB_PORT}." >&2
    echo "  Check POSTGRES_HOST and POSTGRES_PORT in infra/.env.prod, the database firewall or" >&2
    echo "  private endpoint, and DNS." >&2
    exit 1
  fi
fi

# shellcheck source=infra/lib-deploy.sh
. infra/lib-deploy.sh

gg_check_tenant_hosts infra/.env.prod || exit 1

# By default the images are pulled from the registry, where CI
# published them for this commit or release tag, instead of being
# compiled here: a build on the demo server starved it (https and SSH
# stopped answering) on 2026-12-13. GG_BUILD_ON_BOX=1 builds on this
# server as before. The database image is always built here when its
# inputs changed, see below.
# The nightly `docker builder prune` drops the build cache, so the
# database image's apt layer was rebuilt on every deploy. That gave it
# a new image id, and compose then recreated the postgres container:
# a short database outage on every deploy even when nothing about the
# database changed. The image carries a hash of its inputs as a label;
# when it matches, postgres is left out of the build and keeps running.
GG_PG_INPUTS="$(cat infra/postgres/Dockerfile infra/init-prod-db.sql infra/init-prod-db.sh \
  | sha256sum | cut -c1-16)"
export GG_PG_INPUTS
GG_BUILD_SERVICES=()
GG_PG_BUILT_FROM="$(docker image inspect gratis-gis-postgres:prod \
  --format '{{ index .Config.Labels "org.gratisgis.pg-inputs" }}' 2>/dev/null || true)"
GG_PG_CURRENT=0
if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
  GG_PG_CURRENT=1   # there is no database image to build
elif [[ "$GG_PG_BUILT_FROM" == "$GG_PG_INPUTS" ]]; then
  GG_PG_CURRENT=1
  echo "Database image inputs unchanged; not rebuilding it."
fi

if [[ "$GG_BUILD_ON_BOX" == "1" ]]; then
  echo "=== Building images on this server (GG_BUILD_ON_BOX=1) ==="
  if [[ "$GG_PG_CURRENT" == "1" ]]; then
    mapfile -t GG_BUILD_SERVICES < <("${COMPOSE[@]}" config --services | grep -vx postgres || true)
  fi
  "${COMPOSE[@]}" build "${GG_BUILD_SERVICES[@]}"
else
  [[ "$GG_PG_CURRENT" == "1" ]] || GG_BUILD_SERVICES+=(postgres)
  echo "=== Pulling images ${GG_IMAGE_TAG} from ${GG_IMAGE_REGISTRY} ==="
  gg_pull_images "$GG_IMAGE_REGISTRY" "$GG_IMAGE_TAG" "$GG_WEB_IMAGE" "$GG_WITH_SCRIPTS" "$GG_WITH_ROUTING" || exit 1
  if (( ${#GG_BUILD_SERVICES[@]} > 0 )); then
    echo "=== Building on this server: ${GG_BUILD_SERVICES[*]} ==="
    "${COMPOSE[@]}" build "${GG_BUILD_SERVICES[@]}"
  fi
  unset GG_RELEASE_MANIFEST
fi

echo "=== Bringing up stack ==="
if [[ "$GG_DB_EXTERNAL" == "1" ]]; then
  # Switching an install that has data to an external database: the new
  # server is empty until the data is moved. Starting the portal on it would
  # make a fresh first-run portal while the real data sits in the old volume.
  GG_PROJECT="${COMPOSE_PROJECT_NAME:-${GG_COMPOSE_PROJECT:-gratis-gis-prod}}"
  GG_OLD_PGDATA="$(docker volume ls -q \
    --filter "label=com.docker.compose.project=${GG_PROJECT}" \
    --filter "label=com.docker.compose.volume=pgdata" 2>/dev/null | head -n 1 || true)"
  if [[ -z "$GG_OLD_PGDATA" ]] && [[ -n "$(docker ps -a -q --filter 'name=postgres' 2>/dev/null | head -n 1 || true)" ]]; then
    echo "WARNING: a container with 'postgres' in its name exists, but no pgdata volume was found for project '${GG_PROJECT}'." >&2
    echo "  If this install used another project name, set GG_COMPOSE_PROJECT to it so the empty-server check can run." >&2
  fi
  if [[ -n "$GG_OLD_PGDATA" && "${GG_EXTERNAL_DB_EMPTY_OK:-0}" != "1" ]]; then
    # Migrations, organizations and users must all be present: a restore that
    # stopped half way loads _prisma_migrations early and would otherwise pass.
    GG_EXT_COUNTS="$("${COMPOSE[@]}" run --rm -T --no-deps --entrypoint sh portal-api -c \
      'psql "${MIGRATE_DATABASE_URL:-$DATABASE_URL}" -Atc "SELECT CASE WHEN to_regclass('"'"'public._prisma_migrations'"'"') IS NULL THEN 0 ELSE (xpath('"'"'/row/c/text()'"'"', query_to_xml('"'"'select count(*) as c from public._prisma_migrations'"'"', false, true, '"'"''"'"')))[1]::text::int END, CASE WHEN to_regclass('"'"'public.organization'"'"') IS NULL THEN 0 ELSE (xpath('"'"'/row/c/text()'"'"', query_to_xml('"'"'select count(*) as c from public.organization'"'"', false, true, '"'"''"'"')))[1]::text::int END, CASE WHEN to_regclass('"'"'public.\"user\"'"'"') IS NULL THEN 0 ELSE (xpath('"'"'/row/c/text()'"'"', query_to_xml('"'"'select count(*) as c from public.\"user\"'"'"', false, true, '"'"''"'"')))[1]::text::int END"' \
      2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
    if [[ ! "$GG_EXT_COUNTS" =~ ^[0-9]+\|[0-9]+\|[0-9]+$ ]]; then
      echo "FATAL: this install still has data in the bundled database (volume $GG_OLD_PGDATA), and the external database could not be read to check it." >&2
      echo "  Fix the connection, or set GG_EXTERNAL_DB_EMPTY_OK=1 if the external database is meant to start empty." >&2
      exit 1
    fi
    if [[ "$GG_EXT_COUNTS" =~ (^|\|)0(\||$) ]]; then
      echo "FATAL: this install's data is still in the bundled database (volume $GG_OLD_PGDATA), and the external database is empty or only partly restored (migrations|organizations|users = $GG_EXT_COUNTS)." >&2
      echo "  Starting now would make a fresh or partial portal and leave your data behind." >&2
      echo "  Move the data first: docs/cloud/external-database.md, \"Moving an existing install\"." >&2
      echo "  Or, for a new empty install that is meant to start fresh, set GG_EXTERNAL_DB_EMPTY_OK=1." >&2
      exit 1
    fi
    # Keycloak keeps its users in its own database. An empty one starts, imports
    # the realm template, and every account is gone, so check it the same way.
    GG_KC_HOST="${POSTGRES_HOST:-$(gg_env_file_value infra/.env.prod POSTGRES_HOST)}"
    GG_KC_PORT="${POSTGRES_PORT:-$(gg_env_file_value infra/.env.prod POSTGRES_PORT)}"
    GG_KC_PARAMS="${POSTGRES_URL_PARAMS:-$(gg_env_file_value infra/.env.prod POSTGRES_URL_PARAMS)}"
    GG_KC_REALMS="$(KC_DB_URL="postgresql://keycloak@${GG_KC_HOST}:${GG_KC_PORT:-5432}/keycloak${GG_KC_PARAMS}" \
      KC_DB_PASSWORD="$(gg_env_file_value infra/.env.prod KEYCLOAK_DB_PASSWORD)" \
      "${COMPOSE[@]}" run --rm -T --no-deps -e KC_DB_URL -e KC_DB_PASSWORD --entrypoint sh portal-api -c \
      'PGPASSWORD="$KC_DB_PASSWORD" psql "$KC_DB_URL" -Atc "SELECT CASE WHEN to_regclass('"'"'public.realm'"'"') IS NULL THEN 0 ELSE (xpath('"'"'/row/c/text()'"'"', query_to_xml('"'"'select count(*) as c from public.realm'"'"', false, true, '"'"''"'"')))[1]::text::int END"' \
      2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
    if [[ ! "$GG_KC_REALMS" =~ ^[0-9]+$ ]]; then
      echo "FATAL: this install still has data in the bundled database (volume $GG_OLD_PGDATA), and Keycloak's database on the external server could not be read to check it." >&2
      echo "  Fix the connection, or set GG_EXTERNAL_DB_EMPTY_OK=1 if the external database is meant to start empty." >&2
      exit 1
    fi
    if [[ "$GG_KC_REALMS" == "0" ]]; then
      echo "FATAL: Keycloak's database on the external server has no realm, and the old data is still in the bundled database (volume $GG_OLD_PGDATA)." >&2
      echo "  Starting now would make Keycloak import a fresh realm, and every user account would be gone." >&2
      echo "  Move Keycloak's database too: docs/cloud/external-database.md, \"Moving an existing install\"." >&2
      echo "  Or, for a new empty install that is meant to start fresh, set GG_EXTERNAL_DB_EMPTY_OK=1." >&2
      exit 1
    fi
  fi
  # The database server keeps its own backups. If this release's migrations
  # go wrong, a point-in-time restore to just before them needs this time.
  echo "Migrations start after $(date -u '+%Y-%m-%d %H:%M:%S') UTC. A point-in-time restore to just before that time undoes them."
fi
# Multi-organization installs: refuse to start if the restricted logins can get
# around the row policy on feature_current (wide grants, for example after a
# restore that ran the role script first). Skipped when nothing is set up yet.
GG_MULTI_ROLES="$(gg_multi_roles infra/.env.prod)"
if [[ -n "$GG_MULTI_ROLES" && -f infra/postgres/multi-grants-check.sql ]]; then
  # The login names go in as arguments, not into the command text.
  GG_GRANT_RC=0
  GG_GRANT_PROBLEMS="$("${COMPOSE[@]}" run --rm -T --no-deps --entrypoint sh portal-api -c \
      'psql "${MIGRATE_DATABASE_URL:-$DATABASE_URL}" -At -v ON_ERROR_STOP=1 -v "app=$1" -v "sys=$2"' sh \
      "${GG_MULTI_ROLES% *}" "${GG_MULTI_ROLES#* }" \
      < infra/postgres/multi-grants-check.sql 2>/dev/null)" || GG_GRANT_RC=$?
  if [[ "$GG_GRANT_RC" -ne 0 ]]; then
    echo "WARNING: could not check the grants of the app and system logins (the database was not reachable" >&2
    echo "  from here, or the query failed). The check runs in doctor.sh too; run it before real use." >&2
  elif [[ -n "$GG_GRANT_PROBLEMS" ]]; then
    echo "FATAL: the app or system login can get around the row policy on feature_current:" >&2
    echo "$GG_GRANT_PROBLEMS" | sed 's/^/  /' >&2
    echo "  Run infra/postgres/create-db-roles.sh again (it repeats the revokes), then deploy." >&2
    exit 1
  fi
fi
"${COMPOSE[@]}" up -d --remove-orphans
# Drop the layers of the release that was just replaced.
[[ "$GG_BUILD_ON_BOX" == "1" ]] || docker image prune -f >/dev/null 2>&1 || true

echo "=== Removing retired containers ==="
gg_sweep_orphans gratis-gis-prod "${COMPOSE[@]}"

echo "=== Checking Caddy config ==="
# Compose mounts ./${CADDYFILE:-Caddyfile}; compare the file it mounts.
# CADDYFILE normally lives in infra/.env.prod, which this script does
# not source, so read it from there when the shell does not set it.
caddyfile_name="$(gg_env_value infra/.env.prod CADDYFILE)"
GG_CADDY_SYNC_FAILED=0
gg_sync_caddyfile gratis-gis-prod-caddy "infra/${caddyfile_name:-Caddyfile}" "${COMPOSE[@]}" || GG_CADDY_SYNC_FAILED=1

echo "=== Checking Keycloak login theme ==="
gg_sync_keycloak_themes gratis-gis-prod-keycloak infra/keycloak/themes "${COMPOSE[@]}" || true

echo "=== Status ==="
"${COMPOSE[@]}" ps

# Re-apply the script egress fence right after the stack is up.
#
# `docker compose up` rebuilds Docker's own iptables chains and can
# recreate the executor container, so the fence has to be re-asserted
# now rather than waiting up to five minutes for its systemd timer. The
# executor holds a static IP, so this is normally a no-op re-assert, but
# on a first deploy or a network recreate it is the difference between
# the executor being fenced and being open to the metadata service until
# the next timer tick. Non-fatal: the timer is the backstop. `sudo -n`
# clears the environment; the script reads SCRIPT_EGRESS from
# infra/.env.prod itself, so a portal-only install stays portal-only.
if [[ -x infra/script-net-firewall.sh ]]; then
  echo "=== Applying script egress fence ==="
  sudo -n infra/script-net-firewall.sh || \
    echo "WARN: could not apply the script fence now; the timer will retry." >&2
fi

# -----------------------------------------------------------
# Idempotent post-deploy Keycloak reconciliation.
#
# The realm JSON's --import-realm pass is a no-op once the realm
# exists, which means anything added to the realm template AFTER the
# first deploy (e.g. a new OIDC client, a new default-role grant)
# never lands on the live realm. Re-importing would require deleting
# the realm and losing all users + sessions, so we use kcadm.sh
# instead to reconcile a small, fixed set of expectations.
#
# Today this block ensures:
#   1. The qgis-plugin and field-app OIDC clients exist (and arcgis-pro-addin when ENABLE_ARCGIS_PRO_ADDIN=1) with their
#      PKCE + redirect settings + org / org_role protocol mappers,
#      and field-app's redirect list is the native scheme only (it
#      shipped in the first realm import with a portal-wide https
#      redirect and web origin it never needed; the import pass will
#      not tighten an existing client, so this does).
#   2. The realm's default role includes `offline_access`, and every
#      existing realm user holds it, so the native clients'
#      refresh-token flow doesn't 400 on first sign-in, including
#      for users created after this deploy.
#   3. (Retired.) The offline session idle timeout used to be pinned
#      to 30 days here. It is now set in Admin > Security and left
#      alone, so a deploy no longer undoes an admin's choice. New
#      realms still start at 30 days from the realm template.
#   4. Sign-in and admin events are on (stored for
#      KEYCLOAK_EVENTS_RETENTION_DAYS, default 90, and logged to stdout).
#   5. The portal-api-admin service account can authenticate against
#      portal-api as an org admin (org / org_role protocol mappers on
#      the client, org + org_role attributes on the service-account
#      user). infra/cleanup-non-admin.mjs depends on this.
#
# MIRRORED in infra/restore-golden.sh: the nightly restore replaces
# the Keycloak DB with the golden snapshot, so anything reconciled
# only here is undone at 04:00 UTC. Change both.
#
# All steps are idempotent: re-running deploy.sh is a no-op when
# everything is already in the desired state. Any failure here is a
# warning, not a hard exit, so a transient kcadm hiccup doesn't
# undo a successful container deploy.
# -----------------------------------------------------------

KEYCLOAK_CONTAINER="${KEYCLOAK_CONTAINER:-gratis-gis-prod-keycloak}"

echo
echo "=== Reconciling Keycloak realm (native clients + offline_access) ==="

# Wait up to 60s for Keycloak's admin endpoint to be responsive.
# Fresh containers take a few seconds; an already-running container
# returns immediately.
# kcadm reads the password from KC_CLI_PASSWORD. `-e KC_CLI_PASSWORD`
# with no value copies it from this shell, so the master-realm password
# never appears on a command line that `ps` shows.
kc_wait() {
  local i
  export KC_CLI_PASSWORD="$KEYCLOAK_ADMIN_PASSWORD"
  for i in $(seq 1 30); do
    if docker exec -e KC_CLI_PASSWORD "$KEYCLOAK_CONTAINER" \
        /opt/keycloak/bin/kcadm.sh config credentials \
          --server http://localhost:8080 \
          --realm master \
          --user "$KEYCLOAK_ADMIN" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

if ! kc_wait; then
  echo "WARN: Keycloak admin endpoint never came up; skipping reconciliation." >&2
  echo "      Re-run deploy.sh once Keycloak is healthy to apply." >&2
else
  KC() { docker exec "$KEYCLOAK_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@"; }

  # Internal id of a client by clientId, or empty when absent.
  kc_client_id() {
    KC get clients -r gratis-gis -q "clientId=$1" --fields id 2>/dev/null \
      | python3 -c 'import sys,json; arr=json.load(sys.stdin); print(arr[0]["id"] if arr else "")' \
        2>/dev/null || true
  }

  # Create a client from its block in the rendered realm JSON when it
  # is missing. The block already has all the right fields
  # (publicClient, PKCE S256, redirect URIs, org / org_role protocol
  # mappers) so create-from-file matches the template. Never updates
  # an existing client: that is per-client below, on purpose.
  kc_ensure_client() {
    local cid="$1"
    if [[ -n "$(kc_client_id "$cid")" ]]; then
      echo "$cid client already present; skipping create."
      return 0
    fi
    echo "Creating $cid client from realm import JSON..."
    python3 -c "
import json, sys
import os
opt = 'infra/keycloak/optional/$cid.json'
if os.path.exists(opt):
    client = json.load(open(opt))
else:
    realm = json.load(open('infra/keycloak/import/realm-gratis-gis.json'))
    client = next(
        (c for c in realm.get('clients', []) if c.get('clientId') == '$cid'),
        None,
    )
if client is None:
    sys.exit('realm template is missing the $cid client')
json.dump(client, sys.stdout)
" > "/tmp/gg-$cid.json"
    docker cp "/tmp/gg-$cid.json" "$KEYCLOAK_CONTAINER:/tmp/gg-$cid.json"
    if KC create clients -r gratis-gis -f "/tmp/gg-$cid.json"; then
      echo "  $cid client created."
    else
      echo "WARN: $cid client create failed; check kcadm output above." >&2
    fi
    rm -f "/tmp/gg-$cid.json"
  }

  # --- native OIDC clients ---
  kc_ensure_client qgis-plugin
  kc_ensure_client field-app
  # ArcGIS Pro add-in browser sign-in (PKCE, loopback redirect). Opt in with
  # ENABLE_ARCGIS_PRO_ADDIN=1 in .env; off by default. Created only when
  # missing; an existing client is never touched or removed.
  case "${ENABLE_ARCGIS_PRO_ADDIN:-}" in
    1|true|TRUE|yes) kc_ensure_client arcgis-pro-addin ;;
  esac
  # Password check for ArcGIS Pro sign-in (generateToken).
  kc_ensure_client esri-desktop

  # --- field-app: native redirect only ---
  # The first realm import gave field-app a portal-wide https redirect
  # and a web origin. A native public client needs neither, and a
  # redirect any page under the portal can receive is surface a code
  # interception attack would start from. PKCE already blocks the
  # exchange, so this is belt and braces, but the loose list was never
  # a decision and an update is one line. Idempotent: PUT of the same
  # values is a no-op.
  GG_FIELD_CID="$(kc_client_id field-app)"
  if [[ -n "$GG_FIELD_CID" ]]; then
    printf '%s' '{"redirectUris":["gratisgis://auth-callback"],"webOrigins":[],"attributes":{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":"+"}}' \
      > /tmp/gg-field-app-update.json
    docker cp /tmp/gg-field-app-update.json \
      "$KEYCLOAK_CONTAINER:/tmp/gg-field-app-update.json"
    if KC update "clients/$GG_FIELD_CID" -r gratis-gis -f /tmp/gg-field-app-update.json; then
      echo "field-app redirect list reconciled."
    else
      echo "WARN: field-app client update failed; check kcadm output above." >&2
    fi
    rm -f /tmp/gg-field-app-update.json
  fi

  # --- qgis-plugin: loopback redirect needs a port separator ---
  # Realms imported before the fix allow `http://127.0.0.1*`, which
  # also matches a host such as 127.0.0.1.example. portal-api used to
  # tighten this at startup, but its service account has no
  # manage-clients role (and should not get one just for this), so on
  # the demo it logged a 403 on every boot. The master admin does it
  # here instead. Same rule as apps/portal-api/src/admin/qgis-redirects.ts:
  # drop the open loopback patterns, keep any other custom URI, add
  # the custom scheme and http://127.0.0.1:*. Idempotent.
  GG_QGIS_CID="$(kc_client_id qgis-plugin)"
  if [[ -n "$GG_QGIS_CID" ]]; then
    if KC get "clients/$GG_QGIS_CID" -r gratis-gis --fields redirectUris 2>/dev/null \
        | python3 -c '
import json, sys
open_loopback = {"http://127.0.0.1*", "https://127.0.0.1*", "http://localhost*", "https://localhost*"}
cur = json.load(sys.stdin).get("redirectUris") or []
nxt = [u for u in cur if u not in open_loopback]
for u in ("gratisgis-qgis://auth-callback", "http://127.0.0.1:*"):
    if u not in nxt:
        nxt.append(u)
if nxt == cur:
    sys.exit(3)
json.dump({"redirectUris": nxt}, sys.stdout)
' > /tmp/gg-qgis-update.json; then
      docker cp /tmp/gg-qgis-update.json "$KEYCLOAK_CONTAINER:/tmp/gg-qgis-update.json"
      if KC update "clients/$GG_QGIS_CID" -r gratis-gis -f /tmp/gg-qgis-update.json; then
        echo "qgis-plugin redirect list reconciled."
      else
        echo "WARN: qgis-plugin client update failed; check kcadm output above." >&2
      fi
    else
      echo "qgis-plugin redirect list already tight (or could not be read)."
    fi
    rm -f /tmp/gg-qgis-update.json
  fi

  # --- realm: sign-in and admin events ---
  # Login, failed login, MFA and admin events are stored for
  # KEYCLOAK_EVENTS_RETENTION_DAYS (default 90) and logged to the
  # container output for a log shipper. Same values as the realm
  # template (infra/keycloak/events-config.json). Idempotent.
  GG_EVENTS_DAYS="${KEYCLOAK_EVENTS_RETENTION_DAYS:-90}"
  case "$GG_EVENTS_DAYS" in ''|*[!0-9]*|0) GG_EVENTS_DAYS=90 ;; esac
  [[ "$GG_EVENTS_DAYS" -gt 3650 ]] && GG_EVENTS_DAYS=3650
  # Keep any listener an operator added: jboss-logging is added to the
  # current list, never swapped in for it.
  GG_EVENTS_NOW="$(KC get events/config -r gratis-gis 2>/dev/null || true)"
  printf '%s' "$GG_EVENTS_NOW" | python3 -c "
import json, sys
c = json.load(open(sys.argv[1]))
c['eventsExpiration'] = int(sys.argv[2]) * 86400
try:
    now = json.loads(sys.stdin.read() or '{}')
except ValueError:
    now = {}
listeners = list(now.get('eventsListeners') or [])
if 'jboss-logging' not in listeners:
    listeners.append('jboss-logging')
c['eventsListeners'] = listeners
json.dump(c, sys.stdout)
" "infra/keycloak/events-config.json" "$GG_EVENTS_DAYS" > /tmp/gg-events-config.json
  docker cp /tmp/gg-events-config.json "$KEYCLOAK_CONTAINER:/tmp/gg-events-config.json"
  if KC update events/config -r gratis-gis -f /tmp/gg-events-config.json; then
    echo "Keycloak login and admin events are on (kept $GG_EVENTS_DAYS days)."
  else
    echo "WARN: Keycloak events config update failed." >&2
  fi
  rm -f /tmp/gg-events-config.json

  # --- user profile: declare org and org_role ---
  # Keycloak 26 drops user attributes the user-profile schema does not
  # declare, and the realm import does not carry that schema. Without
  # this, an invited user loses org / org_role and every sign-in 401s
  # with "JWT is missing required org claim". The NAS bootstrap does
  # the same on every start. Idempotent.
  GG_PROFILE="$(KC get users/profile -r gratis-gis 2>/dev/null || true)"
  GG_PROFILE_RC=0
  GG_PATCHED="$(printf '%s' "$GG_PROFILE" \
    | python3 infra/keycloak/patch-user-profile-via-docker.py --filter 2>/dev/null)" \
    || GG_PROFILE_RC=$?
  if [[ -z "$GG_PROFILE" ]]; then
    echo "WARN: could not read the user-profile schema." >&2
  elif [[ "$GG_PROFILE_RC" -eq 3 ]]; then
    echo "User-profile schema already declares org and org_role."
  elif [[ "$GG_PROFILE_RC" -eq 0 ]] \
      && printf '%s' "$GG_PATCHED" | docker exec -i "$KEYCLOAK_CONTAINER" \
        /opt/keycloak/bin/kcadm.sh update users/profile -r gratis-gis -f - >/dev/null; then
    echo "User-profile schema now declares org and org_role."
  else
    echo "WARN: could not update the user-profile schema." >&2
  fi
  # --- narrow account for registering web app addresses ---
  # Only when .env.prod carries KEYCLOAK_PROVISIONER_CLIENT_SECRET (and
  # Keycloak runs with admin-fine-grained-authz:v1 in KEYCLOAK_FEATURES).
  # Makes a second service account that can edit the web client and
  # nothing else; portal-api-admin is left as it is. Idempotent. A
  # failure stops the run: without this account no organization can be
  # given its address, and that is better found now than per org.
  if [[ -n "${KEYCLOAK_PROVISIONER_CLIENT_SECRET:-}" ]]; then
    if KC_ADMIN_PASS="$KEYCLOAK_ADMIN_PASSWORD" \
        PROVISIONER_SECRET="$KEYCLOAK_PROVISIONER_CLIENT_SECRET" \
        python3 "infra/keycloak/provisioner-account.py"; then
      :
    else
      echo "FATAL: could not set up the narrow web client account." >&2
      echo "       Check that Keycloak runs with KEYCLOAK_FEATURES=admin-fine-grained-authz:v1." >&2
      exit 1
    fi
  fi
  # The import may already have dropped them from the first admin.
  GG_ADMIN_ROW="$(KC get users -r gratis-gis -q username=admin -q exact=true \
      --fields id,attributes 2>/dev/null \
    | python3 -c 'import sys,json
rows = json.load(sys.stdin)
if rows:
    attrs = rows[0].get("attributes") or {}
    print(rows[0]["id"], "has-org" if attrs.get("org") else "no-org")' 2>/dev/null || true)"
  if [[ "$GG_ADMIN_ROW" == *" no-org" ]]; then
    if KC update "users/${GG_ADMIN_ROW%% *}" -r gratis-gis \
        -s "attributes.org=[\"${DEFAULT_ORG_SLUG:-gratis-gis}\"]" \
        -s 'attributes.org_role=["admin"]' >/dev/null 2>&1; then
      echo "Restored org and org_role on the admin user."
    else
      echo "WARN: could not restore org and org_role on the admin user." >&2
    fi
  fi

  # --- offline_access on the realm's default role ---
  # The realm template names `viewer` as the default role, and viewer
  # does not carry offline_access, so a user created after the import
  # (an admin invite, or anyone on a fresh install) could not sign in
  # to the field app or QGIS: "Offline tokens not allowed for the user
  # or client". Adding offline_access to the default role covers every
  # user who holds it, including future ones. Idempotent.
  # kcadm's --fields drops nested objects unless their fields are
  # named, so plain `--fields defaultRole` returned {} and this step
  # warned on every deploy. add-roles also fails when the role is
  # already a composite, so check before adding.
  GG_DEFAULT_ROLE="$(KC get realms/gratis-gis --fields 'defaultRole(name)' 2>/dev/null \
    | python3 -c 'import sys,json; print((json.load(sys.stdin).get("defaultRole") or {}).get("name",""))' \
      2>/dev/null || true)"
  if [[ -z "$GG_DEFAULT_ROLE" ]]; then
    echo "WARN: could not read the realm's default role." >&2
  elif KC get-roles -r gratis-gis --rname "$GG_DEFAULT_ROLE" --fields name 2>/dev/null \
      | python3 -c 'import sys,json; sys.exit(0 if any(r.get("name")=="offline_access" for r in json.load(sys.stdin)) else 1)' \
        2>/dev/null; then
    echo "Default role $GG_DEFAULT_ROLE includes offline_access."
  elif KC add-roles -r gratis-gis --rname "$GG_DEFAULT_ROLE" --rolename offline_access >/dev/null 2>&1; then
    echo "Added offline_access to the default role $GG_DEFAULT_ROLE."
  else
    echo "WARN: could not add offline_access to the default role $GG_DEFAULT_ROLE." >&2
  fi

  # --- offline_access for every realm user ---
  # The native clients ask for the offline_access scope so their
  # refresh-token survives restarts and weeks offline. Keycloak gates
  # that on the user holding the offline_access realm role; without
  # it the PKCE code exchange returns "Offline tokens not allowed for
  # the user or client". Users who hold the default role already have
  # it through the step above, so only users with neither the default
  # role nor a direct grant get one. Granting to everyone started one
  # kcadm JVM per user on every deploy, under the shared stack lock.
  # add-roles fails when the role is already present, so its exit
  # status is not used to tell the two cases apart.
  kc_usernames() {
    local path="$1" offset=0 page
    while :; do
      page="$(KC get "$path" -r gratis-gis --offset "$offset" --limit 100 2>/dev/null \
        | python3 -c "import sys,json; [print(u['username']) for u in json.load(sys.stdin)]" \
          2>/dev/null || true)"
      [[ -n "$page" ]] || break
      printf '%s\n' "$page"
      offset=$((offset + 100))
    done
  }
  echo "Granting offline_access to realm users who lack it..."
  GG_KC_COVERED="$( { kc_usernames roles/offline_access/users
    [[ -n "$GG_DEFAULT_ROLE" ]] && kc_usernames "roles/$GG_DEFAULT_ROLE/users"; } | sort -u)"
  GG_KC_ALL="$(kc_usernames users | sort -u)"
  GG_KC_MISSING="$(comm -23 <(printf '%s\n' "$GG_KC_ALL") <(printf '%s\n' "$GG_KC_COVERED"))"
  while read -r username; do
    if [[ -z "$username" ]]; then continue; fi
    KC add-roles -r gratis-gis --uusername "$username" \
        --rolename offline_access >/dev/null 2>&1 \
      && echo "  + $username" \
      || echo "WARN: could not grant offline_access to $username" >&2
  done <<< "$GG_KC_MISSING"
  echo "Offline-access reconciliation done."

  # --- portal-api-admin: portal-admin identity for snapshot tooling ---
  # infra/cleanup-non-admin.mjs (the pre-snapshot purge that
  # snapshot-golden.sh runs) authenticates with a client_credentials
  # token from the portal-api-admin service account, because every
  # interactive client ships with directAccessGrantsEnabled=false and
  # a password grant is therefore impossible on a fresh install.
  # portal-api only accepts tokens that carry the org and org_role
  # claims (auth-sync rejects anything else with a 401), and the realm
  # template maps those claims only on the interactive clients. So:
  # ensure org / org_role protocol mappers exist on portal-api-admin,
  # and give the service-account user the org, org_role=admin
  # attributes plus a first / last name (portal-api requires a
  # non-empty name claim to create the local user row).
  #
  # This is not a privilege widening: KEYCLOAK_ADMIN_CLIENT_SECRET
  # already grants manage-users on the realm, which includes
  # password-resetting any user, a superset of portal admin.
  echo "Ensuring portal-api-admin can act as a portal admin (snapshot tooling)..."
  KCI() { docker exec -i "$KEYCLOAK_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@"; }
  GG_ADMIN_CID="$(KC get clients -r gratis-gis -q clientId=portal-api-admin --fields id 2>/dev/null \
    | python3 -c 'import sys,json; arr=json.load(sys.stdin); print(arr[0]["id"] if arr else "")' 2>/dev/null || true)"
  if [[ -z "$GG_ADMIN_CID" ]]; then
    echo "WARN: portal-api-admin client not found in realm; skipping mapper reconcile." >&2
  else
    GG_EXISTING_MAPPERS="$(KC get "clients/$GG_ADMIN_CID/protocol-mappers/models" \
      -r gratis-gis --fields name 2>/dev/null || true)"
    for GG_CLAIM in org org_role; do
      if printf '%s' "$GG_EXISTING_MAPPERS" | grep -q "\"name\" *: *\"$GG_CLAIM\""; then
        echo "  mapper $GG_CLAIM already present."
      else
        if printf '{
  "name": "%s",
  "protocol": "openid-connect",
  "protocolMapper": "oidc-usermodel-attribute-mapper",
  "consentRequired": false,
  "config": {
    "userinfo.token.claim": "true",
    "user.attribute": "%s",
    "id.token.claim": "true",
    "access.token.claim": "true",
    "claim.name": "%s",
    "jsonType.label": "String"
  }
}' "$GG_CLAIM" "$GG_CLAIM" "$GG_CLAIM" \
            | KCI create "clients/$GG_ADMIN_CID/protocol-mappers/models" \
                -r gratis-gis -f - >/dev/null 2>&1; then
          echo "  + mapper $GG_CLAIM created."
        else
          echo "WARN: could not create $GG_CLAIM mapper on portal-api-admin." >&2
        fi
      fi
    done
    GG_SA_UID="$(KC get "clients/$GG_ADMIN_CID/service-account-user" -r gratis-gis 2>/dev/null \
      | python3 -c 'import sys,json; print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)"
    if [[ -z "$GG_SA_UID" ]]; then
      echo "WARN: could not resolve portal-api-admin service-account user; skipping attribute reconcile." >&2
    else
      # One update call on purpose: Keycloak replaces the whole
      # attributes map when the field is present, so setting org and
      # org_role in separate calls would wipe whichever went first.
      if KC update "users/$GG_SA_UID" -r gratis-gis \
          -s 'firstName=Portal' -s 'lastName=Service Account' \
          -s "attributes.org=[\"${DEFAULT_ORG_SLUG:-gratis-gis}\"]" \
          -s 'attributes.org_role=["admin"]' >/dev/null 2>&1; then
        echo "  service-account user attributes reconciled."
      else
        echo "WARN: could not update portal-api-admin service-account attributes." >&2
      fi
      # Sign-in settings call the identity-provider and required-action
      # APIs. manage-users does not cover those, and manage-realm is
      # not a composite of the identity-provider roles. This service
      # account cannot grant the roles to itself, so the master admin
      # does it. add-roles fails when the role is already present;
      # that failure is the already-done case.
      echo "Ensuring portal-api-admin can read sign-in settings..."
      for GG_ROLE in manage-realm view-identity-providers manage-identity-providers; do
        if KC add-roles -r gratis-gis \
            --uusername service-account-portal-api-admin \
            --cclientid realm-management \
            --rolename "$GG_ROLE" >/dev/null 2>&1; then
          echo "  + $GG_ROLE"
        else
          echo "  = $GG_ROLE (already granted or unavailable)"
        fi
      done
      # Keycloak 26.8.2 rejects Admin REST API tokens that lack the
      # kc-admin-api client scope, and it is not a default scope of our
      # own clients. Keycloak creates the scope in every realm itself;
      # assigning one that is already assigned changes nothing.
      GG_SCOPE_ID="$(KC get client-scopes -r gratis-gis --fields id,name 2>/dev/null \
        | python3 -c 'import sys,json; print(next((s["id"] for s in json.load(sys.stdin) if s.get("name")=="kc-admin-api"),""))' 2>/dev/null || true)"
      if [[ -n "$GG_SCOPE_ID" ]]; then
        # The API and worker are already running at this point and read
        # the admin token at start, so a scope added just now needs a
        # restart of both, or their startup tasks keep failing with 401.
        GG_SCOPE_WAS_SET=0
        if KC get "clients/$GG_ADMIN_CID/default-client-scopes" -r gratis-gis 2>/dev/null | grep -q '"kc-admin-api"'; then
          GG_SCOPE_WAS_SET=1
        fi
        KC update "clients/$GG_ADMIN_CID/default-client-scopes/$GG_SCOPE_ID" -r gratis-gis -n >/dev/null 2>&1 || true
        if KC get "clients/$GG_ADMIN_CID/default-client-scopes" -r gratis-gis 2>/dev/null | grep -q '"kc-admin-api"'; then
          echo "  + kc-admin-api scope"
          if [[ "$GG_SCOPE_WAS_SET" == "0" ]]; then
            echo "  Restarting portal-api and portal-worker so they pick up the new scope..."
            "${COMPOSE[@]}" restart portal-api portal-worker >/dev/null 2>&1 \
              || echo "WARN: could not restart portal-api and portal-worker; restart them by hand." >&2
          fi
        else
          echo "ERROR: portal-api-admin does not have the kc-admin-api scope." >&2
          echo "       The Users page will fail with HTTP 401 until it is added." >&2
        fi
      fi
    fi
  fi

  # --- sign-in claims and Keycloak's account page ---
  # Group roles and "Require your identity provider" need the idp_alias and
  # idp_groups claims on the sign-in clients, and the second needs the account
  # page switched off. portal-api-admin has no manage-clients role on purpose,
  # so neither can be done from Admin > Sign-in; the master admin does both here.
  # Safe to repeat. See infra/keycloak/reconcile-sign-in.py.
  echo "Reconciling sign-in claims and the account page..."
  if python3 infra/keycloak/reconcile-sign-in.py \
      --kcadm "docker exec -i $KEYCLOAK_CONTAINER /opt/keycloak/bin/kcadm.sh"; then
    echo "  sign-in claims, account page and languages are in order."
  else
    # A warning, not a stop: the portal itself works, and stopping would block
    # an upgrade for a feature most installs do not use. Admin > Sign-in
    # refuses with a message naming this command until it has run, and
    # doctor.sh reports it.
    echo "WARN: a sign-in step did not finish (see above): the sign-in claims, the account page or the languages." >&2
    echo "      Until the claims and the account page are done, Admin > Sign-in group roles and" >&2
    echo "      'Require your identity provider' will not work. To run the steps again:" >&2
    echo "      python3 infra/keycloak/reconcile-sign-in.py --kcadm \"docker exec -i $KEYCLOAK_CONTAINER /opt/keycloak/bin/kcadm.sh\"" >&2
  fi
fi

echo
echo "=== Tail of recent logs (last 30 lines per service) ==="
"${COMPOSE[@]}" logs --tail=30

# The rest of the deploy ran, but a Caddyfile that Caddy could not take
# up must not read as a success: the proxy is still on its old config.
if [[ "$GG_CADDY_SYNC_FAILED" == "1" ]]; then
  echo "ERROR: Caddy is NOT serving the new Caddyfile (see the warning under 'Checking Caddy config')." >&2
  echo "       The rest of the deploy finished. Fix the Caddyfile or the mount, then run this deploy again." >&2
  exit 1
fi
