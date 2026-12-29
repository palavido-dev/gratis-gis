// SPDX-License-Identifier: AGPL-3.0-or-later
import { childRefusal, exposureRefusal, repeatRefusal } from '../data-layer/move-repeat.js';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ImportJob } from '@prisma/client';

import {
  IMPORT_HEARTBEAT_EVERY_MS,
  ImportJobsService,
} from './import-jobs.service.js';
import { IngestService } from '../ingest/ingest.service.js';
import { IngestStagingService } from '../ingest/ingest-staging.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import {
  DataLayerTablesService,
  type DataLayerLayerShape,
} from '../data-layer/tables.service.js';
import { stampV3LayerSource } from '../data-layer/stamp-layer-source.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { CopyWriter } from '../engine/copy-writer.js';
import { dataLayerScope } from '../engine/data-layer.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import {
  ImportGuardError,
  ImportIdError,
  badIdMessage,
  attachmentsCannotTellMessage,
  attachmentsChangedMessage,
  cannotTellMessage,
  editedSinceCopyMessage,
  globalIdFromValue,
  idColumnKey,
  missingColumnMessage,
  notACopyMessage,
  repeatedIdMessage,
} from './import-id-column.js';

/**
 * In-process worker for ImportJob rows (#115).
 *
 * Why in-process: portal-api runs as a single replica today. A
 * dedicated worker container would add ops surface (separate
 * deploy, separate health check, IPC) without solving any
 * problem we have. When we scale out, this same module can be
 * extracted into a worker-only entry point (Nest supports
 * standalone application contexts) and the polling loop swaps
 * to PG NOTIFY without touching the row's contract.
 *
 * Polling cadence: 1s. Costs one cheap indexed query per second
 * even when idle (status='queued' index-only scan returning 0
 * rows). At a poll rate this gentle, NOTIFY is a fine future
 * optimization but not a correctness requirement.
 *
 * Concurrency: 1 job at a time. SELECT ... FOR UPDATE SKIP LOCKED
 * inside claimNext() makes this safe to run in N replicas later
 * without coordination, but right now the simplicity of "one
 * worker, one job" is the bigger win.
 */
@Injectable()
export class ImportJobsWorker implements OnModuleInit {
  private readonly log = new Logger(ImportJobsWorker.name);
  private readonly POLL_INTERVAL_MS = 1000;
  /**
   * Run the stale-'running' recovery sweep every this-many loop
   * iterations (roughly every 30 seconds at the 1s poll). Boot-time
   * recovery alone cannot catch a crashed job: docker restarts the
   * worker within seconds, so at boot the dead job's heartbeat is
   * only seconds old and the staleness threshold skips it
   * forever. The periodic sweep re-checks once the heartbeat has
   * actually gone stale. recoverStaleRunning is heartbeat-guarded
   * and uses a plain conditional updateMany, so sweeping while other
   * replicas work is safe.
   */
  private readonly RECOVERY_EVERY_TICKS = 30;
  private ticksSinceRecovery = 0;
  private running = false;

