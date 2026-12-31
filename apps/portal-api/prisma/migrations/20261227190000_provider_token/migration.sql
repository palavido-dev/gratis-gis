-- The refresh token a person's identity provider gave at sign-in, encrypted, so the portal can ask the provider
-- whether the account is still on. Unused until the provider check is turned on.
CREATE TABLE "provider_token" (
  "user_id" UUID NOT NULL,
  "org_id" UUID NOT NULL,
  "alias" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  "iv" TEXT NOT NULL,
  "last_ok_at" TIMESTAMPTZ(6),
  "last_try_at" TIMESTAMPTZ(6),
  "last_state" TEXT NOT NULL DEFAULT 'new',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_token_pkey" PRIMARY KEY ("user_id"),
  CONSTRAINT "provider_token_user_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "provider_token_org_idx" ON "provider_token"("org_id");

ALTER TABLE "provider_token" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_token_org" ON "provider_token"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

-- The sign-in app's client secret for one sign-in method, encrypted.
CREATE TABLE "provider_check_secret" (
  "org_id" UUID NOT NULL,
  "alias" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  "iv" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_check_secret_pkey" PRIMARY KEY ("org_id", "alias")
);

ALTER TABLE "provider_check_secret" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_check_secret_org" ON "provider_check_secret"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
