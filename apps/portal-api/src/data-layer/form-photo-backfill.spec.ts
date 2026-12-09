// SPDX-License-Identifier: AGPL-3.0-or-later
import { FORM_PHOTO_BACKFILL_CURSOR, FORM_PHOTO_BACKFILL_DONE, FormPhotoBackfillService } from './form-photo-backfill.service.js';

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const KEY = `feature-attachment/o/${ORG}/f1`;
const photo = { key: KEY, name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 5 };

function make(opts: { done?: boolean; cursor?: string } = {}) {
  const settings = new Map<string, unknown>();
  if (opts.done) settings.set(FORM_PHOTO_BACKFILL_DONE, { at: 'x' });
  if (opts.cursor) settings.set(FORM_PHOTO_BACKFILL_CURSOR, { after: opts.cursor });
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
      findMany: jest.fn(async ({ where }: { where: { id?: { gt: string } } }) =>
        items.filter((i) => (where.id ? i.id > where.id.gt : true)),
      ),
    },
    featureAttachment: { findMany: jest.fn(async () => []) },
  };
  const seen: string[] = [];
  const dataLayer = {
    iterateFeatures: async function* (a: { itemId: string; layerId: string; isTable?: boolean }) {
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
  return { svc, prisma, attachments, settings, seen };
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
});
