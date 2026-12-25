-- A move's copy request can carry the run id of the move. A repeated request for the same layer, staged file and
-- run returns the job that already exists, so a lost answer never queues a second replace. Failed and cancelled
-- jobs do not count: trying again after one queues a new job. The unique index makes two requests at once
-- end with one job; the loser reads the winner's.
ALTER TABLE "import_job" ADD COLUMN "run_id" UUID;
CREATE UNIQUE INDEX "import_job_run_live_idx" ON "import_job" ("item_id", "layer_id", "staging_id", "run_id")
  WHERE "run_id" IS NOT NULL AND "status" IN ('queued', 'running', 'succeeded');
