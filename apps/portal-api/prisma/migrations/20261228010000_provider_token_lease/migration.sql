-- A short lease replaces the per-person advisory lock, so a check in progress holds no pooled connection.
ALTER TABLE "provider_token" ADD COLUMN "checking_until" TIMESTAMPTZ(6);
