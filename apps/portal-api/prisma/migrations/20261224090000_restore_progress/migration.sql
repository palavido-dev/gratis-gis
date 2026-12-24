-- Hand-written, in the style of the surrounding migrations.
--
-- Restore to a time: a run is "stuck" when it has made no progress for a
-- while, not when it began long ago, so a long restore or undo that is still
-- working is never taken over. Each chunk stamps the run.

ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "last_progress_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;
