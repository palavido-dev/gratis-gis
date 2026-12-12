// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { RunAsSystem, runAsSystem } from '../common/tenant-context.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { photoDescriptors } from '../org-export/photo-descriptors.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { isUuidShape } from '../common/uuid-shape.js';

/** Set once every data layer has been walked; the boot job does nothing after. */
export const FORM_PHOTO_BACKFILL_DONE = 'form_photos.registry_backfilled';
/** The last item finished, so a stopped run resumes where it was. */
export const FORM_PHOTO_BACKFILL_CURSOR = 'form_photos.registry_backfill_cursor';

/** Features read per page while walking a layer; kept small for memory. */
const BACKFILL_PAGE_SIZE = 500;

export interface FormPhotoBackfillSummary {
  layers: number;
  featuresWithPhotos: number;
  /** Rows that were (or, in a dry run, would be) registered. */
  added: number;
  complete: boolean;
}

/**
 * #1135: gives the form photos saved before the registry existed their
 * feature_attachment rows. New saves register as they happen (see
 * `reconcileFormPhotos`); this walks what is already stored.
 *
 * Runs by itself once after the server starts (leader only, in the
 * background, a layer at a time) and records a done marker, so a
 * restart does not repeat it. The same `run` backs the operator CLI
 * (`form-photo-backfill.main.ts`), which can dry-run and be repeated.
 * Safe to run twice: a photo that already has its row is left alone.
 */
