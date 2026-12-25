// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Resumable tile layer upload (#1373): the size ceiling is a setting,
// handles are bound to one user and one org, and a part set that is
// not whole cannot be completed.

import { randomBytes, randomUUID } from 'node:crypto';

import { ConflictException, ForbiddenException } from '@nestjs/common';

import { tileLayerMaxBytes, DEFAULT_TILE_LAYER_MAX_GB } from '../storage/tile-layer-limits.js';
import { pmtilesRequiredBytes } from './tile-layer.service.js';
import { TileUploadService } from './tile-upload.service.js';

const GIB = 1024 * 1024 * 1024;
const ORG = randomUUID();
const USER = { id: randomUUID(), orgId: ORG, orgRole: 'admin' } as never;
const OTHER = { id: randomUUID(), orgId: ORG, orgRole: 'admin' } as never;

function build(
  storedParts: Array<{ partNumber: number; etag: string; size: number }> = [],
  opts: { diskOk?: boolean; local?: boolean; open?: Array<{ key: string; uploadId: string; initiated: Date | null }> } = {},
) {
  const created: string[] = [];
  const storage = {
    deriveSigningKey: () => randomBytes(32),
    usesLocalDisk: () => opts.local ?? true,
    listOpenMultipartUploads: jest.fn(async () => opts.open ?? []),
    reserveForUpload: jest.fn(async () => undefined),
    createMultipartUpload: jest.fn(async (key: string) => {
      created.push(key);
      return 'upload-1';
    }),
    presignUploadPart: jest.fn(async () => 'https://storage.example/part'),
    listUploadedParts: jest.fn(async () => storedParts),
    completeMultipartUpload: jest.fn(async () => undefined),
    abortMultipartUpload: jest.fn(async () => undefined),
    deleteObject: jest.fn(async () => true),
  };
  const prisma: Record<string, unknown> = {
    storageUploadGrant: {
      count: jest.fn(async () => 0),
      aggregate: jest.fn(async () => ({ _sum: { sizeBytes: null } })),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({})),
    },
    $queryRaw: jest.fn(async () => [{ n: 0 }]),
    $executeRaw: jest.fn(async () => 0),
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  const items = { get: jest.fn(async () => ({ type: 'tile_layer', orgId: ORG })) };
  const sharing = { canAdmin: jest.fn(() => true) };
  const tileLayer = {
    checkUploadSpace: jest.fn(async () =>
      opts.diskOk === false ? { ok: false, reason: 'No room.' } : { ok: true },
    ),
  };
  const svc = new TileUploadService(
    items as never,
    sharing as never,
    storage as never,
    prisma as never,
    tileLayer as never,
  );
  return { svc, storage, prisma, created, tileLayer };
}

describe('tileLayerMaxBytes', () => {
  it('defaults to 8 GB and reads PORTAL_TILE_LAYER_MAX_GB', () => {
    expect(tileLayerMaxBytes({})).toBe(DEFAULT_TILE_LAYER_MAX_GB * GIB);
    expect(tileLayerMaxBytes({ PORTAL_TILE_LAYER_MAX_GB: '100' })).toBe(100 * GIB);
    expect(tileLayerMaxBytes({ PORTAL_TILE_LAYER_MAX_GB: '0.5' })).toBe(GIB / 2);
  });
  it('ignores junk and non-positive values', () => {
    for (const v of ['', 'abc', '0', '-4', 'NaN']) {
      expect(tileLayerMaxBytes({ PORTAL_TILE_LAYER_MAX_GB: v })).toBe(8 * GIB);
    }
  });
});

describe('pmtilesRequiredBytes', () => {
  it('is the file plus 10 percent, at least 2 GiB', () => {
    expect(pmtilesRequiredBytes(1000)).toBe(1000 + 2 * GIB);
    expect(pmtilesRequiredBytes(100 * GIB)).toBe(110 * GIB);
  });
});

