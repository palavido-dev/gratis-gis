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
    async $executeRaw(strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) {
      const s = Array.isArray(strings) || 'raw' in (strings as object)
        ? Prisma.sql(strings as TemplateStringsArray, ...values)
        : (strings as Prisma.Sql);
      return (await q.query({ text: s.text, values: s.values })).rowCount ?? 0;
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
        await svc.reconcileItem(item, ['x', 'y']);
    expect(await svc.nextUnfinished(10)).not.toContain(`data_layer:${item}:x`);
    expect(await rows(`data_layer:${item}:x`)).toBe(3);
  });

  it('does a pass of the worker: registers, fills one layer, and reports busy until none is left', async () => {
    const item = await makeItem(['w']);
    await write(`data_layer:${item}:w`, 4);
    const worker = new FeatureCurrentWorker(svc);
    let busy = true;
    for (let i = 0; i < 60 && busy; i++) busy = await worker.tick(Date.now() + i * 11 * 60 * 1000);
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

  it('makes a fill and a purge wait for each other, so no row outlives its layer', async () => {
    const item = await makeItem(['race']);
    const scope = `data_layer:${item}:race`;
    await write(scope, 6);
    await owner.query('SELECT gg_feature_current_register($1)', [scope]);
    const c1 = await owner.connect();
    const c2 = await owner.connect();
    try {
      await c1.query('BEGIN');
      await c1.query('SELECT gg_feature_current_fill($1)', [scope]);
      // A second worker meets the layer lock and leaves it alone.
      const other = await c2.query('SELECT gg_feature_current_fill($1) AS n', [scope]);
      expect(other.rows[0].n).toBe('-1');
      // The purge waits for the fill in progress.
      let purged = false;
      const purge = c2.query('SELECT gg_feature_current_forget($1)', [scope]).then(() => {
        purged = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(purged).toBe(false);
      await c1.query('COMMIT');
      await purge;
      expect(purged).toBe(true);
      expect(await rows(scope)).toBe(0);
      // A fill that starts after the purge finds nothing registered.
      await expect(owner.query('SELECT gg_feature_current_fill($1)', [scope])).rejects.toMatchObject({ code: '22023' });
      expect(await rows(scope)).toBe(0);
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      c1.release();
      c2.release();
    }
  });

  it('repairs ghost rows and stale versions that a fill left, with no time window', async () => {
    const item = await makeItem(['rep']);
    const scope = `data_layer:${item}:rep`;
    await write(scope, 5, -1000);
    expect(await svc.reconcileScope(scope)).toMatchObject({ verified: true });
    // A feature that is gone from the log but still in the table (a
    // tombstone that landed during a fill) and one with an older version.
    await owner.query(
      `INSERT INTO feature_current (org_id, scope, entity, attrs, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
       VALUES ($1, $2, gen_random_uuid(), '{"ghost":true}', now() - interval '2 days', now() - interval '2 days',
               gen_random_uuid(), 'a', now(), 'a')`,
      [org, scope],
    );
    const victim = (await owner.query(`SELECT entity FROM feature_current WHERE scope = $1 AND attrs ? 'ghost' IS NOT TRUE LIMIT 1`, [scope])).rows[0].entity;
    await owner.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES (gen_random_uuid(), now(), now() - interval '1 second', $1, $2, 'update', '{"v":"newer"}', 'a', '{}')`,
      [scope, victim],
    );
    // Make the table stale for that entity by undoing the trigger's work.
    await owner.query(`UPDATE feature_current SET attrs = '{}', obs_id = gen_random_uuid(), valid_from = now() - interval '3 days', tx_time = now() - interval '3 days' WHERE scope = $1 AND entity = $2`, [scope, victim]);
    const bad = await owner.query('SELECT same FROM gg_feature_current_verify($1)', [scope]);
    expect(bad.rows[0].same).toBe(false);
    const changed = await owner.query('SELECT gg_feature_current_repair($1) AS n', [scope]);
    expect(Number(changed.rows[0].n)).toBe(2);
    expect((await owner.query('SELECT same FROM gg_feature_current_verify($1)', [scope])).rows[0].same).toBe(true);
    expect(await rows(scope)).toBe(5);
  });

  it('checks a finished layer again when its last check is old, and un-checks it on a mismatch', async () => {
    const item = await makeItem(['rc']);
    const scope = `data_layer:${item}:rc`;
    await write(scope, 4);
    expect(await svc.reconcileScope(scope)).toMatchObject({ verified: true });
    // Just checked: not due.
    expect(await svc.nextToRecheck()).not.toBe(scope);
    await owner.query(`UPDATE feature_current_scope SET checked_at = now() - interval '5 hours' WHERE scope = $1`, [scope]);
    expect(await svc.nextToRecheck()).toBe(scope);
    // Still right: the check is renewed and the layer is not due again.
    expect(await svc.recheck(scope)).toBe(true);
    expect(await svc.nextToRecheck()).not.toBe(scope);
    // A ghost row, as the delete and late edit race leaves: the check is cleared,
    // so reads stop using the table and the worker's repair picks the layer up.
    await owner.query(
      `INSERT INTO feature_current (org_id, scope, entity, attrs, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
       VALUES ($1, $2, gen_random_uuid(), '{"ghost":true}', now(), now(), gen_random_uuid(), 'a', now(), 'a')`,
      [org, scope],
    );
    await owner.query(`UPDATE feature_current_scope SET checked_at = now() - interval '5 hours' WHERE scope = $1`, [scope]);
    expect(await svc.recheck(scope)).toBe(false);
    const state = await owner.query(`SELECT checked_at FROM feature_current_scope WHERE scope = $1`, [scope]);
    expect(state.rows[0].checked_at).toBeNull();
    expect(await svc.nextUnfinished(50)).toContain(scope);
    expect(await svc.reconcileScope(scope)).toMatchObject({ verified: true });
    expect(await rows(scope)).toBe(4);
  });

  it('skips trashed items and backs off after a failure, then gives up', async () => {
    const item = await makeItem(['bk']);
    const scope = `data_layer:${item}:bk`;
    await owner.query('SELECT gg_feature_current_register($1)', [scope]);
    expect(await svc.nextUnfinished(500)).toContain(scope);
    await svc.noteAttempt(scope, 'boom');
    expect(await svc.nextUnfinished(500)).not.toContain(scope);
    const st = (await owner.query(`SELECT attempts, last_error FROM feature_current_scope WHERE scope = $1`, [scope])).rows[0];
    expect(st).toMatchObject({ attempts: 1, last_error: 'boom' });
    await owner.query(`UPDATE feature_current_scope SET last_attempt_at = now() - interval '1 day', attempts = 1 WHERE scope = $1`, [scope]);
    expect(await svc.nextUnfinished(500)).toContain(scope);
    await owner.query(`UPDATE feature_current_scope SET attempts = 8 WHERE scope = $1`, [scope]);
    expect(await svc.nextUnfinished(500)).not.toContain(scope);
    await owner.query(`UPDATE feature_current_scope SET attempts = 0, last_attempt_at = NULL WHERE scope = $1`, [scope]);
    await owner.query(`UPDATE item SET deleted_at = now() WHERE id = $1`, [item]);
    expect(await svc.nextUnfinished(500)).not.toContain(scope);
  });

  it('forgets layers whose item is gone or no longer lists them, but keeps a trashed item\'s', async () => {
    const keep = await makeItem(['k1', 'k2']);
    await svc.reconcileItem(keep, ['k1', 'k2']);
    await owner.query(`UPDATE item SET data_json = $2::jsonb WHERE id = $1`, [
      keep,
      JSON.stringify({ version: 3, layers: [{ id: 'k1', name: 'k1', geometryType: 'point', fields: [] }] }),
    ]);
    const trashed = await makeItem(['t1']);
    await svc.reconcileItem(trashed, ['t1']);
    await owner.query(`UPDATE item SET deleted_at = now() WHERE id = $1`, [trashed]);
    const gone = await makeItem(['g1']);
    await svc.reconcileItem(gone, ['g1']);
    await owner.query(`ALTER TABLE feature_current_scope DISABLE TRIGGER ALL`);
    await owner.query(`ALTER TABLE feature_current_scope ENABLE TRIGGER ALL`);
    await owner.query(`DELETE FROM observation WHERE scope = $1`, [`data_layer:${gone}:g1`]);
    await owner.query(`DELETE FROM item WHERE id = $1`, [gone]);
    const forgot = await svc.forgetStale(5000);
    expect(forgot).toEqual(expect.arrayContaining([`data_layer:${keep}:k2`, `data_layer:${gone}:g1`]));
    expect(forgot).not.toContain(`data_layer:${keep}:k1`);
    expect(forgot).not.toContain(`data_layer:${trashed}:t1`);
  });
  it('lists layers the worker gave up on and lets an operator reset one', async () => {
    const item = await makeItem(['r1']);
    const scope = `data_layer:${item}:r1`;
    await svc.reconcileItem(item, ['r1']);
    await owner.query(
      `UPDATE feature_current_scope SET checked_at = NULL, attempts = 8, last_error = 'boom', last_attempt_at = now() WHERE scope = $1`,
      [scope],
    );
    const given = await svc.givenUp(500);
    expect(given.find((g) => g.scope === scope)).toEqual({ scope, attempts: 8, lastError: 'boom' });
    expect(await svc.nextUnfinished(500)).not.toContain(scope);
    expect(await svc.reset(scope)).toBe(true);
    expect(await svc.nextUnfinished(500)).toContain(scope);
    expect((await svc.givenUp(500)).map((g) => g.scope)).not.toContain(scope);
    expect(await svc.reset(`data_layer:${randomUUID()}:nope`)).toBe(false);
  });

  it('sweeps past the first page of layers for stale ones, then starts over', async () => {
    const item = await makeItem(['s1', 's2', 's3']);
    await svc.reconcileItem(item, ['s1', 's2', 's3']);
    await owner.query(`UPDATE item SET data_json = $2::jsonb WHERE id = $1`, [
      item,
      JSON.stringify({ version: 3, layers: [{ id: 's1', name: 's1', geometryType: 'point', fields: [] }] }),
    ]);
    const seen = new Set<string>();
    for (let i = 0; i < 400 && seen.size < 2; i++) {
      for (const g of await svc.forgetStale(1)) seen.add(g);
    }
    expect(seen).toEqual(new Set([`data_layer:${item}:s2`, `data_layer:${item}:s3`]));
  });
});
