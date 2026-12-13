// SPDX-License-Identifier: AGPL-3.0-or-later
import { fetchAggregate } from './layer-aggregate';

const req = {
  itemId: 'i',
  layerId: 'l',
  aggs: [{ op: 'count' as const }],
};

describe('fetchAggregate rate limit', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
  });

  it('asks again after a 429 and returns the answer', async () => {
    jest.useFakeTimers();
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
          { status: 429, headers: { 'retry-after': '1' } },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ rows: [] }), { status: 200 }));
    global.fetch = fetchMock as never;
    const p = fetchAggregate(req as never);
    await jest.advanceTimersByTimeAsync(2000);
    await expect(p).resolves.toEqual({ rows: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives a plain sentence when the limit keeps refusing', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn(
      async () =>
        new Response(JSON.stringify({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }), {
          status: 429,
        }),
    ) as never;
    const p = fetchAggregate(req as never);
    const assertion = expect(p).rejects.toThrow(/Too many requests/);
    await jest.advanceTimersByTimeAsync(60_000);
    await assertion;
  });
});
