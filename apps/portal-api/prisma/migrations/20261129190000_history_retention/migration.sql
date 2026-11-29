-- Per-organization edit history retention. Null keeps every version.
ALTER TABLE "org_entitlement" ADD COLUMN "history_retention_days" INTEGER;
