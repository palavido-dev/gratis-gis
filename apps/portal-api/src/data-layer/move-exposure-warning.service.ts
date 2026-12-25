// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { hasOpenMove } from '../items/move-share-guard.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * A layer in an open move to GratisGIS is meant to stay private to its owner. The server refuses to start a
 * move on a shared layer and refuses to share one during a move, but a path nobody thought of would leave
 * a half-made copy reachable. This looks once after boot (and then daily) for any data layer with an open
 * move whose access is not private, and warns in the log with the ids so an administrator can look.
 */
@Injectable()
export class MoveExposureWarningService implements OnApplicationBootstrap {
  private readonly log = new Logger(MoveExposureWarningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const first = setTimeout(() => void this.run(), 90_000);
    first.unref();
    const daily = setInterval(() => void this.run(), 24 * 60 * 60 * 1000);
    daily.unref();
  }

  /** Ids of data layers with an open move and access other than private. Empty when all is as expected. */
  async findExposed(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; data: unknown }>>`
      SELECT id::text AS id, data_json AS data
      FROM "item"
      WHERE type = 'data-layer'::"ItemType"
        AND deleted_at IS NULL
        AND access::text <> 'private'
        AND position('"moveState"' in data_json::text) > 0
      LIMIT 500`;
    return rows.filter((r) => hasOpenMove(r.data)).map((r) => r.id);
  }

  @RunAsSystem('boot:move-exposure-warning')
  async run(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      const ids = await this.findExposed();
      if (ids.length > 0) {
        this.log.warn(
          `${ids.length} data layer(s) are in an open move to GratisGIS but are not private. They may be half copied and reachable by others. Look at them: ${ids.join(', ')}`,
        );
      }
    } catch (err) {
      this.log.warn(`Move exposure check stopped: ${err instanceof Error ? err.message : err}`);
    }
  }
}
