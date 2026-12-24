#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Builds the list of entries to restore when a database dump (from the bundled
# database) goes into a managed server as the table owner:
#
#   infra/restore-list.sh portal.dump portal.toc \
#     && pg_restore -L portal.toc --no-owner --role=gratisgis --exit-on-error -d gratisgis portal.dump
#
# The list is written to the second argument only when everything below
# passes, and any old file of that name is removed first. A stop leaves no
# list, so a restore that follows cannot run with a stale or empty one (an
# empty list restores nothing and still exits 0). Join the two commands with
# && as shown.
#
# What it leaves out, and why. infra/init-external-db.sh has already created
# these on the server, as the administrator, and the owner login may not
# write to them:
#   - the extensions and their comments (btree_gin, pg_partman, pg_trgm,
#     pgcrypto, plpgsql, postgis, postgis_topology, uuid-ossp,
#     pg_stat_statements);
#   - the schemas partman, tiles and topology, their comments, and the
#     grants on partman and topology (infra/postgres/create-db-roles.sh makes
#     the same grants on the server);
#   - grants on objects that belong to an extension (functions, tables and
#     sequences with no definition of their own in the dump), which the
#     owner login cannot grant: pg_stat_statements_reset, PostGIS;
#   - the rows of public.spatial_ref_sys and topology.topology,
#     topology.layer, and the topology id sequence. Those tables belong to
#     PostGIS; the server's own copy of them stays.
# Everything else is kept, including part_config and other schemas.
#
# It stops, and says why:
#   exit 2  the dump cannot be read, or the list would hold no tables;
#   exit 3  the dump holds an extension that is not on the list above (the
#           server must allow and install it first: azure.extensions and the
#           setup script);
#   exit 4  topology.topology has rows: real topology data, which this list
#           would leave behind;
#   exit 5  spatial_ref_sys holds projections that were added to the
#           database (PostGIS makes a dump hold only those rows). The rows
#           are written to LIST.added-srs.sql. Have the server administrator
#           run that file with psql, then run this again with
#           GG_RESTORE_LIST_SRS_DONE=1. A layer in such an SRID restores
#           without error and fails later, at reprojection or on the map.
#
# Usage: restore-list.sh DUMP LIST
set -euo pipefail

dump="${1:-}"; list="${2:-}"
# Whatever happens next, no old list may stay for a restore to pick up.
[[ -z "$list" ]] || rm -f "$list" "$list.added-srs.sql"
[[ -n "$dump" && -n "$list" && -f "$dump" ]] || { echo "usage: restore-list.sh DUMP LIST (the dump must exist)" >&2; exit 2; }
command -v pg_restore >/dev/null || { echo "pg_restore is not installed" >&2; exit 2; }

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

known_extensions="btree_gin pg_partman pg_stat_statements pg_trgm pgcrypto plpgsql postgis postgis_topology uuid-ossp"
toc="$(pg_restore -l "$dump")" || { echo "restore-list: pg_restore cannot read $dump" >&2; exit 2; }

# Entry lines look like: 8; 3079 243679 EXTENSION - btree_gin <owner>
# and: 7027; 0 0 COMMENT - EXTENSION "uuid-ossp" <owner>.
unknown="$(
  awk -v known=" $known_extensions " '
    $1 ~ /^[0-9]+;$/ {
      name = ""
      if ($4 == "EXTENSION" && $5 == "-") name = $6
      else if ($4 == "COMMENT" && $5 == "-" && $6 == "EXTENSION") name = $7
      if (name == "") next
      gsub(/"/, "", name)
      if (index(known, " " name " ") == 0) print name
    }' <<<"$toc" | sort -u
)"
if [[ -n "$unknown" ]]; then
  echo "restore-list: the dump holds an extension this script does not know: $(echo $unknown)" >&2
  echo "  Allow and install it on the server first (azure.extensions, then infra/init-external-db.sh)," >&2
  echo "  then add it to the list in this script. No list was written." >&2
  exit 3
fi

# Rows of one table of the dump, tab separated. A failure stops the script.
table_rows() {  # $1 = schema, $2 = table
  local text
  text="$(pg_restore -a -n "$1" -t "$2" "$dump" -f -)" || { echo "restore-list: pg_restore failed reading $1.$2" >&2; exit 2; }
  awk '
    /^COPY / { in_copy = 1; next }
    /^\\\.$/ { in_copy = 0 }
    in_copy { print }' <<<"$text"
}

topology_text="$(table_rows topology topology)"
topology_rows="$(grep -c . <<<"$topology_text" || true)"
if [[ "$topology_rows" != "0" ]]; then
  echo "restore-list: topology.topology has $topology_rows row(s). That is real topology data, and this list leaves the topology tables out." >&2
  echo "  Restore those tables as the server administrator instead. No list was written." >&2
  exit 4
fi

