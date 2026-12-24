// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerAttachmentsService } from './attachments.service.js';

/**
 * #1135: form photos saved as descriptors in a feature's attributes get a
 * feature_attachment row, and lose it when the descriptor goes.
 */

const ORG = '0a1b2c3d-0000-4000-8000-0000000000bb';
const OTHER_ORG = '0a1b2c3d-0000-4000-8000-0000000000cc';
const KEY1 = `feature-attachment/o/${ORG}/f1`;
const KEY2 = `feature-attachment/o/${ORG}/f2`;
const FOREIGN = `feature-attachment/o/${OTHER_ORG}/f3`;
const desc = (key: string, sizeBytes = 999) => ({ key, name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes });

function make(opts: { rows?: Array<{ id: string; storageKey: string }>; sizes?: Record<string, number | null>; granted?: string[] }) {
  const created: Array<Record<string, unknown>> = [];
  const deleted: string[][] = [];
  const prisma = {
    item: { findFirst: jest.fn(async () => ({ orgId: ORG })) },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    featureAttachment: {
      findMany: jest.fn(async () => opts.rows ?? []),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return data;
      }),
      deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        deleted.push(where.id.in);
        return { count: where.id.in.length };
      }),
    },
    storageUploadGrant: {
      findMany: jest.fn(async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in.filter((k) => (opts.granted ?? [KEY1, KEY2]).includes(k)).map((key) => ({ key })),
      ),
    },
  };
  const storage = {
    headObjectSize: jest.fn(async (key: string) => (opts.sizes && key in opts.sizes ? opts.sizes[key]! : 1234)),
    recordStoredSize: jest.fn(async () => undefined),
  };
  const svc = new DataLayerAttachmentsService(prisma as never, storage as never, {} as never);
  return { svc, prisma, storage, created, deleted };
}

const base = { itemId: 'item', layerId: 'lyr', userId: '0a1b2c3d-0000-4000-8000-0000000000aa' };

describe('form photo registry (#1135)', () => {
  it('registers a descriptor with the real stored size, not the claimed one', async () => {
    const { svc, created, storage } = make({});
    const r = await svc.reconcileFormPhotos({
      ...base,
      features: [{ featureId: 'feat1', properties: { photos: [desc(KEY1, 1)] } }],
    });
    expect(r).toEqual({ added: 1, removed: 0 });
    expect(created[0]).toMatchObject({ featureId: 'feat1', storageKey: KEY1, sizeBytes: 1234, fileName: 'p.jpg' });
    expect(storage.recordStoredSize).toHaveBeenCalledWith(KEY1, { orgId: ORG }, 1234, 'item');
  });

  it('finds descriptors inside JSON text in a string value', async () => {
    const { svc, created } = make({});
    await svc.reconcileFormPhotos({
      ...base,
      features: [{ featureId: 'feat1', properties: { photos: JSON.stringify([desc(KEY1)]) } }],
    });
    expect(created).toHaveLength(1);
  });

  it('does nothing the second time (a retried save)', async () => {
    const { svc, created } = make({ rows: [{ id: 'row1', storageKey: KEY1 }] });
    const r = await svc.reconcileFormPhotos({
      ...base,
      features: [{ featureId: 'feat1', properties: { photos: [desc(KEY1)] } }],
    });
    expect(r).toEqual({ added: 0, removed: 0 });
    expect(created).toHaveLength(0);
  });

  it('removes the row, not the object, when the descriptor is dropped on edit', async () => {
    const { svc, deleted, storage } = make({ rows: [{ id: 'row1', storageKey: KEY1 }, { id: 'row2', storageKey: KEY2 }] });
    const r = await svc.reconcileFormPhotos({
      ...base,
      features: [
        {
          featureId: 'feat1',
          properties: { photos: [desc(KEY2)] },
          previous: { photos: [desc(KEY1), desc(KEY2)] },
        },
      ],
    });
    expect(r).toEqual({ added: 0, removed: 1 });
    expect(deleted).toEqual([['row1']]);
    expect(storage.recordStoredSize).not.toHaveBeenCalled();
  });

  it('never removes a row for a key that was not in the previous descriptors', async () => {
    const { svc, deleted } = make({ rows: [{ id: 'row9', storageKey: KEY1 }] });
    await svc.reconcileFormPhotos({
      ...base,
      features: [{ featureId: 'feat1', properties: { photos: [] }, previous: { photos: [] } }],
    });
    expect(deleted).toHaveLength(0);
  });

  it('skips a photo that was not uploaded, one the saver was not issued, and another org\'s key', async () => {
    const { svc, created } = make({ sizes: { [KEY1]: null }, granted: [KEY2] });
    const r = await svc.reconcileFormPhotos({
      ...base,
      features: [{ featureId: 'feat1', properties: { a: desc(KEY1), b: desc(KEY2), c: desc(FOREIGN) } }],
    });
    // KEY1 is granted? no: only KEY2 is granted, so KEY1 is skipped as not issued;
    // KEY2 registers; FOREIGN never does.
    expect(r.added).toBe(1);
    expect(created.map((c) => c.storageKey)).toEqual([KEY2]);
  });

  it('a saved record the backfill trusts needs no grant, but a foreign org key still never registers', async () => {
    const { svc, created } = make({ granted: [] });
    await svc.reconcileFormPhotos({
      ...base,
      trustStored: true,
      features: [{ featureId: 'feat1', properties: { a: desc(KEY1), c: desc(FOREIGN) } }],
    });
    expect(created.map((c) => c.storageKey)).toEqual([KEY1]);
  });

  it('never throws: a failing lookup is logged and the rest carry on', async () => {
    const { svc, prisma, created } = make({});
    prisma.featureAttachment.findMany.mockRejectedValueOnce(new Error('db down'));
    const r = await svc.reconcileFormPhotos({
      ...base,
      features: [
        { featureId: 'bad', properties: { a: desc(KEY1) } },
        { featureId: 'good', properties: { a: desc(KEY2) } },
      ],
    });
    expect(r.added).toBe(1);
    expect(created[0]).toMatchObject({ featureId: 'good' });
  });

  it('skips features with no descriptors without touching the database', async () => {
    const { svc, prisma } = make({});
    await svc.reconcileFormPhotos({ ...base, features: [{ featureId: 'f', properties: { name: 'x', n: 3 } }] });
    expect(prisma.featureAttachment.findMany).not.toHaveBeenCalled();
  });
});
