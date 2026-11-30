// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Scale check for the organization archive (RB-20 acceptance: a layer of
// millions of features is archived and imported without growing memory
// with its size). Opt in, because it takes minutes and several GB of disk:
//
//   ARCHIVE_SCALE_FEATURES=5000000 TEST_DATABASE_URL=... pnpm --filter portal-api test org-archive.scale
//
// It seeds one point layer straight into the observation log, builds the
// archive while sampling the process's resident memory, imports it into a
// second database, and checks the counts. The ceiling for resident memory
// is ARCHIVE_SCALE_MAX_RSS_MB (default 1536): it holds the test runner,
// the database pools, and DuckDB's 256 MB working-memory cap with two
// threads. Run it with the same heap cap the worker has, for example
// NODE_OPTIONS=--max-old-space-size=768: without a cap V8 lets garbage pile
// up to a share of the machine's memory and the number says nothing about
// what the archive code holds. ARCHIVE_SCALE_GC=1 with node --expose-gc
// collects before each sample, which shows what is really retained.

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { buildArchive } from './archive-builder.js';
import { ArchiveImportService } from './archive-importer.js';
import { createArchiveSource } from './archive-source.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const N = Number(process.env.ARCHIVE_SCALE_FEATURES ?? 0);
const d = TEST_URL && N > 0 ? describe : describe.skip;
const MAX_RSS_MB = Number(process.env.ARCHIVE_SCALE_MAX_RSS_MB ?? 1536);

jest.setTimeout(4 * 60 * 60 * 1000);

const ORG = '61000000-0000-4000-8000-00000000000a';
const ORG_DST = '61000000-0000-4000-8000-0000000000d1';
const ADMIN = '62000000-0000-4000-8000-00000000000a';
const DST_ADMIN = '62000000-0000-4000-8000-0000000000d1';
const ITEM = '63000000-0000-4000-8000-00000000000a';

