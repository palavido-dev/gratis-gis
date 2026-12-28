// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import { collectionLayerSummary } from './collection-layer-summary.js';

const A = '50000000-0000-4000-8000-00000000000a';
const B = '50000000-0000-4000-8000-00000000000b';
const C = '50000000-0000-4000-8000-00000000000c';
const MAP = '50000000-0000-4000-8000-0000000000aa';

const entry = (itemId: string, ticked: boolean, setBy?: string) => ({
  source: { kind: 'data-layer', itemId, layerKey: 'sites' },
  interactions: ticked ? { editingEnabled: true } : {},
  ...(setBy ? { editableSetBy: setBy } : {}),
});

function prisma(
  mapLayers: unknown[],
  shares: Array<{ itemId: string; principalType: string; principalId: string }> = [],
) {
  return {
    item: {
      findFirst: jest.fn(async () => ({ data: { layers: mapLayers } })),
      findMany: jest.fn(async () => [
        { id: A, title: 'Hydrants', data: { layers: [{ id: 'sites', geometryType: 'point' }] } },
        {
          id: B,
          title: 'Access points',
          data: { layers: [{ id: 'sites', geometryType: 'point' }] },
        },
        { id: C, title: 'Boundary', data: { layers: [{ id: 'sites' }] } },
      ]),
    },
    itemShare: { findMany: jest.fn(async () => shares) },
  } as never;
}

const base = { id: 'dc', orgId: 'o', ownerId: 'owner' };
const open = async (_id?: string) => true;
const manage = async (_id?: string) => true;

type Opts = {
  /** Layer items the person with this id cannot edit. */
  cannotEdit?: Record<string, string[]>;
  /** Area each person holds on the layers. */
  area?: Record<string, unknown>;
  sublayer?: Record<string, unknown>;
  /** The collection's map is deleted or gone. */
  mapGone?: boolean;
};

/** The write check's own dependencies, with everyone able to edit everything unless told otherwise. */
function deps(
  mapLayers: unknown[],
  shares: Array<{ itemId: string; principalType: string; principalId: string }> = [],
  o: Opts = {},
) {
  const p = prisma(mapLayers, shares) as never as Record<string, unknown>;
  if (o.mapGone) (p.item as { findFirst: jest.Mock }).findFirst.mockResolvedValue(null);
  return {
    prisma: p,
    items: {
      get: jest.fn(async (_u: unknown, id: string) => ({
        id,
        type: 'data_layer',
        orgId: 'o',
        shares: [],
        data: {
          version: 3,
          layers: [{ id: 'sites', geometryType: id === C ? null : 'point', ...(o.sublayer ?? {}) }],
        },
      })),
      assertCanEditData: jest.fn(async (u: { id: string }, id: string) => {
        if (o.cannotEdit?.[u.id]?.includes(id)) throw new ForbiddenException();
      }),
    },
    sharing: {
      featureScopeFor: jest.fn(async (u: { id: string }) => ({
        rowScope: 'all',
        geoLimit: o.area?.[u.id] ?? null,
      })),
      canCollectThrough: () => true,
      collectionReach: async () => ({ rowScope: 'all', geoLimit: null }),
    },
    principalFor: async (id: string) => ({ id, orgId: 'o' }),
  } as never;
}
function summary(
  mapLayers: unknown[],
  item: { data: unknown } & Partial<typeof base>,
  canOpen: (id: string) => Promise<boolean> = open,
  o: Opts = {},
  shares: Array<{ itemId: string; principalType: string; principalId: string }> = [],
  canManage = manage,
) {
  return collectionLayerSummary(
    deps(mapLayers, shares, o),
    { ...base, ...item },
    canOpen,
    canManage,
  );
}

const SET_BY = 'collectorAccessSetBy';
const by = (r: { rows: Array<{ title: string; state: string }> }) =>
  Object.fromEntries(r.rows.map((x) => [x.title, x.state]));

