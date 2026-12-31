-- What the portal expects a SAML sign-in method to be, kept apart from Keycloak so a change made there shows up.
CREATE TABLE "provider_saml_pin" (
  "org_id" UUID NOT NULL,
  "alias" TEXT NOT NULL,
  "entity_id" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_saml_pin_pkey" PRIMARY KEY ("org_id", "alias")
);

ALTER TABLE "provider_saml_pin" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_saml_pin_org" ON "provider_saml_pin"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
