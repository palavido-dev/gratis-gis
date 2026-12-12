// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  answerPrintRequest,
  createPrintFetchBudget,
  createPrintRequestFilter,
  type InterceptedRequest,
} from './print-request-filter.js';

describe('print renderer request filter', () => {
  const decide = createPrintRequestFilter([
    'http://portal-web:3000',
    'https://gratisgis.org',
    undefined,
  ]);

  it('lets the preview page and the portal through to Chromium', () => {
    expect(decide('http://portal-web:3000/print-preview/x')).toBe('continue');
    expect(decide('https://gratisgis.org/api/portal/items/1')).toBe('continue');
  });

  it('keeps in-browser URLs', () => {
    expect(decide('data:image/png;base64,AAAA')).toBe('continue');
    expect(decide('blob:http://portal-web:3000/abc')).toBe('continue');
  });

  it('sends every other http(s) URL through portal-api, internal names included', () => {
    expect(decide('https://tile.openstreetmap.org/1/0/0.png')).toBe('fetch');
    expect(decide('http://minio:9000/bucket/key')).toBe('fetch');
    expect(decide('http://169.254.169.254/latest/meta-data/')).toBe('fetch');
  });

  it('aborts other schemes', () => {
    expect(decide('file:///etc/passwd')).toBe('abort');
    expect(decide('not a url')).toBe('abort');
  });
});

function fakeRequest(url: string, method = 'GET') {
  const calls: string[] = [];
  const continued: Array<Record<string, string>> = [];
  let responded: { status: number; headers: Record<string, string>; body: Buffer } | null = null;
  const req: InterceptedRequest = {
    url: () => url,
    method: () => method,
    headers: () => ({
      accept: 'image/png',
      cookie: 'session=1',
      referer: 'http://portal-web:3000/',
    }),
    postData: () => undefined,
    continue: async (overrides) => {
      calls.push('continue');
      if (overrides?.headers) continued.push(overrides.headers);
    },
    abort: async () => {
      calls.push('abort');
    },
    respond: async (r) => {
      calls.push('respond');
      responded = r;
    },
  };
  return { req, calls, responded: () => responded, continued };
}

