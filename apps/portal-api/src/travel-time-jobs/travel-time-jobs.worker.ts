// SPDX-License-Identifier: AGPL-3.0-or-later
import { Readable } from 'node:stream';

import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { TravelTimeJob } from '@prisma/client';

import { stampItemFailed } from '../analysis/analysis-target-stamp.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { ImportJobsService } from '../import-jobs/import-jobs.service.js';
import { IngestStagingService } from '../ingest/ingest-staging.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { parseIsochroneInput, type IsochroneRing } from '../routing/isochrone.js';
import { RoutingService } from '../routing/routing.service.js';
import {
  BATCH_CONCURRENCY,
  resultFeatureCollection,
  skippedSummary,
  type BatchPlace,
  type DrawnPlace,
  type TravelTimeJobParams,
} from './travel-time-job.js';
import {
  TRAVEL_TIME_HEARTBEAT_MS,
  TravelTimeJobsService,
  type SkippedCounts,
} from './travel-time-jobs.service.js';

/**
 * Draws the travel time areas of a batch (#1359).
 *
 * Runs in portal-worker. One batch at a time per process. For each
 * batch the places are drawn BATCH_CONCURRENCY at a time (the routing
 * engine is shared with What's Here, so a batch takes at most half of
 * what the API allows at once), progress is written after every step,
 * and a cancel request is honored at the next step. At the end the
 * drawn areas become one GeoJSON file that goes through the normal
 * import queue into the layer made when the batch was queued.
 */

const POLL_INTERVAL_MS = 3_000;
const SWEEP_EVERY_TICKS = 20;
/** A place the engine could not take right now is tried again this many times. */
const BUSY_RETRIES = 4;
const BUSY_WAIT_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type PlaceOutcome =
  | { kind: 'drawn'; rings: IsochroneRing[] }
  | { kind: 'skipped'; reason: 'outside' | 'failed' };

