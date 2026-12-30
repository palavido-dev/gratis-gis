-- The preset a SAML method was added with, kept beside its pinned entity ID.
ALTER TABLE "provider_saml_pin" ADD COLUMN "preset" TEXT NOT NULL DEFAULT 'other';