describe('answerPrintRequest', () => {
  const decide = createPrintRequestFilter(['http://portal-web:3000']);

  it('fetches a third-party URL itself and answers Chromium with respond()', async () => {
    const { req, calls, responded } = fakeRequest('https://tiles.example.org/1/0/0.png');
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(Buffer.from('PNG'), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'access-control-allow-origin': '*',
          'set-cookie': 'x=1',
          'content-encoding': 'gzip',
        },
      });
    };
    await answerPrintRequest(req, decide, fetcher);
    // Chromium is never told to continue, so it never resolves the
    // name itself: the only lookup is the pinned one in safeFetch.
    expect(calls).toEqual(['respond']);
    expect(seen[0]?.url).toBe('https://tiles.example.org/1/0/0.png');
    expect(new Headers(seen[0]?.init.headers).get('cookie')).toBeNull();
    const r = responded();
    expect(r?.status).toBe(200);
    expect(r?.body.toString()).toBe('PNG');
    expect(r?.headers['content-type']).toBe('image/png');
    expect(r?.headers['access-control-allow-origin']).toBe('*');
    expect(r?.headers['set-cookie']).toBeUndefined();
    expect(r?.headers['content-encoding']).toBeUndefined();
  });

  it("runs at most the budget's parallel fetches and stops them when the render ends", async () => {
    const done = new AbortController();
    const budget = createPrintFetchBudget(done.signal);
    let active = 0;
    let peak = 0;
    const signals: AbortSignal[] = [];
    const fetcher = async (_url: string, init: RequestInit) => {
      active += 1;
      peak = Math.max(peak, active);
      signals.push(init.signal!);
      await new Promise<void>((resolve) => init.signal!.addEventListener('abort', () => resolve()));
      active -= 1;
      throw new Error('aborted');
    };
    const runs = Array.from({ length: budget.maxParallel + 4 }, (_, i) =>
      answerPrintRequest(fakeRequest(`https://slow.example/${i}.png`).req, decide, fetcher, budget),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(peak).toBe(budget.maxParallel);
    done.abort();
    for (const wake of budget.waiting.splice(0)) wake();
    await Promise.all(runs);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('stops fetching once the render byte budget is spent', async () => {
    const budget = createPrintFetchBudget(new AbortController().signal);
    budget.remainingBytes = 0;
    const fetcher = jest.fn();
    const { req, calls } = fakeRequest('https://tiles.example.org/x.png');
    await answerPrintRequest(req, decide, fetcher, budget);
    expect(fetcher).not.toHaveBeenCalled();
    expect(calls).toEqual(['abort']);
    // The caller can tell the budget ran out, to say so in plain words.
    expect(budget.spent).toBe(true);
  });

  it('marks the budget spent when a response is cut short by the remaining budget', async () => {
    const budget = createPrintFetchBudget(new AbortController().signal);
    budget.remainingBytes = 1000;
    const { req, calls } = fakeRequest('https://tiles.example.org/x.png');
    await answerPrintRequest(
      req,
      decide,
      async () => {
        throw new Error('response is larger than 1000 bytes');
      },
      budget,
    );
    expect(calls).toEqual(['abort']);
    expect(budget.spent).toBe(true);
    // A full budget with the same error is just a big resource, not a spent budget.
    const fresh = createPrintFetchBudget(new AbortController().signal);
    const second = fakeRequest('https://tiles.example.org/y.png');
    await answerPrintRequest(
      second.req,
      decide,
      async () => {
        throw new Error('response is larger than 52428800 bytes');
      },
      fresh,
    );
    expect(fresh.spent).toBeUndefined();
  });

  it('aborts when the pinned fetch refuses the address', async () => {
    const { req, calls } = fakeRequest('http://rebind.example/');
    await answerPrintRequest(req, decide, async () => {
      throw new Error('resolves to a private address');
    });
    expect(calls).toEqual(['abort']);
  });

  it('refuses a private address with the real safeFetch', async () => {
    for (const url of ['http://127.0.0.1:5432/', 'http://169.254.169.254/latest/']) {
      const { req, calls } = fakeRequest(url);
      await answerPrintRequest(req, decide);
      expect(calls).toEqual(['abort']);
    }
  });

  it('lets trusted origins through untouched', async () => {
    const { req, calls } = fakeRequest('http://portal-web:3000/_next/app.js');
    const fetcher = jest.fn();
    await answerPrintRequest(req, decide, fetcher);
    expect(calls).toEqual(['continue']);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('adds the forwarded headers only on requests to trusted origins', async () => {
    const forward = { 'x-forwarded-host': 'acme.example.org' };
    const own = fakeRequest('http://portal-web:3000/_next/app.js');
    await answerPrintRequest(own.req, decide, jest.fn(), undefined, forward);
    expect(own.continued).toHaveLength(1);
    expect(own.continued[0]).toMatchObject({
      accept: 'image/png',
      'x-forwarded-host': 'acme.example.org',
    });
    const data = fakeRequest('data:image/png;base64,AAAA');
    await answerPrintRequest(data.req, decide, jest.fn(), undefined, forward);
    expect(data.continued).toHaveLength(0);
    // A third party never sees them: the request goes through the proxy fetch.
    const seen: Array<Record<string, string>> = [];
    const third = fakeRequest('https://tiles.example.org/1/0/0.png');
    await answerPrintRequest(
      third.req,
      decide,
      async (_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return new Response(new Uint8Array([1]), { status: 200 });
      },
      undefined,
      forward,
    );
    expect(seen[0]).not.toHaveProperty('x-forwarded-host');
  });

  it('counts failed image fetches but not failed fonts', async () => {
    const fail = async () => {
      throw new Error('refused');
    };
    const budget = createPrintFetchBudget(new AbortController().signal);
    const tile = fakeRequest('https://tiles.example.org/1/0/0.png');
    (tile.req as { resourceType?: () => string }).resourceType = () => 'image';
    await answerPrintRequest(tile.req, decide, fail, budget);
    const font = fakeRequest('https://tiles.example.org/fonts/a.pbf');
    (font.req as { resourceType?: () => string }).resourceType = () => 'font';
    await answerPrintRequest(font.req, decide, fail, budget);
    expect(budget.failedFetches).toBe(1);
  });

  it('aborts methods it does not proxy', async () => {
    const { req, calls } = fakeRequest('https://api.example.org/x', 'DELETE');
    const fetcher = jest.fn();
    await answerPrintRequest(req, decide, fetcher);
    expect(calls).toEqual(['abort']);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
