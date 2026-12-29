-- The provider sign-in (its auth_time) the stored provider token was taken for, so a person who signs in again later gets a fresh copy before the check uses it.
ALTER TABLE "provider_token" ADD COLUMN "captured_sign_in_at" TIMESTAMPTZ(6);
