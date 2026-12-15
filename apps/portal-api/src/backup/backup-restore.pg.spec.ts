// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The in-portal restore runs `pg_restore --clean --if-exists` over the
// live database. On this schema that always exits 1: the partitions of
// `observation` inherit the parent's primary key, and pg_restore's
// per-partition DROP CONSTRAINT fails with "cannot drop inherited
// constraint". The restore used to reject on any non-zero exit, so no
// in-portal restore could succeed. This dumps the migrated schema with
// pg_dump -Fc and restores it over itself through the service's real
// pg_restore call. Needs pg_dump and pg_restore on PATH.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';

import type { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { BackupService } from './backup.service.js';
import { BackupRestoreService, withoutTigerItems } from './backup-restore.service.js';
import type { MaintenanceModeService } from './maintenance-mode.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the pg_restore round trip suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_backup_restore_roundtrip';
const KEEP = '40000000-0000-4000-8000-000000000001';
const OBS = '40000000-0000-7000-9000-000000000003';
const LAYER = '40000000-0000-4000-8000-000000000004';
const ENTITY = '40000000-0000-4000-8000-000000000005';
const LATER = '40000000-0000-4000-8000-000000000002';

/** Writes a stand-in postgis_tiger_geocoder; null when the folder is read-only. */
function installStandInTiger(): string | null {
  try {
    const dir = spawnSync('pg_config', ['--sharedir'], { encoding: 'utf8' }).stdout.trim();
    const ext = join(dir, 'extension');
    // Never replace a real geocoder (a server that ships it).
    if (readdirSync(ext).some((f) => f.startsWith('postgis_tiger_geocoder'))) return null;
    writeFileSync(
      join(ext, 'postgis_tiger_geocoder.control'),
      "comment = 'test stand-in'\ndefault_version = '1.0'\nrequires = 'postgis, fuzzystrmatch'\nrelocatable = false\nschema = tiger\n",
    );
    writeFileSync(
      join(ext, 'postgis_tiger_geocoder--1.0.sql'),
      'CREATE TABLE tiger.geocode_settings (name text);\n',
    );
    return ext;
  } catch {
    return null;
  }
}

function removeStandInTiger(ext: string): void {
  rmSync(join(ext, 'postgis_tiger_geocoder.control'), { force: true });
  rmSync(join(ext, 'postgis_tiger_geocoder--1.0.sql'), { force: true });
}

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('pg_restore round trip of the migrated schema', () => {
  // Built lazily: describe.skip still runs this body without a URL.
  const url = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let dir = '';
  let dumpPath = '';
  let pool: Pool;
  let restore: (dump: string) => Promise<void>;
  let oidBefore = '';
  let standIn: string | null = null;
  let geocoderGone = false;
  let tocPath = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gg-restore-'));
    dumpPath = join(dir, 'gratisgis.dump');
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    // The restore tests drop and recreate things under this pool. When the
    // server ends an idle connection (57P01), an unhandled 'error' event
    // would fail whichever test is running, so it is ignored here.
    pool.on('error', () => undefined);
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'kept', 'Kept')`, [
      KEEP,
    ]);
    // A data layer observation: the dump carries its row in a partition
    // that has the cloned oid trigger, so the restore's COPY fires it.
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES ($1, now(), now(), $2, $3, 'create', '{}'::jsonb, 'test', '{}'::jsonb)`,
      [OBS, `data_layer:${LAYER}`, ENTITY],
    );
    // The geocoder schema older installs carry; the restore leaves it out.
    // Older installs carry the geocoder as an extension that needs
    // postgis and fuzzystrmatch, with no files behind it on a 3.7
    // image. Stand it in with real extension files when the server's
    // extension folder is writable (a local server); CI's service
    // container is not, so there it is a plain schema.
    standIn = installStandInTiger();
    if (standIn) {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS fuzzystrmatch`);
      await pool.query(`CREATE EXTENSION postgis_tiger_geocoder`);
      removeStandInTiger(standIn);
      // The files may be on a different machine than the server (CI's
      // service container), which then still ships the real geocoder.
      const left = await pool.query(
        `SELECT 1 FROM pg_available_extensions WHERE name = 'postgis_tiger_geocoder'`,
      );
      geocoderGone = left.rowCount === 0;
    } else {
      // Nothing to stand in for: the server may ship the real geocoder
      // (the CI image does), which the restore then keeps.
      await pool.query(`CREATE SCHEMA IF NOT EXISTS tiger`);
    }
    const first = await pool.query<{ oid: string }>(
      `SELECT oid FROM feature_oid WHERE scope = $1 AND entity = $2`,
      [`data_layer:${LAYER}`, ENTITY],
    );
    oidBefore = first.rows[0]!.oid;
    const dump = spawnSync('pg_dump', ['-Fc', '-f', dumpPath, url], { encoding: 'utf8' });
    if (dump.status !== 0) throw new Error(`pg_dump failed: ${dump.stderr}`);
    // The list the service restores from: no tiger geocoder items.
    tocPath = join(dir, 'filtered.toc');
    const list = spawnSync('pg_restore', ['--list', dumpPath], { encoding: 'utf8' });
    // Only a server without the geocoder files needs the filter.
    writeFileSync(tocPath, geocoderGone ? withoutTigerItems(list.stdout) : list.stdout);

    const cfg = {
      get: (key: string, fallback?: string) => (key === 'DATABASE_URL' ? url : fallback),
    } as unknown as ConfigService;
    const svc = new BackupRestoreService(
      {} as PrismaService,
      cfg,
      {} as BackupService,
      {} as MaintenanceModeService,
      {} as TileCacheService,
    );
    restore = (p) =>
      (svc as unknown as { runPgRestore: (p: string) => Promise<void> }).runPgRestore(p);
  });

  afterAll(async () => {
    await pool?.end();
    if (dir) rmSync(dir, { recursive: true, force: true });
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('pg_restore on its own exits 1 with only the inherited constraint errors', () => {
    const run = spawnSync(
      'pg_restore',
      [
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        `--use-list=${tocPath}`,
        '-d',
        url,
        dumpPath,
      ],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/cannot drop inherited constraint "observation_p\d{6}_pkey"/);
  });

  it('the service restores over the live schema and reports success', async () => {
    // Change the data after the dump; the restore must undo it.
    await pool.query(`DELETE FROM organization WHERE id = $1`, [KEEP]);
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'later', 'Later')`, [
      LATER,
    ]);
    await expect(restore(dumpPath)).resolves.toBeUndefined();
    if (geocoderGone) {
      // The server lacks the geocoder: the live copy is dropped and the
      // archive's is left out.
      const tiger = await pool.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'tiger'`);
      expect(tiger.rowCount).toBe(0);
      const ext = await pool.query(
        `SELECT 1 FROM pg_extension WHERE extname = 'postgis_tiger_geocoder'`,
      );
      expect(ext.rowCount).toBe(0);
    }
    const postgis = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`);
    expect(postgis.rowCount).toBe(1);
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM organization WHERE id IN ($1, $2)`,
      [KEEP, LATER],
    );
    expect(rows.map((r) => r.id)).toEqual([KEEP]);
    // The partitioned table and its key came back whole.
    const pk = await pool.query(`SELECT 1 FROM pg_constraint WHERE conname = 'observation_pkey'`);
    expect(pk.rowCount).toBe(1);
  });

  it('restores observation rows and their ObjectIDs', async () => {
    // pg_restore runs with an empty search_path. The oid trigger on the
    // partitions fires during COPY, so it must not rely on search_path.
    const obs = await pool.query(`SELECT id FROM observation WHERE id = $1`, [OBS]);
    expect(obs.rowCount).toBe(1);
    const oid = await pool.query<{ oid: string }>(
      `SELECT oid FROM feature_oid WHERE scope = $1 AND entity = $2`,
      [`data_layer:${LAYER}`, ENTITY],
    );
    // The same number as before the dump: ArcGIS Pro sessions hold it.
    expect(oid.rows.map((r) => r.oid)).toEqual([oidBefore]);
  });

  it('copies observation rows with the oid trigger already in place', async () => {
    // Defense in depth, not the parallel case: the restore itself keeps
    // triggers out of the data phase. If one is ever in place while rows
    // load, pg_restore's empty search_path must not break it, so this
    // runs the sections post-data first to force that order.
    const target = `${DB}_sections`;
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    // DROP ... WITH (FORCE) ends every backend on the target, including one
    // whose client has just closed but that the server has not yet reaped. The
    // client then reports 57P01 as an unhandled 'error' event and fails
    // whichever test is running (#1410, #1585), so these pools ignore it.
    admin.on('error', () => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${target} TEMPLATE template0`);
    let check: Pool | undefined;
    try {
      const targetUrl = databaseUrl(TEST_URL as string, target);
      for (const section of ['pre-data', 'post-data', 'data']) {
        const run = spawnSync(
          'pg_restore',
          [
            '--no-owner',
            '--no-privileges',
            `--use-list=${tocPath}`,
            `--section=${section}`,
            '-d',
            targetUrl,
            dumpPath,
          ],
          { encoding: 'utf8' },
        );
        expect(run.stderr.replace(/^.*cannot drop inherited constraint.*$/gm, '').trim()).toBe('');
      }
      check = new Pool({ connectionString: targetUrl, max: 1 });
      check.on('error', () => undefined);
      const rows = await check.query(`SELECT 1 FROM observation WHERE id = $1`, [OBS]);
      const oid = await check.query<{ oid: string }>(
        `SELECT oid FROM feature_oid WHERE entity = $1`,
        [ENTITY],
      );
      await check.end();
      check = undefined;
      expect(rows.rowCount).toBe(1);
      expect(oid.rows.map((r) => r.oid)).toEqual([oidBefore]);
    } finally {
      await check?.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`);
      await admin.end();
    }
  });

  it('still fails on any other error', async () => {
    await expect(restore(join(dir, 'missing.dump'))).rejects.toThrow(/pg_restore failed/);
  });
});
