// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The data export against a real PostGIS (#869). Seeds two organizations,
// exports one, and checks that: per-layer feature counts match the source,
// every format reopens in GDAL with the same count, nothing of the other
// organization is anywhere in the zip, secrets are left out, and a
// whole-org export refuses a non-admin.
//
// Skipped unless TEST_DATABASE_URL is set (needs PostGIS, like the other
// *.pg.spec.ts suites).

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { loadGdalHardened } from '../common/gdal-load.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { NotFoundException } from '@nestjs/common';
import { OrgExportController } from './org-export.controller.js';
import { OrgExportService } from './org-export.service.js';
import { OrgExportWorker } from './org-export.worker.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(240_000);

const ORG_A = '41000000-0000-4000-8000-00000000000a';
const ORG_B = '41000000-0000-4000-8000-00000000000b';
const ADMIN_A = '42000000-0000-4000-8000-00000000000a';
const VIEWER_A = '42000000-0000-4000-8000-0000000000a1';
const ADMIN_B = '42000000-0000-4000-8000-00000000000b';
const LAYERS_A = '43000000-0000-4000-8000-00000000000a';
const LAYERS_B = '43000000-0000-4000-8000-00000000000b';
const FILE_A = '43000000-0000-4000-8000-0000000000a1';
const FILE_B = '43000000-0000-4000-8000-0000000000b1';
const MAP_A = '43000000-0000-4000-8000-0000000000a2';
const VIEWER_ITEM = '43000000-0000-4000-8000-0000000000a3';
const GROUP_A = '44000000-0000-4000-8000-00000000000a';
const GROUP_B = '44000000-0000-4000-8000-00000000000b';

const ATT_OK = 'feature-attachment/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ATT_MISSING = 'feature-attachment/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ATT_OTHER_ORG = `feature-attachment/o/${ORG_B}/cccccccc-cccc-4ccc-8ccc-cccccccccccc`;
const ATT_B = 'feature-attachment/dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function layersData(prefix: string) {
  return {
    version: 3,
    layers: [
      {
        id: 'parcels',
        name: `${prefix} Parcels`,
        geometryType: 'polygon',
        fields: [
          { name: 'owner_name', label: 'Owner', type: 'string', nullable: true },
          { name: 'acres', label: 'Acres', type: 'number', nullable: true },
          { name: 'taxable', label: 'Taxable', type: 'boolean', nullable: true },
        ],
      },
      {
        id: 'visits',
        name: `${prefix} Visits`,
        geometryType: null,
        fields: [{ name: 'note', label: 'Note', type: 'string', nullable: true }],
      },
      {
        id: 'poi',
        name: `${prefix} POI`,
        geometryType: 'point',
        fields: [{ name: 'kind', label: 'Kind', type: 'string', nullable: true }],
      },
    ],
  };
}