describe('collectionLayerSummary', () => {
  it('says what crews can do on each layer of a collection that follows the map', async () => {
    const data = {
      mapId: MAP,
      layerMarks: 'map',
      collectorAccess: { actions: 'add-edit' },
      collectorMapLayers: [`${A}|sites`],
    };
    const r = await summary([entry(A, true, 'owner'), entry(B, false), entry(C, true)], { data });
    expect(by(r)).toEqual({
      'Hydrants (sites)': 'crews',
      'Access points (sites)': 'view-only',
      'Boundary (sites)': 'retick',
    });
  });

  it('treats an unnamed tick as lent when the collection recorded the layer', async () => {
    const data = {
      mapId: MAP,
      layerMarks: 'map',
      collectorAccess: { actions: 'add' },
      collectorMapLayers: [`${A}|sites`],
    };
    expect((await summary([entry(A, true)], { data })).rows[0]!.state).toBe('crews');
  });

  it("keeps today's rule for a collection that does not follow the marks", async () => {
    const data = {
      mapId: MAP,
      collectorAccess: { actions: 'add-edit' },
      collectorMapLayers: [`${A}|sites`],
    };
    expect(by(await summary([entry(A, false), entry(B, false)], { data }))).toEqual({
      'Hydrants (sites)': 'crews',
      'Access points (sites)': 'waiting',
    });
  });

  it('says only people with their own access collect when nothing is lent, and counts edit shares on layers the viewer manages', async () => {
    const data = { mapId: MAP, layerMarks: 'map', collectorAccess: { actions: 'none' } };
    const shares = [
      { itemId: A, principalType: 'user', principalId: 'u1' },
      { itemId: A, principalType: 'group', principalId: 'g1' },
      { itemId: A, principalType: 'user', principalId: 'u1' },
    ];
    const r = await summary([entry(A, true)], { data }, open, {}, shares);
    expect(r.rows[0]).toMatchObject({ state: 'own', ownEditors: 2 });
    const readOnly = await summary([entry(A, true)], { data }, open, {}, shares, async () => false);
    expect(readOnly.rows[0]!.ownEditors).toBeUndefined();
  });

  it('lists the targets of a form-first collection as lent, and counts layers the viewer cannot open', async () => {
    const data = {
      collectorAccess: { actions: 'add' },
      targets: [{ dataLayerId: A, layerKey: 'sites' }, { dataLayerId: B }],
    };
    const r = await summary([], { data }, async (id) => id === A);
    expect(r.rows.map((x) => [x.title, x.state])).toEqual([['Hydrants (sites)', 'crews']]);
    expect(r.hidden).toBe(1);
  });

  it('gives nothing for a collection without layers', async () => {
    expect(await summary([], { data: { collectorAccess: { actions: 'add' } } })).toEqual({
      rows: [],
      hidden: 0,
      hasShape: false,
    });
  });

  it('says whether any layer draws shapes, and assumes one might when a layer is hidden', async () => {
    const tableOnly = {
      collectorAccess: { actions: 'add' },
      targets: [{ dataLayerId: C, layerKey: 'sites' }],
    };
    const r = await summary([], { data: tableOnly });
    expect(r.rows[0]).toMatchObject({ shape: false });
    expect(r.hasShape).toBe(false);
    expect(await summary([], { data: tableOnly }, async () => false)).toMatchObject({
      hidden: 1,
      hasShape: true,
    });
    const drawn = {
      collectorAccess: { actions: 'add' },
      targets: [{ dataLayerId: A, layerKey: 'sites' }],
    };
    expect((await summary([], { data: drawn })).hasShape).toBe(true);
  });

  describe('where the write check would refuse', () => {
    const marked = {
      mapId: MAP,
      layerMarks: 'map',
      collectorAccess: { actions: 'add-edit' },
      collectorMapLayers: [`${A}|sites`],
    };

    it('pauses a layer the owner can no longer edit', async () => {
      const r = await summary([entry(A, true, 'owner')], { data: marked }, open, {
        cannotEdit: { owner: [A] },
      });
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'owner' });
    });

    it('pauses every layer, and says the map is the reason, when the map is deleted or cannot be opened', async () => {
      const r = await summary([entry(A, true, 'owner')], { data: marked }, open, { mapGone: true });
      expect(r.mapGone).toBe(true);
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'map' });
    });

    it('pauses a layer when the person who set collecting can no longer edit it', async () => {
      const r = await summary(
        [entry(A, true, 'owner')],
        { data: { ...marked, [SET_BY]: 'setter' } },
        open,
        { cannotEdit: { setter: [A] } },
      );
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'settings' });
    });

    it('does not count a tick whose marker can no longer edit the layer', async () => {
      const r = await summary([entry(A, true, 'marker')], { data: marked }, open, {
        cannotEdit: { marker: [A] },
      });
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'marker' });
    });

    it('does not pause a layer drawn twice when one entry still counts', async () => {
      const r = await summary(
        [entry(A, true, 'marker'), entry(A, true, 'owner')],
        { data: marked },
        open,
        { cannotEdit: { marker: [A] } },
      );
      expect(r.rows.map((x) => x.state)).toEqual(['crews']);
    });

    it('pauses a layer when the owner and the setter hold different areas', async () => {
      const r = await summary(
        [entry(A, true, 'owner')],
        { data: { ...marked, [SET_BY]: 'setter' } },
        open,
        {
          area: { owner: { type: 'a' }, setter: { type: 'b' } },
        },
      );
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'area' });
      const same = await summary(
        [entry(A, true, 'owner')],
        { data: { ...marked, [SET_BY]: 'setter' } },
        open,
        {
          area: { owner: { type: 'a' }, setter: { type: 'a' } },
        },
      );
      expect(same.rows[0]!.state).toBe('crews');
      const closed = await summary(
        [entry(A, true, 'owner')],
        { data: { ...marked, [SET_BY]: 'setter' } },
        open,
        { area: { setter: CLOSED_GEO_LIMIT } },
      );
      expect(closed.rows[0]).toMatchObject({ pause: 'area' });
    });

    it('pauses a layer whose editing is turned off', async () => {
      const r = await summary([entry(A, true, 'owner')], { data: marked }, open, {
        sublayer: { editingEnabled: false },
      });
      expect(r.rows[0]).toMatchObject({ state: 'paused', pause: 'editing-off' });
    });
  });
});
