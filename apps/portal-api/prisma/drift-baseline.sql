-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Known differences between the migration history and schema.prisma.
-- scripts/check-prisma-drift.sh fails when `prisma migrate diff` finds
-- a statement that is not listed here. Never hand-lift these into a
-- migration: each one would break something.
--
-- item.bbox_geom is a generated geometry column with a GiST index.
-- Prisma cannot declare generated columns.
-- observation is the partitioned observation log, managed by raw SQL
-- and pg_partman. It has no Prisma model on purpose.
-- ago_oauth_connection_org_host_unowned_key is a partial unique index
-- (one connection per host among rows with no owning org).
-- ago_export_job_one_active_per_org is a partial unique index (one
-- planning, queued or running export per org).
-- org_invite_one_pending_per_address is a partial unique index (one
-- pending invitation per org and address).
-- org_custom_domain_one_owner is a partial unique index (one org may
-- hold a custom hostname as verified or active).
-- backup_config.id defaults to gen_random_uuid() in the database.
--
-- When a later change removes one of these, delete it here too.

-- DropIndex
DROP INDEX "item_bbox_geom_idx";

-- DropIndex
DROP INDEX "ago_export_job_one_active_per_org";

-- DropIndex
DROP INDEX "ago_oauth_connection_org_host_unowned_key";

-- DropIndex
DROP INDEX "org_invite_one_pending_per_address";

-- DropIndex
DROP INDEX "org_custom_domain_one_owner";

-- AlterTable
ALTER TABLE "backup_config" ALTER COLUMN "id" DROP DEFAULT;

-- AlterTable
ALTER TABLE "item" DROP COLUMN "bbox_geom";

-- DropTable
DROP TABLE "observation";


-- DropIndex
DROP INDEX "feature_search_value_trgm_idx";

-- DropTable
DROP TABLE "feature_current";

-- DropTable
DROP TABLE "feature_current_scope";
