-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Multi-organization installs: lists every way the app or system login can get
-- around the row policy on feature_current. Prints one line per problem and
-- nothing when the grants are right.
--
--   psql -At -v app=gratisgis_app -v sys=gratisgis_system -f multi-grants-check.sql
--
-- Only the owner-rights functions and triggers write feature_current and its
-- registry, and its partitions must not be readable at all, so a read cannot
-- step around the policy on the parent (infra/postgres/create-db-roles.sh and
-- migration 20261210100000). Wide grants appear when grants are made before a
-- restore (they become default privileges) or by hand.
SELECT format('%s can %s public.%s', r.rolname, p.priv, c.relname)
  FROM pg_roles r
  CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(priv)
  JOIN pg_class c ON c.relnamespace = 'public'::regnamespace
                 AND c.relkind IN ('r', 'p')
                 AND c.relname IN ('feature_current', 'feature_current_scope')
 WHERE r.rolname IN (:'app', :'sys')
   AND has_table_privilege(r.oid, c.oid, p.priv)
UNION ALL
SELECT format('%s can read the partition public.%s', r.rolname, c.relname)
  FROM pg_roles r
  JOIN pg_class c ON c.relnamespace = 'public'::regnamespace
                 AND c.relkind = 'r'
                 AND starts_with(c.relname, 'feature_current_p')
 WHERE r.rolname IN (:'app', :'sys')
   AND has_table_privilege(r.oid, c.oid, 'SELECT')
ORDER BY 1;
