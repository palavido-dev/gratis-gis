-- One replay of a rotated refresh token inside the grace window is allowed
-- (a lost response); a second ends the grant.
ALTER TABLE "oauth_token" ADD COLUMN "replayed_at" TIMESTAMPTZ(6);
