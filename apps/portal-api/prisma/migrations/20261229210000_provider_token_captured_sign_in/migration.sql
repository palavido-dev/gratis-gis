-- The provider sign-in (its auth_time) the stored provider token was taken for, so a person who signs in again later gets a fresh copy before the check uses it.
ALTER TABLE "provider_token" ADD COLUMN "captured_sign_in_at" TIMESTAMPTZ(6);
-- Sessions that began before this time were ended because the provider revoked them; an access token from one of them is refused until it expires.
ALTER TABLE "provider_token" ADD COLUMN "sessions_cut_before" TIMESTAMPTZ(6);
