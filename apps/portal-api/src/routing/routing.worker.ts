// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { JobLeaderService } from '../cron/job-leader.service.js';
import { runAsSystem } from '../common/tenant-context.js';
import { geofabrikRegions } from '../geocoder/geocoder-regions.js';
import { GeocoderRunner } from '../geocoder/geocoder-runner.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  HEARTBEAT_FRESH_SECONDS,
  heartbeatAgeSeconds,
  readBuildLog,
  readBuildStatus,
  routingPaths,
  writeBuildRequest,
  type RoutingPaths,
} from './routing-build.js';
import {
  readRoutingSetting,
  routingRefreshDue,
  ROUTING_LOG_LINES,
  writeRoutingSetting,
  type RoutingSettings,
} from './routing-settings.js';
import { routingBase } from './routing.service.js';

const POLL_MS = 10_000;
const BUILD_POLL_MS = 3_000;
/** A build that has not finished by now is not going to. */
const BUILD_TIMEOUT_MS = 6 * 60 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * Downloads the chosen regions for the routing container and follows
 * its build (#857).
 *
 * The admin page writes the choices and sets status `queued`. This
 * loop, on the leader, downloads the extracts, hands the build to the
 * routing container (routing-build.ts) and copies its progress into
 * the setting. The container serves whatever tiles it last built, so a
 * failed rebuild leaves the old data answering.
 */
@Injectable()
export class RoutingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(RoutingWorker.name);
  private readonly paths: RoutingPaths = routingPaths();
  // Reuses the geocoder's Geofabrik download, pointed at the routing folder.
  private readonly downloader = new GeocoderRunner({ bin: '', dir: this.paths.dir, port: 0 });
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: JobLeaderService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Off unless the install has a routing container to talk to.
    if (!routingBase()) {
      this.log.log('ROUTING_URL is not set; travel time is off.');
      return;
    }
    await runAsSystem('routing-recover', () => this.recoverInterrupted()).catch((err) =>
      this.log.warn(`Could not check the routing build state: ${String(err)}`),
    );
    this.running = true;
    void this.loop();
  }

  onModuleDestroy(): void {
    this.running = false;
  }

  /** A build that was mid-way when the worker stopped will not finish. */
  private async recoverInterrupted(): Promise<void> {
    const s = await readRoutingSetting(this.prisma);
    if (s.status === 'downloading' || s.status === 'building') {
      await writeRoutingSetting(this.prisma, {
        status: 'failed',
        statusMessage: 'The worker restarted during the build. Start it again.',
      });
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        if (this.leader.shouldRun()) await runAsSystem('routing-poll', () => this.tick());
      } catch (err) {
        this.log.warn(`Routing poll failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await sleep(POLL_MS);
    }
  }

  private async tick(): Promise<void> {
    let settings = await readRoutingSetting(this.prisma);
    if (settings.status === 'none' && settings.regions.length === 0) {
      const seeded = await this.seedFromEnv();
      if (!seeded) return;
      settings = seeded;
    }
    if (routingRefreshDue(settings)) {
      settings = await writeRoutingSetting(this.prisma, { status: 'queued', statusMessage: 'Scheduled refresh' });
    }
    if (settings.status !== 'queued' || settings.regions.length === 0) return;
    await this.build(settings);
  }

  /**
   * ROUTING_REGIONS (comma-separated Geofabrik ids, for example
   * `us/west-virginia`) sets up a portal whose admin page is locked,
   * such as a public demo. Only used while nothing has been chosen.
   */
  private async seedFromEnv(): Promise<RoutingSettings | null> {
    const ids = (process.env.ROUTING_REGIONS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) return null;
    const all = await geofabrikRegions();
    const regions = ids.flatMap((id) => {
      const r = all.find((x) => x.id === id);
      return r ? [{ id: r.id, name: r.name, pbfUrl: r.pbfUrl }] : [];
    });
    if (regions.length === 0) {
      this.log.warn(`ROUTING_REGIONS names no known Geofabrik region: ${ids.join(', ')}`);
      return null;
    }
    this.log.log(`Seeding travel time from ROUTING_REGIONS: ${ids.join(', ')}`);
    return writeRoutingSetting(this.prisma, {
      regions,
      status: 'queued',
      statusMessage: 'Set up from the server configuration',
    });
  }

  private async build(settings: RoutingSettings): Promise<void> {
    const startedAt = new Date().toISOString();
    try {
      // No point downloading for a container that is not there.
      const age = await heartbeatAgeSeconds(this.paths);
      if (age === null || age > HEARTBEAT_FRESH_SECONDS) {
        throw new Error(
          'The routing container is not running. Start it with: docker compose --profile routing up -d routing',
        );
      }
      await writeRoutingSetting(this.prisma, {
        status: 'downloading',
        statusMessage: 'Downloading map data',
        startedAt,
      });
      // Extracts left by an earlier failed build must not end up in this one.
      await this.downloader.tidy().catch(() => undefined);
      let lastPct = -1;
      for (const region of settings.regions) {
        await this.downloader.download(region, (bytes, total) => {
          const pct = total ? Math.floor((bytes / total) * 100) : -1;
          // Every 2%, so a 900 MB region visibly moves every 18 MB or so
          // instead of jumping in 10% steps.
          if (pct !== lastPct && pct % 2 === 0) {
            lastPct = pct;
            void writeRoutingSetting(this.prisma, {
              statusMessage: total
                ? `Downloading ${region.name}: ${pct}% (${mb(bytes)} of ${mb(total)}). Large regions can take 15 minutes or more.`
                : `Downloading ${region.name}: ${mb(bytes)}`,
            }).catch(() => undefined);
          }
        });
        lastPct = -1;
      }
      const request = {
        id: randomUUID(),
        regions: settings.regions.map((r) => r.id),
        requestedAt: new Date().toISOString(),
      };
      await writeBuildRequest(this.paths, request);
      await writeRoutingSetting(this.prisma, { status: 'building', statusMessage: 'Building travel time data. This is the longest step for large regions and shows no percentage; leave it running.' });

      const deadline = Date.now() + BUILD_TIMEOUT_MS;
      for (;;) {
        await sleep(BUILD_POLL_MS);
        const log = await readBuildLog(this.paths, ROUTING_LOG_LINES);
        const st = await readBuildStatus(this.paths);
        if (st?.requestId === request.id && st.state === 'ready') {
          await writeRoutingSetting(this.prisma, {
            status: 'ready',
            statusMessage: null,
            builtAt: st.builtAt ?? new Date().toISOString(),
            builtRegions: request.regions,
            tilesBytes: st.tilesBytes,
            log,
          });
          this.log.log(`Travel time built: ${request.regions.join(', ')}`);
          await this.downloader.tidy().catch(() => undefined);
          return;
        }
        if (st?.requestId === request.id && st.state === 'failed') {
          throw new Error(st.message ?? 'The routing build failed.');
        }
        if (Date.now() > deadline) throw new Error('The routing build took too long and was stopped.');
        await writeRoutingSetting(this.prisma, { log });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`Routing build failed: ${msg}`);
      await writeRoutingSetting(this.prisma, {
        status: 'failed',
        statusMessage: msg.split('\n').pop()?.slice(0, 300) ?? 'Build failed',
        log: await readBuildLog(this.paths, ROUTING_LOG_LINES),
      }).catch(() => undefined);
    }
  }
}
