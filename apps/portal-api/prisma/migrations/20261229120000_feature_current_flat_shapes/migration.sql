-- Hand-written, in the style of the surrounding migrations.
--
-- feature_current (migration 20261210100000) was created as geometry(Geometry, 4326), and that typmod refuses
-- a shape with a height (Z) or a measure (M). The log it is built from (observation) does not refuse them
-- (migration 20260510140000), so one such row made the whole write fail, and made a rebuild of the table from
-- the log fail too. A KML written by Google Earth carries a height on every position, so this hit ordinary
-- imports (v2.2.0 onward).
--
-- Layers hold flat shapes for now (plan/z-m-values.md). The writers cut heights before they reach the log; this
-- is the net under them for the rows already in the log and for any writer that was missed: the typmod goes,
-- and a trigger cuts the third and fourth ordinate on the way into the table. The log is not touched.
--
-- Without USING the column type change does not rewrite the rows. The two GiST indexes on it are rebuilt, which
-- holds the table for as long as that takes (seconds for a million shapes).

-- Migrations run as the app login, whose 30 second statement limit the index rebuild can pass on a very large
-- table. Written to be safe to run again.
SET statement_timeout = 0;

-- A trigger that names the column blocks the type change, so a second run drops it first.
DROP TRIGGER IF EXISTS feature_current_flat_geom ON feature_current;
ALTER TABLE feature_current ALTER COLUMN geom TYPE geometry;

-- The typmod also held the SRID; keep that rule as a constraint. NOT VALID then VALIDATE keeps the long scan
-- from holding the strongest lock.
ALTER TABLE feature_current DROP CONSTRAINT IF EXISTS feature_current_geom_srid_4326_check;
ALTER TABLE feature_current
  ADD CONSTRAINT feature_current_geom_srid_4326_check
    CHECK (geom IS NULL OR public.ST_SRID(geom) = 4326) NOT VALID;
ALTER TABLE feature_current VALIDATE CONSTRAINT feature_current_geom_srid_4326_check;

CREATE OR REPLACE FUNCTION public.feature_current_flat_geom()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog'
AS $$
BEGIN
  NEW.geom := public.ST_Force2D(NEW.geom);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.feature_current_flat_geom() FROM PUBLIC;

-- Only a row that has a height or a measure runs the function.
DROP TRIGGER IF EXISTS feature_current_flat_geom ON feature_current;
CREATE TRIGGER feature_current_flat_geom
  BEFORE INSERT OR UPDATE OF geom ON feature_current
  FOR EACH ROW
  WHEN (NEW.geom IS NOT NULL AND public.ST_Zmflag(NEW.geom) <> 0)
  EXECUTE FUNCTION public.feature_current_flat_geom();

RESET statement_timeout;
