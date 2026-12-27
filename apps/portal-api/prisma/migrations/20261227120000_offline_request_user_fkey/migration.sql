-- An offline area request names the person who made it. Without a key, a removed person left their rows behind.
DELETE FROM "offline_request" r
WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = r."user_id");

ALTER TABLE "offline_request"
  ADD CONSTRAINT "offline_request_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "offline_request_user_idx" ON "offline_request" ("user_id");
