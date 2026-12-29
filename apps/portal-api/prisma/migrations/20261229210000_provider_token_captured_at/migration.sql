-- When the portal took the stored provider token, so a person who signs in again later gets a fresh copy before the check uses it.
ALTER TABLE "provider_token" ADD COLUMN "captured_at" TIMESTAMPTZ(6);
