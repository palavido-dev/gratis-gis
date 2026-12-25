-- Each upload grant now records how many bytes it was issued for and when it stops being usable,
-- so a person's open large uploads can be capped by size (#1896).
ALTER TABLE "storage_upload_grant"
  ADD COLUMN "size_bytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + interval '10 minutes');
