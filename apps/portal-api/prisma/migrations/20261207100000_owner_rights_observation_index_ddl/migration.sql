-- Owner-rights functions for the run-time index DDL on `observation`
-- (RB-06 step 7, part 1).
--
-- Search indexes and geocoder indexes are partial trigram indexes on the
-- shared, partitioned `observation` table. The app builds and drops them
-- at run time. The restricted app login cannot change tables, so on a
-- hosted install that DDL has to run with the table owner's rights. These
-- two functions are the only way it does:
--
--   gg_create_observation_text_index(name, field, scope)
--   gg_drop_observation_index(name)
--
-- Each runs as its owner (SECURITY DEFINER), with a fixed search_path, and
-- builds its statement itself from validated pieces with format(%I, %L).
-- The caller passes values, never SQL. What they accept:
--
--   * the index name must be one the app mints (idx_ggs_<16 hex>_<16 hex>
--     for search, idx_geo_<hex>_<name> for the geocoder), at most 63 bytes;
--   * the field is a plain JSON key (no control characters or backslash,
--     at most 200 characters);
--   * the scope is `data_layer:<item uuid>:<layer id>`;
--   * the index is always a GIN trigram index on public.observation.
--
-- Whose layer it is decides who may do it. A connection stamped for an org
-- may only touch scopes whose item belongs to that org; a connection with
-- no stamp may only do it when its login is the table owner, a superuser
-- or a BYPASSRLS login (the owner on a self-hosted install, the system
-- login on a hosted one). An unstamped app login, and anonymous and guest
-- stamps, are refused. On a self-hosted install nothing is stamped and the
-- login is the owner, so behaviour does not change.
--
-- Single-tenant installs keep working unchanged: the owner calls the same
-- functions and gets the same indexes the old inline DDL built.

-- Is the connected login one the row policies do not bind? --------------
CREATE OR REPLACE FUNCTION gg_ddl_unrestricted_caller()
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT EXISTS (
      SELECT 1
      FROM pg_roles r
      WHERE r.rolname = session_user
        AND (
          r.rolsuper
          OR r.rolbypassrls
          OR pg_has_role(r.oid, (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.observation'::regclass), 'USAGE')
        )
    )
  $$;

-- May the caller change indexes for this scope? -------------------------
CREATE OR REPLACE FUNCTION gg_ddl_scope_allowed(p_scope text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_ctx  text := coalesce(nullif(current_setting('gratis.ctx', true), ''), 'none');
  v_org  uuid;
  v_item uuid;
BEGIN
  IF p_scope IS NULL
     OR p_scope !~ '^data_layer:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[^'':\\\u0001-\u001f\u007f]{1,128}$' THEN
    RETURN false;
  END IF;
  IF v_ctx = 'org' THEN
    v_org := nullif(current_setting('gratis.org_id', true), '')::uuid;
    IF v_org IS NULL THEN RETURN false; END IF;
    v_item := substring(p_scope FROM 12 FOR 36)::uuid;
    RETURN EXISTS (SELECT 1 FROM item i WHERE i.id = v_item AND i.org_id = v_org);
  ELSIF v_ctx = 'none' THEN
    RETURN gg_ddl_unrestricted_caller();
  END IF;
  RETURN false;
END
$$;

-- Build one partial trigram index -----------------------------------------
-- Returns true when this call created the index, false when it was there.
-- The caller sets statement_timeout and lock_timeout in its own
-- transaction (SET LOCAL); they apply here because the function does not
-- set its own.
CREATE OR REPLACE FUNCTION gg_create_observation_text_index(p_name text, p_field text, p_scope text)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_existed boolean;
BEGIN
  IF p_name IS NULL
     OR length(p_name) > 63
     OR p_name !~ '^idx_(ggs_[a-f0-9]{16}_[a-f0-9]{16}|geo_[a-f0-9]{1,32}_[a-zA-Z0-9_]{1,50})$' THEN
    RAISE EXCEPTION 'gg_create_observation_text_index: unsupported index name' USING ERRCODE = '22023';
  END IF;
  IF p_field IS NULL
     OR length(p_field) = 0
     OR length(p_field) > 200
     OR strpos(p_field, chr(92)) > 0
     OR p_field ~ '[\u0001-\u001f\u007f]' THEN
    RAISE EXCEPTION 'gg_create_observation_text_index: unsupported field name' USING ERRCODE = '22023';
  END IF;
  IF NOT gg_ddl_scope_allowed(p_scope) THEN
    RAISE EXCEPTION 'gg_create_observation_text_index: not permitted for this layer' USING ERRCODE = '42501';
  END IF;
  -- A search index name is derived from its scope and field, so a caller
  -- cannot park an index under another layer's name.
  IF p_name LIKE 'idx_ggs\_%'
     AND p_name <> 'idx_ggs_' || left(md5(p_scope), 16) || '_' || left(md5(p_field), 16) THEN
    RAISE EXCEPTION 'gg_create_observation_text_index: name does not match the layer and field' USING ERRCODE = '22023';
  END IF;

  v_existed := to_regclass(format('public.%I', p_name)) IS NOT NULL;
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I ON public.observation USING gin ((attrs->>%L) gin_trgm_ops) WHERE scope = %L',
    p_name, p_field, p_scope
  );
  RETURN NOT v_existed;
END
$$;

-- Drop one such index ------------------------------------------------------
-- Returns true when an index was dropped, false when none by that name
-- existed. The scope is read back from the index's own predicate, so a
-- caller cannot drop another org's index by guessing its name.
CREATE OR REPLACE FUNCTION gg_drop_observation_index(p_name text)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_found boolean;
  v_pred  text;
  v_scope text;
BEGIN
  IF p_name IS NULL
     OR length(p_name) > 63
     OR p_name !~ '^idx_(ggs_[a-f0-9]{16}_[a-f0-9]{16}|geo_[a-f0-9]{1,32}_[a-zA-Z0-9_]{1,50})$' THEN
    RAISE EXCEPTION 'gg_drop_observation_index: unsupported index name' USING ERRCODE = '22023';
  END IF;

  SELECT true, pg_get_expr(i.indpred, i.indrelid)
    INTO v_found, v_pred
  FROM pg_class c
  JOIN pg_index i ON i.indexrelid = c.oid
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relname = p_name
    AND i.indrelid = 'public.observation'::regclass;
  IF v_found IS NOT TRUE THEN
    RETURN false;
  END IF;

  v_scope := substring(v_pred FROM '''(data_layer:[^'']+)''');
  IF v_scope IS NULL THEN
    -- Not shaped like ours: only a login the policies do not bind may drop it.
    IF NOT (gg_ddl_unrestricted_caller()
            AND coalesce(nullif(current_setting('gratis.ctx', true), ''), 'none') = 'none') THEN
      RAISE EXCEPTION 'gg_drop_observation_index: not permitted for this index' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT gg_ddl_scope_allowed(v_scope) THEN
    RAISE EXCEPTION 'gg_drop_observation_index: not permitted for this layer' USING ERRCODE = '42501';
  END IF;

  EXECUTE format('DROP INDEX IF EXISTS public.%I', p_name);
  RETURN true;
END
$$;

-- Nobody but the logins the create-db-roles script names (and the owner)
-- calls these. create-db-roles.sh grants EXECUTE on every function to the
-- app and system logins.
REVOKE ALL ON FUNCTION gg_ddl_unrestricted_caller() FROM PUBLIC;
REVOKE ALL ON FUNCTION gg_ddl_scope_allowed(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION gg_create_observation_text_index(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION gg_drop_observation_index(text) FROM PUBLIC;
