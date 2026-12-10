-- The current state of every feature, kept as a table.
--
-- observation is an append-only log. Every read of "what is the feature
-- now" collapses the whole history of a layer (DISTINCT ON). That cost
-- grows with versions, not with features, and every org shares the one
-- log. feature_current holds the latest live version of each feature, so
-- those reads become reads of a plain table. The log is not touched and
-- stays the source of truth: this table is derived and can be dropped and
-- rebuilt at any time. Design: plan/current-features-design.md.
--
-- This migration only creates the table and keeps it in step. Nothing
-- reads it yet, and no layer is registered, so the triggers do nothing
-- until a layer is registered (gg_feature_current_register).
--
--   feature_current_scope   which layers have a table, whose they are, and
--                           where the fill and the check stand
--   feature_current         one row per live feature, hash partitioned by
--                           org so a layer sits in one partition
--
-- Three statement triggers on observation, all set-based, all running as
-- the table owner (SECURITY DEFINER) so that nobody else has to write the
-- table:
--   insert  the newest version of each entity in the statement wins;
--           a newer tombstone removes the row; a version dated in the
--           future waits (see feature_current_due below)
--   delete  where a deleted log row IS the current row, the entity is
--           derived again from what is left. Deleting an old version
--           (history retention) finds no match and costs one join
--   update  refreshes nothing: no code updates the columns copied here
--           (the sync stamp is not copied), so there is no update trigger.
--           If that ever changes, add one here.
--
-- A statement trigger with transition tables works on the partitioned
-- parent (it sees the rows of every partition). COPY fires it too.
-- Inserts that go straight into a partition do not fire it; nothing does
-- that. Dropping a whole partition (pg_partman retention) fires nothing
-- either, which is fine: the row here already holds the data.
--
-- org_id comes from the registry row, which the registrar fills from the
-- item row, never from the session stamp: migrations, system jobs and
-- hand-run SQL are unstamped and a stamp is the wrong source of truth for
-- whose data a row is.

-- CREATE TRIGGER on the partitioned observation table takes a short lock on
-- the parent and every partition and queues behind any long writer, and new
-- writes queue behind it. Fail the deploy after a few seconds rather than
-- stall every edit.
SET LOCAL lock_timeout = '10s';

CREATE TABLE feature_current_scope (
  scope      TEXT        PRIMARY KEY,
  org_id     UUID        NOT NULL,
  -- Set when the first fill is done. Reads may use the table only after
  -- ready_at and checked_at are both set.
  ready_at   TIMESTAMPTZ,
  -- Last time the table matched a fresh derivation from the log.
  checked_at TIMESTAMPTZ,
  -- Live rows at the last check, for the operator.
  row_count  BIGINT,
  -- The earliest valid_from, after now, of a version that is waiting to
  -- take effect. The promotion job looks only at scopes where this is due.
  next_due   TIMESTAMPTZ
);

CREATE TABLE feature_current (
  org_id     UUID        NOT NULL,
  scope      TEXT        NOT NULL,
  entity     UUID        NOT NULL,
  attrs      JSONB,
  geom       GEOMETRY(Geometry, 4326),
  -- The version this row came from. (valid_from, tx_time, obs_id) is the
  -- order every current-state read uses.
  valid_from TIMESTAMPTZ NOT NULL,
  tx_time    TIMESTAMPTZ NOT NULL,
  obs_id     UUID        NOT NULL,
  -- Author and time of the latest create of this entity (the head version
  -- stands in when the create is missing), and the author of the head.
  creator_sub TEXT        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  author_sub TEXT        NOT NULL,
  PRIMARY KEY (org_id, scope, entity)
) PARTITION BY HASH (org_id);

DO $$
BEGIN
  FOR i IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE feature_current_p%s PARTITION OF feature_current FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      i, i
    );
  END LOOP;
END
$$;

CREATE INDEX feature_current_geom_gix ON feature_current USING gist (geom);
CREATE INDEX feature_current_scope_vf_idx ON feature_current (scope, valid_from);
CREATE INDEX feature_current_scope_creator_sub_idx ON feature_current (scope, creator_sub);

-- Only the triggers and the functions below write these tables. The app
-- and system logins read the parent and the registry, nothing else; they
-- have no rights on the partitions, so a read of one partition directly
-- cannot step around the policy on the parent. (create-db-roles.sh repeats
-- this after its blanket grant.)
DO $$
DECLARE
  r text;
  t text;
