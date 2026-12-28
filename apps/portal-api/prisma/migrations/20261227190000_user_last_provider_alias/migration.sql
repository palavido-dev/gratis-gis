-- The sign-in method (provider alias) a person last signed in through, empty for a password sign-in.
-- With "Require your identity provider" on, only admins who have signed in through it count as
-- working admins when groups would lower an admin.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "last_provider_alias" TEXT;
