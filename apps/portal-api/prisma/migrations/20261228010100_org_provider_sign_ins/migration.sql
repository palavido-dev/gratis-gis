-- Hand-written, in the style of the surrounding migrations.
--
-- Per sign-in method: when its identity (client ID, addresses, secret) last changed and when the portal last
-- accepted a sign-in through it, so Admin > Sign-in can tell a tested method from an untested one.
ALTER TABLE "organization" ADD COLUMN "provider_sign_ins" JSONB;
