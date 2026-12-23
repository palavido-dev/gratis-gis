#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Docker helpers shared by infra/pitr-*.sh. Sourced, not run.
# Pure helpers live in lib-pitr.sh.

PITR_ROOT="${PITR_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
PITR_PROJECT="gratis-gis-prod"
PITR_CONTAINER="${PITR_CONTAINER:-gratis-gis-prod-postgres}"
PITR_ENV_FILE="${PITR_ENV_FILE:-$PITR_ROOT/infra/.env.pitr}"
PITR_PROD_ENV="${PITR_PROD_ENV:-$PITR_ROOT/infra/.env.prod}"

# shellcheck source=infra/pitr/lib-pitr.sh
. "$PITR_ROOT/infra/pitr/lib-pitr.sh"

pitr_compose() {
  docker compose \
    -f "$PITR_ROOT/infra/docker-compose.prod.yml" \
    -f "$PITR_ROOT/infra/docker-compose.pitr.yml" \
    --env-file "$PITR_PROD_ENV" "$@"
}

# Run pgBackRest in the running postgres container as the postgres
# user. pgBackRest 2.59 and later refuse to run as root.
pitr_pgbackrest() {
  docker exec -u postgres "$PITR_CONTAINER" pgbackrest --stanza="$PITR_STANZA" "$@"
}

# psql as the image's superuser over the local socket.
pitr_psql() {
  docker exec -u postgres "$PITR_CONTAINER" sh -c 'psql -X -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d postgres "$@"' psql "$@"
}

# Make archive_timeout count from now. The checkpointer starts while
# postgres is still in recovery (every start, and every restore) and
# then sleeps for checkpoint_timeout, 5 minutes, before it looks at
# archive_timeout. Until then a part-filled WAL file stays on this
# server only, and losing the disk loses it. A reload wakes it. Call
# this once the database is open for writes.
pitr_wake_archive_timer() {
  sleep 5
  if ! pitr_psql -c 'SELECT pg_reload_conf()' >/dev/null; then
    echo "pitr: could not reload postgres. For about 5 minutes new writes may not reach the backup repository." >&2
  fi
}

pitr_require_project() {
  if [[ "${1:-}" != "$PITR_PROJECT" ]]; then
    echo "pitr: pass --confirm-project $PITR_PROJECT. This only works on the VPS stack." >&2
    exit 1
  fi
}

# Asks over TCP on purpose. On an empty data volume the image first
# runs a temporary server for its init scripts, which listens on the
# local socket only and is then shut down. A socket check passes
# against it, and the first backup dies with it.
pitr_wait_ready() {
  local i
  for i in $(seq 1 90); do
    if docker exec -u postgres "$PITR_CONTAINER" pg_isready -q -h 127.0.0.1 >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "pitr: postgres did not become ready in 3 minutes. See: docker logs $PITR_CONTAINER" >&2
  return 1
}
