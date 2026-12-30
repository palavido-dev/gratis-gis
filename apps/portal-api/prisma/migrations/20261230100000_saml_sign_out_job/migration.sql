ALTER TABLE "provider_saml_sign_out"
  ADD COLUMN "sign_out_started_at" TIMESTAMPTZ(6),
  ADD COLUMN "sign_out_finished_at" TIMESTAMPTZ(6),
  ADD COLUMN "sign_out_total" INTEGER,
  ADD COLUMN "sign_out_done" INTEGER,
  ADD COLUMN "sign_out_failed" INTEGER,
  ADD COLUMN "sign_out_worker" UUID,
  ADD COLUMN "sign_out_error" TEXT;
