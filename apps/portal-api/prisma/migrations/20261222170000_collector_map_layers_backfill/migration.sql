-- Record, for each data collection that uses a map and has no record yet, the
-- sublayers its map draws. Without the record a collection grants collectors
-- nothing, so this runs with the upgrade, before the API takes any field write.
-- The same statement runs at boot as a safety net; it only touches collections
-- that still have no record, so running both is harmless.
UPDATE item i
SET data_json = jsonb_set(
  i.data_json,
  '{collectorMapLayers}',
  COALESCE((
    SELECT jsonb_agg(DISTINCT (l->'source'->>'itemId') || '|' || COALESCE(l->'source'->>'layerKey', ''))
    FROM item m,
      jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.data_json->'layers') = 'array' THEN m.data_json->'layers' ELSE '[]'::jsonb END
      ) l
    WHERE m.id = CASE WHEN i.data_json->>'mapId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (i.data_json->>'mapId')::uuid END
      AND m.org_id = i.org_id
      AND l->'source'->>'kind' = 'data-layer'
      AND l->'source'->>'itemId' IS NOT NULL
  ), '[]'::jsonb)
)
WHERE i.type = 'data-collection'
  AND jsonb_typeof(i.data_json) = 'object'
  AND COALESCE(i.data_json->>'mapId', '') <> ''
  AND NOT (i.data_json ? 'collectorMapLayers');
