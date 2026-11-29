// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { OrgExport } from '@prisma/client';

import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { ARCHIVE_EXPORT_FORMAT } from '../org-archive/archive-format.js';
import { buildArchive } from '../org-archive/archive-builder.js';
import { createArchiveSource } from '../org-archive/archive-source.js';
import { buildExport } from './export-builder.js';
import { createExportSource } from './org-export-source.js';
import { isExportFormat } from './layer-sinks.js';
import { OrgExportService } from './org-export.service.js';

/**
 * Builds data exports (#869).
 *
 * Runs in portal-worker, one export at a time per process. Each job:
 * read the org's data through an org-scoped source, write layer files
 * into a scratch directory, stream them and the stored objects into a
 * zip, upload the zip to object storage and mark the row ready. The
 * scratch directory is removed whatever happens.
 *
 * Disk: expect room for about the export's layer files plus the zip
 * (the layer files are removed as they are added to the zip, so the
 * peak is a little over the size of the zip). Set ORG_EXPORT_WORK_DIR
 * to put it on a bigger volume than the system temp directory.
 */

const POLL_INTERVAL_MS = 5_000;
const SWEEP_EVERY_TICKS = 12;
/** Progress writes are at most this often, which is also the heartbeat. */
const BEAT_EVERY_MS = 5_000;
/**
 * A timer beats while a job runs, so a long single step (a big layer, a
 * large stored file, the upload) is not mistaken for a dead worker, and
 * a second worker never picks up an export that is still being built.
 */
