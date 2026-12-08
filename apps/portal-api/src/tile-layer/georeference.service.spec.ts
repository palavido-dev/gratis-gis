// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Drives TileLayerService.georeference() through the real finalize core
 * with fake storage / items / prisma and real GDAL. Skipped where GDAL
 * is not installed.
 */
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { ConflictException } from '@nestjs/common';

import { lngLatToMercator, mercatorToLngLat } from '@gratis-gis/shared-types';

import { TileLayerService } from './tile-layer.service.js';

const hasGdal = spawnSync('gdalwarp', ['--version']).status === 0;
const d = hasGdal ? describe : describe.skip;

const ORG = '11111111-1111-4111-8111-111111111111';
const SRC = `item-tile-layer/o/${ORG}/22222222-2222-4222-8222-222222222222`;
const OUT = `item-tile-layer/o/${ORG}/33333333-3333-4333-8333-333333333333`;

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3, 128);
  row[0] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function build(opts: { sourceSize?: number | null; oldSource?: string } = {}) {
  const item = {
    id: 'item-1',
    type: 'tile_layer',
    orgId: ORG,
    data: opts.oldSource ? { georef: { sourceKey: opts.oldSource } } : {},
  };
  const updates: unknown[] = [];
  const items = {
    get: jest.fn(async () => item),
    update: jest.fn(async (_u: unknown, _id: string, patch: { data: unknown }) => {
      updates.push(patch.data);
      return item;
    }),
  };
  const storage = {
    headObjectSize: jest.fn(async () => (opts.sourceSize === undefined ? 1234 : opts.sourceSize)),
    settleUpload: jest.fn(async () => undefined),
    recordStoredSize: jest.fn(async () => undefined),
    streamObjectToDisk: jest.fn(async (_k: string, _o: unknown, dest: string) => {
      await writeFile(dest, png(200, 100));
    }),
    uploadLocalFile: jest.fn(async () => ({ key: OUT, publicUrl: '/x' })),
    deleteObject: jest.fn(async () => undefined),
  };
  const prisma = {
    storageUploadGrant: { findMany: jest.fn(async () => [{ key: SRC }]) },
    $queryRaw: jest.fn(async () => [{ found: false }]),
  };
  const svc = new TileLayerService(
    items as never,
    { canAdmin: () => true } as never,
    storage as never,
    prisma as never,
    {} as never,
  );
  return { svc, items, storage, prisma, updates };
}

const user = { id: 'u1', orgId: ORG } as never;
const [ulx, uly] = lngLatToMercator(-80, 38.5);
const at = (px: number, py: number) => mercatorToLngLat(ulx + px * 10, uly - py * 10);
const pins = [at(0, 0), at(200, 100)].map(([lng, lat], i) => ({
  px: i * 200,
  py: i * 100,
  lng: lng!,
  lat: lat!,
}));

d('TileLayerService.georeference', () => {
  it('places a picture end to end and writes the item once, with georef', async () => {
    const { svc, storage, updates } = build();
    const data = await svc.georeference(user, 'item-1', {
      storageKey: SRC,
      fileName: 'old map.png',
      points: pins,
    });
    expect(data.format).toBe('cog');
    expect(data.georef?.sourceKey).toBe(SRC);
    expect(data.georef?.width).toBe(200);
    expect(data.georef?.points).toHaveLength(2);
    // The kept picture is counted before any work.
    expect(storage.settleUpload).toHaveBeenCalledWith(SRC, { orgId: ORG }, 1234);
    expect(storage.recordStoredSize).toHaveBeenCalledWith(SRC, { orgId: ORG }, 1234, 'item-1');
    // One write carries the layer and its georef together.
    expect(updates).toHaveLength(1);
    expect((updates[0] as { georef?: unknown }).georef).toBeDefined();
    // The source picture is never deleted by finalize.
    expect(storage.uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('lets go of the old picture when a different one replaces it', async () => {
    const OLD = `item-tile-layer/o/${ORG}/44444444-4444-4444-8444-444444444444`;
    const { svc, storage } = build({ oldSource: OLD });
    await svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'new.png', points: pins });
    expect(storage.deleteObject).toHaveBeenCalledWith(OLD, { orgId: ORG });
  });

  it('lets go of the old layer files after an adjust', async () => {
    const OLD_COG = `item-tile-layer/o/${ORG}/55555555-5555-4555-8555-555555555555`;
    const { svc, storage, items } = build({ oldSource: SRC });
    (items.get as jest.Mock).mockResolvedValue({
      id: 'item-1',
      type: 'tile_layer',
      orgId: ORG,
      data: { cogStorageKey: OLD_COG, georef: { sourceKey: SRC } },
    });
    await svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins });
    expect(storage.deleteObject).toHaveBeenCalledWith(OLD_COG, { orgId: ORG });
    expect(storage.deleteObject).not.toHaveBeenCalledWith(SRC, expect.anything());
  });

  it('releases the picture when a plain upload replaces a placed image', async () => {
    const { svc, storage, items } = build({ oldSource: SRC });
    (items.get as jest.Mock).mockResolvedValue({
      id: 'item-1',
      type: 'tile_layer',
      orgId: ORG,
      data: { georef: { sourceKey: SRC } },
    });
    jest
      .spyOn(svc as unknown as { finalizeUploadOnce: () => Promise<unknown> }, 'finalizeUploadOnce')
      .mockResolvedValue({ format: 'cog' });
    await svc.finalizeUpload(user, 'item-1', {
      storageKey: OUT,
      storageUrl: '/x',
      fileName: 'b.tif',
      sizeBytes: 5,
    });
    expect(storage.deleteObject).toHaveBeenCalledWith(SRC, { orgId: ORG });
  });

  it('keeps the picture when adjusting with the same one', async () => {
    const { svc, storage } = build({ oldSource: SRC });
    await svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('refuses a picture that has not finished uploading, before any work', async () => {
    const { svc, storage } = build({ sourceSize: null });
    await expect(
      svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins }),
    ).rejects.toThrow(/not finished uploading/);
    expect(storage.streamObjectToDisk).not.toHaveBeenCalled();
  });

  it('refuses a key that was not issued to the caller', async () => {
    const { svc, prisma } = build();
    prisma.storageUploadGrant.findMany.mockResolvedValue([]);
    await expect(
      svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins }),
    ).rejects.toThrow(/not issued to you/);
  });

  it('holds the per-item lock for the whole run', async () => {
    const { svc, storage } = build();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    storage.streamObjectToDisk.mockImplementation(async (_k, _o, dest) => {
      await gate;
      await writeFile(dest, png(200, 100));
    });
    const first = svc.georeference(user, 'item-1', {
      storageKey: SRC,
      fileName: 'a.png',
      points: pins,
    });
    await new Promise((r) => setTimeout(r, 50));
    await expect(
      svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins }),
    ).rejects.toBeInstanceOf(ConflictException);
    release();
    await first;
  });

  it('turns an unreadable file into a plain sentence', async () => {
    const { svc, storage } = build();
    storage.streamObjectToDisk.mockImplementation(async (_k, _o, dest) => {
      await writeFile(dest, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]));
    });
    await expect(
      svc.georeference(user, 'item-1', { storageKey: SRC, fileName: 'a.png', points: pins }),
    ).rejects.toThrow(/could not be placed/);
  });
});
