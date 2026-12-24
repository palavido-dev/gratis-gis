# SPDX-License-Identifier: AGPL-3.0-or-later
# Is the database outside this stack? Source it; it defines functions
# and changes nothing by itself.
#
# The stack uses an external database (docs/cloud/external-database.md)
# when infra/.env.prod sets POSTGRES_HOST to something other than the
# bundled container's name. Anything else, including no setting at all,
# is the bundled database, exactly as before.

# gg_env_file_value FILE KEY: the last KEY=value line of an env file,
# unquoted. Parsed, not sourced (see lib-env.sh for why).
gg_env_file_value() {
  local v
  # Compose's env-file parser accepts leading spaces and `export`.
  v="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$2=//p" "$1" 2>/dev/null | tail -1)"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

# gg_db_external_in FILE: success when FILE names an external database.
gg_db_external_in() {
  local host
  # A POSTGRES_HOST set in the shell wins over --env-file in Compose, so
  # it decides here too.
  host="${POSTGRES_HOST:-$(gg_env_file_value "$1" POSTGRES_HOST)}"
  [[ -n "$host" && "$host" != "postgres" ]]
}

# gg_db_param_in FILE NAME: one parameter of POSTGRES_URL_PARAMS, or empty.
gg_db_param_in() {
  local params
  params="$(gg_env_file_value "$1" POSTGRES_URL_PARAMS)"
  [[ "$params" =~ (^|[?\&])$2=([^\&]*) ]] && printf '%s' "${BASH_REMATCH[2]}"
  return 0
}

# gg_db_sslmode_in FILE: the sslmode set in POSTGRES_URL_PARAMS, or empty.
gg_db_sslmode_in() { gg_db_param_in "$1" sslmode; }

# gg_db_tls_problems FILE: for an external database, one line per problem
# with the server certificate setup, each starting FAIL or WARN. Prints
# nothing when the setup checks the server (sslmode=verify-full with a
# certificate that exists). deploy.sh stops on FAIL; doctor.sh reports both.
gg_db_tls_problems() {
  local f="$1" mode ca root migrate
  mode="$(gg_db_sslmode_in "$f")"
  ca="$(gg_env_file_value "$f" POSTGRES_CA_FILE)"
  root="$(gg_db_param_in "$f" sslrootcert)"
  migrate="$(gg_env_file_value "$f" POSTGRES_MIGRATE_URL_PARAMS)"
  if [[ -n "$ca" ]]; then
    if [[ ! -f "$ca" ]]; then
      echo "FAIL POSTGRES_CA_FILE ($ca) is not a file on this host. Docker would put an empty folder in its place and every database connection would fail."
    elif [[ ! -s "$ca" ]]; then
      echo "FAIL POSTGRES_CA_FILE ($ca) is empty."
    fi
  elif [[ "$root" == "/etc/gratisgis/db-ca.crt" ]]; then
    echo "FAIL POSTGRES_URL_PARAMS names /etc/gratisgis/db-ca.crt but POSTGRES_CA_FILE is not set, so the certificate is missing in every container."
  fi
  if [[ "$mode" != "verify-full" ]]; then
    if [[ -n "$ca" ]]; then
      echo "WARN POSTGRES_CA_FILE is set but sslmode is '${mode:-not set}' in POSTGRES_URL_PARAMS: the certificate is not checked. Use sslmode=verify-full."
    else
      echo "WARN sslmode is '${mode:-not set}': the connection is not verified against the server's identity (private network only). See docs/cloud/external-database.md."
    fi
  fi
  if [[ "$mode" == "verify-full" || -n "$ca" ]]; then
    local want='POSTGRES_MIGRATE_URL_PARAMS=?sslmode=require&sslaccept=strict&sslcert=/etc/gratisgis/db-ca.crt'
    if [[ -z "$migrate" ]]; then
      echo "FAIL POSTGRES_MIGRATE_URL_PARAMS is not set. The migration tool ignores sslrootcert and would accept any certificate. Add this line to infra/.env.prod: $want"
    elif [[ "$migrate" != *sslaccept=strict* || "$migrate" != *sslcert=* ]]; then
      echo "FAIL POSTGRES_MIGRATE_URL_PARAMS ($migrate) lacks sslaccept=strict or sslcert=, so migrations would not verify the server. Use: $want"
    fi
  fi
}

# gg_db_refuse_external FILE WHAT ALTERNATIVE: stop the calling script
# when FILE names an external database. For tools that drop and recreate
# the database, copy its volume or use the bundled backup tool: they need
# a server administrator (a managed server's owner login cannot create or
# drop databases) or a container that is not there.
gg_db_refuse_external() {
  if gg_db_external_in "$1"; then
    echo "FATAL: $2 only works with the database that comes with this stack. POSTGRES_HOST in $1 points at a database outside it." >&2
    echo "  $3" >&2
    exit 1
  fi
}

# gg_url_user URL: the login name in a postgresql:// URL (empty if none).
gg_url_user() {
  printf '%s' "$1" | sed -n -E 's#^[a-z]+://([^:@/]+)[:@].*#\1#p'
}

# gg_multi_roles FILE: "app system" login names for a multi-organization
# install (GRATIS_TENANCY=multi in the env file), nothing otherwise.
gg_multi_roles() {
  local app sys
  [ "$(gg_env_file_value "$1" GRATIS_TENANCY)" = "multi" ] || return 0
  app="$(gg_url_user "$(gg_env_file_value "$1" APP_DATABASE_URL)")"
  sys="$(gg_url_user "$(gg_env_file_value "$1" SYSTEM_DATABASE_URL)")"
  [ -n "$app" ] && [ -n "$sys" ] || return 0
  printf '%s %s' "$app" "$sys"
}