d('org archive at scale', () => {
  const work = mkdtempSync(join(tmpdir(), 'org-archive-scale-'));
  const url = (db: string) => {
    const u = new URL(TEST_URL!);
    u.pathname = `/${db}`;
    return u.toString();
  };
  const srcUrl = url('gg_scale_src');
  const dstUrl = url('gg_scale_dst');
  const previous = process.env.DATABASE_URL;
  let prisma: PrismaClient;
  let prismaDst: PrismaClient;
  let src: Pool;
  let dst: Pool;

  afterAll(async () => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await prisma?.$disconnect();
    await prismaDst?.$disconnect();
    await src?.end();
    await dst?.end();
    rmSync(work, { recursive: true, force: true });
  });

  it(`archives and imports ${N} features within the memory ceiling`, async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    for (const db of ['gg_scale_src', 'gg_scale_dst']) {
      await admin.query(`DROP DATABASE IF EXISTS ${db}`);
      await admin.query(`CREATE DATABASE ${db}`);
    }
    await admin.end();
    for (const u of [srcUrl, dstUrl])
      applyTestMigrations(u, join(__dirname, '../../prisma/migrations'));
    src = new Pool({ connectionString: srcUrl, max: 2, options: '-c statement_timeout=0' });
    dst = new Pool({ connectionString: dstUrl, max: 2, options: '-c statement_timeout=0' });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: srcUrl, max: 4 }) });
    prismaDst = new PrismaClient({ adapter: new PrismaPg({ connectionString: dstUrl, max: 4 }) });
    const engine = new DataLayerEngine(
      new EngineService(prisma as unknown as PrismaService),
      prisma as unknown as PrismaService,
      new TileCacheService(),
    );
    const engineDst = new DataLayerEngine(
      new EngineService(prismaDst as unknown as PrismaService),
      prismaDst as unknown as PrismaService,
      new TileCacheService(),
    );

    await src.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'big', 'Big org')`, [
      ORG,
    ]);
    await src.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'admin', 'admin@example.test', 'Admin', 'admin')`,
      [ADMIN, ORG],
    );
    await src.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Big layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        ADMIN,
        JSON.stringify({
          version: 3,
          layers: [
            {
              id: 'pts',
              name: 'Points',
              geometryType: 'point',
              fields: [
                { name: 'n', label: 'N', type: 'number', nullable: true },
                { name: 'label', label: 'Label', type: 'string', nullable: true },
              ],
            },
          ],
        }),
      ],
    );
    const scope = engine.scope(ITEM, 'pts');
    const seedStart = Date.now();
    for (let from = 0; from < N; from += 500_000) {
      const to = Math.min(N, from + 500_000);
      await src.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source, parents)
         SELECT gen_random_uuid(), now(), now(), $1, gen_random_uuid(), 'create',
                jsonb_build_object('n', g, 'label', 'point ' || g),
                ST_SetSRID(ST_MakePoint((g % 3600) / 10.0 - 180, (g % 1700) / 10.0 - 85), 4326), 'seed', '{"kind":"seed"}'::jsonb, '{}'::uuid[]
         FROM generate_series($2::int, $3::int - 1) g`,
        [scope, from, to],
      );
    }
    console.log(`seeded ${N} features in ${Math.round((Date.now() - seedStart) / 1000)}s`);

    let peak = 0;
    let atPeak = '';
    const sampler = setInterval(() => {
      // ARCHIVE_SCALE_GC=1 (with node --expose-gc) collects before each sample, to tell retained memory from garbage.
      if (process.env.ARCHIVE_SCALE_GC) (globalThis as { gc?: () => void }).gc?.();
      const m = process.memoryUsage();
      if (m.rss > peak) {
        peak = m.rss;
        atPeak = `heap ${(m.heapUsed / 1e6).toFixed(0)} MB, external ${(m.external / 1e6).toFixed(0)} MB, array buffers ${(m.arrayBuffers / 1e6).toFixed(0)} MB`;
      }
    }, 200);
    const zipPath = join(work, 'big.zip');
    const t0 = Date.now();
    const built = await buildArchive({
      source: createArchiveSource(
        prisma as unknown as PrismaService,
        engine,
        async () => ({ body: Readable.from([]), size: 0 }),
        ORG,
      ),
      stateDir: join(work, 'state'),
      zipPath,
    });
    const buildSecs = Math.round((Date.now() - t0) / 1000);
    expect(built.manifest.counts.features).toBe(N);
    console.log(
      `archive: ${N} features, ${(statSync(zipPath).size / 1e6).toFixed(0)} MB, ${buildSecs}s, peak RSS ${(peak / 1e6).toFixed(0)} MB (${atPeak})`,
    );
    const buildPeak = peak;

    await dst.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'self', 'Self')`, [
      ORG_DST,
    ]);
    await dst.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'root', 'root@example.test', 'Root', 'admin')`,
      [DST_ADMIN, ORG_DST],
    );
    process.env.DATABASE_URL = dstUrl;
    peak = 0;
    atPeak = '';
    const t1 = Date.now();
    const importer = new ArchiveImportService(
      prismaDst as unknown as PrismaService,
      {} as StorageService,
      engineDst,
    );
    const report = await importer.run({ archivePath: zipPath, apply: true, log: () => undefined });
    clearInterval(sampler);
    console.log(
      `import: ${report.result?.featuresLoaded} features, ${Math.round((Date.now() - t1) / 1000)}s, peak RSS ${(peak / 1e6).toFixed(0)} MB (${atPeak})`,
    );
    expect(report.result?.featuresLoaded).toBe(N);
    const n = await dst.query(`SELECT count(*)::int n FROM observation WHERE scope = $1`, [
      engineDst.scope(ITEM, 'pts'),
    ]);
    expect(n.rows[0].n).toBe(N);
    expect(buildPeak / 1e6).toBeLessThan(MAX_RSS_MB);
    expect(peak / 1e6).toBeLessThan(MAX_RSS_MB);
  });
});
