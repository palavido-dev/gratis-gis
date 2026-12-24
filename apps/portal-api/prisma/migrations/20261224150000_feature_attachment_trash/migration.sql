-- Files a move's clean-up removed wait here for 7 days before the stored object is deleted, so the
-- removal can be undone. The row carries everything needed to put the file back. No foreign key on
-- purpose: a purged item must not take its waiting objects with it before the sweep deletes them.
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
  "created_at"    TIMESTAMPTZ NOT NULL,
  "created_by"    UUID NOT NULL,
  "copy_job_id"   UUID,
  "sha256"        TEXT,
  "deleted_at"    TIMESTAMPTZ NOT NULL DEFAULT now(),
  "deleted_by"    UUID NOT NULL
);
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_deleted_idx" ON "feature_attachment_trash" ("deleted_at");
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_key_idx" ON "feature_attachment_trash" ("storage_key");
CREATE INDEX IF NOT EXISTS "feature_attachment_trash_layer_idx" ON "feature_attachment_trash" ("item_id", "layer_id");
