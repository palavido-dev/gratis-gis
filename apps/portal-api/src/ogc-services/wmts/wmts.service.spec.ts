// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { WmtsService } from './wmts.service.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const NAME = `gg:L${ITEM}__roads`;
const user = { id: 'u1', orgId: 'o1' } as AuthUser;
const polygon = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };

const data = {
  version: 3,
  layers: [
    { id: 'roads', label: 'Roads', geometryType: 'LineString', fields: [{ name: 'name', type: 'string' }], bbox: [-80, 38, -79, 39] },
    { id: 'visits', label: 'Visits', geometryType: null },
  ],
};
const item: { id: string; type: string; title: string; description: string; bbox: null; data: typeof data; shares: never[]; orgId: string; publicGeoBoundaryId: string | null } = { id: ITEM, type: 'data_layer', title: 'Streets', description: 'd', bbox: null, data, shares: [], orgId: 'o1', publicGeoBoundaryId: null };

function make(opts: { scope?: { geoLimit: unknown; rowScope: 'all' | 'own' }; getFails?: boolean } = {}) {
  const mvtTile = jest.fn(async (..._args: unknown[]) => ({ mvt: Buffer.from('mvt'), etag: '"e1"' }));
  const items = {
    get: jest.fn(async () => {
      if (opts.getFails) throw new NotFoundException();
      return item;
    }),
    assertCanEditData: async () => undefined,
    assertLayerEditingEnabled: () => undefined,
  };
  const sharing = {
    featureScopeFor: async () => ({ userId: 'u1', ...(opts.scope ?? { geoLimit: null, rowScope: 'all' }) }),
    listWhere: () => ({ AND: [] }),
  };
  const prisma = {
    organization: { findFirst: jest.fn(async () => null) },
    item: {
      findMany: jest.fn(async (..._a: unknown[]) => [item]),
      findFirst: jest.fn(async (..._a: unknown[]): Promise<typeof item | null> => item),
    },
  };
  const svc = new WmtsService(prisma as never, items as never, sharing as never, { mvtTile } as never);
  return { svc, mvtTile, prisma };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('WmtsService signed in', () => {
  it('lists spatial layers only, with an XML-safe name and the stored bbox', async () => {
    const l = await make().svc.listSignedIn(user);
    expect(l).toEqual([{ name: NAME, title: 'Streets / Roads', description: 'd', bbox: [-80, 38, -79, 39] }]);
  });

  it('draws the tile from the vector tile pipeline with the same clips as the map', async () => {
    const t = make({ scope: { geoLimit: polygon, rowScope: 'own' } });
    const tile = await t.svc.tileSignedIn(user, NAME, 5, 11, 7);
    expect(tile.etag).toBe('"e1"');
    expect(tile.cacheControl).toMatch(/^private/);
    const [itemId, layer, z, x, y, opts] = t.mvtTile.mock.calls[0] as unknown as [string, string, number, number, number, Record<string, unknown>];
    expect([itemId, layer, z, x, y]).toEqual([ITEM, 'roads', 5, 7, 11]);
    expect(opts['geoLimit']).toEqual(polygon);
    expect(opts['ownRowsOnly']).toEqual({ userId: 'u1' });
  });

  it('reads a bare item id as its first layer', async () => {
    const t = make();
    await t.svc.tileSignedIn(user, ITEM, 0, 0, 0);
    expect(t.mvtTile.mock.calls[0]![1]).toBe('roads');
  });

  it('answers a table, an unreadable item, a wrong item and a bad name the same way', async () => {
    expect(await code(make().svc.tileSignedIn(user, `gg:L${ITEM}__visits`, 0, 0, 0))).toBe('InvalidParameterValue');
    expect(await code(make({ getFails: true }).svc.tileSignedIn(user, NAME, 0, 0, 0))).toBe('InvalidParameterValue');
    expect(await code(make().svc.tileSignedIn(user, NAME, 0, 0, 0, '11111111-1111-4111-8111-111111111111'))).toBe('InvalidParameterValue');
    expect(await code(make().svc.tileSignedIn(user, 'nope', 0, 0, 0))).toBe('InvalidParameterValue');
    expect(await code(make().svc.tileSignedIn(user, `gg:L${ITEM}__missing`, 0, 0, 0))).toBe('InvalidParameterValue');
  });
});

describe('WmtsService public', () => {
  it('serves a public item and applies a public cache header', async () => {
    const t = make();
    const tile = await t.svc.tilePublic(NAME, 2, 1, 1);
    expect(tile.cacheControl).toMatch(/^public/);
    expect((t.prisma.item.findFirst.mock.calls[0]![0] as { where: unknown }).where).toMatchObject({ access: 'public', deletedAt: null });
    expect(t.mvtTile).toHaveBeenCalledTimes(1);
  });

  it('publishes no extent when the public tier is clipped', async () => {
    const t = make();
    const clipped = { ...item, publicGeoBoundaryId: 'b1' };
    t.prisma.item.findMany.mockResolvedValueOnce([clipped]);
    expect((await t.svc.listPublic())[0]!.bbox).toBeNull();
    expect((await make().svc.listPublic())[0]!.bbox).toEqual([-80, 38, -79, 39]);
  });

  it('does not find a private item or a table', async () => {
    const t = make();
    t.prisma.item.findFirst.mockResolvedValueOnce(null);
    expect(await code(t.svc.tilePublic(NAME, 0, 0, 0))).toBe('InvalidParameterValue');
    expect(await code(make().svc.tilePublic(`gg:L${ITEM}__visits`, 0, 0, 0))).toBe('InvalidParameterValue');
    expect(t.mvtTile).not.toHaveBeenCalled();
  });
});
