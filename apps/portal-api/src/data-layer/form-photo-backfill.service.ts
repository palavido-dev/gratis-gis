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
/** The place in a layer is saved about this often, in features read. */
const SAVE_EVERY_FEATURES = 10_000;
/** Counts boots that end at the same place; see `noteBoot`. */
export const FORM_PHOTO_BACKFILL_BOOTS = 'form_photos.registry_backfill_boots';
/** After this many boots that never got past one layer, that layer is skipped. */
const MAX_STUCK_BOOTS = 3;

/** Where a stopped walk was: inside one layer, after one feature. */
interface BackfillPlace {
  itemId: string;
  layerId: string;
  /** Last feature read; null when the layer was just entered. */
  entity: string | null;
  /** Set when the layer keeps killing the process: leave it out. */
  skip?: boolean;
}
interface BackfillCursor {
  after?: string;
  at?: BackfillPlace;
}

export interface FormPhotoBackfillSummary {
  layers: number;
  featuresWithPhotos: number;
  /** Rows that were (or, in a dry run, would be) registered. */
  added: number;
  /** `itemId/layerId` of layers left out because they kept ending the process. */
  skipped: string[];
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
 * (`operator photos:register`), which can dry-run and be repeated.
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
      await this.noteBoot();
      this.log.log('Registering form photos saved before the registry existed');
      const summary = await this.run({ dryRun: false, log: (l) => this.log.log(l) });
      this.log.log(`Form photo backfill finished: ${JSON.stringify(summary)}`);
    } catch (err) {
      this.log.warn(`Form photo backfill stopped: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * A layer that runs the process out of memory never reaches the
   * code that saves the cursor, so each boot would die on it again.
   * Count the boots that start from the same saved place; after
   * MAX_STUCK_BOOTS of them, mark that layer to be skipped.
   */
  private async noteBoot(): Promise<void> {
    const saved = await this.prisma.systemSetting.findFirst({ where: { key: FORM_PHOTO_BACKFILL_CURSOR } });
    const cursor = (saved?.value ?? null) as BackfillCursor | null;
    const pos = JSON.stringify(cursor?.at ? { ...cursor.at, skip: undefined } : (cursor ?? null));
    const row = await this.prisma.systemSetting.findFirst({ where: { key: FORM_PHOTO_BACKFILL_BOOTS } });
    const prev = row?.value as { pos?: string; n?: number } | null;
    const n = prev?.pos === pos ? (prev.n ?? 0) + 1 : 1;
    await this.prisma.systemSetting.upsert({
      where: { key: FORM_PHOTO_BACKFILL_BOOTS },
      create: { key: FORM_PHOTO_BACKFILL_BOOTS, value: { pos, n } },
      update: { value: { pos, n } },
    });
    if (n > MAX_STUCK_BOOTS && cursor?.at && cursor.at.skip !== true) {
      this.log.warn(
        `Form photo backfill: ${n - 1} boots ended inside ${cursor.at.itemId}/${cursor.at.layerId}; skipping that layer`,
      );
      await this.prisma.systemSetting.upsert({
        where: { key: FORM_PHOTO_BACKFILL_CURSOR },
        create: { key: FORM_PHOTO_BACKFILL_CURSOR, value: { ...cursor, at: { ...cursor.at, skip: true } } },
        update: { value: { ...cursor, at: { ...cursor.at, skip: true } } },
      });
    }
  }

  private async saveCursor(cursor: BackfillCursor): Promise<void> {
    await this.prisma.systemSetting.upsert({
      where: { key: FORM_PHOTO_BACKFILL_CURSOR },
      create: { key: FORM_PHOTO_BACKFILL_CURSOR, value: cursor as never },
      update: { value: cursor as never },
    });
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
    const summary: FormPhotoBackfillSummary = { layers: 0, featuresWithPhotos: 0, added: 0, skipped: [], complete: false };
    return runAsSystem('form-photo-backfill', async () => {
      let after: string | undefined;
      let at: BackfillPlace | undefined;
      if (opts.force !== true) {
        const saved = await this.prisma.systemSetting.findFirst({
          where: { key: FORM_PHOTO_BACKFILL_CURSOR },
        });
        const cur = (saved?.value ?? null) as BackfillCursor | null;
        after = cur?.after;
        at = cur?.at;
        if (at) say(`resuming inside item ${at.itemId}, layer ${at.layerId}${at.skip ? ' (skipping it)' : ''}`);
        else if (after) say(`resuming after item ${after}`);
      }
      let items = 0;
      for (;;) {
        const batch = await this.prisma.item.findMany({
          where: {
            type: 'data_layer',
            ...(at ? { id: { gte: at.itemId } } : after ? { id: { gt: after } } : {}),
          },
          orderBy: { id: 'asc' },
          take: 25,
          select: { id: true, ownerId: true, data: true },
        });
        if (batch.length === 0) break;
        for (const item of batch) {
          const layers =
            ((item.data as { layers?: Array<{ id?: unknown; geometryType?: unknown }> } | null)?.layers ?? []);
          // Resuming inside this item: layers before the saved one are done.
          const resume = at !== undefined && at.itemId === item.id ? at : undefined;
          let reached = resume === undefined || !layers.some((l) => l.id === resume.layerId);
          for (const layer of layers) {
            if (typeof layer.id !== 'string') continue;
            let startAfter: string | null = null;
            if (!reached && resume) {
              if (layer.id !== resume.layerId) continue;
              reached = true;
              if (resume.skip === true) {
                summary.skipped.push(`${item.id}/${layer.id}`);
                say(
                  `skipped layer ${item.id}/${layer.id} (it kept ending the process). It is listed under "skipped" in the ${FORM_PHOTO_BACKFILL_DONE} setting. To walk it again, run: docker compose exec portal-api node dist/operator/operator.cli.js photos:register --apply --again (without Docker: node dist/operator/operator.cli.js photos:register --apply --again)`,
                );
                continue;
              }
              startAfter = resume.entity;
            }
            summary.layers += 1;
            await this.walkLayer(
              item.id,
              layer.id,
              layer.geometryType === null || layer.geometryType === undefined,
              item.ownerId,
              opts.dryRun,
              summary,
              startAfter,
              after,
            );
          }
          at = undefined;
          after = item.id;
          items += 1;
          if (!opts.dryRun) await this.saveCursor({ after });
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
        await this.prisma.systemSetting.deleteMany({ where: { key: FORM_PHOTO_BACKFILL_BOOTS } });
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
    startAfter: string | null,
    doneItem: string | undefined,
  ): Promise<void> {
    try {
      let sinceSave = 0;
      // Record that this layer is being entered, so a crash in it is
      // attributed to it on the next boot.
      if (!dryRun && startAfter === null) {
        await this.saveCursor({
          ...(doneItem ? { after: doneItem } : {}),
          at: { itemId, layerId, entity: null },
        });
      }
      for await (const page of this.dataLayer.iterateFeatures({
        itemId,
        layerId,
        ...(isTable ? { isTable: true } : {}),
        // Only attributes are read here.
        omitGeometry: true,
        ...(startAfter !== null ? { startAfter } : {}),
        // Small pages: the default 10,000 features a page, each with its
        // full geometry, ran a 350,000 feature layer out of the 1 GB
        // heap and crashed portal-api on every boot (#1492).
        pageSize: BACKFILL_PAGE_SIZE,
      })) {
        sinceSave += page.length;
        const last = page[page.length - 1];
        const withPhotos = page.filter((f) => photoDescriptors(f.properties).length > 0);
        if (withPhotos.length === 0) {
          if (!dryRun && last && sinceSave >= SAVE_EVERY_FEATURES) {
            sinceSave = 0;
            await this.saveCursor({
              ...(doneItem ? { after: doneItem } : {}),
              at: { itemId, layerId, entity: last.id },
            });
          }
          continue;
        }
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
        if (last && sinceSave >= SAVE_EVERY_FEATURES) {
          sinceSave = 0;
          await this.saveCursor({
            ...(doneItem ? { after: doneItem } : {}),
            at: { itemId, layerId, entity: last.id },
          });
        }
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
