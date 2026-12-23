// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Field access through the real Prisma client and the real sharing rules,
// asked twice in a row by two different people. Each call must work out its
// own rights: what the first caller was told never reaches the second.
//
// Skipped unless TEST_DATABASE_URL is set; CI sets REQUIRE_PG_SPECS.

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PolicyService } from '../policy/policy.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { createMigratedDatabase, dropDatabase } from '../testing/isolation/harness.js';
import { makeAuthUser } from '../testing/org-fixtures.js';
import { collectionFieldAccess } from './collection-field-access.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the field access suite would silently skip.');
}

jest.setTimeout(120_000);

const DB = 'gg_field_access';
const ORG = '7a000000-0000-4000-8000-00000000000a';
const OWNER = '7a000000-0000-4000-8000-0000000000a1';
const BOB = '7a000000-0000-4000-8000-0000000000b2';
const CAROL = '7a000000-0000-4000-8000-0000000000c3';
const LAYER = '7a000000-0000-4000-8000-000000000011';
const COLLECTION = '7a000000-0000-4000-8000-000000000022';

d('field access, two people in a row, real database', () => {
  let pool: Pool;
  let client: PrismaClient;
  let deps: Parameters<typeof collectionFieldAccess>[0];

  const person = (id: string, role: AuthUser['orgRole']): AuthUser =>
    makeAuthUser({ id, orgId: ORG, orgSlug: 'fa', username: id, orgRole: role });

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query("INSERT INTO organization (id, slug, name) VALUES ($1, 'fa', 'fa')", [ORG]);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    for (const [id, role] of [[OWNER, 'admin'], [BOB, 'contributor'], [CAROL, 'contributor']] as const) {
      await client.user.create({
        data: { id, orgId: ORG, username: id, email: `${id}@example.com`, fullName: id, orgRole: role },
      });
    }
    await client.item.create({
      data: {
        id: LAYER,
        orgId: ORG,
        ownerId: OWNER,
        type: 'data_layer',
        title: 'Sites',
        // Readable by the organization, editable only by its owner: collectors write through the collection.
        access: 'org',
        data: { version: 3, layers: [{ id: 'sites', geometryType: 'Point' }] },
      },
    });
    await client.item.create({
      data: {
        id: COLLECTION,
        orgId: ORG,
        ownerId: OWNER,
        type: 'data_collection',
        title: 'Collect',
        access: 'private',
        data: { targets: [{ dataLayerId: LAYER, layerKey: 'sites' }], collectorAccess: { actions: 'add', rows: 'all' } },
      },
    });
    // The collection is shared with Bob only. Carol is in the organization and has no share.
    await client.itemShare.create({
      data: { itemId: COLLECTION, principalType: 'user', principalId: BOB, permission: 'view' },
    });

    const prisma = client as unknown as PrismaService;
    const sharing = new SharingService(prisma, new PolicyService());
    // The item reads the routes make, on the real client and the real sharing rules.
    const get = async (u: AuthUser, id: string) => {
      const found = await client.item.findFirst({ where: { id }, include: { shares: true, owner: true } });
      if (!found || found.deletedAt || !sharing.canRead(u, found, found.shares)) {
        throw new NotFoundException('Item not found');
      }
      return found;
    };
    const items = {
      get,
      assertCanEditData: async (u: AuthUser, id: string) => {
        const item = await get(u, id);
        if (item.type !== 'data_layer' || !sharing.canEdit(u, item, item.shares)) {
          throw new ForbiddenException('You do not have edit permission on this item');
        }
      },
      assertLayerEditingEnabled: () => undefined,
    } as unknown as ItemsService;
    deps = {
      prisma,
      items,
      sharing,
      principalFor: async (id) => {
        const row = await client.user.findUnique({ where: { id } });
        return row ? person(row.id, row.orgRole) : null;
      },
    };
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    await dropDatabase(TEST_URL!, DB);
  });

  const call = (id: string, role: AuthUser['orgRole'] = 'contributor') =>
    collectionFieldAccess(deps, person(id, role), COLLECTION);

  it("tells the person it was shared with they can add, through the collection", async () => {
    const r = await call(BOB);
    expect(r.layers.find((l) => l.layerKey === 'sites')).toMatchObject({ canAdd: true, canEdit: false, via: 'collection' });
  });

  it('then refuses the next person, who has no right to the collection, instead of repeating the first answer', async () => {
    await call(BOB);
    await expect(call(CAROL)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('and the other way round: a refusal does not leak into the next call', async () => {
    await expect(call(CAROL)).rejects.toBeInstanceOf(NotFoundException);
    const r = await call(BOB);
    expect(r.layers.find((l) => l.layerKey === 'sites')).toMatchObject({ canAdd: true, via: 'collection' });
  });

  it('gives the layer owner full rights through the layer, in the same sequence', async () => {
    await call(BOB);
    const r = await call(OWNER, 'admin');
    expect(r.layers.find((l) => l.layerKey === 'sites')).toMatchObject({ canAdd: true, canEdit: true, canDelete: true, via: 'layer' });
    await expect(call(CAROL)).rejects.toBeInstanceOf(NotFoundException);
  });
});
