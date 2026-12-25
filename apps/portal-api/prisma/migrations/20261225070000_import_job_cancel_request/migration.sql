-- Cancelling a running import is a request. The worker sets the job to cancelled only once it has really
-- stopped, and records copy_committed_at under the job row lock, in the copy's own transaction, just before it
-- commits, so a cancel that arrives after that point changes nothing.
ALTER TABLE "import_job"
  ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(6),
  ADD COLUMN "copy_committed_at" TIMESTAMPTZ(6),
  ADD COLUMN "commit_info" JSONB,
  ADD COLUMN "warning" TEXT;
