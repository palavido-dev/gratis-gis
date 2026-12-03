// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The own-edit window of a data collection (#973). A collector whose
// edit scope is "own rows" can change or delete a record only for a
// while after the server received it. These tests run the real feature
// service and engine against Postgres and move the create observation's
// server time to put a record inside or outside the window. Own
// database, so it runs in parallel with the other pg suites.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { Item, ItemShare } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import {
  SharingService,
  featureScopeFilter,
} from '../items/sharing.service.js';
import {
  EDIT_WINDOW_REMAINING_KEY,
  OWN_EDIT_WINDOW_CLOSED,
  withEditWindow,
} from './own-edit-window.js';
import type { PolicyService } from '../policy/policy.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the share-scope suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_own_edit_window';
const ORG = '21000000-0000-4000-8000-000000000001';
const OWNER = '21000000-0000-4000-8000-000000000002';
const EDITOR = '21000000-0000-4000-8000-000000000003';
const ITEM = '21000000-0000-4000-8000-000000000004';
const LAYER = 'sites';
const FRESH = '21000000-0000-4000-8000-0000000000a1';
const STALE = '21000000-0000-4000-8000-0000000000a2';
const OTHERS = '21000000-0000-4000-8000-0000000000a3';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('share limits on v3 writes', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  let sharing: SharingService;
  let engine: DataLayerEngine;
  const url = databaseUrl(TEST_URL!, DB);

  const owner = { id: OWNER, orgId: ORG, orgRole: 'viewer', groupIds: [] } as unknown as AuthUser;
  const editor = { id: EDITOR, orgId: ORG, orgRole: 'viewer', groupIds: [] } as unknown as AuthUser;

  // An org-access layer: every org member reads it through the org
  // tier, and the editor also holds an edit share clipped to the
  // district. The org tier grants read only, so it must not widen
  // the editor's writes.
  const item = {
    id: ITEM,
    orgId: ORG,
    ownerId: OWNER,
    access: 'org',
    orgGeoBoundaryId: null,
    publicGeoBoundaryId: null,
  } as unknown as Item;
  const plainShare = {
    itemId: ITEM,
    principalType: 'user',
    principalId: EDITOR,
    permission: 'edit',
    geoLimit: null,
    geoBoundaryId: null,
    rowScope: 'all',
    editRowScope: null,
    expiresAt: null,
  } as unknown as ItemShare;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 4 });
    prismaClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url, max: 4 }),
    });
    const prisma = prismaClient as unknown as PrismaService;
    engine = new DataLayerEngine(
      new EngineService(prisma),
      prisma,
      new TileCacheService(),
    );
    service = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    sharing = new SharingService(prisma, {} as unknown as PolicyService);

    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES ($1, 'window-org', 'Window Org')`,
      [ORG],
    );
    for (const [id, name] of [[OWNER, 'owner'], [EDITOR, 'editor']] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $4, $3, 'viewer')`,
        [id, ORG, name, `${name}@example.test`],
      );
    }
    const fields = [
      { name: 'status', type: 'string', label: 'Status', nullable: true },
    ];
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Sites', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        OWNER,
        JSON.stringify({
          version: 3,
          layers: [
            { id: LAYER, syncVersion: 0, geometryType: 'Point', fields },
          ],
        }),
      ],
    );
    const at = { type: 'Point', coordinates: [0, 0] };
    for (const id of [FRESH, STALE]) {
      await service.insertFeatures(
        ITEM,
        LAYER,
        [{ globalId: id, geometry: at, properties: { status: 'open' } }],
        editor,
      );
    }
    await service.insertFeatures(
      ITEM,
      LAYER,
      [{ globalId: OTHERS, geometry: at, properties: { status: 'open' } }],
      owner,
    );
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  async function status(id: string): Promise<unknown> {
    const r = await engine.listFeatures({ itemId: ITEM, layerId: LAYER, entity: id });
    return r.features[0]?.properties.status;
  }

  const ownScope = () =>
    sharing.featureScopeFor(editor, item, [plainShare], {
      action: 'edit',
      layerPolicy: 'own-rows-only',
    });

  /** Move a record's create observation to `daysAgo` days ago. */
  async function receivedDaysAgo(id: string, daysAgo: number) {
    await pool.query(
      `UPDATE observation SET tx_time = now() - ($2 || ' days')::interval
        WHERE entity = $1::uuid AND kind = 'create'`,
      [id, String(daysAgo)],
    );
  }

  async function closedCode(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ForbiddenException);
      return (e as ForbiddenException).getResponse() as { code?: string };
    }
    throw new Error('expected the edit to be refused');
  }

  it('lets the author edit a record inside the window', async () => {
    const scope = featureScopeFilter(await ownScope());
    await receivedDaysAgo(FRESH, 1);
    await service.updateFeature(ITEM, LAYER, FRESH, { properties: { status: 'edited' } }, editor, {
      shareScope: scope,
      ownEditWindow: { window: 'P30D' },
    });
    expect(await status(FRESH)).toBe('edited');
  });

  it('refuses an edit and a delete outside the window, with a code', async () => {
    const scope = featureScopeFilter(await ownScope());
    await receivedDaysAgo(STALE, 40);
    const upd = await closedCode(
      service.updateFeature(ITEM, LAYER, STALE, { properties: { status: 'late' } }, editor, {
        shareScope: scope,
        ownEditWindow: { window: 'P30D' },
      }),
    );
    expect(upd).toMatchObject({ code: OWN_EDIT_WINDOW_CLOSED });
    const del = await closedCode(
      service.deleteFeature(ITEM, LAYER, STALE, editor, {
        shareScope: scope,
        ownEditWindow: { window: 'P30D' },
      }),
    );
    expect(del).toMatchObject({ code: OWN_EDIT_WINDOW_CLOSED });
    expect(await status(STALE)).toBe('open');
  });

  it('refuses a dry-run edit outside the window too', async () => {
    const scope = featureScopeFilter(await ownScope());
    await closedCode(
      service.updateFeature(ITEM, LAYER, STALE, { properties: { status: 'late' } }, editor, {
        shareScope: scope,
        checkOnly: true,
        ownEditWindow: { window: 'P30D' },
      }),
    );
  });

  it('applies the shorter window a deployment sets', async () => {
    const scope = featureScopeFilter(await ownScope());
    await receivedDaysAgo(FRESH, 3);
    await closedCode(
      service.updateFeature(ITEM, LAYER, FRESH, { properties: { status: 'x' } }, editor, {
        shareScope: scope,
        ownEditWindow: { window: 'P2D' },
      }),
    );
    await receivedDaysAgo(FRESH, 1);
  });

  it('a null window means the author cannot edit after submitting', async () => {
    const scope = featureScopeFilter(await ownScope());
    await closedCode(
      service.updateFeature(ITEM, LAYER, FRESH, { properties: { status: 'x' } }, editor, {
        shareScope: scope,
        ownEditWindow: { window: null },
      }),
    );
  });

  it('no window means no limit beyond the share', async () => {
    const scope = featureScopeFilter(await ownScope());
    await service.updateFeature(ITEM, LAYER, STALE, { properties: { status: 'no-window' } }, editor, {
      shareScope: scope,
    });
    expect(await status(STALE)).toBe('no-window');
  });

  it('an all-rows editor is not limited by the window', async () => {
    const all = await sharing.featureScopeFor(editor, item, [plainShare], {
      action: 'edit',
      layerPolicy: 'all-rows',
    });
    expect(all.rowScope).toBe('all');
    await service.updateFeature(ITEM, LAYER, OTHERS, { properties: { status: 'all-rows' } }, editor, {
      shareScope: featureScopeFilter(all),
      ownEditWindow: { window: 'PT1H' },
    });
    expect(await status(OTHERS)).toBe('all-rows');
  });

  it('a read reports the time left, measured on the server clock', async () => {
    await receivedDaysAgo(FRESH, 1);
    const r = await engine.listFeatures({ itemId: ITEM, layerId: LAYER, entity: FRESH });
    const [f] = withEditWindow(r.features, { window: 'P30D' }, EDITOR);
    const left = f!.properties[EDIT_WINDOW_REMAINING_KEY] as number;
    const day = 24 * 3_600_000;
    expect(left).toBeGreaterThan(28.9 * day);
    expect(left).toBeLessThanOrEqual(29 * day);
    const [g] = withEditWindow(r.features, { window: 'PT1H' }, EDITOR);
    expect(g!.properties[EDIT_WINDOW_REMAINING_KEY]).toBe(0);
  });

  it('reports no time left on a record another author created', async () => {
    // OTHERS was created by the owner on an org-access layer, so the
    // editor can read it even though they can only edit their own.
    const r = await engine.listFeatures({ itemId: ITEM, layerId: LAYER, entity: OTHERS });
    const [f] = withEditWindow(r.features, { window: 'P30D' }, EDITOR);
    expect(f!.properties[EDIT_WINDOW_REMAINING_KEY]).toBe(0);
  });
});
