-- Let an operator give a layer that the worker gave up on another go.
-- Clears the attempt count, the back-off and the error text of one layer's
-- registry row. Owner rights because the app login cannot write the
-- registry; the same layer check as the other gg_feature_current_*
-- functions.
CREATE OR REPLACE FUNCTION public.gg_feature_current_reset(p_scope text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_n integer;
BEGIN
  IF NOT public.gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_feature_current_reset: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  UPDATE public.feature_current_scope s
     SET attempts = 0, last_attempt_at = NULL, last_error = NULL
   WHERE s.scope = p_scope;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END
$$;

REVOKE ALL ON FUNCTION public.gg_feature_current_reset(text) FROM PUBLIC;