BEGIN
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('gratisgis_app', 'gratisgis_system') LOOP
    FOR t IN
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace
         AND c.relkind IN ('r', 'p')
         AND c.relname IN ('feature_current', 'feature_current_scope')
    LOOP
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM %I', t, r);
    END LOOP;
    FOR t IN
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace
         AND c.relkind = 'r'
         AND c.relname LIKE 'feature\_current\_p%'
    LOOP
      EXECUTE format('REVOKE ALL ON public.%I FROM %I', t, r);
    END LOOP;
  END LOOP;
END
$$;

-- Row-level security: an org reads its own rows. SELECT only; nobody
-- writes under a policy because the definer functions write as the owner,
-- who the policy does not bind.
ALTER TABLE feature_current ENABLE ROW LEVEL SECURITY;
CREATE POLICY feature_current_org ON feature_current
  FOR SELECT
  USING (org_id = (SELECT gg_org_id()));
ALTER TABLE feature_current_scope ENABLE ROW LEVEL SECURITY;
CREATE POLICY feature_current_scope_org ON feature_current_scope
  FOR SELECT
  USING (org_id = (SELECT gg_org_id()));

-- What the head of each entity is, derived from the log ------------------
-- Used by the fill, the verify step and the delete trigger. One row per
-- entity whose latest version at or before now is not a tombstone.
-- Reads the log as the caller (it is also called by definer functions).
CREATE OR REPLACE FUNCTION public.feature_current_derive(p_scope text, p_entities uuid[])
RETURNS TABLE (
  entity uuid, attrs jsonb, geom geometry, valid_from timestamptz, tx_time timestamptz,
  obs_id uuid, creator_sub text, created_at timestamptz, author_sub text
)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  WITH head AS (
    SELECT DISTINCT ON (o.entity)
           o.entity, o.kind, o.attrs, o.geom, o.valid_from, o.tx_time, o.id, o.author_sub
    FROM public.observation o
    WHERE o.scope = p_scope
      AND o.valid_from <= now()
      AND (p_entities IS NULL OR o.entity = ANY (p_entities))
    ORDER BY o.entity, o.valid_from DESC, o.tx_time DESC, o.id DESC
  ), cr AS (
    SELECT DISTINCT ON (c.entity) c.entity, c.author_sub, c.tx_time
    FROM public.observation c
    WHERE c.scope = p_scope
      AND c.kind = 'create'
      AND c.valid_from <= now()
      AND (p_entities IS NULL OR c.entity = ANY (p_entities))
    ORDER BY c.entity, c.valid_from DESC, c.tx_time DESC, c.id DESC
  )
  SELECT h.entity, h.attrs, h.geom, h.valid_from, h.tx_time, h.id,
         COALESCE(cr.author_sub, h.author_sub), COALESCE(cr.tx_time, h.tx_time), h.author_sub
  FROM head h
  LEFT JOIN cr USING (entity)
  WHERE h.kind <> 'delete'
$$;

-- Insert trigger ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.observation_sync_feature_current_ins() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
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

-- Delete trigger ----------------------------------------------------------
-- AFTER DELETE: the deleted rows are already gone from the log, so
-- deriving the entity again sees exactly what is left.
CREATE OR REPLACE FUNCTION public.observation_sync_feature_current_del() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  g record;
BEGIN
  FOR g IN
    -- Entities whose current row was deleted, and entities whose tombstone
    -- was deleted (the feature may be live again). Registry first, so an
    -- unregistered layer costs one probe of a small table and a registered
    -- one uses the primary key.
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
    -- The whole layer is gone (replace import, purge, rollback): drop its
    -- rows in one statement instead of deriving every feature again.
    IF NOT EXISTS (SELECT 1 FROM public.observation o WHERE o.scope = g.scope) THEN
      DELETE FROM public.feature_current fc WHERE fc.org_id = g.org_id AND fc.scope = g.scope;
      CONTINUE;
    END IF;
    -- Not delete-then-insert: data-modifying CTEs of one statement cannot
    -- see each other, so the insert would conflict with the row being
    -- deleted. Upsert where something live is left, delete where not.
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

DROP TRIGGER IF EXISTS observation_sync_feature_current_ins ON observation;
CREATE TRIGGER observation_sync_feature_current_ins
  AFTER INSERT ON observation
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.observation_sync_feature_current_ins();

