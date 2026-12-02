-- Make the ObjectID trigger independent of search_path.
--
-- observation_assign_oid() named feature_oid without a schema. A restore
-- (pg_restore, which runs with an empty search_path) that has the trigger
-- in place while it copies observation rows failed on every partition
-- holding data with: relation "feature_oid" does not exist. The trigger
-- body now names public.feature_oid, and the function pins its own
-- search_path so it behaves the same whoever fires it.
CREATE OR REPLACE FUNCTION public.observation_assign_oid() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.feature_oid WHERE scope = NEW.scope AND entity = NEW.entity
  ) THEN
    INSERT INTO public.feature_oid (scope, entity)
    VALUES (NEW.scope, NEW.entity)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;
