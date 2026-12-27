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

import { queueSubmission, resetFormOfflineDbForTests } from './form-offline';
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