@Injectable()
export class FormPhotoBackfillService implements OnApplicationBootstrap {
  private readonly log = new Logger(FormPhotoBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dataLayer: DataLayerEngine,
    private readonly attachments: DataLayerAttachmentsService,
    private readonly leader: LeaderElectionService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.FORM_PHOTO_BACKFILL === 'off' || process.env.NODE_ENV === 'test') return;
    // Wait for the instance to settle and for leader election, then go
    // in the background so startup is never held up.
    const timer = setTimeout(() => void this.bootRun(), 90_000);
    timer.unref();
  }

  @RunAsSystem('boot:form-photo-backfill')
  async bootRun(): Promise<void> {
    try {
      if (!this.leader.shouldRun()) return;
      if (await this.isDone()) return;
      this.log.log('Registering form photos saved before the registry existed');
      const summary = await this.run({ dryRun: false, log: (l) => this.log.log(l) });
      this.log.log(`Form photo backfill finished: ${JSON.stringify(summary)}`);
    } catch (err) {
      this.log.warn(`Form photo backfill stopped: ${err instanceof Error ? err.message : err}`);
    }
  }

  async isDone(): Promise<boolean> {
    const row = await this.prisma.systemSetting.findFirst({
      where: { key: FORM_PHOTO_BACKFILL_DONE },
    });
    return row !== null;
  }

  /**
   * Walk the data layers in item-id order, resuming after the saved
   * cursor. `dryRun` counts what would be added and writes nothing,
   * the cursor and done marker included. `force` ignores the cursor
   * and walks everything again (the CLI's repeat run).
   */
  async run(opts: {
    dryRun: boolean;
    force?: boolean;
    maxItems?: number;
    log?: (line: string) => void;
  }): Promise<FormPhotoBackfillSummary> {
    const say = opts.log ?? (() => undefined);
    const summary: FormPhotoBackfillSummary = { layers: 0, featuresWithPhotos: 0, added: 0, complete: false };
    return runAsSystem('form-photo-backfill', async () => {
      let after: string | undefined;
      if (opts.force !== true) {
        const saved = await this.prisma.systemSetting.findFirst({
          where: { key: FORM_PHOTO_BACKFILL_CURSOR },
        });
        after = (saved?.value as { after?: string } | null)?.after;
        if (after) say(`resuming after item ${after}`);
      }
      let items = 0;
      for (;;) {
        const batch = await this.prisma.item.findMany({
          where: { type: 'data_layer', ...(after ? { id: { gt: after } } : {}) },
          orderBy: { id: 'asc' },
          take: 25,
          select: { id: true, ownerId: true, data: true },
        });
        if (batch.length === 0) break;
        for (const item of batch) {
          const layers =
            ((item.data as { layers?: Array<{ id?: unknown; geometryType?: unknown }> } | null)?.layers ?? []);
          for (const layer of layers) {
            if (typeof layer.id !== 'string') continue;
            summary.layers += 1;
            await this.walkLayer(
              item.id,
              layer.id,
              layer.geometryType === null || layer.geometryType === undefined,
              item.ownerId,
              opts.dryRun,
              summary,
            );
          }
          after = item.id;
          items += 1;
          if (!opts.dryRun) {
            await this.prisma.systemSetting.upsert({
              where: { key: FORM_PHOTO_BACKFILL_CURSOR },
              create: { key: FORM_PHOTO_BACKFILL_CURSOR, value: { after } },
              update: { value: { after } },
            });
          }
          if (opts.maxItems !== undefined && items >= opts.maxItems) {
            say(`stopped after ${items} items; run again to continue`);
            return summary;
          }
          // Yield between items so a big install is not hammered.
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      summary.complete = true;
      if (!opts.dryRun) {
        const value = { at: new Date().toISOString(), ...summary };
        await this.prisma.systemSetting.upsert({
          where: { key: FORM_PHOTO_BACKFILL_DONE },
          create: { key: FORM_PHOTO_BACKFILL_DONE, value },
          update: { value },
        });
        await this.prisma.systemSetting.deleteMany({ where: { key: FORM_PHOTO_BACKFILL_CURSOR } });
      }
      return summary;
    });
  }

  private async walkLayer(
    itemId: string,
    layerId: string,
    isTable: boolean,
    ownerId: string,
    dryRun: boolean,
    summary: FormPhotoBackfillSummary,
  ): Promise<void> {
    try {
      for await (const page of this.dataLayer.iterateFeatures({
        itemId,
        layerId,
        ...(isTable ? { isTable: true } : {}),
        // Small pages: the default 10,000 features a page, each with its
        // full geometry, ran a 350,000 feature layer out of the 1 GB
        // heap and crashed portal-api on every boot (#1492).
        pageSize: BACKFILL_PAGE_SIZE,
      })) {
        const withPhotos = page.filter((f) => photoDescriptors(f.properties).length > 0);
        if (withPhotos.length === 0) continue;
        summary.featuresWithPhotos += withPhotos.length;
        if (dryRun) {
          summary.added += await this.countMissing(itemId, layerId, withPhotos);
          continue;
        }
        const r = await this.attachments.reconcileFormPhotos({
          itemId,
          layerId,
          userId: ownerId,
          trustStored: true,
          features: withPhotos.map((f) => {
            const by = f.properties['_created_by'];
            return {
              featureId: f.id,
              properties: f.properties,
              ...(typeof by === 'string' && isUuidShape(by) ? { createdBy: by } : {}),
            };
          }),
        });
        summary.added += r.added;
      }
    } catch (err) {
      this.log.warn(
        `Form photo backfill skipped ${itemId}/${layerId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private async countMissing(
    itemId: string,
    layerId: string,
    features: Array<{ id: string; properties: Record<string, unknown> }>,
  ): Promise<number> {
    const rows = await this.prisma.featureAttachment.findMany({
      where: { itemId, layerId, featureId: { in: features.map((f) => f.id) } },
      select: { featureId: true, storageKey: true },
    });
    const have = new Set(rows.map((r) => `${r.featureId}|${r.storageKey}`));
    let n = 0;
    for (const f of features) {
      for (const d of new Map(photoDescriptors(f.properties).map((x) => [x.key, x])).values()) {
        if (!have.has(`${f.id}|${d.key}`)) n += 1;
      }
    }
    return n;
  }
}
