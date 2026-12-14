// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The sublayer label lookup is raw SQL against the item table's JSON, so
// it is run here on a real Postgres: the stub-based unit specs cannot catch
// a wrong enum value or a bad cast.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { itemIdsWithSublayerLabel } from './layer-rules-sources.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the rule source label suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const ORG = '22000000-0000-4000-8000-000000000001';
const OTHER_ORG = '22000000-0000-4000-8000-000000000002';
const USER = '22000000-0000-4000-8000-000000000003';
const OTHER_USER = '22000000-0000-4000-8000-000000000004';
const id = (n: number) => `22000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('itemIdsWithSublayerLabel', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const dbName = 'gg_rule_source_labels';
  const dbUrl = databaseUrl(TEST_URL!, dbName);

  async function addItem(n: number, orgId: string, ownerId: string, data: unknown, deleted = false) {
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at, deleted_at)
       VALUES ($1, $2, $3, 'data-layer', $4, $5::jsonb, now(), $6)`,
      [id(n), orgId, ownerId, `Item ${n}`, JSON.stringify(data), deleted ? new Date() : null],
    );
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 2 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 2 }) });
    for (const [org, slug] of [[ORG, 'labels-a'], [OTHER_ORG, 'labels-b']] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [org, slug]);
    }
    for (const [user, org, name] of [[USER, ORG, 'labels-user'], [OTHER_USER, OTHER_ORG, 'labels-other']] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [user, org, name],
      );
    }
    await addItem(1, ORG, USER, { version: 3, layers: [{ id: 'a', label: 'Park Boundaries' }, { id: 'b', label: 'Trails' }] });
    await addItem(2, ORG, USER, { version: 3 });
    await addItem(3, ORG, USER, { layers: [{ label: 'Trails' }] }, true);
    await addItem(4, OTHER_ORG, OTHER_USER, { layers: [{ label: 'Trails' }] });
    await addItem(5, ORG, USER, { layers: 'not an array' });
    await addItem(6, ORG, USER, { layers: [1, null, { id: 'z' }] });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('finds an item by a sublayer label, ignoring case', async () => {
    expect(await itemIdsWithSublayerLabel(prisma, ORG, ['park boundaries'])).toEqual([id(1)]);
    expect(await itemIdsWithSublayerLabel(prisma, ORG, ['trails', 'nothing'])).toEqual([id(1)]);
  });

  it('skips deleted items, other orgs, and data with no usable layers array', async () => {
    const found = await itemIdsWithSublayerLabel(prisma, ORG, ['trails', 'z', 'a']);
    expect(found).toEqual([id(1)]);
    expect(await itemIdsWithSublayerLabel(prisma, OTHER_ORG, ['trails'])).toEqual([id(4)]);
  });

  it('answers nothing for no labels', async () => {
    expect(await itemIdsWithSublayerLabel(prisma, ORG, [])).toEqual([]);
  });
});
