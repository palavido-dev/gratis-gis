-- A claim token fences a bulk edit run: the worker that holds the current
-- token may beat, write progress and finish; a worker that lost the batch
-- to a takeover stops at its next chunk. run_started_at is set once, at the
-- first claim, so the run time limit cannot restart on a takeover.
ALTER TABLE "assistant_edit_batch" ADD COLUMN IF NOT EXISTS "claim_token" UUID;
ALTER TABLE "assistant_edit_batch" ADD COLUMN IF NOT EXISTS "run_started_at" TIMESTAMPTZ(6);
