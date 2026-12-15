-- feature_current: close the race between a delete and an older edit.
--
-- A tombstone and an older-dated update of the same feature, in
-- overlapping transactions, could leave the deleted feature in
-- feature_current. The older update's "no newer version in the log" check
-- ran on a snapshot that could not see the tombstone, passed, and its
-- upsert then waited on the tombstone's row lock. When the tombstone
-- committed, the upsert found no row and inserted the feature the log says
-- is gone.
--
-- The fix: the insert and delete triggers first take transaction advisory
-- locks on the same hashed (scope, entity) buckets that featureWriteLocksSql
-- (engine/feature-locks.ts) uses for online writes, sorted, in one
-- statement. Every later statement of the trigger gets a fresh snapshot
-- (READ COMMITTED), so the check runs after any conflicting writer has
-- committed. Buckets, not one lock per entity: a 300,000 row import would
-- exhaust the shared lock table. Sorted keys in one statement keep
-- overlapping batches from deadlocking, and a transaction that already holds
-- a bucket (the online write path takes the same ones) takes it again at no
-- cost.
--
-- The key text must stay identical to feature-locks.ts:
--   'feature-write|' || scope || '|' || (hashtextextended(lower(entity), 0) & 63)
--
-- Bulk imports (CopyWriter) opt out: they set the transaction-local flag
-- gg.feature_current_bulk = 'on' and the triggers then skip the locks. An
-- import takes the layer's item row after its COPY, while online writes
-- take the item row first and the buckets second, so an import holding
-- buckets would deadlock with them (and a replace import would hold every
-- bucket through the whole COPY). An import stamps valid_from = now(), so it
-- is not the late older version this guards against; the periodic check and
-- repair cover any miss, as before.

SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.observation_sync_feature_current_ins() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  -- Wait for any writer of the same entities (see the header), in a
  -- statement of its own so the statements below take a new snapshot.
  IF COALESCE(current_setting('gg.feature_current_bulk', true), '') <> 'on' THEN
  PERFORM pg_advisory_xact_lock(k)
  FROM (
    SELECT DISTINCT hashtextextended(
      'feature-write|' || n.scope || '|' ||
        (hashtextextended(lower(n.entity::text), 0) & 63::bigint)::text,
      0
    ) AS k
    FROM new_rows n
    JOIN public.feature_current_scope s ON s.scope = n.scope
    WHERE n.valid_from <= now()
    ORDER BY 1
  ) locks;
  END IF;

  WITH batch AS (
    SELECT n.*, s.org_id
    FROM new_rows n
    JOIN public.feature_current_scope s ON s.scope = n.scope
    WHERE n.valid_from <= now()
  ), latest AS (
    SELECT DISTINCT ON (b.scope, b.entity) b.*
    FROM batch b
    ORDER BY b.scope, b.entity, b.valid_from DESC, b.tx_time DESC, b.id DESC
  ), creates AS (
    SELECT DISTINCT ON (b.scope, b.entity) b.scope, b.entity, b.author_sub, b.tx_time
    FROM batch b
    WHERE b.kind = 'create'
    ORDER BY b.scope, b.entity, b.valid_from DESC, b.tx_time DESC, b.id DESC
  ), gone AS (
    DELETE FROM public.feature_current fc
    USING latest l
    WHERE l.kind = 'delete'
      AND fc.org_id = l.org_id AND fc.scope = l.scope AND fc.entity = l.entity
      AND (fc.valid_from, fc.tx_time, fc.obs_id) <= (l.valid_from, l.tx_time, l.id)
    RETURNING 1
  )
  INSERT INTO public.feature_current AS fc
    (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
  SELECT l.org_id, l.scope, l.entity, l.attrs, l.geom, l.valid_from, l.tx_time, l.id,
         COALESCE(c.author_sub, l.author_sub), COALESCE(c.tx_time, l.tx_time), l.author_sub
  FROM latest l
  LEFT JOIN creates c ON c.scope = l.scope AND c.entity = l.entity
  WHERE l.kind <> 'delete'
    -- A late older version must not bring back a feature the log says is
    -- gone: with no row to compare against, look at the log itself.
    AND NOT EXISTS (
      SELECT 1 FROM public.observation o2
      WHERE o2.scope = l.scope AND o2.entity = l.entity
        AND o2.valid_from <= now()
        AND (o2.valid_from, o2.tx_time, o2.id) > (l.valid_from, l.tx_time, l.id)
    )
  ON CONFLICT (org_id, scope, entity) DO UPDATE
    SET attrs = EXCLUDED.attrs,
        geom = EXCLUDED.geom,
        valid_from = EXCLUDED.valid_from,
        tx_time = EXCLUDED.tx_time,
        obs_id = EXCLUDED.obs_id,
        author_sub = EXCLUDED.author_sub,
        creator_sub = CASE WHEN EXISTS (
            SELECT 1 FROM creates c WHERE c.scope = EXCLUDED.scope AND c.entity = EXCLUDED.entity
          ) THEN EXCLUDED.creator_sub ELSE fc.creator_sub END,
        created_at = CASE WHEN EXISTS (
            SELECT 1 FROM creates c WHERE c.scope = EXCLUDED.scope AND c.entity = EXCLUDED.entity
          ) THEN EXCLUDED.created_at ELSE fc.created_at END
    WHERE (fc.valid_from, fc.tx_time, fc.obs_id) <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id);

  -- A version dated ahead waits. Note the earliest such date per scope so
  -- the promotion job can find due scopes cheaply.
  UPDATE public.feature_current_scope s
     SET next_due = f.due
    FROM (
      SELECT n.scope, min(n.valid_from) AS due
      FROM new_rows n
      WHERE n.valid_from > now()
      GROUP BY n.scope
    ) f
   WHERE s.scope = f.scope
     AND (s.next_due IS NULL OR f.due < s.next_due);
  RETURN NULL;
