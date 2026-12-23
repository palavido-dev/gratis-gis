-- Provider sign-in only, for an install that serves one organization.
-- sign_in_provider_only is the alias of the one sign-in method people must
-- use (null = off). break_glass_user_id names the local admin who may still
-- use a password, and break_glass_allowed_ips optionally limits where that
-- account may sign in from. The columns sit on the organization row the
-- sign-in already reads, so no new table and no new policy.
ALTER TABLE "organization" ADD COLUMN "sign_in_provider_only" TEXT;
ALTER TABLE "organization" ADD COLUMN "break_glass_user_id" UUID;
ALTER TABLE "organization" ADD COLUMN "break_glass_allowed_ips" JSONB;
