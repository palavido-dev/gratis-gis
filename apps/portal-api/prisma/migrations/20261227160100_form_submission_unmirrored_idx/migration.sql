-- Index for the repair pass (forms.service.ts reconcileFormMirrors). Partial: only submissions whose
-- repeat rows are not yet confirmed written. At this point every existing row is NULL, so the first
-- build reads the whole table. That holds new submissions for the length of the build (reads continue).
--
-- A plain build, not CONCURRENTLY: the migration login has a 30 second statement limit, and a build cut
-- off half way would leave an invalid index that blocks the next upgrade. So the limit is turned off for
-- this connection first, the same way other migrations that do long work handle it, and put back after.
SET statement_timeout = 0;
CREATE INDEX IF NOT EXISTS "form_submission_unmirrored_idx" ON "form_submission" ("created_at") WHERE "mirrored_at" IS NULL;
RESET statement_timeout;