  constructor(
    private readonly jobs: ImportJobsService,
    private readonly ingest: IngestService,
    private readonly staging: IngestStagingService,
    private readonly dataLayerFeatures: DataLayerFeaturesService,
    private readonly dataLayerTables: DataLayerTablesService,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit() {
    // Recover any 'running' rows abandoned by a prior process. This
    // catches the case where portal-api was killed mid-import: the
    // row is still status='running' but no live worker is touching
    // it. Mark them failed with a clear message; the user can re-
    // upload to retry. Done before starting the loop so we don't
    // race the same recovery against an in-flight claim. This boot
    // pass only catches heartbeats that were ALREADY stale (a long
    // outage); a fast docker restart leaves the crashed job's
    // heartbeat fresh, which the periodic sweep in the loop picks
    // up once the threshold elapses.
    await runAsSystem('job-recover', async () => {
      await this.jobs.recoverStaleRunning();
      await this.recoverCommitted();
    }).catch((err) => {
      this.log.warn(
        `Stale-job recovery on boot failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    });
    this.running = true;
    // Detached loop: do not await. The Nest module bootstraps
    // synchronously, and the worker should keep running until the
    // process exits.
    void this.loop();
    this.log.log('Import-jobs worker started (1s poll interval).');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        // Periodic stale-job sweep (see RECOVERY_EVERY_TICKS). Tick
        // counting instead of wall-clock keeps this trivially free
        // of drift bugs; while this worker is busy on a long job the
        // loop is not iterating, so the sweep just runs at the next
        // boundary between jobs, which is fine: a job THIS process
        // is actively working keeps its heartbeat fresh anyway.
        this.ticksSinceRecovery += 1;
        if (this.ticksSinceRecovery >= this.RECOVERY_EVERY_TICKS) {
          this.ticksSinceRecovery = 0;
          await runAsSystem('job-recover', async () => {
            await this.jobs.recoverStaleRunning();
            await this.recoverCommitted();
          }).catch((err) => {
            this.log.warn(
              `Periodic stale-job recovery failed: ${
                err instanceof Error ? err.message : err
              }`,
            );
          });
        }
        // Claiming reads the shared queue across every org; the job
        // itself then runs as the org it belongs to.
        const job = await runAsSystem('job-claim', () =>
          this.jobs.claimNext(),
        );
        if (job) {
          await runAsOrg(job.orgId, () =>
            this.runJobWithHeartbeat(job),
          ).catch((err) => {
            // runJob has its own error handling that flips the row
            // to 'failed'. Anything that escapes here is exotic
            // (the markFailed call itself threw); log and keep the
            // loop alive so the next job isn't blocked.
            this.log.error(
              `Worker loop caught unhandled error for job ${job.id}: ${
                err instanceof Error ? err.message : err
              }`,
              err instanceof Error ? err.stack : undefined,
            );
          });
        } else {
          await sleep(this.POLL_INTERVAL_MS);
        }
      } catch (err) {
        // Database hiccup or similar transient failure on the poll
        // itself. Backoff and retry; the loop must not exit just
        // because of one bad query.
        this.log.warn(
          `Import-jobs poll errored, backing off: ${
            err instanceof Error ? err.message : err
          }`,
        );
        await sleep(5_000);
      }
    }
  }

  /**
   * runJob with a timer heartbeat beside it, so the stale sweep can
   * tell a slow job from a dead worker within IMPORT_STALE_AFTER_MS
   * (see import-jobs.service.ts). A failed beat is only logged; the
   * job itself decides its outcome.
   */
  async runJobWithHeartbeat(job: ImportJob): Promise<void> {
    const beat = setInterval(() => {
      this.jobs.touchHeartbeat(job.id).catch((err) => {
        this.log.warn(
          `Heartbeat for import job ${job.id} failed: ${
            err instanceof Error ? err.message : err
          }`,
        );
      });
    }, IMPORT_HEARTBEAT_EVERY_MS);
    beat.unref();
    try {
      await this.runJob(job);
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * What happens after the copy has committed: the "imported from" line, the feature counts and the extent.
   * Safe to run twice (it only rewrites the same values), because a worker that dies after the commit has these
   * run again from the record saved in the commit transaction.
   */
  private async afterCommit(job: ImportJob, info: CommitInfo): Promise<void> {
    // Stamp source provenance on the layer (the detail page
    // surfaces "Imported from X.gdb.zip on Y by Z").
    await stampV3LayerSource(this.prisma, job.itemId, job.layerId, {
      fileName: job.sourceFileName,
      format: driverToFormat(info.driver),
      sizeBytes: info.sizeBytes,
      importedAt: info.copiedAt,
      importedBy: job.createdBy,
      note:
        info.skippedDuplicates > 0
          ? `driver: ${info.driver}; skipped ${info.skippedDuplicates} ${
              info.skippedDuplicates === 1 ? 'row' : 'rows'
            } whose GlobalID already exists`
          : `driver: ${info.driver}`,
      sourceSrs: info.sourceSrs,
    },
    // Run late by the recovery sweep, this must not bring an older file's name back over a newer import.
    { keepNewer: true });

    // Recompute item-level bbox so the items list and detail page
    // map preview anchor on the fresh data, and stamp per-layer
    // featureCount so clients (the QGIS plugin's feature-vs-tiles
    // default) can judge the layer's size without counting it.
    // Counts first: the stamp rewrites data.layers[], and doing it
    // before the bbox read keeps this block one-directional.
    try {
      await this.dataLayerTables.stampFeatureCounts(job.itemId);
      const fresh = await this.prisma.item.findFirst({
        where: { id: job.itemId },
        select: { data: true },
      });
      const layers = (
        (fresh?.data ?? null) as { layers?: DataLayerLayerShape[] } | null
      )?.layers;
      if (Array.isArray(layers)) {
        const bbox = await this.dataLayerTables.aggregateBbox(
          job.itemId,
          layers,
        );
        await this.prisma.item.update({
          where: { id: job.itemId },
          data: { bbox: bbox ?? [] },
        });
      }
    } catch (err) {
      this.log.warn(
        `bbox/count recompute failed for ${job.itemId}/${job.layerId} on job ${job.id}: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    if (info.skippedDuplicates > 0) {
      this.log.log(
        `Job ${job.id}: skipped ${info.skippedDuplicates} append rows whose GlobalID already exists.`,
      );
    }
  }

  /**
   * Jobs whose worker died after the copy committed but before it finished: run the steps that come after the
   * commit again from the saved record and mark the job succeeded. Called with the stale sweep.
   */
  async recoverCommitted(): Promise<void> {
    for (const job of await this.jobs.findStaleCommitted()) {
      const info = job.commitInfo as CommitInfo | null;
      // The copy is in the layer, so the job always ends as succeeded. If the steps after it do not finish, the job
      // says so in a warning instead of being called failed.
      let warning: string | undefined = info?.flatten ?? undefined;
      try {
        if (!info) throw new Error('The record of what the copy did was not saved.');
        await this.afterCommit(job, info);
      } catch (err) {
        this.log.warn(`Import job ${job.id}: steps after the commit did not finish: ${err instanceof Error ? err.message : err}`);
        warning = COMMITTED_WARNING;
      }
      await this.jobs.markSucceeded(job.id, job.insertedFeatures, warning);
      this.log.warn(`Import job ${job.id} had committed before its worker stopped; finished it as succeeded.`);
    }
  }

  /**
   * Run a single import job end-to-end. Mirrors the synchronous
   * ingestV3Layer controller body but writes progress into the
   * import_job row instead of streaming NDJSON.
   *
   * Failure mode: any throw inside the try block flips the row to
   * 'failed' with the error message preserved. Cancellation mid-
   * batch flips to 'cancelled' at the next batch boundary.
   */
  async runJob(job: ImportJob): Promise<void> {
    this.log.log(
      `Running import job ${job.id}: ${job.sourceFileName} layer="${job.sourceLayerName}" mode=${job.mode}`,
    );
    // Whether the COPY transaction reached COMMIT. The failure
    // handler at the bottom needs this to keep the row's counters
    // honest: before commit, a failure rolls back every streamed
    // row (so insertedFeatures must be zeroed); after commit the
    // rows are durable (so the counter must be left alone even if
    // post-commit bookkeeping like the source stamp throws).
    let copyCommitted = false;
    try {
      // Resolve the staged file. If it has expired, fail the job
      // with an actionable message rather than throwing some
      // ENOENT diagnostic.
      let staged;
      try {
        staged = await this.staging.getStaging(job.stagingId, job.createdBy);
      } catch {
        await this.jobs.markFailed(
          job.id,
          'Source file expired before the import started. Re-upload to retry.',
        );
        return;
      }

      // Resolve the item + target layer for schema-aware filtering.
      // We bypass per-user authz here (the worker runs server-side,
      // not on behalf of a request) but we still verify the layer
      // exists in the item's data; a stale job-row referring to a
      // since-deleted layer should fail rather than 500.
      const item = await this.prisma.item.findFirst({
        where: { id: job.itemId },
        select: { data: true, ownerId: true, orgId: true },
      });
      if (!item) {
        await this.jobs.markFailed(
          job.id,
          'Item no longer exists. The job may have been queued against a deleted item.',
        );
        return;
      }
      const data = item.data as {
        version?: number;
        layers?: Array<DataLayerLayerShape>;
      } | null;
      if (data?.version !== 3) {
        await this.jobs.markFailed(
          job.id,
          'Item is not a v3 data_layer. Async import only targets v3 items.',
        );
        return;
      }
      const layer = (data.layers ?? []).find((l) => l.id === job.layerId);
      if (!layer) {
        await this.jobs.markFailed(
          job.id,
          `Layer ${job.layerId} no longer exists in this item's schema.`,
        );
        return;
      }

      // Synthesize an AuthUser the way the ingest pipeline expects.
      // This is the job's creator -- the row's eventual author_sub.
      // Since the worker runs server-side, we don't have the live
      // session's group memberships or capabilities, but the ingest
      // pipeline only reads `id` and `username` for stamping, so a
      // minimal projection suffices.
      const author: AuthUser = {
        id: job.createdBy,
        orgId: item.orgId,
        orgSlug: '',
        username: '',
        email: '',
        orgRole: 'contributor',
        groupIds: [],
        capabilities: new Set(),
      };

      // Property whitelist (sparse schemas drop unknown columns;
      // empty schema = take everything).
      const fieldNames = new Set((layer.fields ?? []).map((f) => f.name));
      const filterProps = (props: Record<string, unknown>) => {
        if (fieldNames.size === 0) return props;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(props)) {
          if (fieldNames.has(k)) out[k] = props[k];
        }
        return out;
      };

      let totalInserted = 0;
      // Append rows dropped at commit because their GlobalID already
      // had a live feature (or appeared twice in this file).
      let skippedDuplicates = 0;
      // Cancellation check cadence: every batch boundary. Cheaper
      // than per-row, immediate enough that a user clicking Cancel
      // sees the import stop within seconds.
      let cancelled = false;
      // Rows read so far, for naming the row that has no usable id.
      let rowsSeen = 0;

      // Open one COPY transaction for the whole import. PostgreSQL's
      // COPY FROM STDIN is the bulk-load wire protocol -- 5-10x
      // faster than batched multi-row INSERTs because the server
      // skips per-row SQL parsing and parameter binding. The writer
      // is closed cleanly on success and aborted on any throw or
      // cancel so a partial run never stays half-written.
      //
      // Replace mode: the truncate DELETE runs on the writer's own
      // connection inside this same transaction, before COPY mode
      // starts. That makes replace atomic: commit swaps old rows
      // for new in one step, while failure or cancel rolls back
      // BOTH the delete and the partial COPY, leaving the layer
      // exactly as it was before the import. The previous shape
      // (truncateLayer committing in its own transaction up front)
      // left the layer empty whenever the COPY didn't commit.
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error('DATABASE_URL is not set; COPY ingest cannot start.');
      }
      const writer = new CopyWriter(databaseUrl, { orgId: job.orgId });
      let copyClosed = false;
      const scope = dataLayerScope(job.itemId, job.layerId);
      let removedEntityIds: string[] = [];
      // For a guarded replace: the layer's syncVersion when it began, checked again under the item lock.
      let expectSyncVersion: number | undefined;
      let commitInfo: CommitInfo | undefined;
      let expectAttachmentEdits: number | undefined;
      let meta: Awaited<
        ReturnType<IngestService['streamLayerFromPath']>
      >;
      // The layer schema every batch is validated against, loaded
      // once per job. bulkInsertFeatures would otherwise reload it
      // per batch, which on a county-scale import is a few hundred
      // item reads inside the COPY transaction for the same answer.
      const schema = await this.dataLayerFeatures.loadLayerSchema(
        job.itemId,
        job.layerId,
      );
      try {
        await writer.begin();
        if (job.mode === 'replace') {
          removedEntityIds = await writer.liveEntityIds(scope);
          if (job.guardEdits) {
            const seen = await assertUneditedSinceCopy(writer, job, scope, removedEntityIds.length);
            expectSyncVersion = seen.syncVersion;
            expectAttachmentEdits = seen.attachmentEdits;
          }
          await writer.deleteScope(scope);
        }
        writer.beginCopy();
        try {
          meta = await this.ingest.streamLayerFromPath(
            staged.filePath,
            job.sourceLayerName,
            async (batch, progress) => {
              if (cancelled) throw new ImportCancelled();
              if (await this.jobs.isCancelled(job.id)) {
                cancelled = true;
                // Stop the reader. Returning would let GDAL read and
                // reproject every remaining feature before the abort,
                // holding the single import worker (and the open COPY
                // transaction) for the whole file.
                throw new ImportCancelled();
              }
              // Rows are numbered from the start of the file, not the start of this batch, so a message that
              // names a row names one the person can find.
              const rowOffset = rowsSeen;
              const filtered = batch.map((b) => {
                const row = {
                  geometry: b.geometry,
                  properties: filterProps(b.properties),
                } as {
                  geometry: typeof b.geometry;
                  properties: Record<string, unknown>;
                  globalId?: string;
                };
                rowsSeen += 1;
                if (job.idColumn) {
                  const key = idColumnKey(b.properties, job.idColumn);
                  if (key === undefined) {
                    throw new ImportIdError(missingColumnMessage(job.idColumn, Object.keys(b.properties)));
                  }
                  const value = b.properties[key];
                  const id = globalIdFromValue(value);
                  if (id === null) {
                    throw new ImportIdError(badIdMessage(job.idColumn, rowsSeen, value));
                  }
                  row.globalId = id;
                }
                return row;
              });
              const { inserted } =
                await this.dataLayerFeatures.bulkInsertFeatures(
                  job.itemId,
                  job.layerId,
                  filtered,
                  author,
                  writer,
                  schema,
                  rowOffset,
                );
              totalInserted += inserted;
              await this.jobs.updateProgress(
                job.id,
                progress.processed,
                totalInserted,
              );
            },
            // Same rule as the synchronous ingest endpoint: the target
            // layer decides whether these rows have geometry, not the
            // file. Both paths have to agree or a related-records
            // import silently succeeds on one and inserts nothing on
            // the other.
            {
              isTable: layer.geometryType == null,
              // A point's height and measure are kept only where the layer has a field for them.
              ...(fieldNames.size > 0 ? { targetFields: fieldNames } : {}),
            },
          );
        } catch (err) {
          // A reader may wrap the sentinel in its own error type, so
          // the flag decides, not the error class.
          if (!cancelled) throw err;
          meta = {
            fields: [],
            driver: '',
            layerName: job.sourceLayerName ?? '',
            sourceSrs: null,
            total: 0,
          };
        }
        // Important: on cancel the stream stops early (above) and we
        // land here with `cancelled` set. If we just unconditionally
        // call writer.end()
        // here, the COPY transaction COMMITS every row that already
        // streamed before the cancel -- which was the bug behind
        // 1.3M ghost rows in observation after multiple cancelled
        // imports today. Branch on cancelled and call abort()
        // instead so the partial-load rolls back cleanly (for
        // replace mode the scoped delete rolls back with it,
        // restoring the pre-import rows).
        if (cancelled) {
          await writer.abort();
          copyClosed = true;
        } else {
          // Seal, then drop duplicate appends, then stamp, then commit.
          // The stamp only counts rows this transaction still holds, so
          // a load whose rows were all duplicates leaves the cursor
          // alone. Abort before commit leaves it unchanged too.
          await writer.sealCopy();
          if (job.idColumn) {
            // Two rows of the file with one id would be one feature, silently. Say so instead.
            const repeated = await writer.query<{ entity: string }>(
              `SELECT entity::text AS entity
               FROM observation
               WHERE scope = $1
                 AND kind = 'create'
                 AND xmin = pg_current_xact_id()::xid
               GROUP BY entity
               HAVING count(*) > 1
               LIMIT 4`,
              [scope],
            );
            if (repeated.rows.length > 0) {
              throw new ImportIdError(
                repeatedIdMessage(
                  job.idColumn,
                  repeated.rows.slice(0, 3).map((r) => r.entity),
                  repeated.rows.length > 3,
                ),
              );
            }
          }
          if (job.mode === 'append') {
            // Only rows this transaction inserted. Committed history
            // is not deleted. See CopyWriter.dropDuplicateAppendCreates.
            // Takes the item row lock before its bucket locks, the
            // same order API edits use.
            skippedDuplicates = await writer.dropDuplicateAppendCreates(
              dataLayerScope(job.itemId, job.layerId),
              job.itemId,
            );
            totalInserted = Math.max(0, totalInserted - skippedDuplicates);
          }
          const committed = await this.dataLayerFeatures.commitCopiedLayer(writer, {
            itemId: job.itemId,
            layerId: job.layerId,
            removedEntityIds,
            authorSub: job.createdBy,
            replace: job.mode === 'replace',
            ...(expectSyncVersion !== undefined ? { expectSyncVersion } : {}),
            ...(expectAttachmentEdits !== undefined ? { expectAttachmentEdits } : {}),
            copyJobId: job.id,
            // Only a replace or first copy defines what "unedited" means; an append is itself an edit.
            // The copy point is written in this same transaction, so it exists whenever the copy does.
            recordCopyPoint: job.mode === 'replace',
          });
          // The last look at the cancel request, under the job row lock and in this same transaction. A cancel that
          // came before this point stops the copy and rolls it back. A cancel that comes after waits for the lock,
          // finds copy_committed_at set and changes nothing, so "cancelled" is never said of a copy that committed.
          const gate = await writer.query<{ cancel_requested_at: Date | null }>(
            'SELECT cancel_requested_at FROM import_job WHERE id = $1::uuid FOR UPDATE',
            [job.id],
          );
          if (gate.rows.length !== 1) {
            // The job row is gone or not unique. Nothing can say whether a cancel was asked for, so the copy is
            // rolled back (the finally block below) and the job fails.
            throw new Error('The import job could not be found at the end of the copy, so the copy was rolled back.');
          }
          if (gate.rows[0]!.cancel_requested_at) {
            cancelled = true;
            await writer.abort();
            copyClosed = true;
          } else {
            // What the steps after the commit need, saved in the same transaction. If this process dies before
            // those steps finish, the recovery sweep runs them from this record.
            commitInfo = {
              driver: meta.driver,
              sourceSrs: meta.sourceSrs,
              sizeBytes: staged.sizeBytes,
              copiedAt: new Date().toISOString(),
              skippedDuplicates,
              flatten: meta.warning ?? null,
            };
            const marked = await writer.query(
              'UPDATE import_job SET copy_committed_at = now(), commit_info = $2::jsonb, inserted_features = $3 WHERE id = $1::uuid',
              [job.id, JSON.stringify(commitInfo), totalInserted],
            );
            if (marked.rowCount !== 1) {
              throw new Error('The import job could not be updated at the end of the copy, so the copy was rolled back.');
            }
            await writer.commit();
            copyClosed = true;
            copyCommitted = true;
          }
        }
      } finally {
        if (!copyClosed) {
          // Stream-end didn't run (we threw before reaching the
          // branch above). Roll back the open transaction so the
          // connection returns to the pool clean. Best-effort;
          // abort swallows its own errors.
          await writer.abort();
        }
        await writer.close();
      }
      if (cancelled) {
        // A cancel was asked for and the copy has been rolled back above. Skip the source-stamp + bbox
        // recompute. Nothing we streamed was kept: for replace mode the scoped delete rolled back with it, so the
        // layer holds exactly its pre-import rows. Only now does the job row say cancelled (and zero rows).
        await this.jobs.markCancelled(job.id);
        this.log.log(
          `Job ${job.id} cancelled; rolled back ${totalInserted} streamed of ${meta.total}.`,
        );
        return;
      }

      await this.afterCommit(job, commitInfo!);
      await this.jobs.markSucceeded(job.id, totalInserted, meta.warning ?? undefined);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message || err.name || 'Import failed.'
          : 'Import failed.';
      this.log.error(
        `Job ${job.id} failed: ${msg}`,
        err instanceof Error ? err.stack : undefined,
      );
      if (copyCommitted) {
        // The copy is durable. Leave the job running with its saved record: the stale sweep finishes it (the
        // steps after the commit are safe to repeat) rather than calling a replaced layer failed.
        this.log.warn(`Job ${job.id} committed its copy, then hit an error; the recovery sweep will finish it.`);
        return;
      }
      await this.jobs.markFailed(job.id, msg).catch((e: unknown) => {
        this.log.error(`Job ${job.id} could not be marked failed: ${e instanceof Error ? e.message : e}`);
      });
      // Counter honesty on failure, mirroring the cancelled path:
      // when the COPY transaction never committed, the rollback
      // erased every streamed row, so the insertedFeatures the
      // progress beats wrote is a claim about rows that don't
      // exist. Post-commit failures (source stamp, read-back) keep
      // the counter: those rows are real and durable.
      if (!copyCommitted) {
        await this.jobs.zeroInsertedForFailed(job.id);
      }
    }
  }
}

/** Shown with a job whose data is in but whose later steps did not finish. */
export const COMMITTED_WARNING = "The data is in. Updating the layer's details didn't finish.";

/** What the steps after the commit need. Saved on the job row in the commit transaction. */
export interface CommitInfo {
  driver: string;
  sourceSrs: string | null;
  sizeBytes: number;
  copiedAt: string;
  skippedDuplicates: number;
  /** What the import did to heights and measures, shown on the finished job. Absent on jobs from before. */
  flatten?: string | null;
}

/** The shape of the layer read inside the copy transaction for the edit guard. */
type GuardLayer = {
  id: string;
  syncVersion?: number;
  attachmentEdits?: number;
  copyPoint?: { syncVersion?: number; copiedAt?: string; attachmentEdits?: number };
  moveState?: { state?: string };
  moveRepeat?: { allowed?: boolean; reason?: string };
  // Older copies recorded the point here, after the commit.
  source?: { importedAt?: string; fileName?: string; copySyncVersion?: number; copiedAt?: string };
};

/**
 * A replace asked to keep edits. Refuse when the layer holds work an earlier copy did not make, or has
 * been edited since the last copy. Read inside the copy transaction before anything is deleted, so the
 * numbers are the ones the replace would destroy. Returns the layer's syncVersion, which the commit
 * checks again under the item lock so an edit made while the copy runs is not lost either.
 */
async function assertUneditedSinceCopy(
  writer: CopyWriter,
  job: ImportJob,
  scope: string,
  liveFeatures: number,
): Promise<{ syncVersion: number; attachmentEdits: number }> {
  const r = await writer.query<{ data_json: unknown }>('SELECT data_json FROM item WHERE id = $1::uuid', [job.itemId]);
  const data = r.rows[0]?.data_json as { layers?: GuardLayer[] } | null | undefined;
  const layer = data?.layers?.find((l) => l.id === job.layerId);
  const now = typeof layer?.syncVersion === 'number' ? layer.syncVersion : 0;
  const editsNow = typeof layer?.attachmentEdits === 'number' ? layer.attachmentEdits : 0;
  const point = layer?.copyPoint;
  const copied = point?.syncVersion ?? layer?.source?.copySyncVersion;
  // A repeat of a move's own copy: the flag has to be on, and the related layers must be as the copy left them.
  if (layer && layer.moveState !== undefined && point !== undefined) {
    const refused =
      repeatRefusal(layer as never) ??
      (await exposureRefusal((sql, params) => writer.query(sql, params) as never, job.itemId)) ??
      (await childRefusal((sql, params) => writer.query(sql, params) as never, data, job.layerId));
    if (refused) throw new ImportGuardError(refused);
  }
  if (copied === undefined) {
    if (liveFeatures === 0) return { syncVersion: now, attachmentEdits: editsNow };
    // A layer with an import recorded on it was copied before copy points existed: its edits cannot be told.
    // A layer with no import at all holds work no copy made.
    const imported = layer?.source?.importedAt !== undefined || layer?.source?.fileName !== undefined;
    throw new ImportGuardError(imported ? cannotTellMessage(liveFeatures) : notACopyMessage(liveFeatures));
  }
  if (now === copied) {
    // No feature edit since. Attachments leave no feature edit behind, so compare the layer's count of them.
    if (point?.attachmentEdits !== undefined) {
      if (editsNow !== point.attachmentEdits) {
        throw new ImportGuardError(attachmentsChangedMessage(editsNow - point.attachmentEdits));
      }
    } else {
      // Copied before attachment edits were counted: a change to its files cannot be seen.
      const files = await writer.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM feature_attachment WHERE item_id = $1::uuid AND layer_id = $2',
        [job.itemId, job.layerId],
      );
      if ((files.rows[0]?.n ?? 0) > 0) throw new ImportGuardError(attachmentsCannotTellMessage(files.rows[0]!.n));
    }
    return { syncVersion: now, attachmentEdits: editsNow };
  }
  const importedAt = point?.copiedAt
    ? new Date(point.copiedAt)
    : layer?.source?.copiedAt
      ? new Date(layer.source.copiedAt)
      : null;
  const since = importedAt && !Number.isNaN(importedAt.getTime()) ? importedAt : null;
  const detail = await writer.query<{ n: number; first: Date | null; last: Date | null; people: string[] | null }>(
    `SELECT count(*)::int AS n, min(tx_time) AS first, max(tx_time) AS last, array_agg(DISTINCT author_sub) AS people
     FROM observation
     WHERE scope = $1 AND ($2::timestamptz IS NULL OR tx_time > $2::timestamptz)`,
    [scope, since],
  );
  const row = detail.rows[0];
  const ids = (row?.people ?? []).filter((x): x is string => typeof x === 'string');
  const named = ids.length
    ? await writer.query<{ username: string }>(
        `SELECT username FROM "user" WHERE id::text = ANY($1::text[]) ORDER BY username`,
        [ids],
      )
    : { rows: [] as Array<{ username: string }> };
  const people = named.rows.map((u) => u.username);
  if (people.length < ids.length) people.push(people.length === 0 ? 'another user' : 'another user');
  throw new ImportGuardError(editedSinceCopyMessage(row?.n ?? 0, people, row?.first ?? null, row?.last ?? null));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mirrors the helper in ingest.controller.ts. Same set of OGR
 * driver strings -> shared-types DataLayerSource.format enum.
 */
function driverToFormat(
  driver: string,
):
  | 'geojson'
  | 'geoparquet'
  | 'kml'
  | 'kmz'
  | 'shapefile'
  | 'gdb'
  | 'xlsx'
  | 'csv'
  | 'manual'
  | 'api' {
  const d = driver.toLowerCase();
  if (d.includes('geojson')) return 'geojson';
  if (d.includes('parquet')) return 'geoparquet';
  if (d.includes('kmz')) return 'kmz';
  if (d.includes('kml')) return 'kml';
  if (d.includes('shape') || d.includes('esri shapefile')) return 'shapefile';
  if (d.includes('filegdb') || d.includes('openfilegdb')) return 'gdb';
  if (d.includes('xlsx') || d.includes('excel')) return 'xlsx';
  if (d.includes('csv')) return 'csv';
  return 'api';
}

/** Thrown from onBatch to stop a cancelled import's reader. */
class ImportCancelled extends Error {
  constructor() {
    super('Import cancelled.');
    this.name = 'ImportCancelled';
  }
}
