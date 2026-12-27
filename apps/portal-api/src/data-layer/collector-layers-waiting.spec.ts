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
    const list = await collectorLayersWaitingList(prismaWith(map('a', 'b', 'c')) as never, { data, orgId: 'o' });
    expect(list).toEqual([
      { ref: 'b|', title: 'Culverts' },
      { ref: 'c|', title: 'Inlets' },
    ]);
  });
});
