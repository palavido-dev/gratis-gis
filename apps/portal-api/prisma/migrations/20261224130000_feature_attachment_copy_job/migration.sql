-- Hand-written, in the style of the surrounding migrations.
--
-- Which copy job (a guarded replace import, such as a move to the portal) uploaded an attachment as part
-- of the copy. The guard that refuses a replace after edits ignores these attachments and only these, so
-- a move's own uploads do not look like someone editing the copy. Null for every attachment that exists
-- today and for every attachment a person adds. See the FeatureAttachment model.

ALTER TABLE "feature_attachment" ADD COLUMN IF NOT EXISTS "copy_job_id" UUID;
