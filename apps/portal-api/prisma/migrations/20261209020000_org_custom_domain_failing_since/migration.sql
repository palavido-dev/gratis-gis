-- Hand-written, in the style of the surrounding migrations.
--
-- When a verified custom address first failed its DNS check for a
-- definite reason (the record is gone or points elsewhere). Cleared by
-- the next passing check. A verified address that stays failing past
-- the grace period is set to failed, which frees the name for whoever
-- really owns it now (only one org may hold a name as verified).
ALTER TABLE "org_custom_domain" ADD COLUMN IF NOT EXISTS "failing_since" TIMESTAMPTZ(6);
