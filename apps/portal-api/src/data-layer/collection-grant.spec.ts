// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { stampCollectorAccessProvenance, stampCollectorMapLayersOnSave } from './collection-provenance.js';
import { collectionLayerViewOnly, collectionWriteGrant, combineAreas, sublayersUsedByCollection } from './collection-grant.js';

const LAYER = '50000000-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-0000000000ff';
const MAP = '50000000-0000-4000-8000-000000000003';
const DC = '50000000-0000-4000-8000-000000000004';
const ORG = 'org-1';
const user = { id: 'u', orgId: ORG } as AuthUser;
const owner = { id: 'owner', orgId: ORG } as AuthUser;
const setter = { id: 'setter', orgId: ORG } as AuthUser;

const SUBLAYERS = [
  { id: 'sites', geometryType: 'Point' },
  { id: 'visits', geometryType: null, parentLayerId: 'sites' },
  { id: 'other', geometryType: 'Point' },
  { id: 'strict', geometryType: 'Point', editingPolicy: 'own-rows-only' },
  { id: 'submissions', geometryType: null, editingEnabled: false },
];

function deps(opts: {
  tags?: string[];
  data?: Record<string, unknown>;
  collects?: boolean;
  reach?: { rowScope: 'all' | 'own'; geoLimit: unknown | null };
  ownerCanEdit?: boolean;
  setterCanEdit?: boolean;
  ownerScope?: { rowScope: 'all' | 'own'; geoLimit: unknown | null };
  ownerGone?: boolean;
  /** The map is in the trash, is gone, or its owner cannot open it. */
  mapState?: 'deleted' | 'missing' | 'unreadable';
  layerOrg?: string;
  mapKeys?: Array<string | undefined>;
  /** Replaces the map's layer entries. */
  mapLayers?: unknown[];
  /** The edit scope of a given person, when it differs from the owner's. */
  scopeBy?: Record<string, { rowScope: 'all' | 'own'; geoLimit: unknown | null }>;
}) {
  const dc = {
    id: DC,
    title: 'T',
    ownerId: 'owner',
    orgId: ORG,
    type: 'data_collection',
    data: {
      mapId: MAP,
      collectorAccess: { actions: 'add-edit', rows: 'all' },
      collectorMapLayers: (opts.mapKeys ?? ['sites']).map((k) => `${LAYER}|${k ?? ''}`),
      ...(opts.data ?? {}),
    },
    shares: [],
  };
  const layer = { id: LAYER, type: 'data_layer', tags: opts.tags ?? [], orgId: opts.layerOrg ?? ORG, data: { version: 3, layers: SUBLAYERS }, shares: [] };
  return {
    items: {
      get: jest.fn(async (who: AuthUser, id: string) => {
        if (id === MAP && opts.mapState === 'unreadable') throw new ForbiddenException();
        return id === DC ? dc : who.id === 'owner' ? layer : layer;
      }),
      assertCanEditData: jest.fn(async (who: AuthUser) => {
        if (who.id === 'owner' && opts.ownerCanEdit === false) throw new ForbiddenException();
        if (who.id === 'setter' && opts.setterCanEdit === false) throw new ForbiddenException();
      }),
    },
    prisma: {
      item: {
        findFirst: jest.fn(async (args?: { where?: { id?: string } }) => args?.where?.id === MAP && opts.mapState === 'missing' ? null : ({
          type: 'map',
          deletedAt: args?.where?.id === MAP && opts.mapState === 'deleted' ? new Date() : null,
          data: {
            layers: opts.mapLayers ?? (opts.mapKeys ?? ['sites']).map((k) => ({
              id: 'l',
              source: { kind: 'data-layer', itemId: LAYER, ...(k ? { layerKey: k } : {}) },
            })),
          },
        })),
      },
    },
    sharing: {
      canCollectThrough: jest.fn(() => opts.collects ?? true),
      collectionReach: jest.fn(async () => ({ userId: 'u', ...(opts.reach ?? { rowScope: 'all', geoLimit: null }) })),
      featureScopeFor: jest.fn(async (who: AuthUser) => ({
        userId: who.id,
        ...(opts.scopeBy?.[who.id] ?? (who.id === 'owner' ? opts.ownerScope : undefined) ?? { rowScope: 'all', geoLimit: null }),
      })),
    },
    principalFor: jest.fn(async (id: string) =>
      id === 'setter' ? setter : opts.ownerGone ? null : owner,
    ),
  };
}

