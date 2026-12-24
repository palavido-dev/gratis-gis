// SPDX-License-Identifier: AGPL-3.0-or-later
import { readAllCollections } from './read-all-collections';

function portal(total: number, failAt?: number) {
  const calls: string[] = [];
  const get = async (path: string) => {
    calls.push(path);
    const u = new URL(path, 'http://x');
    const limit = Number(u.searchParams.get('limit'));
    const offset = Number(u.searchParams.get('offset'));
    if (failAt !== undefined && offset >= failAt) throw new Error('boom');
    const n = Math.max(0, Math.min(limit, total - offset));
    return Array.from({ length: n }, (_, i) => ({ id: `c${offset + i}` }));
  };
  return { calls, get };
}

describe('readAllCollections', () => {
  it('reads past the first page and returns all 350', async () => {
    const { calls, get } = portal(350);
    const rows = await readAllCollections(get);
    expect(rows).toHaveLength(350);
    expect(rows[349]).toEqual({ id: 'c349' });
    expect(calls).toHaveLength(4);
    expect(calls[1]).toBe('/api/items?type=data_collection&full=1&limit=100&offset=100');
  });

  it('asks once more when the last page is exactly full', async () => {
    const { calls, get } = portal(200);
    expect(await readAllCollections(get)).toHaveLength(200);
    expect(calls).toHaveLength(3);
  });

  it('counts a row met twice once', async () => {
    const pages = [
      Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` })),
      [{ id: 'c99' }, { id: 'c100' }],
    ];
    let n = 0;
    const rows = await readAllCollections(async () => pages[n++] ?? []);
    expect(rows).toHaveLength(101);
  });

  it('has no count to check, so a removal between pages only leaves one card out until a reload; no row twice, no error', async () => {
    // 300 collections; c50 is unshared after page 1, so page 2 starts one row late and c100 is not read.
    let live = Array.from({ length: 300 }, (_, i) => ({ id: `c${i}` }));
    let calls = 0;
    const get = async (path: string) => {
      const u = new URL(path, 'http://x');
      const limit = Number(u.searchParams.get('limit'));
      const offset = Number(u.searchParams.get('offset'));
      const page = live.slice(offset, offset + limit);
      if (calls++ === 0) live = live.filter((r) => r.id !== 'c50');
      return page;
    };
    const rows = await readAllCollections(get);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows).toHaveLength(299);
  });

  it('throws when a page fails, so a list with a hole is never shown', async () => {
    const { get } = portal(350, 200);
    await expect(readAllCollections(get)).rejects.toThrow('boom');
  });
});
