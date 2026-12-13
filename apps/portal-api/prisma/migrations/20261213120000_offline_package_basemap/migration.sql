-- Offline areas can carry more than the default streets map: one package
-- per (area, basemap). basemap_id names the basemap item the package was
-- built from; null is the default streets map, as before. kind says
-- whether the archive holds vector or raster tiles.
ALTER TABLE "offline_package"
  ADD COLUMN IF NOT EXISTS "basemap_id" UUID,
  ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'vector';

-- One active build per area per basemap (was per area).
DROP INDEX IF EXISTS "offline_package_one_active_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "offline_package_one_active_idx"
  ON "offline_package" ("item_id", "area_id", COALESCE("basemap_id", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "status" IN ('queued', 'building');
