-- When everyone on a SAML method was last signed out. Apart from the trust record on purpose.
CREATE TABLE "provider_saml_sign_out" (
  "org_id" UUID NOT NULL,
  "alias" TEXT NOT NULL,
  "signed_out_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "provider_saml_sign_out_pkey" PRIMARY KEY ("org_id", "alias")
);

ALTER TABLE "provider_saml_sign_out" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_saml_sign_out_org" ON "provider_saml_sign_out"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
