-- When a sign-in app's client secret ends, as the admin entered it, and which warning emails have gone for that date.
CREATE TABLE "provider_secret_expiry" (
  "org_id" UUID NOT NULL,
  "alias" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "expires_on" DATE NOT NULL,
  "warned_30_for" DATE,
  "warned_7_for" DATE,
  "warned_expired_for" DATE,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_secret_expiry_pkey" PRIMARY KEY ("org_id", "alias", "kind"),
  CONSTRAINT "provider_secret_expiry_kind_chk" CHECK ("kind" IN ('signin', 'check'))
);

ALTER TABLE "provider_secret_expiry" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_secret_expiry_org" ON "provider_secret_expiry"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
