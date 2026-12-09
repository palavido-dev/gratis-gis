// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FeatureCurrentService and the worker pass, against a real database with
// the real migrations: registers layers, fills and checks them from history
// written earlier, skips what is finished, forgets a purged item's layers
// before its log goes, and promotes due versions.
//
// Skipped unless TEST_DATABASE_URL is set (see search-index.pg.spec.ts).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Prisma } from '@prisma/client';
import { Pool, type PoolClient } from 'pg';

import { forgetItemCurrent } from './feature-current.js';
import { FeatureCurrentService } from './feature-current.service.js';
import { FeatureCurrentWorker } from './feature-current.worker.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the feature-current service suite would silently skip.');
}

jest.setTimeout(180_000);

const DB = 'gg_feature_current_svc';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function bridge(q: Pool | PoolClient) {
  const b = {
    async $queryRaw(strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) {
      const s = Array.isArray(strings) || 'raw' in (strings as object)
        ? Prisma.sql(strings as TemplateStringsArray, ...values)
        : (strings as Prisma.Sql);
      return (await q.query({ text: s.text, values: s.values })).rows;
    },
    async $executeRawUnsafe(text: string) {
      return (await q.query(text)).rowCount ?? 0;
    },
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      const c = await (q as Pool).connect();
      try {
        await c.query('BEGIN');
        const out = await fn(bridge(c));
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    },
    item: {
      async findMany(args: { where: { type: string }; take: number; cursor?: { id: string }; skip?: number }) {
        const r = await q.query(
          `SELECT id, data_json AS data FROM item
            WHERE type = $1::"ItemType" AND deleted_at IS NULL AND ($2::uuid IS NULL OR id > $2::uuid)
            ORDER BY id LIMIT $3`,
          [args.where.type.replace('_', '-'), args.cursor?.id ?? null, args.take],
        );
        return r.rows;
      },
    },
  };
  return b;
}

d('feature current service', () => {
  const ownerUrl = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let owner: Pool;
  let svc: FeatureCurrentService;
  const org = randomUUID();
  const user = randomUUID();

  async function makeItem(layerIds: string[]): Promise<string> {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 't', $4::jsonb, 'private'::"ItemAccess", now())`,
      [id, org, user, JSON.stringify({ version: 3, layers: layerIds.map((l) => ({ id: l, name: l, geometryType: 'point', fields: [] })) })],
    );
    return id;
  }
  async function write(scope: string, n: number, vf = -10) {
    for (let i = 0; i < n; i++) {
      await owner.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
         VALUES (gen_random_uuid(), now(), now() + ($2 || ' seconds')::interval, $1, gen_random_uuid(), 'create', '{}', 'a', '{}')`,
        [scope, String(vf)],
      );
    }
  }
  const rows = async (scope: string) =>
    Number((await owner.query(`SELECT count(*) AS n FROM feature_current WHERE scope = $1`, [scope])).rows[0].n);

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(ownerUrl, join(__dirname, '../../prisma/migrations'));
    owner = new Pool({ connectionString: ownerUrl, max: 4 });
    owner.on('error', () => undefined);
    svc = new FeatureCurrentService(bridge(owner) as unknown as PrismaService);
    await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'fcs', 'fcs')`, [org]);
    await owner.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'fcs-user', 'fcs@example.test', 'fcs', 'admin')`,
      [user, org],
    );
  });

  afterAll(async () => {
    await owner.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('registers, fills and checks a layer from history written before, and skips it afterwards', async () => {
    const item = await makeItem(['a']);
    const scope = `data_layer:${item}:a`;
    await write(scope, 25);
    const first = await svc.reconcileScope(scope);
    expect(first).toMatchObject({ registered: true, verified: true });
    expect(first.filledRows).toBeGreaterThanOrEqual(25);
    expect(await rows(scope)).toBe(25);
    const again = await svc.reconcileScope(scope);
    expect(again).toMatchObject({ registered: false, filledRows: 0, verified: true });
  });

  it('finds unregistered layers and then the unfinished ones', async () => {
    const item = await makeItem(['x', 'y']);
    await write(`data_layer:${item}:x`, 3);
    const added = await svc.registerMissing(500);
    expect(added).toEqual(expect.arrayContaining([`data_layer:${item}:x`, `data_layer:${item}:y`]));
    expect(await svc.registerMissing(500)).toEqual([]);
    const next = await svc.nextUnfinished(10);
    expect(next).toEqual(expect.arrayContaining([`data_layer:${item}:x`, `data_layer:${item}:y`]));
    expect(await svc.nextUnfinished(10, new Set(next))).toEqual([]);
    await svc.reconcileItem(item, ['x', 'y']);
    expect(await svc.nextUnfinished(10)).not.toContain(`data_layer:${item}:x`);
    expect(await rows(`data_layer:${item}:x`)).toBe(3);
  });

  it('does a pass of the worker: registers, fills one layer, and reports busy until none is left', async () => {
    const item = await makeItem(['w']);
    await write(`data_layer:${item}:w`, 4);
    const worker = new FeatureCurrentWorker(svc);
    let busy = true;
    for (let i = 0; i < 20 && busy; i++) busy = await worker.tick(Date.now() + i * 11 * 60 * 1000);
    expect(busy).toBe(false);
    expect(await rows(`data_layer:${item}:w`)).toBe(4);
  });

  it('forgets an item\'s layers before its log is deleted', async () => {
    const item = await makeItem(['p']);
    const scope = `data_layer:${item}:p`;
    await write(scope, 5);
    await svc.reconcileScope(scope);
    expect(await rows(scope)).toBe(5);
    await forgetItemCurrent(bridge(owner) as never, item);
    expect(await rows(scope)).toBe(0);
    expect((await owner.query(`SELECT count(*) AS n FROM feature_current_scope WHERE scope = $1`, [scope])).rows[0].n).toBe('0');
    await owner.query(`DELETE FROM observation WHERE scope = $1`, [scope]);
    expect(await rows(scope)).toBe(0);
  });

  it('promotes versions that were dated ahead once they come due', async () => {
    const item = await makeItem(['f']);
    const scope = `data_layer:${item}:f`;
    await write(scope, 1);
    await svc.reconcileScope(scope);
    const entity = (await owner.query(`SELECT entity FROM feature_current WHERE scope = $1`, [scope])).rows[0].entity;
    await owner.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES (gen_random_uuid(), now(), now() + interval '2 seconds', $1, $2, 'update', '{"v":"later"}', 'a', '{}')`,
      [scope, entity],
    );
    expect(await svc.promoteDue()).toBe(0);
    await new Promise((r) => setTimeout(r, 2500));
    expect(await svc.promoteDue()).toBeGreaterThanOrEqual(1);
    const v = await owner.query(`SELECT attrs->>'v' AS v FROM feature_current WHERE scope = $1`, [scope]);
    expect(v.rows[0].v).toBe('later');
  });
});
