// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The move state route against a real item row: the steps persist on the layer, the refusals are 409s,
// and nothing else on the item changes.

import { join } from 'node:path';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { MoveStateController } from './move-state.controller.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the move state suite would silently skip.');
}

jest.setTimeout(120_000);

const ORG = '22000000-0000-4000-8000-000000000001';
const USER = '22000000-0000-4000-8000-000000000002';
const ITEM = '22000000-0000-4000-8000-000000000003';

d('move state route', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let controller: MoveStateController;
  let allowed = true;
  const dbUrl = (() => {
    const url = new URL(TEST_URL!);
    url.pathname = '/gg_move_state';
    return url.toString();
  })();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const user = { id: USER, orgId: ORG, username: 'mover' } as unknown as AuthUser;

  async function stored() {
    const r = await pool.query<{ data: { layers: Array<Record<string, unknown>> } }>(
      'SELECT data_json AS data FROM item WHERE id = $1',
      [ITEM],
    );
    return r.rows[0]!.data;
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query('DROP DATABASE IF EXISTS gg_move_state');
    await admin.query('CREATE DATABASE gg_move_state');
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'move-org', 'Move Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'mover', 'mover@example.test', 'Mover', 'viewer')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Move layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        USER,
        JSON.stringify({
          version: 3,
          layers: [
            { id: 'one', syncVersion: 4, fields: [] },
            { id: 'two', syncVersion: 1, fields: [] },
          ],
        }),
      ],
    );
    const items = {
      get: async () => ({ type: 'data_layer', data: await stored() }),
      assertCanImportAllRows: async () => {
        if (!allowed) throw new ForbiddenException('no');
      },
    } as unknown as ItemsService;
    controller = new MoveStateController(items, prismaClient as unknown as PrismaService);
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('starts with no state, and only copying may begin', async () => {
    expect(await controller.get(user, ITEM, 'one')).toEqual({ moveState: null, incomplete: false, next: ['copying'] });
    await expect(controller.set(user, ITEM, 'one', { state: 'switched' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('records each step on the layer, who made it, and leaves the other layer and its fields alone', async () => {
    const a = await controller.set(user, ITEM, 'one', { state: 'copying', note: 'gap rows read as the instant after' });
    expect(a.incomplete).toBe(true);
    const b = await controller.set(user, ITEM, 'one', { state: 'copied' });
    expect(b).toMatchObject({ incomplete: false, next: ['copying', 'verified'] });
    const data = await stored();
    const one = data.layers.find((l) => l.id === 'one')! as { moveState: { state: string; history: Array<Record<string, unknown>> }; syncVersion: number };
    expect(one.syncVersion).toBe(4);
    expect(one.moveState.state).toBe('copied');
    expect(one.moveState.history.map((h) => h.state)).toEqual(['copying', 'copied']);
    expect(one.moveState.history[0]).toMatchObject({ by: USER, byName: 'mover', note: 'gap rows read as the instant after' });
    expect(data.layers.find((l) => l.id === 'two')).toEqual({ id: 'two', syncVersion: 1, fields: [] });
  });

  it('refuses a switch before the copy is verified, then lets it through in order', async () => {
    await expect(controller.set(user, ITEM, 'one', { state: 'switched' })).rejects.toThrow(/verified/);
    await controller.set(user, ITEM, 'one', { state: 'verified' });
    const s = await controller.set(user, ITEM, 'one', { state: 'switched' });
    expect(s.moveState!.state).toBe('switched');
    expect((await controller.get(user, ITEM, 'one')).next).toEqual(['switchedBack']);
  });

  it('refuses a person who cannot change the whole layer, and an unknown layer', async () => {
    allowed = false;
    await expect(controller.set(user, ITEM, 'two', { state: 'copying' })).rejects.toBeInstanceOf(ForbiddenException);
    allowed = true;
    await expect(controller.get(user, ITEM, 'nope')).rejects.toThrow(/not part of this item/);
    expect((await stored()).layers.find((l) => l.id === 'two')).not.toHaveProperty('moveState');
  });
});
