// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A move's copy request carries the run id. Asking again for the same layer, staged file and run returns the
// job already queued, running or succeeded; after a failed or cancelled job a new one is queued; two requests
// at once end with one job.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ImportJobsController } from './import-jobs.controller.js';
import { ImportJobsService } from './import-jobs.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(120_000);

const ORG = '22000000-0000-4000-8000-000000000001';
const USER = '22000000-0000-4000-8000-000000000002';
const ITEM = '22000000-0000-4000-8000-000000000003';
const LAYER = 'main';
const STAGING = '22000000-0000-4000-8000-0000000000a1';
const RUN = '22000000-0000-4000-8000-0000000000b1';

d('import job run id', () => {
  const dbName = 'gg_import_run_id';
  const url = new URL(TEST_URL ?? 'postgresql://x@localhost/x');
  url.pathname = `/${dbName}`;
  const dbUrl = url.toString();
  let pool: Pool;
  let prisma: PrismaClient;
  let controller: ImportJobsController;
  const user = { id: USER, orgId: ORG, orgRole: 'admin', username: 'u' } as unknown as AuthUser;
  const dto = { stagingId: STAGING, sourceLayerName: 'Parcels', idColumn: 'GlobalID', replaceOnlyIfUnedited: true, runId: RUN };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'o', 'O')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'u', 'u@example.test', 'U', 'admin')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'T', '{}'::jsonb, now())`,
      [ITEM, ORG, USER],
    );
    const items = {
      get: async () => ({ type: 'data_layer', data: { version: 3, layers: [{ id: LAYER }] } }),
      assertCanImportAllRows: async () => undefined,
      assertLayerEditingEnabled: () => undefined,
    };
    const staging = { getStaging: async () => ({ originalName: 'p.gdb.zip', sizeBytes: 10, layerCounts: new Map([['Parcels', 3]]) }) };
    controller = new ImportJobsController(
      new ImportJobsService(prisma as unknown as PrismaService),
      items as never,
      staging as never,
    );
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM import_job');
  });

  const post = () => controller.createJob(user, ITEM, LAYER, dto as never);
  const setStatus = (id: string, status: string) => pool.query('UPDATE import_job SET status = $2::"ImportJobStatus" WHERE id = $1', [id, status]);
  const count = async () => Number((await pool.query('SELECT count(*) FROM import_job')).rows[0].count);

  it('returns the same job for a repeated request while it is queued, running or done', async () => {
    const first = await post();
    expect((await post()).id).toBe(first.id);
    await setStatus(first.id, 'running');
    expect((await post()).id).toBe(first.id);
    await setStatus(first.id, 'succeeded');
    expect((await post()).id).toBe(first.id);
    expect(await count()).toBe(1);
  });

  it.each(['failed', 'cancelled'])('queues a new job when the earlier one %s', async (status) => {
    const first = await post();
    await setStatus(first.id, status);
    const second = await post();
    expect(second.id).not.toBe(first.id);
    expect(await count()).toBe(2);
  });

  it('two requests at once end with one job, and both get it', async () => {
    const [a, b] = await Promise.all([post(), post()]);
    expect(a.id).toBe(b.id);
    expect(await count()).toBe(1);
  });

  it('lists the jobs of a run for one layer whatever file they staged, without failed ones or other runs', async () => {
    const a = await post();
    await setStatus(a.id, 'succeeded');
    const b = await controller.createJob(user, ITEM, LAYER, { ...dto, stagingId: '22000000-0000-4000-8000-0000000000a2' } as never);
    await setStatus(b.id, 'failed');
    await controller.createJob(user, ITEM, LAYER, { ...dto, runId: '22000000-0000-4000-8000-0000000000b2' } as never);
    const rows = await controller.listForRun(user, ITEM, LAYER, RUN);
    expect(rows.map((r) => r.id)).toEqual([a.id]);
    expect(rows[0]!.insertedFeatures).toBeDefined();
  });
});
