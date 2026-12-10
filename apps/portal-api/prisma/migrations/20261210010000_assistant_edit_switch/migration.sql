-- Hand-written, in the style of the surrounding migrations.
--
-- Lets an org allow connected AI assistants to PLAN edits of existing
-- data. Off by default, separate from the read and create switches.
-- A plan changes nothing; the person approves it in the portal.

ALTER TABLE "organization"
  ADD COLUMN IF NOT EXISTS "assistant_edit_enabled" BOOLEAN NOT NULL DEFAULT false;
