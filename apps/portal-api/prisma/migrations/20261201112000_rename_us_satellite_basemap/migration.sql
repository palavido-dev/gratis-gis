-- #854: the seeded "Satellite" basemap is USGS imagery and covers the
-- United States only. Rename it so it says so. The item id and the
-- `seededKey` marker stay the same, so saved maps keep resolving it.
-- Only rows an admin has not renamed are touched.
UPDATE "item"
SET "title" = 'Satellite (US only)',
    "description" = 'USGS National Map aerial imagery. US coverage only. For other regions, add a worldwide imagery basemap with your own provider key.'
WHERE "type" = 'basemap'
  AND "data_json"->>'seededKey' = 'satellite'
  AND "title" = 'Satellite'
  AND "deleted_at" IS NULL;
