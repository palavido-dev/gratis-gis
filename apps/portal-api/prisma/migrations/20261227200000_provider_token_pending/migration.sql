-- A person whose provider token has not been captured yet gets a row without a token, so their 72 hour clock has a start.
ALTER TABLE "provider_token" ALTER COLUMN "ciphertext" DROP NOT NULL;
ALTER TABLE "provider_token" ALTER COLUMN "iv" DROP NOT NULL;
