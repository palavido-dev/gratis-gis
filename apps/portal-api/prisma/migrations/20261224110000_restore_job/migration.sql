-- Hand-written, in the style of the surrounding migrations.
--
-- Restore to a time: restores and undos of more than 500 records run in the
-- background worker. A run now says which job owns it, when a worker took it,
-- and why it stopped; the chosen records of a queued restore are kept with
-- the run, so the search they came from may expire or close meanwhile.

ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "work" TEXT;
ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "work_claimed_at" TIMESTAMPTZ(6);
ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "note" TEXT;

-- The records a queued restore will write, as the search froze them. One row
-- per run, removed when the run ends.
CREATE TABLE IF NOT EXISTS "restore_run_pick" (
  "run_id"  UUID NOT NULL,
  "org_id"  UUID NOT NULL,
  "picked"  JSONB NOT NULL,
  CONSTRAINT "restore_run_pick_pkey" PRIMARY KEY ("run_id"),
  CONSTRAINT "restore_run_pick_run_id_fkey" FOREIGN KEY ("run_id")
    REFERENCES "restore_run" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "restore_run_pick_org_id_idx" ON "restore_run_pick" ("org_id");

ALTER TABLE "restore_run_pick" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "restore_run_pick_org" ON "restore_run_pick"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
