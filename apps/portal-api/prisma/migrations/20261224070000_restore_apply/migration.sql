-- Hand-written, in the style of the surrounding migrations.
--
-- Restore to a time, the writer. A search can now be applied: a run holds
-- what was written (one row per record, including the ones left alone and
-- why) so the person can see the result and undo it. Design:
-- plan/restore-to-a-time/design.md (14.1, 14.6).
--
-- Searches also learn when they were last used and whether they were closed
-- to make room, so the per-organization limit can close only a search that
-- nobody is using and tell its owner why it is gone.

ALTER TABLE "restore_search" ADD COLUMN IF NOT EXISTS "last_used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "restore_search" ADD COLUMN IF NOT EXISTS "closed_at" TIMESTAMPTZ(6);
CREATE INDEX IF NOT EXISTS "restore_search_org_used_idx" ON "restore_search" ("org_id", "last_used_at");

-- One restore. Kept after the search it came from is gone, so Undo stays
-- available; removed with the item, the person or the organization.
CREATE TABLE IF NOT EXISTS "restore_run" (
  "id"                    UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"                UUID NOT NULL,
  "item_id"               UUID NOT NULL,
  "layer_key"             TEXT NOT NULL,
  "user_id"               UUID NOT NULL,
  -- the search it was made from (not a foreign key: searches expire)
  "search_id"             UUID,
  "from_time"             TIMESTAMPTZ(6) NOT NULL,
  "to_time"               TIMESTAMPTZ(6) NOT NULL,
  -- fields: undo the mistaken edits field by field; whole: put the record back as it was
  "mode"                  TEXT NOT NULL,
  "remove_added"          BOOLEAN NOT NULL DEFAULT false,
  "include_edited_after"  BOOLEAN NOT NULL DEFAULT false,
  -- applying, applied, partial (stopped early), undoing, undone
  "status"                TEXT NOT NULL DEFAULT 'applying',
  "counts"                JSONB NOT NULL DEFAULT '{}'::jsonb,
  "undo_counts"           JSONB,
  "created_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at"           TIMESTAMPTZ(6),
  "undone_at"             TIMESTAMPTZ(6),
  CONSTRAINT "restore_run_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restore_run_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restore_run_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restore_run_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "restore_run_item_layer_idx" ON "restore_run" ("item_id", "layer_key", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "restore_run_user_idx" ON "restore_run" ("user_id");
CREATE INDEX IF NOT EXISTS "restore_run_org_idx" ON "restore_run" ("org_id");

-- One record of a run: what was written, or why nothing was.
CREATE TABLE IF NOT EXISTS "restore_run_row" (
  "run_id"        UUID NOT NULL,
  "org_id"        UUID NOT NULL,
  "entity"        UUID NOT NULL,
  -- update, create, delete, or none (left alone)
  "action"        TEXT NOT NULL,
  -- why nothing was written (or why part was not): see restore-plan.ts
  "reason"        TEXT,
  -- fields the restore wrote, and fields it left because they changed again
  "fields"        TEXT[] NOT NULL DEFAULT '{}',
  "geometry"      BOOLEAN NOT NULL DEFAULT false,
  "left_fields"   TEXT[] NOT NULL DEFAULT '{}',
  "left_by"       TEXT,
  -- the record's head before the restore wrote, and the version it wrote
  "prev_obs"      UUID,
  "written_obs"   UUID,
  -- what undo did with it: undone, or skipped with a reason
  "undo_status"   TEXT,
  "undo_reason"   TEXT,
  CONSTRAINT "restore_run_row_pkey" PRIMARY KEY ("run_id", "entity"),
  CONSTRAINT "restore_run_row_run_id_fkey" FOREIGN KEY ("run_id")
    REFERENCES "restore_run" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "restore_run_row_org_id_idx" ON "restore_run_row" ("org_id");

ALTER TABLE "restore_run" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "restore_run_org" ON "restore_run"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "restore_run_row" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "restore_run_row_org" ON "restore_run_row"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
