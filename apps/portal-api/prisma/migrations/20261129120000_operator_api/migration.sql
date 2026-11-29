-- Operator interface: org lifecycle columns, provisioning steps and
-- the idempotency store.
--
-- Existing orgs take state 'active', so nothing changes for them.
ALTER TABLE "organization"
    ADD COLUMN "state" TEXT NOT NULL DEFAULT 'active',
    ADD COLUMN "plan" TEXT,
    ADD COLUMN "region" TEXT,
    ADD COLUMN "external_ref" TEXT,
    ADD COLUMN "owner_invite_sent_at" TIMESTAMPTZ(6);

CREATE TABLE "org_provisioning" (
    "org_id" UUID NOT NULL,
    "step" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "error" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_provisioning_pkey" PRIMARY KEY ("org_id", "step"),
    CONSTRAINT "org_provisioning_org_id_fkey" FOREIGN KEY ("org_id")
        REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "operator_request" (
    "key" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'in_progress',
    "org_id" UUID,
    "holder" TEXT,
    "response_code" INTEGER,
    "response" JSONB,
    "lease_until" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "operator_request_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "operator_request_created_idx" ON "operator_request"("created_at");
