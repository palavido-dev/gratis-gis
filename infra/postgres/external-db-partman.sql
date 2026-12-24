-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Run as the server administrator by infra/init-external-db.sh (and by the
-- isolation test harness, so the two cannot drift apart), in the app database:
--   psql -v ON_ERROR_STOP=1 -v owner=<owner login> -f <this file>
-- Needs pg_partman available on the server.
CREATE SCHEMA IF NOT EXISTS partman;
CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;

-- The owner runs partition maintenance, so it needs the whole schema,
-- including objects the administrator created.
GRANT ALL ON SCHEMA partman TO :"owner";
GRANT ALL ON ALL TABLES IN SCHEMA partman TO :"owner";
GRANT ALL ON ALL SEQUENCES IN SCHEMA partman TO :"owner";
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA partman TO :"owner";
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA partman TO :"owner";
ALTER DEFAULT PRIVILEGES IN SCHEMA partman GRANT ALL ON TABLES TO :"owner";

-- The GRANT ... ON ALL FUNCTIONS lines above can print "no privileges were
-- granted for <function>" when the administrator does not own that function
-- (a managed server's extension objects belong to its own account). That is
-- harmless only if the owner can run the function anyway, so check that
-- instead of trusting the warnings.
SELECT set_config('gg.owner', :'owner', false) \gset
DO $check$
DECLARE missing text;
  who text := current_setting('gg.owner');
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO missing
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'partman'
     AND p.prokind IN ('f', 'p')
     AND NOT has_function_privilege(who, p.oid, 'EXECUTE');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'the owner login cannot run these partman routines: %', missing;
  END IF;
  IF NOT has_schema_privilege(who, 'partman', 'USAGE') THEN
    RAISE EXCEPTION 'the owner login has no USAGE on schema partman';
  END IF;
END
$check$;
