// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { collectionFieldAccess } from './collection-field-access.js';

const DC = '50000000-0000-4000-8000-000000000004';
const LAYER = '50000000-0000-4000-8000-000000000001';
const ORG = 'org-1';
const user = { id: 'u', orgId: ORG } as AuthUser;
const owner = { id: 'owner', orgId: ORG } as AuthUser;

function deps(o: {
  layerEdit: boolean;
  collects?: boolean;
  data?: Record<string, unknown>;
  frozen?: boolean;
  layerPolicy?: string;
  ownerCanEdit?: boolean;
}) {
  const dc = {
    id: DC,
    type: 'data_collection',
    ownerId: 'owner',
    orgId: ORG,
    data: { targets: [{ dataLayerId: LAYER, layerKey: 'sites' }], collectorAccess: { actions: 'add-edit', rows: 'all' }, ...(o.data ?? {}) },
    shares: [],
  };
  const layer = {
    id: LAYER,
    type: 'data_layer',
    orgId: ORG,
    data: {
      version: 3,
      layers: [
        { id: 'sites', geometryType: 'Point', ...(o.layerPolicy ? { editingPolicy: o.layerPolicy } : {}), ...(o.frozen ? { editingEnabled: false } : {}) },
        { id: 'visits', geometryType: null, parentLayerId: 'sites' },
        { id: 'unrelated', geometryType: 'Point' },
      ],
    },
    shares: [],
  };
  return {
    prisma: { item: { findFirst: jest.fn() } },
    items: {
      get: jest.fn(async (_u: unknown, id: string) => (id === DC ? dc : layer)),
      assertCanEditData: jest.fn(async (who: AuthUser) => {
        if (who.id === 'owner' ? o.ownerCanEdit === false : !o.layerEdit) throw new ForbiddenException();
      }),
      assertLayerEditingEnabled: (_u: unknown, _i: unknown, l: { editingEnabled?: boolean }) => {
        if (l.editingEnabled === false) throw new ForbiddenException();
      },
    },
    sharing: {
      canCollectThrough: () => o.collects ?? true,
      collectionReach: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u' }),
      featureScopeFor: async () => ({ geoLimit: null, rowScope: 'all', userId: 'u' }),
    },
    principalFor: async () => owner,
  };
}

const run = (d: ReturnType<typeof deps>) => collectionFieldAccess(d as never, user, DC);
const by = (r: Awaited<ReturnType<typeof run>>, key: string) => r.layers.find((l) => l.layerKey === key)!;

describe('collection field access', () => {
  it('gives a view-only collector add and edit everyone\'s records by default, no delete', async () => {
    const r = await run(deps({ layerEdit: false }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: true, canEdit: true, canDelete: false, editRows: 'all', via: 'collection' });
    expect(by(r, 'visits')).toMatchObject({ canAdd: true });
  });

  it('offers nothing on a sublayer the collection does not use', async () => {
    const r = await run(deps({ layerEdit: false }));
    expect(by(r, 'unrelated')).toMatchObject({ canAdd: false, canEdit: false, via: 'none' });
  });

  it('follows the collection setting', async () => {
    const r = await run(deps({ layerEdit: false, data: { collectorAccess: { actions: 'add', rows: 'own' } } }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: true, canEdit: false, canDelete: false, editRows: 'own' });
    const r2 = await run(deps({ layerEdit: false, data: { collectorAccess: { actions: 'add-edit-delete' } } }));
    expect(by(r2, 'sites')).toMatchObject({ canDelete: true });
  });

  it('a collection with no setting offers nothing', async () => {
    const d = deps({ layerEdit: false });
    const dc = (await d.items.get(user, DC)) as { data: Record<string, unknown> };
    delete dc.data.collectorAccess;
    expect(by(await run(d), 'sites')).toMatchObject({ canAdd: false, via: 'none' });
  });

  it('offers nothing when the collection\'s owner cannot edit the layer', async () => {
    const r = await run(deps({ layerEdit: false, ownerCanEdit: false }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: false, canEdit: false, via: 'none' });
  });

  it('grants nothing when the caller is not in the collection\'s sharing', async () => {
    const r = await run(deps({ layerEdit: false, collects: false }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: false, via: 'none' });
  });

  it('a layer edit share keeps its own rules, whatever the collection says', async () => {
    const r = await run(deps({ layerEdit: true, data: { collectorAccess: { actions: 'add' } } }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: true, canEdit: true, canDelete: true, via: 'layer' });
  });

  it('a frozen layer offers nothing', async () => {
    const r = await run(deps({ layerEdit: false, frozen: true }));
    expect(by(r, 'sites')).toMatchObject({ canAdd: false, canEdit: false });
  });

  it('an own-rows-only layer policy narrows the grant to own records', async () => {
    const r = await run(deps({ layerEdit: false, layerPolicy: 'own-rows-only' }));
    expect(by(r, 'sites')).toMatchObject({ editRows: 'own' });
  });

  it('reports the own-edit window', async () => {
    const r = await run(deps({ layerEdit: false, data: { ownEditWindow: 'P30D' } }));
    expect(r.ownEditWindow).toBe('P30D');
    expect(r.photosAfterRecord).toBe(true);
  });
});