const HEARTBEAT_MS = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class OrgExportWorker implements OnModuleInit {
  private readonly log = new Logger(OrgExportWorker.name);
  private ticksSinceSweep = 0;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly engine: DataLayerEngine,
    private readonly exports: OrgExportService,
  ) {}

  async onModuleInit() {
    await runAsSystem('job-recover', () => this.exports.recoverStale()).catch((err) => {
      this.log.warn(`Stale export recovery on boot failed: ${msg(err)}`);
    });
    this.running = true;
    void this.loop();
    this.log.log('Data export worker started (5s poll interval).');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        this.ticksSinceSweep += 1;
        if (this.ticksSinceSweep >= SWEEP_EVERY_TICKS) {
          this.ticksSinceSweep = 0;
          await runAsSystem('job-recover', () => this.exports.recoverStale()).catch((err) => {
            this.log.warn(`Periodic export recovery failed: ${msg(err)}`);
          });
          await runAsSystem('cron:org-export-expiry', () => this.expireDue()).catch((err) => {
            this.log.warn(`Export expiry sweep failed: ${msg(err)}`);
          });
        }
        const job = await runAsSystem('job-claim', () => this.exports.claimNext());
        if (job) {
          await runAsOrg(job.orgId, () => this.build(job)).catch((err) => {
            this.log.error(`Unhandled error building export ${job.id}: ${msg(err)}`);
          });
        } else {
          await sleep(POLL_INTERVAL_MS);
        }
      } catch (err) {
        this.log.warn(`Export poll errored, backing off: ${msg(err)}`);
        await sleep(15_000);
      }
    }
  }

  /** Delete the stored zip of every export past its expiry. */
  async expireDue(): Promise<void> {
    for (const row of await this.exports.dueForExpiry()) {
      if (row.storageKey) {
        const gone = await this.storage.deleteObject(row.storageKey, orgOwner(row.orgId));
        // Leave the row for the next sweep if the delete failed: the
        // bytes are what must not outlive the promise.
        if (!gone) continue;
      }
      await this.exports.markExpired(row.id);
    }
  }

  async build(job: OrgExport): Promise<void> {
    if (job.formats.includes(ARCHIVE_EXPORT_FORMAT)) return this.buildOrgArchive(job);
    const root = process.env.ORG_EXPORT_WORK_DIR || tmpdir();
    const workDir = await mkdtemp(join(root, 'org-export-'));
    const zipPath = join(workDir, 'export.zip');
    const layersDir = join(workDir, 'layers-src');
    const timer = setInterval(() => {
      this.exports.heartbeat(job.id).catch((err) => {
        this.log.warn(`Export ${job.id} heartbeat failed: ${msg(err)}`);
      });
    }, HEARTBEAT_MS);
    timer.unref();
    try {
      const org = await this.prisma.organization.findFirst({
        where: { id: job.orgId },
        select: { id: true, name: true, slug: true },
      });
      if (!org) throw new Error('The organization no longer exists.');
      const requester = await this.prisma.user.findFirst({
        where: { id: job.requestedBy, orgId: job.orgId },
        select: { id: true, username: true, orgRole: true, deletedAt: true },
      });
      if (!requester || requester.deletedAt)
        throw new Error('The person who asked is no longer in this organization.');
      // An org-wide export is for admins. Checked again here, because
      // the role may have changed since the request was queued.
      if (job.scope === 'org' && requester.orgRole !== 'admin') {
        throw new Error('Only an admin can export the whole organization.');
      }

      const source = await createExportSource(
        this.prisma,
        this.engine,
        async (key) => {
          const obj = await this.storage.streamObject(key, orgOwner(job.orgId));
          return { body: obj.body, size: obj.contentLength ?? null };
        },
        { orgId: job.orgId, scope: job.scope, requestedBy: job.requestedBy },
      );

      let lastBeat = 0;
      const { report } = await buildExport({
        workDir: layersDir,
        zipPath,
        org,
        scope: job.scope,
        formats: job.formats.filter(isExportFormat),
        requestedBy: { id: requester.id, username: requester.username },
        source,
        progress: async (done, total, note) => {
          const now = Date.now();
          if (now - lastBeat < BEAT_EVERY_MS && done < total) return;
          lastBeat = now;
          await this.exports.beat(job.id, done, total, note);
        },
      });

      const size = (await stat(zipPath)).size;
      const { key } = await this.storage.uploadExportArchive(job.orgId, zipPath);
      if (!(await this.exports.markReady(job.id, key, size))) {
        // The row was taken back (for example re-queued after a long pause).
        // Do not leave an unowned zip behind past its retention.
        await this.storage.deleteObject(key, orgOwner(job.orgId)).catch(() => undefined);
        this.log.warn(`Export ${job.id} was no longer building when it finished; zip removed.`);
        return;
      }
      this.log.log(
        `Export ${job.id} ready: ${report.items} items, ${report.layers} layers, ${report.features} features, ${size} bytes.`,
      );
    } catch (err) {
      this.log.warn(`Export ${job.id} failed: ${msg(err)}`);
      await this.exports.markFailed(job.id, publicMessage(err));
    } finally {
      clearInterval(timer);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * The organization archive (RB-20). Same job table, queue, claim,
   * heartbeat, upload and delivery as a data export; only the build
   * differs. Work is staged in a directory named after the job, so a
   * job that is picked up again after a crash (the worker was killed, or
   * the stale sweep re-queued it) carries on from the items already
   * staged. The directory is removed when the job ends, finished or
   * failed. It survives a restart only when ORG_EXPORT_WORK_DIR points
   * at a volume that does.
   */
  async buildOrgArchive(job: OrgExport): Promise<void> {
    const root = process.env.ORG_EXPORT_WORK_DIR || tmpdir();
    // The staged items live in a directory named for the job, so a killed
    // build carries on from them. The zip itself is rebuilt each attempt, in
    // a fresh private directory.
    const stateDir = join(root, `org-archive-${job.id}`);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    // Staged files in an old directory are trusted on resume, so the
    // directory must belong to this service and be closed to others.
    const dirStat = await stat(stateDir);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if ((uid !== null && dirStat.uid !== uid) || (dirStat.mode & 0o077) !== 0) {
      await rm(stateDir, { recursive: true, force: true });
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
    }
    const zipDir = await mkdtemp(join(root, 'org-archive-zip-'));
    const zipPath = join(zipDir, 'archive.zip');
    const timer = setInterval(() => {
      this.exports.heartbeat(job.id).catch((err) => {
        this.log.warn(`Archive ${job.id} heartbeat failed: ${msg(err)}`);
      });
    }, HEARTBEAT_MS);
    timer.unref();
    try {
      const requester = await this.prisma.user.findFirst({
        where: { id: job.requestedBy, orgId: job.orgId },
        select: { orgRole: true, deletedAt: true },
      });
      if (!requester || requester.deletedAt)
        throw new Error('The person who asked is no longer in this organization.');
      if (job.scope !== 'org' || requester.orgRole !== 'admin') {
        throw new Error('Only an admin can export the whole organization.');
      }
      const source = createArchiveSource(
        this.prisma,
        this.engine,
        async (key) => {
          const obj = await this.storage.streamObject(key, orgOwner(job.orgId));
          return { body: obj.body, size: obj.contentLength ?? null };
        },
        job.orgId,
      );
      let lastBeat = 0;
      // A zip left by an earlier attempt is rebuilt from the staged items.
      await rm(zipPath, { force: true });
      const result = await buildArchive({
        source,
        stateDir,
        zipPath,
        portalVersion: process.env.PORTAL_VERSION ?? process.env.npm_package_version ?? null,
        progress: async (done, total, note) => {
          const now = Date.now();
          if (now - lastBeat < BEAT_EVERY_MS && done < total) return;
          lastBeat = now;
          await this.exports.beat(job.id, done, total, note);
        },
      });
      const size = (await stat(zipPath)).size;
      const { key } = await this.storage.uploadExportArchive(job.orgId, zipPath);
      if (!(await this.exports.markReady(job.id, key, size))) {
        await this.storage.deleteObject(key, orgOwner(job.orgId)).catch(() => undefined);
        this.log.warn(`Archive ${job.id} was no longer building when it finished; zip removed.`);
        return;
      }
      const c = result.manifest.counts;
      this.log.log(
        `Archive ${job.id} ready: ${c.items} items, ${c.layers} layers, ${c.features} features, ${c.objects} files, ${size} bytes` +
          (result.itemsResumed > 0
            ? ` (${result.itemsResumed} items carried over from an earlier attempt).`
            : '.'),
      );
    } catch (err) {
      this.log.warn(`Archive ${job.id} failed: ${msg(err)}`);
      await this.exports.markFailed(job.id, publicMessage(err));
    } finally {
      clearInterval(timer);
      await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(zipDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What the person sees: the reason, without stack traces or paths. */
function publicMessage(err: unknown): string {
  const text = msg(err);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}
