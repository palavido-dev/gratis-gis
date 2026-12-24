-- A deleted person's offline areas stayed and kept their packages alive (#1896).
-- Drop the rows that already outlived their person, then tie the column to the user.
DELETE FROM "offline_request" r WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = r."user_id");
ALTER TABLE "offline_request"
  ADD CONSTRAINT "offline_request_user_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
