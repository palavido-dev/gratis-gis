// SPDX-License-Identifier: AGPL-3.0-or-later
import { isStorageFullFetch, isStorageFullResponse, storageBar } from './storage-limit';

describe('isStorageFullResponse', () => {
  it('matches only a 413 with the storage code', () => {
    const body = JSON.stringify({ statusCode: 413, code: 'storage_limit_reached', message: 'x' });
    expect(isStorageFullResponse(413, body)).toBe(true);
    expect(isStorageFullResponse(400, body)).toBe(false);
    expect(isStorageFullResponse(413, JSON.stringify({ code: 'too-large' }))).toBe(false);
    expect(isStorageFullResponse(413, '<html>Request Entity Too Large</html>')).toBe(false);
  });
});

describe('storageBar', () => {
  it('turns nearly at 80 percent and full at 100', () => {
    expect(storageBar(79, 100).tone).toBe('ok');
    expect(storageBar(80, 100).tone).toBe('nearly');
    expect(storageBar(99, 100).tone).toBe('nearly');
    expect(storageBar(100, 100).tone).toBe('full');
  });
  it('caps the fill but not the percent', () => {
    expect(storageBar(130, 100)).toEqual({ fill: 100, percent: 130, tone: 'full' });
  });
  it('is empty for a missing or zero limit', () => {
    expect(storageBar(5, 0)).toEqual({ fill: 0, percent: 0, tone: 'ok' });
  });
});

describe('isStorageFullFetch', () => {
  it('reads a copy, so the caller can still read the body', async () => {
    const res = new Response(JSON.stringify({ code: 'storage_limit_reached' }), { status: 413 });
    expect(await isStorageFullFetch(res)).toBe(true);
    expect(await res.json()).toEqual({ code: 'storage_limit_reached' });
  });
  it('is false for any other failure', async () => {
    expect(await isStorageFullFetch(new Response('{}', { status: 400 }))).toBe(false);
    expect(await isStorageFullFetch(new Response('<html></html>', { status: 413 }))).toBe(false);
  });
});
