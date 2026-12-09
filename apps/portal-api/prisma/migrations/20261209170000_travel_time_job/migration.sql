-- Hand-written, in the style of the surrounding migrations.
--
-- Travel time batch jobs (#1359): a signed-in person sends up to 200
-- places and gets one new polygon layer of travel time areas back. The
-- request is a row here; portal-worker draws the areas a couple at a
-- time (so a batch never takes the routing engine from people using
-- What's Here), keeps the progress on the row, and hands the result to
-- the normal import queue. `params` holds the places and the settings.

CREATE TABLE IF NOT EXISTS "travel_time_job" (
  "id"             UUID           NOT NULL DEFAULT gen_random_uuid(),
  "org_id"         UUID           NOT NULL,
  "user_id"        UUID           NOT NULL,
  "state"          TEXT           NOT NULL DEFAULT 'queued',
  "params"         JSONB          NOT NULL DEFAULT '{}',
  "target_item_id" UUID,
  "total"          INTEGER        NOT NULL DEFAULT 0,
  "processed"      INTEGER        NOT NULL DEFAULT 0,
  "drawn"          INTEGER        NOT NULL DEFAULT 0,
  "skipped"        JSONB          NOT NULL DEFAULT '{}',
  "error"          TEXT,
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at"     TIMESTAMPTZ(6),
  "finished_at"    TIMESTAMPTZ(6),
  "heartbeat_at"   TIMESTAMPTZ(6),
  CONSTRAINT "travel_time_job_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "travel_time_job_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Serves the worker's claim poll.
CREATE INDEX IF NOT EXISTS "travel_time_job_state_created_idx"
  ON "travel_time_job" ("state", "created_at");
-- Serves the per-person list.
CREATE INDEX IF NOT EXISTS "travel_time_job_org_created_idx"
  ON "travel_time_job" ("org_id", "created_at");

-- One batch at a time per organization. Prisma has no syntax for
-- partial indexes, so this is invisible to schema.prisma. It also
-- makes a double click safe.
CREATE UNIQUE INDEX IF NOT EXISTS "travel_time_job_one_active_idx"
  ON "travel_time_job" ("org_id")
  WHERE "state" IN ('queued', 'running', 'cancel_requested');

ALTER TABLE "travel_time_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "travel_time_job_org" ON "travel_time_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