DROP TRIGGER IF EXISTS observation_sync_feature_current_del ON observation;
CREATE TRIGGER observation_sync_feature_current_del
  AFTER DELETE ON observation
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.observation_sync_feature_current_del();

-- Registration, fill, check and removal -----------------------------------
-- These are the only ways the app login changes feature_current or its
-- registry. Each takes one layer scope and refuses a scope the caller may
-- not touch (gg_ddl_scope_allowed, the same rule as search index builds:
-- an org may touch its own items; an unstamped caller only when it is the
-- owner, a superuser or a BYPASSRLS login).

-- Start keeping a layer's table. The org is read from the item row.
-- Returns true when this call registered it.
CREATE OR REPLACE FUNCTION public.gg_feature_current_register(p_scope text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_new integer;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_register: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT i.org_id INTO v_org FROM public.item i WHERE i.id = substring(p_scope FROM 12 FOR 36)::uuid;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'gg_feature_current_register: no such item' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.feature_current_scope (scope, org_id) VALUES (p_scope, v_org)
  ON CONFLICT (scope) DO NOTHING;
  GET DIAGNOSTICS v_new = ROW_COUNT;
  RETURN v_new > 0;
END
$$;

-- Fill the layer from the log. Call it after the layer is registered and
-- after every transaction that was already writing has finished (the
-- caller waits for that, as the search fill does). Safe to repeat. A
-- second pass derives again the entities written while the first ran, so
-- a tombstone that landed in between cannot leave a ghost behind.
-- Returns the number of rows written.
CREATE OR REPLACE FUNCTION public.gg_feature_current_fill(p_scope text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_started timestamptz := clock_timestamp();
  v_rows bigint;
  v_more bigint;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_fill: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'gg_feature_current_fill: layer is not registered' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.feature_current AS fc
    (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
  SELECT v_org, p_scope, d.entity, d.attrs, d.geom, d.valid_from, d.tx_time, d.obs_id,
         d.creator_sub, d.created_at, d.author_sub
  FROM public.feature_current_derive(p_scope, NULL) d
  ON CONFLICT (org_id, scope, entity) DO UPDATE
    SET attrs = EXCLUDED.attrs, geom = EXCLUDED.geom, valid_from = EXCLUDED.valid_from,
        tx_time = EXCLUDED.tx_time, obs_id = EXCLUDED.obs_id, author_sub = EXCLUDED.author_sub,
        creator_sub = EXCLUDED.creator_sub, created_at = EXCLUDED.created_at
    WHERE (fc.valid_from, fc.tx_time, fc.obs_id) <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id);
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Second pass: entities with log rows written since a little before the
  -- first pass began. Derive them again and make the table agree, delete
  -- included.
  WITH touched AS (
    SELECT DISTINCT o.entity
    FROM public.observation o
    WHERE o.scope = p_scope AND o.tx_time >= v_started - interval '10 minutes'
  ), d AS MATERIALIZED (
    SELECT * FROM public.feature_current_derive(p_scope, ARRAY(SELECT entity FROM touched))
  ), gone AS (
    DELETE FROM public.feature_current fc
    WHERE fc.org_id = v_org AND fc.scope = p_scope
      AND fc.entity IN (SELECT entity FROM touched)
      AND NOT EXISTS (SELECT 1 FROM d WHERE d.entity = fc.entity)
    RETURNING 1
  )
  INSERT INTO public.feature_current AS fc
    (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
  SELECT v_org, p_scope, d.entity, d.attrs, d.geom, d.valid_from, d.tx_time, d.obs_id,
         d.creator_sub, d.created_at, d.author_sub
  FROM d
  ON CONFLICT (org_id, scope, entity) DO UPDATE
    SET attrs = EXCLUDED.attrs, geom = EXCLUDED.geom, valid_from = EXCLUDED.valid_from,
        tx_time = EXCLUDED.tx_time, obs_id = EXCLUDED.obs_id, author_sub = EXCLUDED.author_sub,
        creator_sub = EXCLUDED.creator_sub, created_at = EXCLUDED.created_at
    WHERE (fc.valid_from, fc.tx_time, fc.obs_id) <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id);
  GET DIAGNOSTICS v_more = ROW_COUNT;

  UPDATE public.feature_current_scope s
     SET ready_at = COALESCE(s.ready_at, now()),
         next_due = (SELECT min(o.valid_from) FROM public.observation o
                      WHERE o.scope = p_scope AND o.valid_from > now())
   WHERE s.scope = p_scope;
  RETURN v_rows + v_more;
END
$$;

-- Compare the table with a fresh derivation from the log: the number of
-- live features and an order-independent hash of (entity, obs_id). Records
-- checked_at and the count only when they agree. Returns the two counts
-- and whether the hashes agree.
CREATE OR REPLACE FUNCTION public.gg_feature_current_verify(p_scope text)
RETURNS TABLE (log_rows bigint, table_rows bigint, same boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_lc bigint; v_lh numeric;
  v_tc bigint; v_th numeric;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_verify: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'gg_feature_current_verify: layer is not registered' USING ERRCODE = '22023';
  END IF;
  SELECT count(*), COALESCE(sum(hashtextextended(d.entity::text || d.obs_id::text, 0)::numeric), 0)
    INTO v_lc, v_lh
    FROM public.feature_current_derive(p_scope, NULL) d;
  SELECT count(*), COALESCE(sum(hashtextextended(fc.entity::text || fc.obs_id::text, 0)::numeric), 0)
    INTO v_tc, v_th
    FROM public.feature_current fc WHERE fc.org_id = v_org AND fc.scope = p_scope;
  IF v_lc = v_tc AND v_lh = v_th THEN
    UPDATE public.feature_current_scope s SET checked_at = now(), row_count = v_tc WHERE s.scope = p_scope;
  END IF;
  RETURN QUERY SELECT v_lc, v_tc, (v_lc = v_tc AND v_lh = v_th);
END
$$;

-- Promote the versions that have come due (their valid_from has passed)
-- for one layer: derive every entity with a log row dated after the last
-- promotion again. Cheap when nothing is due. Returns the rows written.
CREATE OR REPLACE FUNCTION public.gg_feature_current_promote_due(p_scope text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_due timestamptz;
  v_rows bigint;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_promote_due: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT s.org_id, s.next_due INTO v_org, v_due FROM public.feature_current_scope s WHERE s.scope = p_scope;
  IF v_org IS NULL OR v_due IS NULL OR v_due > now() THEN
    RETURN 0;
  END IF;
  WITH touched AS (
    SELECT DISTINCT o.entity
    FROM public.observation o
    WHERE o.scope = p_scope AND o.valid_from >= v_due AND o.valid_from <= now()
  ), d AS MATERIALIZED (
    SELECT * FROM public.feature_current_derive(p_scope, ARRAY(SELECT entity FROM touched))
  ), gone AS (
    DELETE FROM public.feature_current fc
    WHERE fc.org_id = v_org AND fc.scope = p_scope
      AND fc.entity IN (SELECT entity FROM touched)
      AND NOT EXISTS (SELECT 1 FROM d WHERE d.entity = fc.entity)
    RETURNING 1
  )
  INSERT INTO public.feature_current AS fc
    (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
  SELECT v_org, p_scope, d.entity, d.attrs, d.geom, d.valid_from, d.tx_time, d.obs_id,
         d.creator_sub, d.created_at, d.author_sub
  FROM d
  ON CONFLICT (org_id, scope, entity) DO UPDATE
    SET attrs = EXCLUDED.attrs, geom = EXCLUDED.geom, valid_from = EXCLUDED.valid_from,
        tx_time = EXCLUDED.tx_time, obs_id = EXCLUDED.obs_id, author_sub = EXCLUDED.author_sub,
        creator_sub = EXCLUDED.creator_sub, created_at = EXCLUDED.created_at;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  UPDATE public.feature_current_scope s
     SET next_due = (SELECT min(o.valid_from) FROM public.observation o
                      WHERE o.scope = p_scope AND o.valid_from > now())
   WHERE s.scope = p_scope;
  RETURN v_rows;
END
$$;

-- Stop keeping a layer's table (the layer is deleted, or the table is to
-- be rebuilt). Removes its rows and its registry row.
CREATE OR REPLACE FUNCTION public.gg_feature_current_forget(p_scope text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_forget: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope;
  IF v_org IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.feature_current fc WHERE fc.org_id = v_org AND fc.scope = p_scope;
  DELETE FROM public.feature_current_scope s WHERE s.scope = p_scope;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.feature_current_derive(text, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_register(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_fill(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_verify(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_promote_due(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_forget(text) FROM PUBLIC;
