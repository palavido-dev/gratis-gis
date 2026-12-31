// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ImportJob } from '@prisma/client';

/**
 * Specs that run the import worker with a made-up job need the job's row to exist: the worker reads and marks it
 * under a row lock just before it commits a copy, and refuses to commit when it is not there.
 */
export async function ensureImportJobRow(
  pool: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  job: ImportJob,
): Promise<void> {
  await pool.query(
    `INSERT INTO import_job (id, item_id, layer_id, staging_id, source_file_name, source_layer_name, mode, id_column,
                             guard_edits, created_by, org_id, status, total_features)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'running', $12)
     ON CONFLICT (id) DO UPDATE SET status = 'running', cancel_requested_at = NULL, copy_committed_at = NULL,
       commit_info = NULL, layer_id = EXCLUDED.layer_id, mode = EXCLUDED.mode, id_column = EXCLUDED.id_column,
       guard_edits = EXCLUDED.guard_edits`,
    [
      job.id, job.itemId, job.layerId, job.stagingId, job.sourceFileName, job.sourceLayerName, job.mode,
      job.idColumn, job.guardEdits, job.createdBy, job.orgId, job.totalFeatures,
    ],
  );
}
