// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Credits data collections that changed hands before the setter record
 * existed. A collection with no `collectorAccessSetBy` that was reassigned
 * is credited to the first previous owner in the audit log, so the new
 * owner does not inherit access settings the earlier owner could not have
 * backed. Collections never reassigned stay unrecorded, which already
 * means "the owner set it". Only collections with a reassign entry in the
 * audit log can be found: an entry pruned from the log leaves its
 * collection unrecorded.
 *
 * Safe to run any number of times: a collection with a record is left alone.
 */
/** Set once the backfill has run; later boots skip the audit scan. New reassigns record the earlier owner as they happen. */
export const COLLECTOR_ACCESS_BACKFILL_DONE = 'collector_access.backfilled';

/** Set once the map layer record has been filled in for existing collections. To run it again, delete the setting row. */
export const COLLECTOR_MAP_LAYERS_BACKFILL_DONE = 'collector_map_layers.backfilled';

@Injectable()
export class CollectorAccessBackfillService implements OnApplicationBootstrap {
  private readonly log = new Logger(CollectorAccessBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const timer = setTimeout(() => void this.bootRun(), 60_000);
    timer.unref();
  }

  @RunAsSystem('boot:collector-access-backfill')
  async bootRun(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      await this.bootRunMapLayers();
      const done = await this.prisma.systemSetting.findFirst({ where: { key: COLLECTOR_ACCESS_BACKFILL_DONE } });
      if (done) return;
      const n = await this.run();
      // The ids are logged so an administrator can find what to look at: a collection or layer credited to an earlier owner may stop working if that person has left.
      if (n.length > 0) this.log.log(`Recorded the earlier owner on ${n.length} reassigned data collections: ${n.join(', ')}`);
      const m = await this.runLayers();
      if (m.length > 0) this.log.log(`Recorded the earlier owner on the rules of ${m.length} reassigned data layers: ${m.join(', ')}`);
      const value = { at: new Date().toISOString(), collections: n.length, layers: m.length, collectionIds: n, layerIds: m };
      await this.prisma.systemSetting.upsert({
        where: { key: COLLECTOR_ACCESS_BACKFILL_DONE },
        create: { key: COLLECTOR_ACCESS_BACKFILL_DONE, value },
        update: { value },
      });
    } catch (err) {
      this.log.warn(`Collector access backfill stopped: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Records the map layers once; a separate marker, because installs that ran the first backfill still need this one. */
  private async bootRunMapLayers(): Promise<void> {
    const done = await this.prisma.systemSetting.findFirst({ where: { key: COLLECTOR_MAP_LAYERS_BACKFILL_DONE } });
    if (done) return;
    const k = await this.runMapLayers();
    if (k > 0) this.log.log(`Recorded the map layers on ${k} data collections`);
    const value = { at: new Date().toISOString(), collections: k };
    await this.prisma.systemSetting.upsert({
      where: { key: COLLECTOR_MAP_LAYERS_BACKFILL_DONE },
      create: { key: COLLECTOR_MAP_LAYERS_BACKFILL_DONE, value },
      update: { value },
    });
  }

  /**
   * Records, for each data collection that uses a map and has no record yet,
   * the sublayers its map draws now. This closes the collection to layers
   * added to the map later. Returns how many collections were recorded.
   */
  async runMapLayers(): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE item i
      SET data_json = jsonb_set(
        i.data_json,
        '{collectorMapLayers}',
        COALESCE((
          SELECT jsonb_agg(DISTINCT (l->'source'->>'itemId') || '|' || COALESCE(l->'source'->>'layerKey', ''))
          FROM item m,
            jsonb_array_elements(
              CASE WHEN jsonb_typeof(m.data_json->'layers') = 'array' THEN m.data_json->'layers' ELSE '[]'::jsonb END
            ) l
          WHERE m.id = CASE WHEN i.data_json->>'mapId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (i.data_json->>'mapId')::uuid END
            AND m.org_id = i.org_id
            AND l->'source'->>'kind' = 'data-layer'
            AND l->'source'->>'itemId' IS NOT NULL
        ), '[]'::jsonb)
      )
      WHERE i.type = 'data-collection'
        AND jsonb_typeof(i.data_json) = 'object'
        AND COALESCE(i.data_json->>'mapId', '') <> ''
        AND NOT (i.data_json ? 'collectorMapLayers')`;
  }

  /** Returns the ids of the collections that were credited. */
  async run(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE item i
      SET data_json = jsonb_set(
        i.data_json,
        '{collectorAccessSetBy}',
        to_jsonb((
          SELECT a.detail->>'previousOwnerId'
          FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
          ORDER BY a.at ASC LIMIT 1
        ))
      )
      WHERE i.type = 'data-collection'
        AND jsonb_typeof(i.data_json) = 'object'
        AND NOT (i.data_json ? 'collectorAccessSetBy')
        AND i.data_json ? 'collectorAccess'
        AND EXISTS (
          SELECT 1 FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
        )
      RETURNING i.id::text AS id`;
    return rows.map((r) => r.id);
  }

  /** Same for data layers that have rules: credits the first previous owner. Returns their ids. */
  async runLayers(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE item i
      SET data_json = jsonb_set(
        i.data_json,
        '{rulesSetBy}',
        to_jsonb((
          SELECT a.detail->>'previousOwnerId'
          FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
          ORDER BY a.at ASC LIMIT 1
        ))
      )
      WHERE i.type = 'data-layer'
        AND jsonb_typeof(i.data_json) = 'object'
        AND NOT (i.data_json ? 'rulesSetBy')
        AND jsonb_typeof(i.data_json->'layers') = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(i.data_json->'layers') l
          WHERE jsonb_typeof(l->'rules') = 'array' AND jsonb_array_length(l->'rules') > 0
        )
        AND EXISTS (
          SELECT 1 FROM admin_audit_event a
          WHERE a.target_type = 'item' AND a.target_id = i.id::text
            AND a.action = 'item.owner' AND a.outcome = 'succeeded'
            AND a.detail->>'previousOwnerId' IS NOT NULL
        )
      RETURNING i.id::text AS id`;
    return rows.map((r) => r.id);
  }
}
