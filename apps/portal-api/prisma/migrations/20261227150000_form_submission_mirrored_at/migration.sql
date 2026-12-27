-- A submission is mirrored into its paired layer in two parts: the parent row, then one row per repeat entry.
-- mirrored_at is set only when both parts are in, so a submission whose repeat rows failed to write is still
-- found by the repair pass. Rows that exist before this column are null and are checked once by that pass,
-- which only writes what is missing (every row id is derived from the submission id).
ALTER TABLE "form_submission" ADD COLUMN "mirrored_at" TIMESTAMPTZ(6);
CREATE INDEX "form_submission_unmirrored_idx" ON "form_submission" ("created_at") WHERE "mirrored_at" IS NULL;
