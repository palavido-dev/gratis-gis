-- Hand-written, in the style of the surrounding migrations.
--
-- An org admin can set the org's own daily AI call caps. Null means no
-- cap of the org's own; the server's env value is still a ceiling.
ALTER TABLE "org_ai_settings"
  ADD COLUMN IF NOT EXISTS "org_daily_calls" INTEGER,
  ADD COLUMN IF NOT EXISTS "user_daily_calls" INTEGER;
