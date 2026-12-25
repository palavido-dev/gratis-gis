-- A move's copy request can carry the run id of the move. A repeated request for the same layer, staged file and
-- run returns the job that already exists, so a lost answer never queues a second replace.
ALTER TABLE "import_job" ADD COLUMN "run_id" UUID;
CREATE INDEX "import_job_run_idx" ON "import_job" ("item_id", "layer_id", "run_id");
