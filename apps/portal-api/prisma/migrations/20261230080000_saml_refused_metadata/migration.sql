ALTER TABLE "provider_saml_pin" ADD COLUMN "refused_reason" TEXT, ADD COLUMN "refused_seen_at" TIMESTAMPTZ(6), ADD COLUMN "refused_mailed_at" TIMESTAMPTZ(6);