describe('a form\'s own Submissions table the collector cannot open', () => {
  function tableDeps(collects = true) {
    const dc = {
      id: DC,
      type: 'data_collection',
      ownerId: 'owner',
      orgId: ORG,
      data: { targets: [{ dataLayerId: LAYER, layerKey: 'submissions' }], collectorAccess: { actions: 'none' } },
      shares: [],
    };
    const layer = {
      id: LAYER,
      type: 'data_layer',
      orgId: ORG,
      tags: ['form-paired'],
      data: {
        version: 3,
        layers: [
          { id: 'submissions', geometryType: null, editingEnabled: false },
          { id: 'other', geometryType: 'Point' },
        ],
      },
      shares: [],
    };
    const d = deps({ layerEdit: false, collects });
    d.items.get = jest.fn(async (who: AuthUser, id: string) => {
      if (id === DC) return dc;
      if (who.id === 'owner') return layer;
      throw new NotFoundException('Item not found');
    }) as never;
    (d.items as Record<string, unknown>).getFormTableForCollector = jest.fn(async () => (collects ? layer : null));
    return d;
  }

  it('offers add on the table and nothing else', async () => {
    const r = await run(tableDeps() as never);
    expect(by(r, 'submissions')).toMatchObject({ canAdd: true, canEdit: false, canDelete: false, via: 'collection' });
    expect(by(r, 'other')).toMatchObject({ canAdd: false, via: 'none' });
  });

  it('offers nothing when no collection lets the caller collect', async () => {
    const r = await run(tableDeps(false) as never);
    expect(r.layers).toEqual([]);
  });

  describe('repeated lookups within one call', () => {
    it('reads each item and each right once, however many sublayers and operations', async () => {
      const d = deps({ layerEdit: false });
      const r = await run(d);
      expect(by(r, 'sites')).toMatchObject({ canAdd: true, canEdit: true });
      const gets = (d.items.get as jest.Mock).mock.calls;
      // The collection once, the layer once for the caller and once for the owner.
      expect(gets.filter((c) => c[1] === DC)).toHaveLength(1);
      expect(gets.filter((c) => c[1] === LAYER)).toHaveLength(2);
      const edits = (d.items.assertCanEditData as jest.Mock).mock.calls;
      expect(edits.filter((c) => c[0].id === 'u')).toHaveLength(1);
      expect(edits.filter((c) => c[0].id === 'owner')).toHaveLength(1);
    });

    it('asks the database the same way again on the next call, so nothing is carried over', async () => {
      const d = deps({ layerEdit: false });
      await run(d);
      await run(d);
      const gets = (d.items.get as jest.Mock).mock.calls.filter((c) => c[1] === DC);
      expect(gets).toHaveLength(2);
    });

    it('still refuses when the owner cannot edit the layer', async () => {
      const r = await run(deps({ layerEdit: false, ownerCanEdit: false }));
      expect(by(r, 'sites')).toMatchObject({ canAdd: false, canEdit: false, via: 'none' });
    });

    it('does not share an answer between two principals for the same person', async () => {
      // The caller owns the collection but signed in with a read-only key: the
      // principal the call carries cannot edit the layer, while the owner
      // principal it looks up for the same person can. Same id, same org.
      const readOnlyKey = { id: 'owner', orgId: ORG } as AuthUser;
      const fullOwner = { id: 'owner', orgId: ORG } as AuthUser;
      const d = deps({ layerEdit: false });
      const freeze = <T extends object>(o: T): T => {
        for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v as object);
        return Object.freeze(o);
      };
      const get = d.items.get;
      d.items.get = jest.fn(async (u: unknown, id: string) => freeze(structuredClone(await get(u, id)))) as never;
      d.items.assertCanEditData = jest.fn(async (who: AuthUser) => {
        if (who === readOnlyKey) throw new ForbiddenException();
      }) as never;
      d.principalFor = async () => fullOwner;
      const r = await collectionFieldAccess(d as never, readOnlyKey, DC);
      // The read-only key may not edit the layer itself (layerEdit false) but the owner
      // principal can, so the collection path is open. A shared answer would have refused both.
      expect(by(r, 'sites')).toMatchObject({ canAdd: true, via: 'collection' });
      const edits = (d.items.assertCanEditData as jest.Mock).mock.calls.map((c) => c[0]);
      expect(edits).toContain(readOnlyKey);
      expect(edits).toContain(fullOwner);
    });

    it('leaves the real service and Prisma delegate untouched', async () => {
      // A delegate that writes any assignment through to the shared target, as a
      // wrapped Prisma client can. Replacing a method on it would recurse for
      // every request in the process.
      const d = deps({ layerEdit: false });
      const findFirst = d.prisma.item.findFirst;
      const target = { findFirst } as { findFirst: unknown };
      d.prisma.item = new Proxy(target, {
        set: (tgt, key, value) => Reflect.set(tgt, key, value),
      }) as never;
      const get = d.items.get;
      const edit = d.items.assertCanEditData;
      await run(d);
      expect(target.findFirst).toBe(findFirst);
      expect(d.items.get).toBe(get);
      expect(d.items.assertCanEditData).toBe(edit);
    });
  });
});