srs_rows="$(table_rows public spatial_ref_sys)"
if [[ -n "$srs_rows" ]]; then
  srids="$(awk -F'\t' '{ printf "%s ", $1 }' <<<"$srs_rows")"
  if [[ "${GG_RESTORE_LIST_SRS_DONE:-0}" != "1" ]]; then
    pg_restore -a -n public -t spatial_ref_sys "$dump" -f "$list.added-srs.sql" || exit 2
    echo "restore-list: spatial_ref_sys holds projections added to this database (SRIDs: ${srids% })." >&2
    echo "  This list leaves spatial_ref_sys out, so they would be lost, and layers in those SRIDs would fail later." >&2
    echo "  The rows are in $list.added-srs.sql. Have the server administrator run it with psql," >&2
    echo "  then run this again with GG_RESTORE_LIST_SRS_DONE=1. No list was written." >&2
    exit 5
  fi
  echo "restore-list: continuing, GG_RESTORE_LIST_SRS_DONE=1: the added projections (SRIDs: ${srids% }) must already be on the server." >&2
fi

# Grants on objects that belong to an extension (pg_stat_statements_reset, the
# PostGIS functions and tables) have no definition entry in the dump, because
# the extension makes them. The owner login does not own them, so restoring
# those grants fails or does nothing ("permission denied for function
# pg_stat_statements_reset"). The role setup grants them again on the server.
# Our own objects keep their grants and revokes.
toc_file="$(mktemp)"
trap 'rm -f "$tmp" "$toc_file"' EXIT
printf '%s\n' "$toc" >"$toc_file"

awk '
  function class(kind) {
    if (kind == "FUNCTION" || kind == "PROCEDURE" || kind == "AGGREGATE") return "F"
    if (kind == "TABLE" || kind == "VIEW" || kind == "MATERIALIZED VIEW" || kind == "FOREIGN TABLE") return "T"
    if (kind == "SEQUENCE") return "S"
    return ""
  }
  # Pass 1: remember every object the dump defines.
  NR == FNR {
    if (match($0, /^[0-9]+; [0-9]+ [0-9]+ (FUNCTION|PROCEDURE|AGGREGATE|TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE|SEQUENCE) [^ ]+ /)) {
      rest = substr($0, 1, RLENGTH)
      tail = substr($0, RLENGTH + 1)
      sub(/^[0-9]+; [0-9]+ [0-9]+ /, "", rest)       # "KIND SCHEMA "
      sub(/ $/, "", rest)
      schema = rest; sub(/^.* /, "", schema)
      kind = rest; sub(/ [^ ]+$/, "", kind)
      sub(/ [^ ]*$/, "", tail)                       # drop the owner
      # A grant lists argument names ("name(p_scope text)") where the
      # definition lists only types ("name(text)"), so they are matched by
      # name. Two overloads of one function would share the grants of either;
      # there is none among our own functions today.
      sub(/\(.*$/, "", tail)
      defined[class(kind) "|" schema "|" tail] = 1
    }
    next
  }
  # Pass 2: print the kept entries.
  $1 !~ /^[0-9]+;$/ { print; next }          # header comments
  {
    type = $4
    if (type == "EXTENSION" && $5 == "-") next
    if (type == "COMMENT" && $5 == "-" && $6 == "EXTENSION") next
    if (type == "SCHEMA" && $5 == "-" && ($6 == "partman" || $6 == "tiles" || $6 == "topology")) next
    if (type == "COMMENT" && $5 == "-" && $6 == "SCHEMA" && ($7 == "partman" || $7 == "tiles" || $7 == "topology")) next
    if (type == "ACL" && $5 == "-" && $6 == "SCHEMA" && ($7 == "partman" || $7 == "topology")) next
    if (type == "TABLE" && $5 == "DATA" && $6 == "public" && $7 == "spatial_ref_sys") next
    if (type == "TABLE" && $5 == "DATA" && $6 == "topology" && ($7 == "topology" || $7 == "layer")) next
    if (type == "SEQUENCE" && $5 == "SET" && $6 == "topology" && $7 == "topology_id_seq") next
    if (type == "ACL" && class($6) != "") {
      name = $0; sub(/^[0-9]+; [0-9]+ [0-9]+ ACL [^ ]+ [A-Z]+ /, "", name); sub(/ [^ ]*$/, "", name); sub(/\(.*$/, "", name)
      if (!((class($6) "|" $5 "|" name) in defined)) next
    }
    print
  }' "$toc_file" "$toc_file" >"$tmp"

# An empty list restores nothing and still exits 0, so refuse one.
tables="$(grep -c -E '^[0-9]+; [0-9]+ [0-9]+ TABLE ' "$tmp" || true)"
if [[ "$tables" == "0" ]]; then
  echo "restore-list: the dump holds no tables, so there is nothing to restore. No list was written." >&2
  exit 2
fi
total="$(grep -c -E '^[0-9]+; ' <<<"$toc" || true)"
kept="$(grep -c -E '^[0-9]+; ' "$tmp" || true)"
chmod 644 "$tmp"
mv "$tmp" "$list"
trap - EXIT
echo "restore-list: kept $kept of $total entries ($tables table entries); list written to $list" >&2
