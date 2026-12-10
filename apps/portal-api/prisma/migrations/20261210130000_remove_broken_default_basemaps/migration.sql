-- Remove the built-in basemaps that no longer work, from existing orgs.
--
--   positron, voyager, dark-matter  Carto stamps "API KEY REQUIRED" on
--                                   every tile served without a key.
--   usgs-imagery-topo               USGS retired the service on
--                                   2026-11-16 (tiles come back blank).
--
-- Only an UNTOUCHED seeded copy is removed: same tile URL as the seed,
-- no stored provider key. An org that edited the item (for example to
-- add its own Carto key) keeps it.
--
-- Anything that pointed at a removed basemap is repointed first, so
-- nothing is left naming a deleted item: maps (data_json.basemap) and
-- every other item that holds the basemap's id (dashboards, apps,
-- field collections' maps and so on) get the org's OpenStreetMap seed.
-- Orgs with no live OpenStreetMap seed are skipped entirely; the
-- runtime fallback (pickDefaultBasemap) still covers them.
--
-- The removed items are soft-deleted (deleted_at), so an admin can
-- restore one from the trash.

CREATE TEMP TABLE _dead_basemaps ON COMMIT DROP AS
SELECT d."id" AS dead_id, o."id" AS osm_id, d."org_id"
FROM "item" d
JOIN LATERAL (
  SELECT i."id"
  FROM "item" i
  WHERE i."org_id" = d."org_id"
    AND i."type" = 'basemap'::"ItemType"
    AND i."deleted_at" IS NULL
    AND i."data_json"->>'seededKey' = 'osm'
  ORDER BY i."created_at" ASC
  LIMIT 1
) o ON TRUE
WHERE d."type" = 'basemap'::"ItemType"
  AND d."deleted_at" IS NULL
  AND d."data_json" ? 'seededKey'
  AND NOT (d."data_json" ? 'keyed')
  AND (
    (d."data_json"->>'seededKey' = 'positron'
       AND d."data_json"->>'tileUrl' = 'https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png')
    OR (d."data_json"->>'seededKey' = 'voyager'
       AND d."data_json"->>'tileUrl' = 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png')
    OR (d."data_json"->>'seededKey' = 'dark-matter'
       AND d."data_json"->>'tileUrl' = 'https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png')
    OR (d."data_json"->>'seededKey' = 'usgs-imagery-topo'
       AND d."data_json"->>'tileUrl' = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/{z}/{y}/{x}')
  );

-- Repoint every item in the same org that holds a removed basemap's id
-- as a quoted string anywhere in its data (basemap, basemapIds, nested
-- dashboard or app config). updated_at moves so clients refetch.
UPDATE "item" m
SET "data_json" = replace(m."data_json"::text, '"' || x.dead_id::text || '"', '"' || x.osm_id::text || '"')::jsonb,
    "updated_at" = NOW()
FROM _dead_basemaps x
WHERE m."org_id" = x."org_id"
  AND m."id" <> x.dead_id
  AND m."data_json"::text LIKE '%"' || x.dead_id::text || '"%';

UPDATE "item" i
SET "deleted_at" = NOW(), "updated_at" = NOW()
FROM _dead_basemaps x
WHERE i."id" = x.dead_id;
