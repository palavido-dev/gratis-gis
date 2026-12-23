# SPDX-License-Identifier: AGPL-3.0-or-later
# Shared by infra/init-external-db.sh and infra/postgres/create-db-roles.sh.
# Source it; it defines functions and changes nothing by itself.
#
# Connection settings go to psql through libpq environment variables
# (PGHOST, PGUSER, PGPASSWORD, ...), never on its command line, where
# `ps` and /proc/<pid>/cmdline show them to every user on the machine.

# psql 15 or newer: the scripts read passwords with \getenv.
gg_require_psql15() {
  local major
  major="$(psql --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
  if [[ ! "$major" =~ ^[0-9]+$ ]] || (( major < 15 )); then
    echo "FATAL: psql 15 or newer is required (found: $(psql --version 2>&1 | head -1))" >&2
    return 1
  fi
}

# Percent-decode a URL part.
gg_urldecode() {
  # Backslashes first: %b would read them as escapes.
  local s="${1//\\/\\\\}"
  printf '%b' "${s//%/\\x}"
}

# gg_pg_env_from_url NAME: NAME is the name of a variable that holds a
# postgresql:// URL. Exports PGUSER, PGPASSWORD, PGHOST, PGPORT,
# PGDATABASE and the PGSSL* settings from it. A ?schema= parameter (from
# Prisma) is ignored; any other unknown parameter is an error.
gg_pg_env_from_url() {
  local url="${!1}" re pair key val host query
  local -a pairs
  re='^postgres(ql)?://(([^:@/]*)(:([^@]*))?@)?([^:/?]+|\[[^]]+\])(:([0-9]+))?(/([^?]*))?(\?(.*))?$'
  if [[ ! "$url" =~ $re ]]; then
    echo "FATAL: $1 is not a postgresql:// URL" >&2
    return 1
  fi
  [[ -n "${BASH_REMATCH[3]}" ]] && export PGUSER="$(gg_urldecode "${BASH_REMATCH[3]}")"
  [[ -n "${BASH_REMATCH[5]}" ]] && export PGPASSWORD="$(gg_urldecode "${BASH_REMATCH[5]}")"
  host="${BASH_REMATCH[6]}"; host="${host#[}"; host="${host%]}"
  export PGHOST="$(gg_urldecode "$host")"
  [[ -n "${BASH_REMATCH[8]}" ]] && export PGPORT="${BASH_REMATCH[8]}"
  [[ -n "${BASH_REMATCH[10]}" ]] && export PGDATABASE="$(gg_urldecode "${BASH_REMATCH[10]}")"
  query="${BASH_REMATCH[12]}"
  IFS='&' read -ra pairs <<< "$query"
  for pair in "${pairs[@]}"; do
    key="${pair%%=*}"; val="$(gg_urldecode "${pair#*=}")"
    case "$key" in
      sslmode) export PGSSLMODE="$val" ;;
      sslrootcert) export PGSSLROOTCERT="$val" ;;
      sslcert) export PGSSLCERT="$val" ;;
      sslkey) export PGSSLKEY="$val" ;;
      connect_timeout) export PGCONNECT_TIMEOUT="$val" ;;
      schema|"") ;;
      *) echo "FATAL: $1 has a parameter these scripts do not pass on: $key (use the PG* variables)" >&2; return 1 ;;
    esac
  done
}
