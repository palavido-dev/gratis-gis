-- feature_current: serialize on the registry row, repair instead of refill,
-- a per-layer lock, and attempt bookkeeping (review of the worker PR).
--
--   * fill, verify, repair and promote_due take FOR KEY SHARE on the layer's
--     registry row; forget takes FOR UPDATE. A purge therefore waits for a
--     fill in progress, and a fill that starts after the purge finds no
--     registry row and refuses, so a fill can never write rows for a layer
--     that was already forgotten. (KEY SHARE does not block the insert
--     trigger's update of next_due.)
--   * fill and repair also take a transaction-level advisory lock per layer
--     and return -1 when another worker holds it.
--   * gg_feature_current_repair makes the table equal the log without
--     relying on a time window: delete rows whose feature is not live in the
--     log, correct rows whose version differs.
--   * the registry row remembers attempts, the last attempt and its error,
--     so retries back off across restarts and an operator can see them.

SET LOCAL lock_timeout = '10s';

ALTER TABLE feature_current_scope
  ADD COLUMN attempts        INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN last_attempt_at TIMESTAMPTZ,
  ADD COLUMN last_error      TEXT;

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
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope FOR KEY SHARE;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'gg_feature_current_fill: layer is not registered' USING ERRCODE = '22023';
  END IF;
  -- Another worker is filling this layer: leave it to them.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('feature_current:' || p_scope, 0)) THEN
    RETURN -1;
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

  -- Second pass: entities written since a little before the first pass
  -- began, derived again, deletes included. It catches the common race; the
  -- repair below is what makes the table exact.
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

-- Make the table equal the log, with no time window: delete rows whose
-- feature is not live in the log, correct rows whose version is older than
-- the log's. Call it after waiting for transactions that overlapped the fill,
-- so every writer that is left maintains the table by its trigger.
-- Returns the rows changed, or -1 when another worker holds the layer.
CREATE OR REPLACE FUNCTION public.gg_feature_current_repair(p_scope text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org uuid;
  v_deleted bigint;
  v_upserted bigint;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_repair: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope FOR KEY SHARE;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'gg_feature_current_repair: layer is not registered' USING ERRCODE = '22023';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('feature_current:' || p_scope, 0)) THEN
    RETURN -1;
  END IF;
  WITH d AS MATERIALIZED (
    SELECT * FROM public.feature_current_derive(p_scope, NULL)
  ), gone AS (
    DELETE FROM public.feature_current fc
    WHERE fc.org_id = v_org AND fc.scope = p_scope
      AND NOT EXISTS (SELECT 1 FROM d WHERE d.entity = fc.entity)
    RETURNING 1
  ), up AS (
    INSERT INTO public.feature_current AS fc
      (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
    SELECT v_org, p_scope, d.entity, d.attrs, d.geom, d.valid_from, d.tx_time, d.obs_id,
           d.creator_sub, d.created_at, d.author_sub
    FROM d
    ON CONFLICT (org_id, scope, entity) DO UPDATE
      SET attrs = EXCLUDED.attrs, geom = EXCLUDED.geom, valid_from = EXCLUDED.valid_from,
          tx_time = EXCLUDED.tx_time, obs_id = EXCLUDED.obs_id, author_sub = EXCLUDED.author_sub,
          creator_sub = EXCLUDED.creator_sub, created_at = EXCLUDED.created_at
      WHERE fc.obs_id <> EXCLUDED.obs_id
        AND (fc.valid_from, fc.tx_time, fc.obs_id) <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id)
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone), (SELECT count(*) FROM up) INTO v_deleted, v_upserted;
  RETURN v_deleted + v_upserted;
END
$$;

-- Compare the table with a fresh derivation. Call it in a REPEATABLE READ
-- transaction so the derive and the table read share one snapshot (the
-- triggers write both in one transaction, so any one snapshot agrees).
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
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope FOR KEY SHARE;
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
    UPDATE public.feature_current_scope s
       SET checked_at = now(), row_count = v_tc, attempts = 0, last_error = NULL
     WHERE s.scope = p_scope;
  END IF;
  RETURN QUERY SELECT v_lc, v_tc, (v_lc = v_tc AND v_lh = v_th);
END
$$;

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
  SELECT s.org_id, s.next_due INTO v_org, v_due
    FROM public.feature_current_scope s WHERE s.scope = p_scope FOR KEY SHARE;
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

-- FOR UPDATE on the registry row first: a fill or repair in progress holds
-- KEY SHARE on it, so this waits for them, and one that starts afterwards
-- finds no registry row.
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
  SELECT s.org_id INTO v_org FROM public.feature_current_scope s WHERE s.scope = p_scope FOR UPDATE;
  IF v_org IS NULL THEN
    RETURN false;
  END IF;
  DELETE FROM public.feature_current fc WHERE fc.org_id = v_org AND fc.scope = p_scope;
  DELETE FROM public.feature_current_scope s WHERE s.scope = p_scope;
  RETURN true;
END
$$;

-- Record the outcome of one worker attempt on a layer: success clears the
-- error, failure counts and keeps the message. The worker backs off by
-- attempts and stops after a limit.
CREATE OR REPLACE FUNCTION public.gg_feature_current_note_attempt(p_scope text, p_error text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_note_attempt: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  UPDATE public.feature_current_scope s
     SET last_attempt_at = now(),
         attempts = CASE WHEN p_error IS NULL THEN 0 ELSE s.attempts + 1 END,
         last_error = left(p_error, 500)
   WHERE s.scope = p_scope;
END
$$;

REVOKE ALL ON FUNCTION public.gg_feature_current_repair(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gg_feature_current_note_attempt(text, text) FROM PUBLIC;