END
$$;

-- The delete trigger derives each affected entity again from what is left
-- in the log. It takes the same locks first, so a derive cannot run on a
-- snapshot that misses an overlapping writer of the same entity.
CREATE OR REPLACE FUNCTION public.observation_sync_feature_current_del() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  g record;
BEGIN
  -- All the buckets first, in one sorted statement, so two deleting
  -- transactions cannot take them in opposite orders. A superset of the
  -- entities derived below: every deleted row of a registered layer.
  IF COALESCE(current_setting('gg.feature_current_bulk', true), '') <> 'on' THEN
  PERFORM pg_advisory_xact_lock(k)
  FROM (
    SELECT DISTINCT hashtextextended(
      'feature-write|' || o.scope || '|' ||
        (hashtextextended(lower(o.entity::text), 0) & 63::bigint)::text,
      0
    ) AS k
    FROM old_rows o
    JOIN public.feature_current_scope s ON s.scope = o.scope
    ORDER BY 1
  ) locks;
  END IF;

  FOR g IN
    SELECT s.org_id, s.scope, array_agg(DISTINCT x.entity) AS entities
    FROM (
      SELECT o.scope, o.entity
      FROM old_rows o
      JOIN public.feature_current_scope s ON s.scope = o.scope
      JOIN public.feature_current fc
        ON fc.org_id = s.org_id AND fc.scope = o.scope AND fc.entity = o.entity AND fc.obs_id = o.id
      UNION
      SELECT o.scope, o.entity
      FROM old_rows o
      JOIN public.feature_current_scope s ON s.scope = o.scope
      WHERE o.kind = 'delete'
    ) x
    JOIN public.feature_current_scope s ON s.scope = x.scope
    GROUP BY s.org_id, s.scope
  LOOP
    IF NOT EXISTS (SELECT 1 FROM public.observation o WHERE o.scope = g.scope) THEN
      DELETE FROM public.feature_current fc WHERE fc.org_id = g.org_id AND fc.scope = g.scope;
      CONTINUE;
    END IF;
    WITH d AS MATERIALIZED (
      SELECT * FROM public.feature_current_derive(g.scope, g.entities)
    ), gone AS (
      DELETE FROM public.feature_current fc
      WHERE fc.org_id = g.org_id AND fc.scope = g.scope AND fc.entity = ANY (g.entities)
        AND NOT EXISTS (SELECT 1 FROM d WHERE d.entity = fc.entity)
      RETURNING 1
    )
    INSERT INTO public.feature_current AS fc
      (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
    SELECT g.org_id, g.scope, d.entity, d.attrs, d.geom, d.valid_from, d.tx_time, d.obs_id,
           d.creator_sub, d.created_at, d.author_sub
    FROM d
    ON CONFLICT (org_id, scope, entity) DO UPDATE
      SET attrs = EXCLUDED.attrs, geom = EXCLUDED.geom, valid_from = EXCLUDED.valid_from,
          tx_time = EXCLUDED.tx_time, obs_id = EXCLUDED.obs_id, author_sub = EXCLUDED.author_sub,
          creator_sub = EXCLUDED.creator_sub, created_at = EXCLUDED.created_at;
  END LOOP;
  RETURN NULL;
END
$$;
