-- Per sign-in method settings for the provider account check (switch and per-person limit), keyed by the method alias.
ALTER TABLE "organization" ADD COLUMN "provider_checks" JSONB;
