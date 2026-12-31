ALTER TABLE "provider_saml_pin"
  ADD COLUMN "metadata_url" TEXT,
  ADD COLUMN "fetch_ok_at" TIMESTAMPTZ(6),
  ADD COLUMN "unreachable_since" TIMESTAMPTZ(6),
  ADD COLUMN "unreachable_mailed_at" TIMESTAMPTZ(6),
  ADD COLUMN "pending_certs" JSONB,
  ADD COLUMN "pending_seen_at" TIMESTAMPTZ(6),
  ADD COLUMN "pending_mailed_at" TIMESTAMPTZ(6),
  ADD COLUMN "pending_reminded_at" TIMESTAMPTZ(6);
