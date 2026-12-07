-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- Turn the lock back on after rls-off.sql, when the policies were kept.
-- Run through rls-rollback.sh, as the table owner, in one transaction.
-- Enables row-level security on every public table that still has a
-- policy. No FORCE: the owner and the system login skip the lock, as
-- the migrations set it up. It cannot bring back policies that were
-- dropped; for those, restore the database from a backup. It fails when there
-- is no policy to lock.

SET lock_timeout = '10s';

DO $$
DECLARE
  r record;
  n int := 0;
BEGIN
  FOR r IN
    SELECT DISTINCT p.tablename
      FROM pg_policies p
      JOIN pg_class c ON c.relname = p.tablename AND c.relnamespace = 'public'::regnamespace
     WHERE p.schemaname = 'public'
       AND c.relkind IN ('r', 'p')
     ORDER BY p.tablename
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tablename);
    n := n + 1;
  END LOOP;
  IF n = 0 THEN
    RAISE EXCEPTION 'no table in the public schema has a policy, so there is nothing to lock. The policies were dropped (--drop-policies) or this is the wrong database. Restore a backup, or re-run the migrations on a fresh database.';
  END IF;
  RAISE NOTICE 'row-level security on for % table(s)', n;
END $$;