@Injectable()
export class TravelTimeJobsWorker implements OnModuleInit {
  private readonly log = new Logger(TravelTimeJobsWorker.name);
  private ticksSinceSweep = 0;
  private running = false;
  /** Waits between retries of a busy engine; replaced in tests. */
  busyWaitMs = BUSY_WAIT_MS;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: TravelTimeJobsService,
    private readonly routing: RoutingService,
    private readonly staging: IngestStagingService,
    private readonly importJobs: ImportJobsService,
  ) {}

  async onModuleInit() {
    await runAsSystem('job-recover', () => this.sweep()).catch((err) => {
      this.log.warn(`Stale travel time batch recovery on boot failed: ${msg(err)}`);
    });
    this.running = true;
    void this.loop();
    this.log.log('Travel time batch worker started (3s poll interval).');
  }

  private async sweep(): Promise<void> {
    const stale = await this.jobs.recoverStale();
    for (const row of stale) {
      if (row.targetItemId) {
        await stampItemFailed(
          this.prisma,
          row.targetItemId,
          row.state === 'cancel_requested'
            ? 'This travel time batch was cancelled before it finished.'
            : 'The travel time worker stopped partway through. Start the batch again.',
        );
      }
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        this.ticksSinceSweep += 1;
        if (this.ticksSinceSweep >= SWEEP_EVERY_TICKS) {
          this.ticksSinceSweep = 0;
          await runAsSystem('job-recover', () => this.sweep()).catch((err) => {
            this.log.warn(`Periodic travel time batch recovery failed: ${msg(err)}`);
          });
        }
        const job = await runAsSystem('job-claim', () => this.jobs.claimNext());
        if (job) {
          await runAsOrg(job.orgId, () => this.runWithHeartbeat(job)).catch((err) => {
            this.log.error(`Unhandled error in travel time batch ${job.id}: ${msg(err)}`);
          });
        } else {
          await sleep(POLL_INTERVAL_MS);
        }
      } catch (err) {
        this.log.warn(`Travel time poll errored, backing off: ${msg(err)}`);
        await sleep(10_000);
      }
    }
  }

  /** A timer beats beside the run, so a slow step is not mistaken for a dead worker. */
  async runWithHeartbeat(job: TravelTimeJob): Promise<void> {
    const beat = setInterval(() => {
      this.jobs.heartbeat(job.id).catch((err) => {
        this.log.warn(`Heartbeat for travel time batch ${job.id} failed: ${msg(err)}`);
      });
    }, TRAVEL_TIME_HEARTBEAT_MS);
    beat.unref();
    try {
      await this.run(job);
    } finally {
      clearInterval(beat);
    }
  }

  /** Draw one place, trying again a few times while the engine is busy. */
  async drawPlace(place: BatchPlace, params: TravelTimeJobParams): Promise<PlaceOutcome> {
    const input = parseIsochroneInput({
      lon: place.lon,
      lat: place.lat,
      mode: params.mode,
      direction: params.direction,
      minutes: params.minutes,
    });
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { rings } = await this.routing.isochrone(input);
        return { kind: 'drawn', rings };
      } catch (e) {
        if (e instanceof UnprocessableEntityException) return { kind: 'skipped', reason: 'outside' };
        if (e instanceof ServiceUnavailableException && attempt < BUSY_RETRIES) {
          await sleep(this.busyWaitMs);
          continue;
        }
        this.log.warn(`Travel time place ${place.id} failed: ${msg(e)}`);
        return { kind: 'skipped', reason: 'failed' };
      }
    }
  }

  async run(job: TravelTimeJob): Promise<void> {
    const params = job.params as unknown as TravelTimeJobParams;
    const targetItemId = job.targetItemId;
    const fail = async (message: string): Promise<void> => {
      await this.jobs.finish(job.id, 'failed', { error: message });
      if (targetItemId) await stampItemFailed(this.prisma, targetItemId, message);
    };
    try {
      if (!Array.isArray(params?.points) || params.points.length === 0 || !targetItemId) {
        return await fail('This batch has no places to draw.');
      }
      if (!(await this.routing.status()).available) {
        return await fail('Travel time is not available on this portal right now. Try again later.');
      }

      const drawn: DrawnPlace[] = [];
      const skipped: SkippedCounts = { outside: 0, failed: 0 };
      let processed = 0;
      const places = params.points;
      for (let i = 0; i < places.length; i += BATCH_CONCURRENCY) {
        if (await this.jobs.isCancelRequested(job.id)) {
          await this.jobs.finish(job.id, 'cancelled', { processed, drawn: drawn.length, skipped });
          if (targetItemId) {
            await stampItemFailed(this.prisma, targetItemId, 'This travel time batch was cancelled.');
          }
          return;
        }
        const chunk = places.slice(i, i + BATCH_CONCURRENCY);
        const outcomes = await Promise.all(chunk.map((p) => this.drawPlace(p, params)));
        outcomes.forEach((o, k) => {
          if (o.kind === 'drawn') drawn.push({ place: chunk[k]!, rings: o.rings });
          else skipped[o.reason] += 1;
        });
        processed += chunk.length;
        await this.jobs.beat(job.id, processed, drawn.length, skipped);
      }

      if (drawn.length === 0) {
        return await fail(
          skippedSummary(skipped) ??
            'No place could be drawn. Check that the places are inside the areas travel time was built for.',
        );
      }
      if (await this.jobs.isCancelRequested(job.id)) {
        await this.jobs.finish(job.id, 'cancelled', { processed, drawn: drawn.length, skipped });
        await stampItemFailed(this.prisma, targetItemId, 'This travel time batch was cancelled.');
        return;
      }

      // Hand the result to the normal import queue, which fills the layer.
      const json = JSON.stringify(resultFeatureCollection(drawn, params));
      const staged = await this.staging.stageStream({
        stream: Readable.from([Buffer.from(json, 'utf8')]),
        originalName: 'travel-time-areas.geojson',
        ownerId: job.userId,
      });
      const featureCount = drawn.reduce((n, d) => n + d.rings.length, 0);
      await this.importJobs.enqueue({
        itemId: targetItemId,
        layerId: params.layerId,
        stagingId: staged.stagingId,
        sourceFileName: staged.originalName,
        sourceLayerName: '',
        mode: 'replace',
        totalFeatures: featureCount,
        userId: job.userId,
        orgId: job.orgId,
      });
      await this.jobs.finish(job.id, 'succeeded', { processed, drawn: drawn.length, skipped });
      this.log.log(
        `Travel time batch ${job.id}: ${drawn.length} of ${places.length} places drawn, import queued.`,
      );
    } catch (err) {
      this.log.error(`Travel time batch ${job.id} failed: ${msg(err)}`);
      await fail('The travel time areas could not be made. Try again.').catch(() => undefined);
    }
  }
}
