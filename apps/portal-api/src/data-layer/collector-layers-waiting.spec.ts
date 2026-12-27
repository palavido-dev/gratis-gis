// SPDX-License-Identifier: AGPL-3.0-or-later
import { collectorLayersWaiting, collectorLayersWaitingList } from './collecting-status.js';

const map = (...ids: string[]) => ({
  layers: ids.map((itemId) => ({ source: { kind: 'data-layer', itemId } })),
});
const prismaWith = (mapData: unknown) => ({
  item: {
    findFirst: jest.fn(async () => (mapData === null ? null : { data: mapData })),
    findMany: jest.fn(async () => [
      { id: 'b', title: 'Culverts' },
      { id: 'c', title: 'Inlets' },
    ]),
  },
});

describe('collector layers waiting', () => {
  it('counts map layers the recorded list does not include', async () => {
    const data = { mapId: 'm', collectorMapLayers: ['a|'] };
    expect(await collectorLayersWaiting(prismaWith(map('a', 'b', 'c')) as never, { data, orgId: 'o' })).toBe(2);
    expect(await collectorLayersWaiting(prismaWith(map('a')) as never, { data, orgId: 'o' })).toBe(0);
  });

  it('is zero without a map, a record or a readable map', async () => {
    expect(await collectorLayersWaiting(prismaWith(map('a')) as never, { data: {}, orgId: 'o' })).toBe(0);
    expect(await collectorLayersWaiting(prismaWith(map('a')) as never, { data: { mapId: 'm' }, orgId: 'o' })).toBe(0);
    expect(await collectorLayersWaiting(prismaWith(null) as never, { data: { mapId: 'm', collectorMapLayers: [] }, orgId: 'o' })).toBe(0);
  });

  it('names the waiting layers and gives the references a confirm sends back', async () => {
    const data = { mapId: 'm', collectorMapLayers: ['a|'] };
    const out = await collectorLayersWaitingList(prismaWith(map('a', 'b', 'c')) as never, { data, orgId: 'o' }, async () => true);
    expect(out.hidden).toBe(0);
    expect(out.layers).toEqual([
      { ref: 'b|', title: 'Culverts' },
      { ref: 'c|', title: 'Inlets' },
    ]);
  });

  it('counts a layer the viewer cannot open without its title or reference', async () => {
    const data = { mapId: 'm', collectorMapLayers: ['a|'] };
    const out = await collectorLayersWaitingList(prismaWith(map('a', 'b', 'c')) as never, { data, orgId: 'o' }, async (id) => id !== 'c');
    expect(out).toEqual({ layers: [{ ref: 'b|', title: 'Culverts' }], hidden: 1 });
    expect(JSON.stringify(out)).not.toContain('Inlets');
  });

  it('lists every map layer for a collection with no record, so turning it on is one step', async () => {
    const data = { mapId: 'm' };
    const out = await collectorLayersWaitingList(prismaWith(map('b', 'c')) as never, { data, orgId: 'o' }, async () => true, true);
    expect(out.layers.map((l) => l.ref)).toEqual(['b|', 'c|']);
    const off = await collectorLayersWaitingList(prismaWith(map('b', 'c')) as never, { data, orgId: 'o' }, async () => true);
    expect(off.layers).toEqual([]);
  });
});
