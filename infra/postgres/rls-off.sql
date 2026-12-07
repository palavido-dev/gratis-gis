-- SPDX-License-Identifier: AGPL-3.0-or-later
--
-- Turn the row-level security lock (RB-06) off. Run through
-- rls-rollback.sh, as the table owner, in one transaction.
--
-- It finds the locked tables in the catalog instead of listing them, so
-- a table locked by a later migration is covered without editing this
-- file. For every table in the public schema with row-level security
-- on, it runs NO FORCE and DISABLE. With :drop_policies = 1 it also
-- drops every policy in the public schema.
--
-- Left in place on purpose: the gg_* helper functions and the indexes
-- the policies use. They read nothing without a policy and cost nothing.
--
-- Prisma migrations only run forward and run on every deploy, so this
-- is deliberately not a migration: a migration would switch the lock
-- off on every install that upgrades.

SET lock_timeout = '10s';
SELECT set_config('gg.drop_policies', :'drop_policies', false) AS _x \gset

DO $$
DECLARE
  r record;
  n_tables int := 0;
  n_policies int := 0;
BEGIN
  FOR r IN
    SELECT c.relname
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p')
       AND (c.relrowsecurity OR c.relforcerowsecurity)
     ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', r.relname);
    n_tables := n_tables + 1;
  END LOOP;

  IF current_setting('gg.drop_policies') = '1' THEN
    FOR r IN SELECT schemaname, tablename, policyname FROM pg_policies WHERE schemaname = 'public' LOOP
      EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
      n_policies := n_policies + 1;
    END LOOP;
  END IF;

  RAISE NOTICE 'row-level security off on % table(s); % polic(ies) dropped', n_tables, n_policies;
END $$;
