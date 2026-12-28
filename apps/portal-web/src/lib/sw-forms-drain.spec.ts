// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The service worker's Background Sync drain of the form response queue
 * (public/sw.js drainFormsQueue). The worker must send the same body as
 * the page's drain (respond-client.tsx), including the capture-time UTC
 * offset the server needs to evaluate today() and now() as the
 * collector saw them.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

import { getQueuedRow, markFailed, queueSubmission, resetFormOfflineDbForTests } from './form-offline';
import { REFUSAL_REASONS, STATUS_CLASSES, WAITING_REASONS } from './form-send-rules.fixtures';
import { setOfflineIdentity } from './offline-store';

const SW_SOURCE = readFileSync(
  join(__dirname, '..', '..', 'public', 'sw.js'),
  'utf8',
);
const USER = 'user-alice';

type Handler = (event: unknown) => void;
type FetchMock = jest.Mock<Promise<Response>, [string, RequestInit?]>;

function loadWorker(fetchMock: FetchMock): { sync(): Promise<unknown> } {
  const handlers = new Map<string, Handler[]>();
  const self = {
    location: new URL('/sw.js?v=1', 'https://portal.example.test'),
    addEventListener(type: string, fn: Handler) {
      handlers.set(type, [...(handlers.get(type) ?? []), fn]);
    },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve(), matchAll: async () => [] },
    registration: {},
  };
  const context = createContext({
    self,
    caches: { open: async () => ({}), keys: async () => [] },
    fetch: fetchMock,
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    indexedDB: globalThis.indexedDB,
    IDBKeyRange: globalThis.IDBKeyRange,
    console,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
  });
  runInContext(SW_SOURCE, context);
  return {
    sync() {
      let done: Promise<unknown> = Promise.resolve();
      for (const fn of handlers.get('sync') ?? []) {
        fn({
          tag: 'gg-offline-queue',
          waitUntil(p: Promise<unknown>) {
            done = p;
          },
        });
      }
      return done;
    },
  };
}

let fetchMock: FetchMock;

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  resetFormOfflineDbForTests();
  fetchMock = jest.fn();
  await setOfflineIdentity(USER);
});

describe('sw.js drainFormsQueue request body', () => {
  it('sends the capture-time UTC offset with the response', async () => {
    const zone = jest
      .spyOn(Date.prototype, 'getTimezoneOffset')
      .mockReturnValue(300); // UTC-5
    const row = await queueSubmission({
      formId: 'form-1',
      schemaVersion: 1,
      response: { visit: '2026-12-27', notes: 'seen at dusk' },
      ownerUserId: USER,
    });
    zone.mockRestore();
    expect(row.utcOffsetMinutes).toBe(-300);
    fetchMock.mockResolvedValue(new Response('{"id":"s1","created":true}', { status: 201 }));
    await loadWorker(fetchMock).sync();

    const forms = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/forms/form-1/submissions'),
    );
    expect(forms).toHaveLength(1);
    const body = JSON.parse(String(forms[0]![1]?.body));
    expect(body).toEqual({
      clientId: row.clientId,
      schemaVersion: 1,
      response: { visit: '2026-12-27', notes: 'seen at dusk' },
      capturedAt: row.capturedAt,
      utcOffsetMinutes: -300,
    });
  });

  it('keeps a different stored offset', async () => {
    const zone = jest
      .spyOn(Date.prototype, 'getTimezoneOffset')
      .mockReturnValue(480); // UTC-8, a west-coast evening
    const withOffset = await queueSubmission({
      formId: 'form-1',
      schemaVersion: 1,
      response: { visit: '2026-12-27' },
      ownerUserId: USER,
    });
    zone.mockRestore();
    expect(withOffset.utcOffsetMinutes).toBe(-480);

    fetchMock.mockResolvedValue(new Response('{"id":"s1","created":true}', { status: 201 }));
    await loadWorker(fetchMock).sync();
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.utcOffsetMinutes).toBe(-480);
  });
});

// A waiting row makes the worker ask the browser to retry, which rejects the sync.
const runSync = () => loadWorker(fetchMock).sync().catch(() => undefined);

const OK = () => new Response('{"id":"s1","created":true}', { status: 201 });
const posts = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/forms/form-1/submissions'));

async function queued(response: Record<string, unknown> = { a: 1 }) {
  return queueSubmission({ formId: 'form-1', schemaVersion: 1, response, ownerUserId: USER });
}

