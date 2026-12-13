-- A layer whose table no longer matches the log stops counting as checked.
--
-- Dashboard numbers now read feature_current once a layer is filled and
-- checked. A check that finds a difference used to leave the earlier
-- "checked" stamp in place, so reads kept using a table known to be wrong
-- until someone repaired it by hand. The worker now checks finished layers
-- again every few hours; on a difference this clears checked_at, so reads
-- go back to the log at once and the worker's repair path runs. Only the
-- mismatch branch is new; the rest is the function as it was.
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
  ELSE
    UPDATE public.feature_current_scope s
       SET checked_at = NULL
     WHERE s.scope = p_scope;
  END IF;
  RETURN QUERY SELECT v_lc, v_tc, (v_lc = v_tc AND v_lh = v_th);
END
$$;

REVOKE ALL ON FUNCTION public.gg_feature_current_verify(text) FROM PUBLIC;
