-- Hand-written, in the style of the surrounding migrations.
--
-- Bulk edits an assistant (or the portal on its behalf) runs on an
-- existing data layer: one batch row per operation, one journal row per
-- feature it wrote, kept so the operation can be undone. grant_id,
-- user_id and the batch ids are plain columns, not foreign keys to
-- grants, because grants are hard-deleted and the record of what a
-- batch changed has to outlive them (design note, plan/assistant-edit-tools-design.md).

CREATE TABLE IF NOT EXISTS "assistant_edit_batch" (
  "id"              UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"          UUID NOT NULL,
  "user_id"         UUID NOT NULL,
  "grant_id"        UUID,
  "client_label"    TEXT,
  "item_id"         UUID NOT NULL,
  "layer_key"       TEXT NOT NULL,
  -- add_field, calculate_field, update_where, map_values
  "kind"            TEXT NOT NULL,
  -- planned, awaiting_review, running, applied, partial, undone, discarded, expired, failed, cancelled
  "status"          TEXT NOT NULL DEFAULT 'planned',
  -- review or auto: how the batch was (or would be) approved
  "mode"            TEXT NOT NULL DEFAULT 'review',
  -- the operation as validated, for the plan hash and for apply
  "operation"       JSONB NOT NULL,
  "plan_hash"       TEXT NOT NULL,
  -- instant the plan read the layer; apply, resume and undo planning read as of it
  "plan_as_of"      TIMESTAMPTZ(6) NOT NULL,
  "schema_hash"     TEXT NOT NULL,
  "counts"          JSONB NOT NULL DEFAULT '{}'::jsonb,
  "summary"         JSONB NOT NULL DEFAULT '{}'::jsonb,
  "rows_total"      INTEGER NOT NULL DEFAULT 0,
  "rows_done"       INTEGER NOT NULL DEFAULT 0,
  "error_message"   TEXT,
  "request_id"      TEXT,
  "parent_batch_id" UUID,
  "heartbeat_at"    TIMESTAMPTZ(6),
  "expires_at"      TIMESTAMPTZ(6) NOT NULL,
  "created_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "applied_at"      TIMESTAMPTZ(6),
  "undone_at"       TIMESTAMPTZ(6),
  CONSTRAINT "assistant_edit_batch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "assistant_edit_batch_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "assistant_edit_batch_org_id_created_at_idx"
  ON "assistant_edit_batch" ("org_id", "created_at");
CREATE INDEX IF NOT EXISTS "assistant_edit_batch_item_id_layer_key_idx"
  ON "assistant_edit_batch" ("item_id", "layer_key");
CREATE INDEX IF NOT EXISTS "assistant_edit_batch_user_id_created_at_idx"
  ON "assistant_edit_batch" ("user_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "assistant_edit_batch_grant_id_request_id_key"
  ON "assistant_edit_batch" ("grant_id", "request_id");
-- One running bulk job per layer.
CREATE UNIQUE INDEX IF NOT EXISTS "assistant_edit_batch_one_running_per_layer"
  ON "assistant_edit_batch" ("item_id", "layer_key") WHERE "status" = 'running';

-- The undo journal: per feature written, the old value of only the
-- fields the operation touched, and the log head before and after, so
-- undo restores a row only if nobody has edited it since.
CREATE TABLE IF NOT EXISTS "assistant_edit_row" (
  "batch_id"    UUID NOT NULL,
  "org_id"      UUID NOT NULL,
  "entity"      UUID NOT NULL,
  "head_before" UUID,
  "after_obs"   UUID,
  -- {field: oldValue} for fields that held a value; a field that did not
  -- exist on the row is listed in "absent" instead
  "before"      JSONB NOT NULL DEFAULT '{}'::jsonb,
  "absent"      TEXT[] NOT NULL DEFAULT '{}',
  -- applied, restored, restore_skipped
  "status"      TEXT NOT NULL DEFAULT 'applied',
  CONSTRAINT "assistant_edit_row_pkey" PRIMARY KEY ("batch_id", "entity"),
  CONSTRAINT "assistant_edit_row_batch_id_fkey" FOREIGN KEY ("batch_id")
    REFERENCES "assistant_edit_batch" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "assistant_edit_row_org_id_idx" ON "assistant_edit_row" ("org_id");

ALTER TABLE "assistant_edit_batch" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "assistant_edit_batch_org" ON "assistant_edit_batch"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "assistant_edit_row" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "assistant_edit_row_org" ON "assistant_edit_row"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