describe('sw.js drainFormsQueue follows the page rules', () => {
  it('marks sent with the time, only on the API answer carrying an id', async () => {
    const good = await queued();
    fetchMock.mockResolvedValue(OK());
    await runSync();
    const after = await getQueuedRow(good.clientId);
    expect(after).toMatchObject({ status: 'sent' });
    expect(Date.parse(after!.sentAt!)).not.toBeNaN();

    const odd = await queued({ b: 2 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('<html>sign in</html>', { status: 200 }));
    await runSync();
    expect(await getQueuedRow(odd.clientId)).toMatchObject({ status: 'queued', lastError: 'Unexpected answer' });
  });

  it('keeps a row waiting on a 502, then sends it again with the same id', async () => {
    const row = await queued();
    fetchMock.mockResolvedValue(new Response('Bad gateway', { status: 502, statusText: 'Bad Gateway' }));
    await runSync();
    expect(await getQueuedRow(row.clientId)).toMatchObject({ status: 'queued', attempts: 1 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(OK());
    await runSync();
    expect(JSON.parse(String(posts()[0]![1]?.body)).clientId).toBe(row.clientId);
    expect((await getQueuedRow(row.clientId))!.status).toBe('sent');
  });

  it('keeps 408 and 429 waiting too, and a 401 says signing in again sends it', async () => {
    for (const status of [408, 429]) {
      const row = await queued({ s: status });
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(new Response('slow', { status }));
      await runSync();
      expect((await getQueuedRow(row.clientId))!.status).toBe('queued');
    }
    const signIn = await queued({ s: 401 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('{"message":"Unauthorized"}', { status: 401 }));
    await runSync();
    expect(await getQueuedRow(signIn.clientId)).toMatchObject({ status: 'queued', needsSignIn: true });
  });

  it('marks a real refusal failed with the server reason, and never sends it again', async () => {
    const row = await queued();
    fetchMock.mockResolvedValue(
      new Response('{"message":"color is not one of the choices"}', { status: 422 }),
    );
    await runSync();
    expect(await getQueuedRow(row.clientId)).toMatchObject({
      status: 'failed',
      lastError: '422 color is not one of the choices',
    });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(OK());
    await runSync();
    expect(posts()).toHaveLength(0);
  });

  it('sends again a failure that was not a refusal, but not one that only mentions a timeout', async () => {
    const legacy = await queued({ k: 1 });
    await markFailed(legacy.clientId, '502 Bad Gateway');
    const refusal = await queued({ k: 2 });
    await markFailed(refusal.clientId, '422 the choice list timed out');
    fetchMock.mockResolvedValue(OK());
    await runSync();
    const ids = posts().map(([, init]) => JSON.parse(String(init?.body)).clientId);
    expect(ids).toEqual([legacy.clientId]);
  });

  it('sends the offset only when it is a whole number within 14 hours', async () => {
    const rows = [
      await queued({ n: 'none' }),
      await queued({ n: 'far' }),
      await queued({ n: 'half' }),
    ];
    // Rewrite the stored offsets directly: none, out of range, fractional.
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open('gratisgis-forms');
      r.onsuccess = () => resolve(r.result);
    });
    await new Promise<void>((resolve) => {
      const t = raw.transaction('submissions', 'readwrite');
      const store = t.objectStore('submissions');
      store.put({ ...rows[0], utcOffsetMinutes: undefined });
      store.put({ ...rows[1], utcOffsetMinutes: 900 });
      store.put({ ...rows[2], utcOffsetMinutes: 5.5 });
      t.oncomplete = () => resolve();
    });
    raw.close();
    fetchMock.mockResolvedValue(OK());
    await runSync();
    expect(posts()).toHaveLength(3);
    for (const [, init] of posts()) {
      expect(Object.keys(JSON.parse(String(init?.body)))).not.toContain('utcOffsetMinutes');
    }
  });
});

describe('sw.js against the shared send rules', () => {
  it('answers every status the way the page does', async () => {
    for (const [status, kind] of STATUS_CLASSES) {
      const row = await queued({ s: status });
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(
        kind === 'ok'
          ? new Response('{"id":"s1","created":true}', { status })
          : new Response('{"message":"no"}', { status }),
      );
      await runSync();
      const after = await getQueuedRow(row.clientId);
      const got = after!.status === 'sent' ? 'ok' : after!.needsSignIn ? 'signin' : after!.status === 'queued' ? 'retry' : 'refused';
      expect([status, got]).toEqual([status, kind]);
    }
  });

  it('sends again exactly the stored failures the page treats as waiting', async () => {
    const waiting = new Map<string, string>();
    for (const [i, reason] of WAITING_REASONS.entries()) {
      const row = await queued({ w: i });
      await markFailed(row.clientId, reason);
      waiting.set(row.clientId, reason);
    }
    const refused = new Set<string>();
    for (const [i, reason] of REFUSAL_REASONS.entries()) {
      const row = await queued({ r: i });
      await markFailed(row.clientId, reason ?? '');
      refused.add(row.clientId);
    }
    fetchMock.mockImplementation(async () => OK());
    await runSync();
    const sentIds = new Set(posts().map(([, init]) => JSON.parse(String(init?.body)).clientId as string));
    expect(sentIds).toEqual(new Set(waiting.keys()));
    for (const id of refused) expect(sentIds.has(id)).toBe(false);
  });

  it('does not treat a 409 as already accepted', async () => {
    const row = await queued({ c: 1 });
    fetchMock.mockResolvedValue(new Response('{"message":"conflict"}', { status: 409 }));
    await runSync();
    expect(await getQueuedRow(row.clientId)).toMatchObject({ status: 'failed', lastError: '409 conflict' });
  });
});
