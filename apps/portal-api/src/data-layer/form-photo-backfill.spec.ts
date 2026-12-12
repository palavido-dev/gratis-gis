// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  FORM_PHOTO_BACKFILL_BOOTS,
  FORM_PHOTO_BACKFILL_CURSOR,
  FORM_PHOTO_BACKFILL_DONE,
  FormPhotoBackfillService,
} from './form-photo-backfill.service.js';

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const KEY = `feature-attachment/o/${ORG}/f1`;
const photo = { key: KEY, name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 5 };

function make(opts: { done?: boolean; cursor?: string; cursorValue?: unknown; boots?: unknown } = {}) {
  const settings = new Map<string, unknown>();
  if (opts.done) settings.set(FORM_PHOTO_BACKFILL_DONE, { at: 'x' });
  if (opts.cursor) settings.set(FORM_PHOTO_BACKFILL_CURSOR, { after: opts.cursor });
  if (opts.cursorValue) settings.set(FORM_PHOTO_BACKFILL_CURSOR, opts.cursorValue);
  if (opts.boots) settings.set(FORM_PHOTO_BACKFILL_BOOTS, opts.boots);
  const items = [
    { id: 'i1', ownerId: 'u1', data: { layers: [{ id: 'l1', geometryType: 'Point' }] } },
    { id: 'i2', ownerId: 'u2', data: { layers: [{ id: 'l2', geometryType: null }] } },
  ];
  const prisma = {
    systemSetting: {
      findFirst: jest.fn(async ({ where }: { where: { key: string } }) =>
        settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null,
      ),
      upsert: jest.fn(async ({ where, create }: { where: { key: string }; create: { value: unknown } }) => {
        settings.set(where.key, create.value);
      }),
      deleteMany: jest.fn(async ({ where }: { where: { key: string } }) => {
        settings.delete(where.key);
      }),
    },
    item: {
      findMany: jest.fn(async ({ where }: { where: { id?: { gt?: string; gte?: string } } }) =>
        items.filter((i) =>
          where.id?.gte ? i.id >= where.id.gte : where.id?.gt ? i.id > where.id.gt : true,
        ),
      ),
    },
    featureAttachment: { findMany: jest.fn(async () => []) },
  };
  const seen: string[] = [];
  const calls: Array<Record<string, unknown>> = [];
  const dataLayer = {
    iterateFeatures: async function* (a: { itemId: string; layerId: string; isTable?: boolean }) {
      calls.push(a as unknown as Record<string, unknown>);
      seen.push(`${a.itemId}/${a.layerId}${a.isTable ? ':table' : ''}`);
      yield [
        { id: 'f-photo', properties: { photos: [photo], _created_by: '0a1b2c3d-0000-4000-8000-0000000000aa' } },
        { id: 'f-none', properties: { name: 'x' } },
      ];
    },
  };
  const attachments = { reconcileFormPhotos: jest.fn(async () => ({ added: 1, removed: 0 })) };
  const leader = { shouldRun: jest.fn(() => true) };
  const svc = new FormPhotoBackfillService(prisma as never, dataLayer as never, attachments as never, leader as never);
  return { svc, prisma, attachments, settings, seen, calls };
}

describe('form photo backfill (#1135)', () => {
  it('a dry run counts what is missing and writes nothing, no marker either', async () => {
    const { svc, attachments, settings } = make();
    const s = await svc.run({ dryRun: true });
    expect(s).toMatchObject({ layers: 2, featuresWithPhotos: 2, added: 2, complete: true });
    expect(attachments.reconcileFormPhotos).not.toHaveBeenCalled();
    expect(settings.size).toBe(0);
  });

  it('applies through the same reconcile, trusting the saved record, and sets the done marker', async () => {
    const { svc, attachments, settings, seen } = make();
    const s = await svc.run({ dryRun: false });
    expect(s).toMatchObject({ added: 2, complete: true });
    expect(seen).toEqual(['i1/l1', 'i2/l2:table']);
    expect(attachments.reconcileFormPhotos).toHaveBeenCalledTimes(2);
    expect(attachments.reconcileFormPhotos).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 'i1',
        layerId: 'l1',
        trustStored: true,
        features: [expect.objectContaining({ featureId: 'f-photo', createdBy: '0a1b2c3d-0000-4000-8000-0000000000aa' })],
      }),
    );
    expect(settings.has(FORM_PHOTO_BACKFILL_DONE)).toBe(true);
    expect(settings.has(FORM_PHOTO_BACKFILL_CURSOR)).toBe(false);
  });

  it('stops after --max-items, saves where it got to, and resumes from there', async () => {
    const { svc, settings, seen } = make();
    const first = await svc.run({ dryRun: false, maxItems: 1 });
    expect(first.complete).toBe(false);
    expect(settings.get(FORM_PHOTO_BACKFILL_CURSOR)).toEqual({ after: 'i1' });
    expect(settings.has(FORM_PHOTO_BACKFILL_DONE)).toBe(false);
    seen.length = 0;
    const second = await svc.run({ dryRun: false });
    expect(second.complete).toBe(true);
    expect(seen).toEqual(['i2/l2:table']);
  });

  it('the boot job does nothing once the marker is set, or when not the leader', async () => {
    const done = make({ done: true });
    await done.svc.bootRun();
    expect(done.attachments.reconcileFormPhotos).not.toHaveBeenCalled();

    const follower = make();
    follower.svc['leader'].shouldRun = jest.fn(() => false);
    await follower.svc.bootRun();
    expect(follower.attachments.reconcileFormPhotos).not.toHaveBeenCalled();
  });

  it('the boot job runs once when not done', async () => {
    const { svc, attachments, settings } = make();
    await svc.bootRun();
    expect(attachments.reconcileFormPhotos).toHaveBeenCalled();
    expect(settings.has(FORM_PHOTO_BACKFILL_DONE)).toBe(true);
  });

  it('reads attributes only, in small pages', async () => {
    const { svc, calls } = make();
    await svc.run({ dryRun: false });
    expect(calls[0]).toMatchObject({ omitGeometry: true, pageSize: 500 });
  });

  it('resumes inside a layer after the saved feature', async () => {
    const { svc, calls, seen } = make({
      cursorValue: { at: { itemId: 'i1', layerId: 'l1', entity: 'feat-9' } },
    });
    await svc.run({ dryRun: false });
    expect(seen).toEqual(['i1/l1', 'i2/l2:table']);
    expect(calls[0]).toMatchObject({ startAfter: 'feat-9' });
  });

  it('skips a layer that ended three boots in a row at the same place', async () => {
    const at = { itemId: 'i1', layerId: 'l1', entity: null };
    const { svc, seen, settings } = make({
      cursorValue: { at },
      boots: { pos: JSON.stringify(at), n: 3 },
    });
    await svc.bootRun();
    expect(seen).toEqual(['i2/l2:table']);
    expect(settings.get(FORM_PHOTO_BACKFILL_DONE)).toMatchObject({ skipped: ['i1/l1'] });
    expect(settings.has(FORM_PHOTO_BACKFILL_BOOTS)).toBe(false);
  });

  it('does not skip a layer on the first boots', async () => {
    const at = { itemId: 'i1', layerId: 'l1', entity: null };
    const { svc, seen } = make({ cursorValue: { at }, boots: { pos: JSON.stringify(at), n: 1 } });
    await svc.bootRun();
    expect(seen).toEqual(['i1/l1', 'i2/l2:table']);
  });
});
