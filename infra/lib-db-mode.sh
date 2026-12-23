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
  v="$(sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1)"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

# gg_db_external_in FILE: success when FILE names an external database.
gg_db_external_in() {
  local host
  host="$(gg_env_file_value "$1" POSTGRES_HOST)"
  [[ -n "$host" && "$host" != "postgres" ]]
}

# gg_db_sslmode_in FILE: the sslmode set in POSTGRES_URL_PARAMS, or empty.
gg_db_sslmode_in() {
  local params
  params="$(gg_env_file_value "$1" POSTGRES_URL_PARAMS)"
  [[ "$params" =~ (^|[?\&])sslmode=([a-z-]+) ]] && printf '%s' "${BASH_REMATCH[2]}"
  return 0
}