const run = (d: ReturnType<typeof deps>, op: Parameters<typeof collectionWriteGrant>[5], key = 'sites', layer = LAYER) =>
  collectionWriteGrant(d as never, user, DC, layer, key, op);

describe('collection write grant', () => {
  it('refuses when the person who set the access cannot edit the layer', async () => {
    const d = deps({
      data: { collectorAccessSetBy: 'setter' },
      setterCanEdit: false,
    });
    await expect(run(d, 'update')).rejects.toThrow(/switched off until its owner saves/);
    await expect(run(d, 'delete')).rejects.toThrow(/switched off/);
  });

  it('does not cover a layer added to the map after the settings were saved', async () => {
    const d = deps({ data: { collectorMapLayers: ['some-other-layer|'] } });
    await expect(run(d, 'update')).resolves.toBeNull();
  });

  it('does not cover another sublayer of a recorded layer', async () => {
    const d = deps({ mapKeys: ['sites', 'strict'], data: { collectorMapLayers: [`${LAYER}|sites`] } });
    await expect(run(d, 'update', 'strict')).resolves.toBeNull();
    await expect(run(d, 'update', 'sites')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('is switched off for a map collection with no record', async () => {
    const d = deps({ data: { collectorMapLayers: undefined } });
    await expect(run(d, 'update')).rejects.toThrow(/switched off until its owner saves/);
  });

  it('allows when the person who set the access can edit the layer', async () => {
    const d = deps({ data: { collectorAccessSetBy: 'setter' } });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('add and edit on everyone\'s records when the owner chose that', async () => {
    const d = deps({});
    await expect(run(d, 'create')).resolves.toMatchObject({ rowScope: 'all' });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('a collection with no setting grants nothing (an upgrade widens nothing)', async () => {
    const d = deps({});
    (d.items.get as jest.Mock).mockImplementation(async (_w: AuthUser, id: string) =>
      id === DC
        ? { id: DC, ownerId: 'owner', orgId: ORG, type: 'data_collection', data: { mapId: MAP }, shares: [] }
        : { id: LAYER, type: 'data_layer', orgId: ORG, data: { version: 3, layers: SUBLAYERS }, shares: [] },
    );
    await expect(run(d, 'create')).resolves.toBeNull();
  });

  it('"nothing extra" grants nothing', async () => {
    await expect(run(deps({ data: { collectorAccess: { actions: 'none' } } }), 'create')).resolves.toBeNull();
  });

  it('refuses delete when the owner left it off, with a clear message', async () => {
    await expect(run(deps({}), 'delete')).rejects.toThrow(ForbiddenException);
  });

  it('allows delete only when the owner turned it on', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'add-edit-delete' } } });
    await expect(run(d, 'delete')).resolves.not.toBeNull();
  });

  it('add only refuses edits but allows create, and photos only on own records', async () => {
    const d = deps({ data: { collectorAccess: { actions: 'add' } } });
    await expect(run(d, 'create')).resolves.not.toBeNull();
    await expect(run(d, 'update')).rejects.toThrow(ForbiddenException);
    await expect(run(d, 'attach')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('own records only, and the collection sharing\'s row scope, narrow', async () => {
    await expect(run(deps({ data: { collectorAccess: { actions: 'add-edit', rows: 'own' } } }), 'update')).resolves.toMatchObject({ rowScope: 'own' });
    await expect(run(deps({ reach: { rowScope: 'own', geoLimit: null } }), 'update')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('gives nothing to someone the collection is not shared with', async () => {
    await expect(run(deps({ collects: false }), 'create')).resolves.toBeNull();
  });

  it('carries the own-edit window', async () => {
    await expect(run(deps({ data: { ownEditWindow: 'P30D' } }), 'update')).resolves.toMatchObject({ ownEditWindow: 'P30D' });
  });

  describe('a collection only passes on what its owner holds', () => {
    it('grants nothing when the owner cannot edit the layer, now', async () => {
      await expect(run(deps({ ownerCanEdit: false }), 'create')).resolves.toBeNull();
    });
    it('grants nothing when the owner account is gone', async () => {
      await expect(run(deps({ ownerGone: true }), 'create')).resolves.toBeNull();
    });
    it('grants nothing on a layer in another organization', async () => {
      await expect(run(deps({ layerOrg: 'org-2' }), 'create')).resolves.toBeNull();
    });
    it('is no wider than the owner\'s own edit scope', async () => {
      await expect(run(deps({ ownerScope: { rowScope: 'own', geoLimit: null } }), 'update')).resolves.toMatchObject({ rowScope: 'own' });
      const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
      await expect(run(deps({ ownerScope: { rowScope: 'all', geoLimit: poly } }), 'create')).resolves.toMatchObject({ geoLimit: poly });
    });
    it('closes the grant when the owner\'s area and the collection sharing\'s area differ', async () => {
      const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
      const elsewhere = { type: 'Polygon', coordinates: [[[5, 5], [6, 5], [6, 6], [5, 5]]] };
      const g = await run(deps({ reach: { rowScope: 'all', geoLimit: poly }, ownerScope: { rowScope: 'all', geoLimit: elsewhere } }), 'create');
      expect(g?.geoLimit).toEqual({ closed: true });
      // The same area on both sides is not a conflict.
      const same = await run(deps({ reach: { rowScope: 'all', geoLimit: poly }, ownerScope: { rowScope: 'all', geoLimit: poly } }), 'create');
      expect(same?.geoLimit).toEqual(poly);
    });
  });

  describe('only the sublayers the collection uses', () => {
    it('refuses a sublayer the map does not show', async () => {
      await expect(run(deps({}), 'create', 'other')).resolves.toBeNull();
    });
    it('allows a related table beneath a used sublayer', async () => {
      await expect(run(deps({}), 'create', 'visits')).resolves.not.toBeNull();
    });
    it('refuses another data layer item', async () => {
      await expect(run(deps({}), 'create', 'sites', OTHER)).resolves.toBeNull();
    });
    it('a map layer with no key means the first spatial sublayer', async () => {
      const d = deps({ mapKeys: [undefined] });
      await expect(run(d, 'create', 'sites')).resolves.not.toBeNull();
      await expect(run(d, 'create', 'other')).resolves.toBeNull();
    });
  });

  it('an own-rows-only layer policy keeps the grant to own records', async () => {
    await expect(run(deps({ mapKeys: ['strict'] }), 'update', 'strict')).resolves.toMatchObject({ rowScope: 'own' });
  });
});

describe('sublayersUsedByCollection', () => {
  it('follows targets, with the first table as the fallback for a keyless target', () => {
    const tables = [{ id: 't1', geometryType: null }, { id: 't2', geometryType: null }];
    const used = sublayersUsedByCollection({ targets: [{ dataLayerId: LAYER }] }, null, LAYER, tables);
    expect([...used]).toEqual(['t1']);
  });
  it('follows related tables several levels down', () => {
    const subs = [
      { id: 'a', geometryType: 'Point' },
      { id: 'b', geometryType: null, parentLayerId: 'a' },
      { id: 'c', geometryType: null, parentLayerId: 'b' },
    ];
    const used = sublayersUsedByCollection({ targets: [{ dataLayerId: LAYER, layerKey: 'a' }] }, null, LAYER, subs);
    expect([...used].sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('a form\'s own Submissions table', () => {
  const table = { tags: ['form-paired'], mapKeys: ['submissions'], data: { mapId: undefined, targets: [{ dataLayerId: LAYER, layerKey: 'submissions' }] } };

  it('takes adds and photos from a collector whatever the add setting says', async () => {
    const d = deps({ ...table, data: { ...table.data, collectorAccess: { actions: 'none' } } });
    await expect(run(d, 'create', 'submissions')).resolves.not.toBeNull();
    await expect(run(d, 'attach', 'submissions')).resolves.toMatchObject({ rowScope: 'own' });
  });

  it('still refuses edits and deletes', async () => {
    const d = deps({ ...table, data: { ...table.data, collectorAccess: { actions: 'none' } } });
    await expect(run(d, 'update', 'submissions')).resolves.toBeNull();
    await expect(run(d, 'delete', 'submissions')).resolves.toBeNull();
  });

  it('gives no add to a collection whose map only draws the table', async () => {
    const d = deps({ tags: ['form-paired'], mapKeys: ['submissions'], data: { collectorAccess: { actions: 'none' } } });
    await expect(run(d, 'create', 'submissions')).resolves.toBeNull();
  });

  it('gives nothing to someone who may not collect through the collection', async () => {
    await expect(run(deps({ ...table, collects: false }), 'create', 'submissions')).resolves.toBeNull();
  });

  it('gives nothing when the collection does not use the table', async () => {
    await expect(
      run(deps({ tags: ['form-paired'], data: { mapId: undefined, targets: [{ dataLayerId: LAYER, layerKey: 'sites' }] } }), 'create', 'submissions'),
    ).resolves.toBeNull();
  });

  it('is no exception for a frozen layer that is not a form\'s own', async () => {
    const d = deps({ tags: [], mapKeys: ['submissions'], data: { collectorAccess: { actions: 'none' } } });
    await expect(run(d, 'create', 'submissions')).resolves.toBeNull();
  });
});

describe('collection write grant after a co-manager saves', () => {
  it('keeps the layers the owner approved and does not cover a layer new on the map', async () => {
    const prev = {
      mapId: MAP,
      collectorAccess: { actions: 'add-edit', rows: 'all' },
      collectorAccessSetBy: 'owner',
      collectorMapLayers: [`${LAYER}|sites`],
    };
    const mapNow = {
      layers: ['sites', 'other'].map((layerKey) => ({ source: { kind: 'data-layer', itemId: LAYER, layerKey } })),
    };
    const stored = stampCollectorMapLayersOnSave({
      ownerId: 'owner',
      editorId: 'manager',
      prevData: prev,
      nextData: stampCollectorAccessProvenance({
        ownerId: 'owner',
        editorId: 'manager',
        prevData: prev,
        nextData: { ...prev, title: 'Renamed' },
      }),
      mapData: mapNow,
    });
    const d = deps({ mapKeys: ['sites', 'other'], data: stored });
    await expect(run(d, 'update', 'sites')).resolves.toMatchObject({ rowScope: 'all' });
    await expect(run(d, 'update', 'other')).resolves.toBeNull();
    await expect(run(d, 'create', 'other')).resolves.toBeNull();
  });
});

describe('a collection that follows the map\'s marks', () => {
  const entry = (extra: Record<string, unknown> = {}, key = 'sites') => ({
    id: 'l',
    source: { kind: 'data-layer', itemId: LAYER, layerKey: key },
    interactions: { editingEnabled: true },
    editableSetBy: 'setter',
    ...extra,
  });
  const marked = (mapLayers: unknown[], extra: Record<string, unknown> = {}) =>
    deps({ mapLayers, data: { layerMarks: 'map', collectorMapLayers: undefined, ...extra } });

  it('lends on a layer the map marks editable, with no list of recorded layers', async () => {
    await expect(run(marked([entry()]), 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('lends nothing on a layer that is switched off, missing the switch, or not marked by anyone', async () => {
    await expect(run(marked([entry({ interactions: { editingEnabled: false } })]), 'create')).resolves.toBeNull();
    await expect(run(marked([entry({ interactions: {} })]), 'create')).resolves.toBeNull();
    await expect(run(marked([entry({ editableSetBy: undefined })]), 'create')).resolves.toBeNull();
  });

  it('does not lend on another sublayer of the same data layer', async () => {
    await expect(run(marked([entry()]), 'create', 'other')).resolves.toBeNull();
  });

  it('closes when the person who marked the layer can no longer edit it, or is gone', async () => {
    await expect(run(deps({ mapLayers: [entry()], setterCanEdit: false, data: { layerMarks: 'map', collectorMapLayers: undefined } }), 'create')).resolves.toBeNull();
    const gone = marked([entry({ editableSetBy: 'nobody' })]);
    gone.principalFor.mockImplementation(async (id: string) => (id === 'owner' ? owner : null));
    await expect(run(gone, 'create')).resolves.toBeNull();
  });

  it('lends nothing while the map is deleted or gone', async () => {
    for (const mapState of ['deleted', 'missing'] as const) {
      const d = deps({ mapLayers: [entry()], mapState, data: { layerMarks: 'map', collectorMapLayers: undefined } });
      await expect(run(d, 'create')).resolves.toBeNull();
    }
  });

  it('refuses, and says why, while the map cannot be opened by the collection\'s owner', async () => {
    const d = deps({ mapLayers: [entry()], mapState: 'unreadable', data: { layerMarks: 'map', collectorMapLayers: undefined } });
    await expect(run(d, 'create')).rejects.toThrow(/map was deleted or its owner can no longer open it/);
  });

  it('lets a failure that is not a refusal through, so the client retries', async () => {
    const d = deps({ mapLayers: [entry()], data: { layerMarks: 'map', collectorMapLayers: undefined } });
    d.items.assertCanEditData.mockRejectedValue(new Error('connection lost'));
    await expect(run(d, 'create')).rejects.toThrow('connection lost');
  });

  it('closes when the owner can no longer edit the layer', async () => {
    const d = deps({ mapLayers: [entry()], ownerCanEdit: false, data: { layerMarks: 'map', collectorMapLayers: undefined } });
    await expect(run(d, 'create')).resolves.toBeNull();
  });

  it('is counted for any entry of the layer that is marked, and a collection that lends nothing lends nothing', async () => {
    const two = [entry({ id: 'a', interactions: { editingEnabled: false } }), entry({ id: 'b' })];
    await expect(run(marked(two), 'create')).resolves.toMatchObject({ rowScope: 'all' });
    await expect(run(marked([entry()], { collectorAccess: { actions: 'none' } }), 'create')).resolves.toBeNull();
  });

  it('keeps the add-only and own-records limits of the owner\'s setting', async () => {
    const d = marked([entry()], { collectorAccess: { actions: 'add', rows: 'own' } });
    await expect(run(d, 'create')).resolves.toMatchObject({ rowScope: 'own' });
    await expect(run(d, 'update')).rejects.toThrow(/add records but not change/);
  });

  it('counts a tick with no name only where the owner recorded the layer', async () => {
    const unnamed = [entry({ editableSetBy: undefined })];
    await expect(run(marked(unnamed, { collectorMapLayers: [`${LAYER}|sites`] }), 'update')).resolves.toMatchObject({ rowScope: 'all' });
    await expect(run(marked(unnamed, { collectorMapLayers: [`${LAYER}|other`] }), 'update')).resolves.toBeNull();
    await expect(run(marked(unnamed), 'update')).resolves.toBeNull();
    // The owner's right on the layer is still checked.
    const noOwner = deps({ mapLayers: unnamed, ownerCanEdit: false, data: { layerMarks: 'map', collectorMapLayers: [`${LAYER}|sites`] } });
    await expect(run(noOwner, 'update')).resolves.toBeNull();
  });

  it('an imported marked collection lends on its ticked layers and not on the others, as the importing owner', async () => {
    // Import keeps the marker, drops every name, and records the map's layers for the importing owner.
    const imported = [
      entry({ editableSetBy: undefined }),
      entry({ editableSetBy: undefined, interactions: { editingEnabled: false } }, 'other'),
      entry({ editableSetBy: undefined, interactions: {} }, 'strict'),
    ];
    const recordedAll = [`${LAYER}|sites`, `${LAYER}|other`, `${LAYER}|strict`];
    const d = () => marked(imported, { collectorMapLayers: recordedAll });
    await expect(run(d(), 'create', 'sites')).resolves.not.toBeNull();
    await expect(run(d(), 'create', 'other')).resolves.toBeNull();
    await expect(run(d(), 'create', 'strict')).resolves.toBeNull();
  });

  it('narrows the grant to what the person who ticked the layer, and the one who set it, can edit', async () => {
    const county = { type: 'Polygon', coordinates: [] };
    const byTicker = marked([entry()], { collectorAccessSetBy: 'owner' });
    byTicker.sharing.featureScopeFor.mockImplementation(async (who: AuthUser) => ({
      userId: who.id,
      rowScope: who.id === 'setter' ? 'own' : 'all',
      geoLimit: null,
    }));
    await expect(run(byTicker, 'update')).resolves.toMatchObject({ rowScope: 'own' });
    const area = deps({ mapLayers: [entry()], scopeBy: { setter: { rowScope: 'all', geoLimit: county } }, data: { layerMarks: 'map', collectorMapLayers: undefined } });
    const g = await run(area, 'update');
    expect(g?.geoLimit).toEqual(county);
    const twoAreas = deps({
      mapLayers: [entry()],
      ownerScope: { rowScope: 'all', geoLimit: { type: 'Polygon', coordinates: [[1]] } },
      scopeBy: { setter: { rowScope: 'all', geoLimit: county } },
      data: { layerMarks: 'map', collectorMapLayers: undefined },
    });
    // Two different areas close the grant.
    expect((await run(twoAreas, 'update'))?.geoLimit).toEqual(CLOSED_GEO_LIMIT);
  });

  it('narrows an older collection by who set it, as it does a marked one', async () => {
    const own = deps({ data: { collectorAccessSetBy: 'setter' }, scopeBy: { setter: { rowScope: 'own', geoLimit: null } } });
    await expect(run(own, 'update')).resolves.toMatchObject({ rowScope: 'own' });
    const county = { type: 'Polygon', coordinates: [] };
    const area = deps({ data: { collectorAccessSetBy: 'setter' }, scopeBy: { setter: { rowScope: 'all', geoLimit: county } } });
    expect((await run(area, 'update'))?.geoLimit).toEqual(county);
    // A collection the owner set is not narrowed by anyone else.
    await expect(run(deps({ scopeBy: { setter: { rowScope: 'own', geoLimit: null } } }), 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });

  it('an older collection without the marker still follows its recorded layers', async () => {
    const d = deps({ mapLayers: [entry({ interactions: { editingEnabled: false }, editableSetBy: undefined })] });
    await expect(run(d, 'update')).resolves.toMatchObject({ rowScope: 'all' });
  });
});

describe('a layer the collection\'s map shows as view only', () => {
  const entry = (key: string, ticked: boolean) => ({
    id: `l-${key}`,
    source: { kind: 'data-layer', itemId: LAYER, layerKey: key },
    interactions: ticked ? { editingEnabled: true } : {},
  });
  const viewOnly = (d: ReturnType<typeof deps>, key = 'sites') => collectionLayerViewOnly(d as never, user, DC, LAYER, key);
  const marked = (mapLayers: unknown[]) => deps({ mapLayers, data: { layerMarks: 'map', collectorMapLayers: undefined } });

  it('is view only when the map draws the layer and no entry is marked', async () => {
    await expect(viewOnly(marked([entry('sites', false)]))).resolves.toBe(true);
    await expect(viewOnly(marked([entry('sites', false), entry('sites', true)]))).resolves.toBe(false);
  });

  it('follows a related table beneath a drawn layer, and ignores a layer the map does not draw', async () => {
    await expect(viewOnly(marked([entry('sites', false)]), 'visits')).resolves.toBe(true);
    await expect(viewOnly(marked([entry('sites', true)]), 'visits')).resolves.toBe(false);
    await expect(viewOnly(marked([entry('sites', false)]), 'other')).resolves.toBe(false);
  });

  it('applies only to a collection that follows the marks', async () => {
    await expect(viewOnly(deps({ mapLayers: [entry('sites', false)] }))).resolves.toBe(false);
  });
});

describe('area limits that meet', () => {
  const county = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
  const sameCounty = { coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]], type: 'Polygon' };
  const other = { type: 'Polygon', coordinates: [[[5, 5], [6, 5], [6, 6], [5, 5]]] };

  it('lets the same area through, however its keys are ordered, and closes for different ones', () => {
    expect(combineAreas(county, sameCounty)).toBe(county);
    expect(combineAreas(county, other)).toEqual(CLOSED_GEO_LIMIT);
    expect(combineAreas(county, null)).toBe(county);
    expect(combineAreas(null, null)).toBeNull();
    expect(combineAreas(CLOSED_GEO_LIMIT, CLOSED_GEO_LIMIT)).toEqual(CLOSED_GEO_LIMIT);
  });

  it('keeps a county crew set up by a county co-manager working', async () => {
    const d = deps({
      data: { collectorAccessSetBy: 'setter' },
      reach: { rowScope: 'all', geoLimit: county },
      scopeBy: { setter: { rowScope: 'all', geoLimit: sameCounty } },
    });
    expect((await run(d, 'update'))?.geoLimit).toEqual(county);
  });

  it('closes the lend when the crew\'s area and the setter\'s differ', async () => {
    const d = deps({
      data: { collectorAccessSetBy: 'setter' },
      reach: { rowScope: 'all', geoLimit: county },
      scopeBy: { setter: { rowScope: 'all', geoLimit: other } },
    });
    expect((await run(d, 'update'))?.geoLimit).toEqual(CLOSED_GEO_LIMIT);
  });
});
