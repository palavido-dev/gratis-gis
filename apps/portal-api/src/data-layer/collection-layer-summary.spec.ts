// SPDX-License-Identifier: AGPL-3.0-or-later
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

function prisma(mapLayers: unknown[], shares: Array<{ itemId: string; principalType: string; principalId: string }> = []) {
  return {
    item: {
      findFirst: jest.fn(async () => ({ data: { layers: mapLayers } })),
      findMany: jest.fn(async () => [
        { id: A, title: 'Hydrants', data: { layers: [{ id: 'sites', geometryType: 'point' }] } },
        { id: B, title: 'Access points', data: { layers: [{ id: 'sites', geometryType: 'point' }] } },
        { id: C, title: 'Boundary', data: { layers: [{ id: 'sites' }] } },
      ]),
    },
    itemShare: { findMany: jest.fn(async () => shares) },
  } as never;
}

const base = { orgId: 'o' };
const open = async () => true;

describe('collectionLayerSummary', () => {
  it('says what crews can do on each layer of a collection that follows the map', async () => {
    const data = { mapId: MAP, layerMarks: 'map', collectorAccess: { actions: 'add-edit' }, collectorMapLayers: [`${A}|sites`] };
    const r = await collectionLayerSummary(
      prisma([entry(A, true, 'owner'), entry(B, false), entry(C, true)]),
      { ...base, data },
      open,
    );
    const by = Object.fromEntries(r.rows.map((x) => [x.title, x.state]));
    expect(by).toEqual({ 'Hydrants (sites)': 'crews', 'Access points (sites)': 'view-only', 'Boundary (sites)': 'retick' });
  });

  it('treats an unnamed tick as lent when the collection recorded the layer', async () => {
    const data = { mapId: MAP, layerMarks: 'map', collectorAccess: { actions: 'add' }, collectorMapLayers: [`${A}|sites`] };
    const r = await collectionLayerSummary(prisma([entry(A, true)]), { ...base, data }, open);
    expect(r.rows[0]!.state).toBe('crews');
  });

  it('keeps today\'s rule for a collection that does not follow the marks', async () => {
    const data = { mapId: MAP, collectorAccess: { actions: 'add-edit' }, collectorMapLayers: [`${A}|sites`] };
    const r = await collectionLayerSummary(prisma([entry(A, false), entry(B, false)]), { ...base, data }, open);
    expect(Object.fromEntries(r.rows.map((x) => [x.title, x.state]))).toEqual({
      'Hydrants (sites)': 'crews',
      'Access points (sites)': 'waiting',
    });
  });

  it('says only people with their own access collect when nothing is lent, and counts those with edit shares', async () => {
    const data = { mapId: MAP, layerMarks: 'map', collectorAccess: { actions: 'none' } };
    const r = await collectionLayerSummary(
      prisma([entry(A, true)], [
        { itemId: A, principalType: 'user', principalId: 'u1' },
        { itemId: A, principalType: 'group', principalId: 'g1' },
        { itemId: A, principalType: 'user', principalId: 'u1' },
      ]),
      { ...base, data },
      open,
    );
    expect(r.rows[0]).toMatchObject({ state: 'own', ownEditors: 2 });
  });

  it('lists the targets of a form-first collection as lent, and counts layers the viewer cannot open', async () => {
    const data = { collectorAccess: { actions: 'add' }, targets: [{ dataLayerId: A, layerKey: 'sites' }, { dataLayerId: B }] };
    const r = await collectionLayerSummary(prisma([]), { ...base, data }, async (id) => id === A);
    expect(r.rows.map((x) => [x.title, x.state])).toEqual([['Hydrants (sites)', 'crews']]);
    expect(r.hidden).toBe(1);
  });

  it('gives nothing for a collection without layers', async () => {
    const r = await collectionLayerSummary(prisma([]), { ...base, data: { collectorAccess: { actions: 'add' } } }, open);
    expect(r).toEqual({ rows: [], hidden: 0, hasShape: false });
  });

  it('says whether any layer draws shapes, and assumes one might when a layer is hidden', async () => {
    const tableOnly = { collectorAccess: { actions: 'add' }, targets: [{ dataLayerId: C, layerKey: 'sites' }] };
    const r = await collectionLayerSummary(prisma([]), { ...base, data: tableOnly }, open);
    expect(r.rows[0]).toMatchObject({ shape: false });
    expect(r.hasShape).toBe(false);
    const hidden = await collectionLayerSummary(prisma([]), { ...base, data: tableOnly }, async () => false);
    expect(hidden).toMatchObject({ hidden: 1, hasShape: true });
    const drawn = { collectorAccess: { actions: 'add' }, targets: [{ dataLayerId: A, layerKey: 'sites' }] };
    expect((await collectionLayerSummary(prisma([]), { ...base, data: drawn }, open)).hasShape).toBe(true);
  });
});
