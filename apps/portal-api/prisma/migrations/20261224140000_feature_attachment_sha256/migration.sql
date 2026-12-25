-- Hand-written, in the style of the surrounding migrations.
--
-- The SHA-256 of an attachment's bytes (64 lowercase hex characters), when the client that uploaded it said
-- what it was. A move to the portal keeps a ledger keyed by (feature id, sha256) so a second run, another
-- machine or a lost cache cannot upload the same file twice. It is the uploader's word and is never used to
-- decide what to delete. Null for every attachment that exists today.

ALTER TABLE "feature_attachment" ADD COLUMN IF NOT EXISTS "sha256" TEXT;
