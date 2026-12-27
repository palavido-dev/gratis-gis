-- Index for the repair pass (forms.service.ts reconcileFormMirrors). Built CONCURRENTLY so a large
-- form_submission table keeps taking submissions while it builds. This file must hold this one statement
-- alone: CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and Prisma sends a file with
-- several statements as one block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "form_submission_unmirrored_idx" ON "form_submission" ("created_at") WHERE "mirrored_at" IS NULL;
