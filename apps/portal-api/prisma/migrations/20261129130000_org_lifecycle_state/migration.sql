-- Organization lifecycle state (RB-12).
--
-- The `state` column itself arrived with the operator API (migration
-- 20261129120000, default 'active'). This adds when it last changed,
-- the operator's note, and a check that only a known state is stored.
-- Every existing organization is 'active', so nothing changes for it.
ALTER TABLE "organization"
  ADD COLUMN "state_changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "state_reason" TEXT,
  ADD CONSTRAINT "organization_state_check" CHECK (
    "state" IN ('provisioning', 'trial', 'active', 'read_only', 'suspended', 'deleting')
  );
