-- Hand-written, in the style of the surrounding migrations.
--
-- Where a data layer's data came from (an SDE or file geodatabase feature class), as a keyed
-- fingerprint. The ArcGIS Pro add-in uses it to find a layer that was already published, so a
-- second map reuses it. See the ItemSourceFingerprint model.
--
-- Its own table, not a column on item: item rows are sent to clients whole, and this value must
-- never be. Nothing reads it back out; the only use is "which of my visible items has this one".

CREATE TABLE IF NOT EXISTS "item_source_fingerprint" (
  "item_id"     UUID           NOT NULL,
  "org_id"      UUID           NOT NULL,
  "fingerprint" TEXT           NOT NULL,
  "key_id"      TEXT           NOT NULL DEFAULT '',
  "set_by"      UUID,
  -- When the data was copied from its source: the moment the add-in recorded it, right after the import finished.
  "copied_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "item_source_fingerprint_pkey" PRIMARY KEY ("item_id"),
  CONSTRAINT "item_source_fingerprint_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "item_source_fingerprint_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "item_source_fingerprint_org_id_fingerprint_idx"
  ON "item_source_fingerprint" ("org_id", "fingerprint");

-- Row-level security, as for every org table.
ALTER TABLE "item_source_fingerprint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "item_source_fingerprint_org" ON "item_source_fingerprint"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
