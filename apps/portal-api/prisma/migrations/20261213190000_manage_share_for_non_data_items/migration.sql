-- An edit share used to let its holder change the item itself. From now on
-- an edit share covers a data layer's records only, and changing settings,
-- schema or configuration takes a Manage share (the admin tier). Edit shares
-- on every other item type become Manage so that co-authoring an owner
-- already chose keeps working. Edit shares on data layers stay as they are.
UPDATE "item_share" AS s
SET "permission" = 'admin'
FROM "item" AS i
WHERE s."item_id" = i."id"
  AND s."permission" = 'edit'
  AND i."type"::text <> 'data-layer';
