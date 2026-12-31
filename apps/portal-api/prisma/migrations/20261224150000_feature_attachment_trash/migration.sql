-- Files a move's clean-up removed wait here for 7 days before the stored object is deleted, so the
-- removal can be undone. The row carries everything needed to put the file back. The rows go with their
-- item at once (file names and user ids must not outlive it); the objects then follow the same path as any
-- attachment of a purged item.
CREATE TABLE IF NOT EXISTS "feature_attachment_trash" (
  "id"            UUID PRIMARY KEY,
  "org_id"        UUID NOT NULL,
  "item_id"       UUID NOT NULL,
  "layer_id"      TEXT NOT NULL,
  "feature_id"    UUID NOT NULL,
  "file_name"     TEXT NOT NULL,
  "mime"          TEXT NOT NULL,
  "size_bytes"    INTEGER NOT NULL,
  "storage_key"   TEXT NOT NULL,
  "storage_url"   TEXT NOT NULL,
  "created_at"    TIMESTAMP(3) NOT NULL,
  "created_by"    UUID NOT NULL,
  "copy_job_id"   UUID,
  "sha256"        TEXT,
  "deleted_at"    TIMESTAMP(3) NOT NULL DEFAULT now(),
  "deleted_by"    UUID NOT NULL,
  CONSTRAINT "feature_attachment_trash_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_deleted_idx" ON "feature_attachment_trash" ("deleted_at");
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_key_idx" ON "feature_attachment_trash" ("storage_key");
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_layer_idx" ON "feature_attachment_trash" ("item_id", "layer_id");

-- Locked to the org like every table that carries an org id.
ALTER TABLE "feature_attachment_trash" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "feature_attachment_trash_org" ON "feature_attachment_trash"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
