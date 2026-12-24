-- Hand-written, in the style of the surrounding migrations.
--
-- Restore to a time: whoever may restore a layer may undo its restores, so a
-- run records who undid it, and when an undo began, so two undos cannot run
-- at once and a crashed one can be taken over later. Not a foreign key, like
-- user_id's sibling search_id: the name is only shown, and a person who is
-- removed should not take the history with them.

ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "undone_by" UUID;
ALTER TABLE "restore_run" ADD COLUMN IF NOT EXISTS "undo_started_at" TIMESTAMPTZ(6);
