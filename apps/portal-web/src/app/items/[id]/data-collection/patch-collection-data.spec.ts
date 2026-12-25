// SPDX-License-Identifier: AGPL-3.0-or-later
import { patchCollectionData } from './patch-collection-data';

type Call = { url: string; method: string; body?: { data: Record<string, unknown>; expectedUpdatedAt?: string } };

function mockFetch(items: Array<{ updatedAt: string; data: Record<string, unknown> }>, patchStatuses: number[]) {
  const calls: Call[] = [];
  let read = 0;
  let patched = 0;
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'GET') {
      const item = items[Math.min(read, items.length - 1)];
      read += 1;
      return new Response(JSON.stringify(item), { status: 200 });
    }
    const status = patchStatuses[Math.min(patched, patchStatuses.length - 1)]!;
    patched += 1;
    return new Response('{}', { status });
  }) as never;
  return calls;
}

describe('patchCollectionData', () => {
  it('names the version it read, and keeps what is saved', async () => {
    const calls = mockFetch([{ updatedAt: 'v1', data: { a: 1 } }], [200]);
    expect(await patchCollectionData('i1', { ownEditWindow: 'P7D' })).toEqual({ ok: true });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ data: { a: 1, ownEditWindow: 'P7D' }, expectedUpdatedAt: 'v1' });
  });

  it('reads again and applies the patch to what another save left', async () => {
    const calls = mockFetch(
      [
        { updatedAt: 'v1', data: { a: 1 } },
        { updatedAt: 'v2', data: { a: 1, other: true } },
      ],
      [409, 200],
    );
    expect(await patchCollectionData('i1', { ownEditWindow: 'P7D' })).toEqual({ ok: true });
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1]!.body).toEqual({ data: { a: 1, other: true, ownEditWindow: 'P7D' }, expectedUpdatedAt: 'v2' });
  });

  it('gives up after three conflicts and reports the status', async () => {
    mockFetch([{ updatedAt: 'v1', data: {} }], [409]);
    expect(await patchCollectionData('i1', {})).toEqual({ ok: false, status: 409 });
    expect((globalThis.fetch as jest.Mock).mock.calls.filter((c) => c[1]?.method === 'PATCH')).toHaveLength(3);
  });

  it('does not retry another failure', async () => {
    mockFetch([{ updatedAt: 'v1', data: {} }], [403]);
    expect(await patchCollectionData('i1', {})).toEqual({ ok: false, status: 403 });
    expect((globalThis.fetch as jest.Mock).mock.calls.filter((c) => c[1]?.method === 'PATCH')).toHaveLength(1);
  });

  it('keeps a collector setting someone else changed when only the other one is sent', async () => {
    // Person A changes "actions"; B had already changed "rows" since A's page loaded.
    const calls = mockFetch([{ updatedAt: 'v2', data: { collectorAccess: { actions: 'add-edit', rows: 'own' } } }], [200]);
    expect(await patchCollectionData('i1', { collectorAccess: { actions: 'add-edit-delete' } })).toEqual({ ok: true });
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body!.data.collectorAccess).toEqual({ actions: 'add-edit-delete', rows: 'own' });
  });

  it('keeps it on the retry too', async () => {
    const calls = mockFetch(
      [
        { updatedAt: 'v1', data: { collectorAccess: { actions: 'add-edit', rows: 'all' } } },
        { updatedAt: 'v2', data: { collectorAccess: { actions: 'add-edit', rows: 'own' } } },
      ],
      [409, 200],
    );
    expect(await patchCollectionData('i1', { collectorAccess: { actions: 'add' } })).toEqual({ ok: true });
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches[1]!.body!.data.collectorAccess).toEqual({ actions: 'add', rows: 'own' });
  });
});