describe('a collection that follows the map\'s marks', () => {
  const MAP = '50000000-0000-4000-8000-000000000003';
  const entry = (key: string, ticked: boolean) => ({
    id: `l-${key}`,
    source: { kind: 'data-layer', itemId: LAYER, layerKey: key },
    interactions: ticked ? { editingEnabled: true } : {},
    ...(ticked ? { editableSetBy: 'owner' } : {}),
  });
  const marked = (layerEdit: boolean, mapLayers: unknown[]) => {
    const d = deps({ layerEdit, data: { mapId: MAP, targets: undefined, layerMarks: 'map' } });
    d.prisma.item.findFirst = jest.fn(async () => ({ type: 'map', deletedAt: null, data: { layers: mapLayers } })) as never;
    return d;
  };
  const find = (r: Awaited<ReturnType<typeof collectionFieldAccess>>, key: string) => r.layers.find((l) => l.layerKey === key);

  it('shows a layer the map does not mark editable as view only, even to someone who can edit it themselves', async () => {
    const r = await collectionFieldAccess(marked(true, [entry('sites', false)]) as never, user, DC);
    expect(find(r, 'sites')).toMatchObject({ canAdd: false, canEdit: false, canDelete: false, viewOnly: true });
    // The related table beneath it follows.
    expect(find(r, 'visits')).toMatchObject({ canAdd: false, viewOnly: true });
  });

  it('keeps a marked layer as it was for someone with their own edit right', async () => {
    const r = await collectionFieldAccess(marked(true, [entry('sites', true)]) as never, user, DC);
    expect(find(r, 'sites')).toMatchObject({ canAdd: true, canEdit: true, via: 'layer' });
    expect(find(r, 'sites')?.viewOnly).toBeUndefined();
  });

  it('lends on a marked layer to a collector and nothing on an unmarked one', async () => {
    const on = await collectionFieldAccess(marked(false, [entry('sites', true)]) as never, user, DC);
    expect(find(on, 'sites')).toMatchObject({ canAdd: true, via: 'collection' });
    const off = await collectionFieldAccess(marked(false, [entry('sites', false)]) as never, user, DC);
    expect(find(off, 'sites')).toMatchObject({ canAdd: false, viewOnly: true });
  });
});

describe('areas that differ', () => {
  const county = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
  const elsewhere = { type: 'Polygon', coordinates: [[[5, 5], [6, 5], [6, 6], [5, 5]]] };
  const withReach = (reach: unknown, setterArea: unknown) => {
    const d = deps({ layerEdit: false, data: { collectorAccessSetBy: 'setter' } });
    d.sharing.collectionReach = (async () => ({ geoLimit: reach, rowScope: 'all', userId: 'u' })) as never;
    d.sharing.featureScopeFor = (async (who: AuthUser) => ({
      geoLimit: who.id === 'setter' ? setterArea : null,
      rowScope: 'all',
      userId: who.id,
    })) as never;
    d.items.assertCanEditData = jest.fn(async (who: AuthUser) => {
      if (who.id === 'u') throw new ForbiddenException();
    });
    d.principalFor = (async (id: string) => (id === 'setter' ? ({ id: 'setter', orgId: ORG } as AuthUser) : owner)) as never;
    return d;
  };
  const sites = (r: Awaited<ReturnType<typeof collectionFieldAccess>>) => r.layers.find((l) => l.layerKey === 'sites')!;

  it('reports a layer as unavailable, with the reason, when the crew\'s area and the setter\'s differ', async () => {
    const r = await collectionFieldAccess(withReach(county, elsewhere) as never, user, DC);
    expect(sites(r)).toMatchObject({ canAdd: false, canEdit: false, canDelete: false, areasDiffer: true });
  });

  it('keeps it available when they are the same area', async () => {
    const r = await collectionFieldAccess(withReach(county, { ...county }) as never, user, DC);
    expect(sites(r)).toMatchObject({ canAdd: true, via: 'collection' });
    expect(sites(r).areasDiffer).toBeUndefined();
  });
});
