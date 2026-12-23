-- An index for the delta read (GET .../layers/:key/delta).
--
-- listDeltaSince filters one layer's rows on the stamped syncVersion
-- (source->'details'->>'syncVersion') and orders by (syncVersion,
-- tx_time, id). Nothing indexed that expression, so every poll that found
-- a change read and sorted every row of the layer. With the layer's scope
-- first, the filter and the ordering both come from the index.
--
-- `observation` is partitioned by month. Postgres cannot build an index on
-- the partitioned parent with CONCURRENTLY, and a migration runs in one
-- transaction, so this follows the supported route: declare the parent
-- index ON ONLY (instant, marked invalid), build one index per existing
-- partition, then attach each. Partitions pg_partman creates later get the
-- index on their own. Each build holds a SHARE lock on its partition, so
-- readers are never blocked; writes only ever land in the current month's
-- partition, and its build is bounded by that month's rows. portal-migrate
-- runs before the API and worker start (docker-compose.prod.yml).
--
-- The expression is spelled exactly as the delta query spells it, so the
-- planner matches it.
CREATE INDEX IF NOT EXISTS observation_scope_syncversion_idx
  ON ONLY observation (
    scope,
    (COALESCE((source->'details'->>'syncVersion')::bigint, 0)),
    tx_time,
    id
  );

DO $$
DECLARE
  child  record;
  idx    text;
  parent oid := to_regclass('public.observation_scope_syncversion_idx');
BEGIN
  FOR child IN
    SELECT c.oid AS oid, c.relname AS name, n.nspname AS schema
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE i.inhparent = 'public.observation'::regclass
    ORDER BY c.relname
  LOOP
    idx := left(child.name, 40) || '_scope_syncversion_idx';
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON %I.%I (
         scope,
         (COALESCE((source->''details''->>''syncVersion'')::bigint, 0)),
         tx_time,
         id
       )',
      idx, child.schema, child.name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_inherits
      WHERE inhparent = parent
        AND inhrelid = to_regclass(format('%I.%I', child.schema, idx))
    ) THEN
      EXECUTE format(
        'ALTER INDEX public.observation_scope_syncversion_idx ATTACH PARTITION %I.%I',
        child.schema, idx
      );
    END IF;
  END LOOP;
END
$$;
