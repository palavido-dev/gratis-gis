-- An index for the delta read (GET .../layers/:key/delta), part 1 of 2.
--
-- listDeltaSince filters one layer's rows on the stamped syncVersion
-- (source->'details'->>'syncVersion') and orders by (syncVersion,
-- tx_time, id). Nothing indexed that expression, so every poll that found
-- a change read and sorted every row of the layer. With the layer's scope
-- first, the filter and the ordering both come from the index.
--
-- `observation` is partitioned by month. A migration runs in one
-- transaction, where CREATE INDEX CONCURRENTLY is not allowed, and a
-- plain build would hold a lock that blocks every write for as long as
-- all partitions take. So this migration only declares the index on the
-- parent (ON ONLY: no data to read, nothing to build, and it stays
-- invalid until every partition's index is attached). The per-partition
-- indexes are built with CREATE INDEX CONCURRENTLY, outside this
-- transaction, by the worker (data-layer/observation-sync-index.ts), which
-- then attaches each one. Partitions pg_partman creates later get their
-- own index from the parent. Until the worker has finished, reads work as
-- before, only slower.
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
