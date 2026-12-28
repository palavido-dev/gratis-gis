// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectionsUsingMap } from './collection-use';

function fakePrisma(all: Array<{ id: string; title: string }>, seen: string[]) {
  return {
    item: {
      findMany: jest.fn(
        async (args: { where: { id?: { in: string[] }; data?: unknown }; take?: number }) => {
          if (args.where.data) return all.map((c) => ({ id: c.id, data: { layerMarks: c.title === 'Old' ? undefined : 'map' } }));
          return all
            .filter((c) => args.where.id!.in.includes(c.id) && seen.includes(c.id))
            .slice(0, args.take);
        },
      ),
    },
  } as never;
}

describe('collectionsUsingMap', () => {
  it('counts every collection on the map and names only those the caller may see', async () => {
    const all = [
      { id: 'a', title: 'Signs' },
      { id: 'b', title: 'Hidden one' },
      { id: 'c', title: 'Culverts' },
      { id: 'd', title: 'Old' },
    ];
    const out = await collectionsUsingMap(fakePrisma(all, ['a', 'c']), {}, 'org', 'map');
    expect(out.count).toBe(3); // the older collection, which does not follow the map's marks, is not counted
    expect(out.collections.map((c) => c.title)).toEqual(['Signs', 'Culverts']);
  });

  it('answers none without a second query when no collection uses the map', async () => {
    const prisma = fakePrisma([], []);
    expect(await collectionsUsingMap(prisma, {}, 'org', 'map')).toEqual({
      count: 0,
      collections: [],
    });
    expect(
      (prisma as unknown as { item: { findMany: jest.Mock } }).item.findMany,
    ).toHaveBeenCalledTimes(1);
  });
});
