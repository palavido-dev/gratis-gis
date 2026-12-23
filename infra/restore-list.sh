#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Builds the list of entries to restore when a portal database dump (from the
# bundled database) goes into a managed server as the table owner:
#
#   infra/restore-list.sh portal.dump > portal.toc
#   pg_restore -L portal.toc --no-owner --role=gratisgis --exit-on-error -d gratisgis portal.dump
#
# What it leaves out, and why. infra/init-external-db.sh has already created
# these on the server, as the administrator, and the owner login may not
# write to them:
#   - the extensions and their comments (btree_gin, pg_partman, pg_trgm,
#     pgcrypto, plpgsql, postgis, postgis_topology, uuid-ossp,
#     pg_stat_statements);
#   - the schemas partman, tiles and topology and their comments;
#   - the rows of public.spatial_ref_sys and topology.topology,
#     topology.layer, and the topology id sequence. Those tables belong to
#     PostGIS; the server's own copy of them stays.
# Everything else is kept, including part_config and other schemas.
#
# It stops, and says why, when:
#   - the dump holds an extension that is not on the list above (the server
#     must allow and install it first: azure.extensions and the setup
#     script), exit 3;
#   - topology.topology has rows. That is real topology data, which this
#     list would leave behind, exit 4.
# It warns, without stopping, when spatial_ref_sys holds projections that
# were added to the database (PostGIS makes a dump hold only those rows).
#
# Usage: restore-list.sh DUMP
# Notes go to stderr, the list to stdout.
set -euo pipefail

dump="${1:-}"
[[ -n "$dump" && -f "$dump" ]] || { echo "usage: restore-list.sh DUMP" >&2; exit 2; }
command -v pg_restore >/dev/null || { echo "pg_restore is not installed" >&2; exit 2; }

known_extensions="btree_gin pg_partman pg_stat_statements pg_trgm pgcrypto plpgsql postgis postgis_topology uuid-ossp"
toc="$(pg_restore -l "$dump")"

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
  echo "  then add it to the list in this script. Nothing was written." >&2
  exit 3
fi

# Rows in a table of the dump, as tab separated lines.
table_rows() {  # $1 = schema, $2 = table
  pg_restore -a -n "$1" -t "$2" "$dump" -f - 2>/dev/null | awk '
    /^COPY / { in_copy = 1; next }
    /^\\\.$/ { in_copy = 0 }
    in_copy { print }'
}

topology_rows="$(table_rows topology topology | wc -l | tr -d ' ')"
if [[ "$topology_rows" != "0" ]]; then
  echo "restore-list: topology.topology has $topology_rows row(s). That is real topology data, and this list leaves the topology tables out." >&2
  echo "  Restore those tables as the server administrator instead, then run this again once they are moved." >&2
  exit 4
fi

# PostGIS marks spatial_ref_sys so that a dump holds only the rows it did not
# install itself, so every row here is a projection somebody added.
custom="$(table_rows public spatial_ref_sys | awk -F'\t' '{ printf "%s ", $1 }')"
if [[ -n "${custom// /}" ]]; then
  echo "restore-list: WARNING: spatial_ref_sys holds projections added to this database (SRIDs: ${custom% })." >&2
  echo "  This list leaves spatial_ref_sys out, so they are lost unless the server administrator adds them." >&2
  echo "  Read them with: pg_restore -a -n public -t spatial_ref_sys $dump" >&2
else
  echo "restore-list: spatial_ref_sys has no added projections; the server's own copy is used." >&2
fi

awk -v known=" $known_extensions " '
  $1 !~ /^[0-9]+;$/ { print; next }          # header comments
  {
    type = $4
    if (type == "EXTENSION" && $5 == "-") next
    if (type == "COMMENT" && $5 == "-" && $6 == "EXTENSION") next
    if (type == "SCHEMA" && $5 == "-" && ($6 == "partman" || $6 == "tiles" || $6 == "topology")) next
    if (type == "COMMENT" && $5 == "-" && $6 == "SCHEMA" && ($7 == "partman" || $7 == "tiles" || $7 == "topology")) next
    if (type == "TABLE" && $5 == "DATA" && $6 == "public" && $7 == "spatial_ref_sys") next
    if (type == "TABLE" && $5 == "DATA" && $6 == "topology" && ($7 == "topology" || $7 == "layer")) next
    if (type == "SEQUENCE" && $5 == "SET" && $6 == "topology" && $7 == "topology_id_seq") next
    print
  }' <<<"$toc"
