-- A removed SAML method keeps its row, marked, so its short name is never given out again. People's sessions and
-- "signed in through" records can outlive the method, and a new method under the same name would inherit them.
ALTER TABLE "provider_saml_pin" ADD COLUMN "removed_at" TIMESTAMPTZ(6);
