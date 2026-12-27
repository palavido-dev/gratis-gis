-- A submission is mirrored into its paired layer in two parts: the parent row, then one row per repeat entry.
-- mirrored_at is set only when both parts are in, so a submission whose repeat rows failed to write is still
-- found by the repair pass. Rows that exist before this column are null and are checked once by that pass
-- (inside its seven day window), which writes only rows that never existed. Rows older than the window keep
-- a null mirrored_at for good; nothing reads them.
ALTER TABLE "form_submission" ADD COLUMN "mirrored_at" TIMESTAMPTZ(6);
