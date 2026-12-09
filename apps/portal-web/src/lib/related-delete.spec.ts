// SPDX-License-Identifier: AGPL-3.0-or-later
import { deleteFeatureRequest, relatedDeleteList, relatedDeletePreview, relatedDeleteRefusal } from './related-delete';

const visits = { layerId: 'v', label: 'Sampling visits', recordName: 'Sampling visit', count: 11, onParentDelete: 'delete' as const };

function fakeFetch(answer: Response) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('related delete', () => {
  it('previews with a dry run and reads the counts', async () => {
    const { fn, calls } = fakeFetch(new Response(JSON.stringify({ ok: true, related: [visits] }), { status: 200 }));
    expect(await relatedDeletePreview('/f/1', fn)).toEqual([visits]);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ checkOnly: true });
  });

  it('a failed preview means no warning detail, not an error', async () => {
    const { fn } = fakeFetch(new Response('nope', { status: 500 }));
    expect(await relatedDeletePreview('/f/1', fn)).toEqual([]);
  });

  it('confirms related records only when there are some and none is blocked', async () => {
    const a = fakeFetch(new Response(null, { status: 204 }));
    await deleteFeatureRequest('/f/1', [visits], a.fn);
    expect(JSON.parse(String(a.calls[0]!.init!.body))).toEqual({ deleteRelated: true });
    const b = fakeFetch(new Response(null, { status: 204 }));
    await deleteFeatureRequest('/f/1', [], b.fn);
    expect(b.calls[0]!.init!.body).toBeUndefined();
    const c = fakeFetch(new Response(null, { status: 409 }));
    await deleteFeatureRequest('/f/1', [{ ...visits, onParentDelete: 'block' }], c.fn);
    expect(c.calls[0]!.init!.body).toBeUndefined();
  });

  it('refuses on a block table or on records that are not the caller\'s', async () => {
    expect(relatedDeleteRefusal([visits])).toBeNull();
    expect(relatedDeleteRefusal([{ ...visits, onParentDelete: 'block' }])).toEqual({ kind: 'blocked' });
    expect(relatedDeleteRefusal([{ ...visits, othersCount: 3 }])).toEqual({ kind: 'notYours', others: 3 });
    const d = fakeFetch(new Response(null, { status: 409 }));
    await deleteFeatureRequest('/f/1', [{ ...visits, othersCount: 3 }], d.fn);
    expect(d.calls[0]!.init!.body).toBeUndefined();
  });

  it('lists the counts by table', () => {
    expect(relatedDeleteList([visits, { ...visits, label: 'Bottles', count: 1 }])).toBe('11 Sampling visits, 1 Bottles');
  });
});