describe('TileUploadService', () => {
  const OLD = process.env.PORTAL_TILE_LAYER_MAX_GB;
  afterEach(() => {
    if (OLD === undefined) delete process.env.PORTAL_TILE_LAYER_MAX_GB;
    else process.env.PORTAL_TILE_LAYER_MAX_GB = OLD;
  });

  it('refuses a file over the ceiling, and accepts it once the ceiling is raised', async () => {
    const { svc } = build();
    delete process.env.PORTAL_TILE_LAYER_MAX_GB;
    await expect(svc.startFor(USER, 'world.pmtiles', 82 * GIB)).rejects.toThrow(/too large/);
    process.env.PORTAL_TILE_LAYER_MAX_GB = '100';
    const started = await svc.startFor(USER, 'world.pmtiles', 82 * GIB);
    expect(started.partCount).toBeGreaterThan(1);
    expect(started.partCount).toBeLessThanOrEqual(10_000);
  });

  it('refuses an unsupported file type before opening anything', async () => {
    const { svc, storage } = build();
    await expect(svc.startFor(USER, 'notes.docx', 1000)).rejects.toThrow();
    expect(storage.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('opens the upload at an org-prefixed tile key and records a grant', async () => {
    const { svc, created, prisma } = build();
    await svc.startFor(USER, 'a.pmtiles', 50 * 1024 * 1024);
    expect(created[0]).toMatch(new RegExp(`^item-tile-layer/o/${ORG}/`));
    expect((prisma.storageUploadGrant as { create: jest.Mock }).create).toHaveBeenCalled();
  });

  it('binds a handle to the user who started it', async () => {
    const { svc } = build();
    const { handle } = await svc.startFor(USER, 'a.pmtiles', 1000);
    expect(() => svc.claimsFor(OTHER, handle)).toThrow(ForbiddenException);
    expect(svc.claimsFor(USER, handle).name).toBe('a.pmtiles');
  });

  it('rejects part numbers outside the upload', async () => {
    const { svc } = build();
    const { handle } = await svc.startFor(USER, 'a.pmtiles', 1000);
    await expect(svc.signParts(USER, handle, [2])).rejects.toThrow(/not part of this upload/);
    await expect(svc.signParts(USER, handle, [1])).resolves.toEqual({
      parts: [{ partNumber: 1, url: 'https://storage.example/part' }],
    });
  });

  it('will not complete with parts missing', async () => {
    const { svc, storage } = build([]);
    const { handle } = await svc.startFor(USER, 'a.pmtiles', 1000);
    await expect(svc.complete(USER, handle)).rejects.toThrow(ConflictException);
    expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
  });

  it('completes a whole upload and returns what finalize needs', async () => {
    const { svc, storage, prisma: h } = build([{ partNumber: 1, etag: 'e1', size: 1000 }]);
    const { handle } = await svc.startFor(USER, 'a.pmtiles', 1000);
    const out = await svc.complete(USER, handle);
    expect(storage.completeMultipartUpload).toHaveBeenCalled();
    // The finished upload stops counting toward the person's open-upload limit.
    expect((h.storageUploadGrant as { updateMany: jest.Mock }).updateMany).toHaveBeenCalledWith({
      where: { key: out.storageKey },
      data: { sizeBytes: 0n },
    });
    expect(out.fileName).toBe('a.pmtiles');
    expect(out.sizeBytes).toBe(1000);
    expect(out.storageKey).toMatch(/^item-tile-layer\/o\//);
    expect(out.storageUrl).toContain('/storage/private/item-tile-layer/');
  });

  it('start on an item needs the publish capability and admin rights on the item', async () => {
    const { svc } = build();
    const viewer = { id: randomUUID(), orgId: ORG, capabilities: new Set() } as never;
    await expect(svc.start(viewer, randomUUID(), 'a.pmtiles', 10)).rejects.toThrow(
      ForbiddenException,
    );
    const contributor = {
      id: randomUUID(),
      orgId: ORG,
      capabilities: new Set(['can_publish_items']),
    } as never;
    const started = await svc.start(contributor, randomUUID(), 'a.pmtiles', 10);
    expect(started.partCount).toBe(1);
  });

  it('refuses a file that does not fit on the local disk, before opening anything', async () => {
    const { svc, storage } = build([], { diskOk: false });
    await expect(svc.startFor(USER, 'a.pmtiles', 1000)).rejects.toThrow(/No room/);
    expect(storage.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('skips the local disk check for an outside object store', async () => {
    const { svc, tileLayer } = build([], { diskOk: false, local: false });
    await svc.startFor(USER, 'a.pmtiles', 1000);
    expect(tileLayer.checkUploadSpace).not.toHaveBeenCalled();
  });

  it('holds the org quota for as long as the upload handle lives', async () => {
    const { svc, storage } = build();
    await svc.startFor(USER, 'a.pmtiles', 1000);
    expect(storage.reserveForUpload).toHaveBeenCalledWith(
      'item-tile-layer',
      ORG,
      expect.any(String),
      1000,
      24 * 60 * 60 * 1000,
    );
  });

  it('abort removes the file only when nothing points at it', async () => {
    const free = build();
    const a = await free.svc.startFor(USER, 'a.pmtiles', 1000);
    (free.prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([{ found: false }]);
    await free.svc.abort(USER, a.handle);
    expect(free.storage.deleteObject).toHaveBeenCalledTimes(1);

    const used = build();
    const b = await used.svc.startFor(USER, 'a.pmtiles', 1000);
    (used.prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([{ found: true }]);
    await used.svc.abort(USER, b.handle);
    expect(used.storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(used.storage.deleteObject).not.toHaveBeenCalled();
  });

  it('sweeps uploads left open past 48 hours and keeps fresh ones', async () => {
    const now = Date.now();
    const old = new Date(now - 50 * 3600_000);
    const fresh = new Date(now - 3600_000);
    const { svc, storage } = build([], {
      open: [
        { key: 'item-tile-layer/o/x/old', uploadId: 'u1', initiated: old },
        { key: 'item-tile-layer/o/x/new', uploadId: 'u2', initiated: fresh },
        { key: 'item-tile-layer/o/x/unknown', uploadId: 'u3', initiated: null },
      ],
    });
    expect(await svc.sweepAbandonedNow(now)).toBe(1);
    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
      'item-tile-layer/o/x/old',
      expect.anything(),
      'u1',
    );
  });
});
