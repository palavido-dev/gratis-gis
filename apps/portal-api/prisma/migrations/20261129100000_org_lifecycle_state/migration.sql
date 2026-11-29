-- Organization lifecycle state (RB-12).
--
-- Default `active`, so every existing organization and every self-hosted
-- install keeps working exactly as before. Only a multi-org install
-- reads the column.
CREATE TYPE "OrgState" AS ENUM (
  'provisioning',
  'trial',
  'active',
  'read_only',
  'suspended',
  'deleting'
);

ALTER TABLE "organization"
  ADD COLUMN "state" "OrgState" NOT NULL DEFAULT 'active',
  ADD COLUMN "state_changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "state_reason" TEXT;