d('data export', () => {
  const dbName = 'gg_org_export';
  const dbUrl = (() => {
    const u = new URL(TEST_URL!);
    u.pathname = `/${dbName}`;
    return u.toString();
  })();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let pool: Pool;
  let prisma: PrismaClient;
  let engine: DataLayerEngine;
  let exports: OrgExportService;
  let worker: OrgExportWorker;
  const objects = new Map<string, Buffer>();
  const stored = new Map<string, Buffer>();
  const workRoot = mkdtempSync(join(tmpdir(), 'org-export-pg-'));

  const counts: Record<string, number> = { parcels: 130, visits: 7, poi: 31 };

  async function seedFeatures(itemId: string, tag: string) {
    const principal = { sub: ADMIN_A, displayName: 'seed' };
    const inputs = (layerId: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        itemId,
        layerId,
        principal,
        globalId: undefined,
        properties:
          layerId === 'parcels'
            ? { owner_name: `${tag} owner ${i}`, acres: i + 0.25, taxable: i % 2 === 0 }
            : layerId === 'visits'
              ? { note: `${tag} visit ${i}` }
              : { kind: `${tag} poi ${i}` },
        geometry:
          layerId === 'parcels'
            ? {
                type: i % 2 ? 'Polygon' : 'MultiPolygon',
                coordinates:
                  i % 2
                    ? [
                        [
                          [0, i],
                          [1, i],
                          [1, i + 1],
                          [0, i],
                        ],
                      ]
                    : [
                        [
                          [
                            [0, i],
                            [1, i],
                            [1, i + 1],
                            [0, i],
                          ],
                        ],
                      ],
              }
            : layerId === 'poi'
              ? { type: 'Point', coordinates: [i / 10, 1] }
              : null,
      }));
    for (const layerId of ['parcels', 'visits', 'poi']) {
      await engine.writeFeaturesCreate(inputs(layerId, counts[layerId]!) as never);
    }
    // One deleted feature: it must not be exported.
    const [gone] = await engine.writeFeaturesCreate(inputs('poi', 1) as never);
    await engine.writeFeatureDelete?.({
      itemId,
      layerId: 'poi',
      globalId: gone!.globalId,
      principal,
    } as never);
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const svc = prisma as unknown as PrismaService;
    engine = new DataLayerEngine(new EngineService(svc), svc, new TileCacheService());
    exports = new OrgExportService(svc);

    const storage = {
      streamObject: async (key: string) => {
        const buf = objects.get(key);
        if (!buf) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return { body: Readable.from([buf]), contentLength: buf.length };
      },
      uploadExportArchive: async (orgId: string, path: string) => {
        const key = `org-export/o/${orgId}/00000000-0000-4000-8000-${String(stored.size).padStart(12, '0')}`;
        const dest = join(workRoot, `stored-${stored.size}.zip`);
        copyFileSync(path, dest);
        stored.set(key, readFileSync(dest));
        return { key, sizeBytes: statSync(dest).size };
      },
      deleteObject: async (key: string) => stored.delete(key),
    } as unknown as StorageService;
    worker = new OrgExportWorker(svc, storage, engine, exports);
    process.env.ORG_EXPORT_WORK_DIR = workRoot;

    for (const [id, slug] of [
      [ORG_A, 'org-a'],
      [ORG_B, 'org-b'],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $3)`, [
        id,
        slug,
        `Org ${slug}`,
      ]);
    }
    const users: Array<[string, string, string, string]> = [
      [ADMIN_A, ORG_A, 'admin-a', 'admin'],
      [VIEWER_A, ORG_A, 'viewer-a', 'viewer'],
      [ADMIN_B, ORG_B, 'admin-b', 'admin'],
    ];
    for (const [id, org, name, role] of users) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $4, $3, $5::"OrgRole")`,
        [id, org, name, `${name}@example.test`, role],
      );
    }
    await pool.query(
      `INSERT INTO "group" (id, org_id, title, owner_id) VALUES ($1, $2, 'Group A', $3), ($4, $5, 'Group B', $6)`,
      [GROUP_A, ORG_A, ADMIN_A, GROUP_B, ORG_B, ADMIN_B],
    );
    await pool.query(
      `INSERT INTO group_member (group_id, user_id, role) VALUES ($1, $2, 'member')`,
      [GROUP_A, VIEWER_A],
    );

    const item = (
      id: string,
      org: string,
      owner: string,
      type: string,
      title: string,
      data: unknown,
    ) =>
      pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
         VALUES ($1, $2, $3, $4::"ItemType", $5, $6::jsonb, now())`,
        [id, org, owner, type, title, JSON.stringify(data)],
      );
    await item(LAYERS_A, ORG_A, ADMIN_A, 'data-layer', 'Alpha data', layersData('A'));
    await item(LAYERS_B, ORG_B, ADMIN_B, 'data-layer', 'SECRET-BETA data', layersData('B'));
    await item(FILE_A, ORG_A, ADMIN_A, 'file', 'Report', {
      storageKey: 'item-file/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      fileName: 'report.pdf',
    });
    await item(FILE_B, ORG_B, ADMIN_B, 'file', 'SECRET-BETA file', {
      storageKey: 'item-file/ffffffff-ffff-4fff-8fff-ffffffffffff',
      fileName: 'beta.pdf',
    });
    await item(MAP_A, ORG_A, ADMIN_A, 'map', 'A map', {
      layers: [],
      connection: { apiKey: 'sk-live-should-not-leave', url: 'https://example.test' },
    });
    await item(VIEWER_ITEM, ORG_A, VIEWER_A, 'data-layer', 'Viewer data', {
      version: 3,
      layers: [
        {
          id: 'notes',
          name: 'Notes',
          geometryType: null,
          fields: [{ name: 'text', label: 'Text', type: 'string', nullable: true }],
        },
      ],
    });
    objects.set('item-file/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', Buffer.from('%PDF-A report'));
    objects.set('item-file/ffffffff-ffff-4fff-8fff-ffffffffffff', Buffer.from('%PDF-SECRET-BETA'));
    objects.set(ATT_OK, Buffer.from('photo bytes'));
    objects.set(ATT_B, Buffer.from('SECRET-BETA photo'));
    objects.set(ATT_OTHER_ORG, Buffer.from('SECRET-BETA other org photo'));

    const feat = '45000000-0000-4000-8000-000000000001';
    const attachment = (itemId: string, key: string, name: string) =>
      pool.query(
        `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by)
         VALUES ($1, 'parcels', $2, $3, 'image/jpeg', 11, $4, 'x', $5)`,
        [itemId, feat, name, key, ADMIN_A],
      );
    await attachment(LAYERS_A, ATT_OK, 'photo 1.jpg');
    await attachment(LAYERS_A, ATT_MISSING, 'lost.jpg');
    await attachment(LAYERS_A, ATT_OTHER_ORG, 'sneaky.jpg'); // org A item naming an org B key
    await attachment(LAYERS_B, ATT_B, 'beta.jpg');

    await seedFeatures(LAYERS_A, 'alpha');
    await seedFeatures(LAYERS_B, 'SECRET-BETA');
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    delete process.env.ORG_EXPORT_WORK_DIR;
    await prisma?.$disconnect();
    await pool?.end();
    rmSync(workRoot, { recursive: true, force: true });
  });

  async function run(
    orgId: string,
    requestedBy: string,
    scope: 'org' | 'user',
    formats = ['geojson', 'shapefile', 'gdb', 'geopackage', 'csv'],
  ) {
    await pool.query(`DELETE FROM org_export`);
    const { export: row } = await exports.enqueue({
      orgId,
      requestedBy,
      scope,
      formats: formats as never,
    });
    const job = await exports.claimNext();
    expect(job?.id).toBe(row.id);
    await worker.build(job!);
    return prisma.orgExport.findUniqueOrThrow({ where: { id: row.id } });
  }

  function unzip(row: { storageKey: string | null }): string {
    const dir = mkdtempSync(join(workRoot, 'unz-'));
    const zipPath = join(dir, 'x.zip');
    writeFileSync(zipPath, stored.get(row.storageKey!)!);
    execFileSync('unzip', ['-q', zipPath, '-d', join(dir, 'out')]);
    return join(dir, 'out');
  }

  function allFiles(dir: string): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name));
  }

  it('exports an org: counts match per layer, every format reopens in GDAL, nothing of the other org leaks', async () => {
    const row = await run(ORG_A, ADMIN_A, 'org');
    expect(row.status).toBe('ready');
    expect(row.progressDone).toBe(row.progressTotal);
    expect(Number(row.sizeBytes)).toBeGreaterThan(0);
    expect(row.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    expect(row.storageKey).toBe([...stored.keys()][0]);
    expect(row.storageKey!.startsWith(`org-export/o/${ORG_A}/`)).toBe(true);

    const out = unzip(row);
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    const titles = manifest.items.map((i: { title: string }) => i.title).sort();
    expect(titles).toEqual(['A map', 'Alpha data', 'Report', 'Viewer data']);

    // Nothing of org B anywhere in any file of the zip.
    for (const file of allFiles(out)) {
      const bytes = readFileSync(file).toString('latin1');
      expect(bytes).not.toContain('SECRET-BETA');
      expect(bytes).not.toContain(ORG_B);
      expect(bytes).not.toContain('admin-b');
    }
    // Secrets never leave.
    expect(readFileSync(join(out, 'manifest.json'), 'utf8')).not.toContain(
      'sk-live-should-not-leave',
    );
    expect(readFileSync(join(out, 'manifest.json'), 'utf8')).toContain('[removed]');

    const alpha = manifest.items.find((i: { title: string }) => i.title === 'Alpha data');
    const gdal = await loadGdalHardened();
    for (const layer of alpha.layers) {
      const want = counts[layer.id as keyof typeof counts]!;
      expect(layer.featureCount).toBe(want);
      expect(Object.keys(layer.files).sort()).toEqual([
        'csv',
        'gdb',
        'geojson',
        'geopackage',
        'shapefile',
      ]);
      for (const [format, loc] of Object.entries(layer.files) as Array<
        [string, { file: string; table?: string }]
      >) {
        const path = join(out, loc.file);
        if (format === 'csv') {
          const ds = gdal.open(path);
          expect(ds.layers.get(0).features.count()).toBe(want);
          ds.close();
          continue;
        }
        const ds = gdal.open(path);
        const lyr = loc.table ? ds.layers.get(loc.table) : ds.layers.get(0);
        expect(lyr.features.count()).toBe(want);
        ds.close();
      }
    }
    // The source count for the same layers, read the way the app reads them.
    for (const layerId of ['parcels', 'visits', 'poi']) {
      let n = 0;
      for await (const b of engine.iterateFeatures({ itemId: LAYERS_A, layerId })) n += b.length;
      expect(n).toBe(counts[layerId]);
    }

    // People and groups of this org only.
    const users = readFileSync(join(out, 'users.csv'), 'utf8');
    expect(users).toContain('admin-a');
    expect(users).toContain('viewer-a');
    expect(users).not.toContain('admin@'.concat('b'));
    expect(readFileSync(join(out, 'groups.csv'), 'utf8')).toContain('Group A');
    expect(readFileSync(join(out, 'groups.csv'), 'utf8')).not.toContain('Group B');

    // The uploaded file, as it was.
    const fileEntry = manifest.items.find((i: { title: string }) => i.title === 'Report').files[0];
    expect(readFileSync(join(out, fileEntry.path), 'utf8')).toBe('%PDF-A report');

    // Attachments: the real one with its link row; the missing one and the
    // one that names another org's key are left out and reported.
    const attachments = readFileSync(join(out, 'attachments/attachments.csv'), 'utf8')
      .trim()
      .split('\r\n');
    expect(attachments).toHaveLength(2);
    expect(attachments[1]).toContain('photo 1.jpg');
    const report = JSON.parse(readFileSync(join(out, 'export-report.json'), 'utf8'));
    expect(report.attachments).toBe(1);
    expect(report.warnings.join('\n')).toMatch(/missing from storage/);
    expect(report.warnings.join('\n')).toMatch(/not stored where attachments are kept/);
  });

  it("a per-user export holds only that person's items", async () => {
    const row = await run(ORG_A, VIEWER_A, 'user', ['geopackage']);
    expect(row.status).toBe('ready');
    const out = unzip(row);
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    expect(manifest.items.map((i: { title: string }) => i.title)).toEqual(['Viewer data']);
    expect(readdirSync(out)).not.toContain('users.csv');
  });

  it('a whole-org export queued by someone who is not an admin fails without writing anything', async () => {
    const row = await run(ORG_A, VIEWER_A, 'org', ['csv']);
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toMatch(/admin/i);
    expect(row.storageKey).toBeNull();
  });

  it('expires a finished export: the stored zip is deleted and the link stops working', async () => {
    const row = await run(ORG_A, ADMIN_A, 'org', ['csv']);
    expect(stored.has(row.storageKey!)).toBe(true);
    await pool.query(
      `UPDATE org_export SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [row.id],
    );
    await worker.expireDue();
    expect(stored.has(row.storageKey!)).toBe(false);
    const after = await prisma.orgExport.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe('expired');
    expect(after.storageKey).toBeNull();
  });

  it("answers 404-shaped nulls for another org's export and keeps one active export per person", async () => {
    await pool.query(`DELETE FROM org_export`);
    const { export: a } = await exports.enqueue({
      orgId: ORG_A,
      requestedBy: ADMIN_A,
      scope: 'org',
      formats: ['csv'],
    });
    const again = await exports.enqueue({
      orgId: ORG_A,
      requestedBy: ADMIN_A,
      scope: 'org',
      formats: ['csv'],
    });
    expect(again.alreadyQueued).toBe(true);
    expect(again.export.id).toBe(a.id);
    expect(await exports.getVisible({ id: ADMIN_B, orgId: ORG_B, isAdmin: true }, a.id)).toBeNull();
    expect(await exports.listVisible({ id: ADMIN_B, orgId: ORG_B, isAdmin: true })).toEqual([]);
    // A viewer in the same org cannot see an admin's org-wide export.
    expect(
      await exports.getVisible({ id: VIEWER_A, orgId: ORG_A, isAdmin: false }, a.id),
    ).toBeNull();
    expect(
      await exports.getVisible({ id: ADMIN_A, orgId: ORG_A, isAdmin: true }, a.id),
    ).not.toBeNull();
  });
  it('an org-wide export is closed to its requester once they are no longer an admin, or arrive with an API key', async () => {
    await pool.query(`DELETE FROM org_export`);
    const row = await run(ORG_A, ADMIN_A, 'org', ['csv']);
    expect(row.status).toBe('ready');
    const storage = {
      presignDownload: async () => 'https://example.test/zip',
      deleteObject: async () => true,
    } as unknown as StorageService;
    const controller = new OrgExportController(exports, storage);
    const asAdmin = { id: ADMIN_A, orgId: ORG_A, orgRole: 'admin', authKind: 'session' };
    const demoted = { ...asAdmin, orgRole: 'viewer' };
    const apiKey = { ...asAdmin, authKind: 'api_key' };

    // Still an admin signed in: all of it works.
    expect((await controller.downloadLink(asAdmin as never, row.id)).url).toContain('https://');

    for (const who of [demoted, apiKey]) {
      await expect(controller.get(who as never, row.id)).rejects.toThrow(NotFoundException);
      await expect(controller.downloadLink(who as never, row.id)).rejects.toThrow(
        NotFoundException,
      );
      await expect(controller.remove(who as never, row.id)).rejects.toThrow(NotFoundException);
      expect((await controller.list(who as never)).exports).toEqual([]);
    }
    // Nothing was removed by the refused calls.
    expect(await prisma.orgExport.count({ where: { id: row.id } })).toBe(1);

    // A per-user export stays with the person who asked, whatever their role.
    const mine = await run(ORG_A, VIEWER_A, 'user', ['csv']);
    const viewer = { id: VIEWER_A, orgId: ORG_A, orgRole: 'viewer', authKind: 'session' };
    expect((await controller.get(viewer as never, mine.id)).id).toBe(mine.id);
  });
});
