// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Import from a server folder (#1373): off on a many-org install, one
// import at a time, replace needs rights on the layer, and a file
// still being copied is refused.

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { TileImportService } from './tile-import.service.js';

const ORG = randomUUID();
const USER = {
  id: randomUUID(),
  orgId: ORG,
  orgRole: 'admin',
  capabilities: new Set(['can_publish_items']),
} as never;

function folder(ageSeconds = 3600) {
  const dir = mkdtempSync(join(tmpdir(), 'tile-import-svc-'));
  mkdirSync(dir, { recursive: true });
  const f = join(dir, 'a.pmtiles');
  writeFileSync(f, 'x'.repeat(100));
  const t = (Date.now() - ageSeconds * 1000) / 1000;
  utimesSync(f, t, t);
  return dir;
}

function build(opts: { canAdmin?: boolean; itemType?: string } = {}) {
  let release: () => void = () => undefined;
  const hold = new Promise<void>((r) => (release = r));
  const storage = {
    usesLocalDisk: () => false,
    reserveForUpload: jest.fn(async () => undefined),
    createMultipartUpload: jest.fn(async () => {
      await hold; // keeps the first import running
      return 'u1';
    }),
    uploadPartBuffer: jest.fn(async () => 'etag'),
    completeMultipartUpload: jest.fn(async () => undefined),
    abortMultipartUpload: jest.fn(async () => undefined),
    deleteObject: jest.fn(async () => true),
  };
  const items = {
    get: jest.fn(async () => ({ id: 'item-1', type: opts.itemType ?? 'tile_layer', orgId: ORG })),
    create: jest.fn(async () => ({ id: 'new-item' })),
    remove: jest.fn(async () => undefined),
  };
  const sharing = { canAdmin: jest.fn(() => opts.canAdmin !== false) };
  const prisma = { storageUploadGrant: { create: jest.fn(async () => ({})), deleteMany: jest.fn(async () => ({})) } };
  const tileLayer = {
    checkUploadSpace: jest.fn(async () => ({ ok: true })),
    finalizeUpload: jest.fn(async () => ({})),
  };
  const svc = new TileImportService(
    items as never,
    sharing as never,
    storage as never,
    prisma as never,
    tileLayer as never,
  );
  return { svc, release, storage, items, tileLayer };
}

describe('TileImportService', () => {
  const OLD = { ...process.env };
  beforeEach(() => resetTenancyModeForTests());
  afterEach(() => {
    process.env = { ...OLD };
    resetTenancyModeForTests();
  });

  it('answers 404 on a many-org install, for the page and for a start', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.PORTAL_TILE_IMPORT_DIR = folder();
    const { svc } = build();
    await expect(svc.overview(USER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.start(USER, { fileName: 'a.pmtiles', mode: 'new' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('reports itself off when no folder is set', async () => {
    delete process.env.PORTAL_TILE_IMPORT_DIR;
    delete process.env.GRATIS_TENANCY;
    const { svc } = build();
    expect(await svc.overview(USER)).toMatchObject({ enabled: false, reason: 'not-configured' });
  });

  it('lists the files when a folder is set', async () => {
    delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_TILE_IMPORT_DIR = folder();
    const { svc } = build();
    const o = await svc.overview(USER);
    expect(o.enabled).toBe(true);
    expect(o.files.map((f) => f.name)).toEqual(['a.pmtiles']);
  });

  it('replace needs admin rights on the layer, and a tile layer', async () => {
    delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_TILE_IMPORT_DIR = folder();
    await expect(
      build({ canAdmin: false }).svc.start(USER, { fileName: 'a.pmtiles', mode: 'replace', itemId: 'item-1' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      build({ itemType: 'map' }).svc.start(USER, { fileName: 'a.pmtiles', mode: 'replace', itemId: 'item-1' }),
    ).rejects.toThrow(/not a tile layer/);
  });

  it('refuses a file changed in the last minute', async () => {
    delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_TILE_IMPORT_DIR = folder(5);
    await expect(
      build().svc.start(USER, { fileName: 'a.pmtiles', mode: 'new' }),
    ).rejects.toThrow(/may still be copying/);
  });

  it('runs one import at a time, even for two requests at once', async () => {
    delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_TILE_IMPORT_DIR = folder();
    const { svc, release } = build();
    const results = await Promise.allSettled([
      svc.start(USER, { fileName: 'a.pmtiles', mode: 'new' }),
      svc.start(USER, { fileName: 'a.pmtiles', mode: 'new' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ConflictException);
    release();
  });

  it('gives the slot back after a refusal', async () => {
    delete process.env.GRATIS_TENANCY;
    process.env.PORTAL_TILE_IMPORT_DIR = folder();
    const { svc, release } = build();
    await expect(svc.start(USER, { fileName: '../x.pmtiles', mode: 'new' })).rejects.toThrow();
    await expect(svc.start(USER, { fileName: 'a.pmtiles', mode: 'new' })).resolves.toBeDefined();
    release();
  });
});
