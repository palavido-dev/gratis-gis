// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="jest" />
import type { OfflineAreaWithPackage } from '@gratis-gis/shared-types';
import {
  PersonalAreaUnavailable,
  estimatePersonalArea,
  personalAreaState,
  streetsCoverage,
  requestPersonalArea,
} from './offline-personal-area';

const pkg = (status: string, error?: string) =>
  ({ id: 'pk1', areaId: 'u-1', status, ...(error ? { error } : {}) }) as never;
const entry = (o: Partial<OfflineAreaWithPackage>): OfflineAreaWithPackage =>
  ({ area: { id: 'u-1', name: 'x', bbox: [0, 0, 1, 1], minZoom: 0, maxZoom: 14 }, ...o }) as never;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const bbox: [number, number, number, number] = [0, 0, 1, 1];
const base = { name: 'x', bbox, sleep: async () => {}, pollMs: 0 };

describe('personalAreaState', () => {
  it('reads the streets package', () => {
    expect(personalAreaState(undefined)).toBe('missing');
    expect(personalAreaState(entry({ current: pkg('ready') }))).toBe('ready');
    expect(personalAreaState(entry({ pending: pkg('building') }))).toBe('waiting');
    expect(personalAreaState(entry({ lastFailure: pkg('failed') }))).toBe('failed');
  });
});

describe('requestPersonalArea', () => {
  it('returns at once when the file is already built', async () => {
    const fetchFn = (async () => json({ area: entry({ current: pkg('ready') }) })) as typeof fetch;
    expect(await requestPersonalArea('i', { ...base, fetchFn })).toEqual({ areaId: 'u-1', packageId: 'pk1' });
  });

  it('waits for a build, then returns', async () => {
    let lists = 0;
    const fetchFn = (async (url: string) => {
      if (url.endsWith('offline-requests')) return json({ area: entry({ pending: pkg('queued') }) });
      lists += 1;
      return json({ areas: [lists < 2 ? entry({ pending: pkg('building') }) : entry({ current: pkg('ready') })] });
    }) as unknown as typeof fetch;
    const r = await requestPersonalArea('i', { ...base, fetchFn });
    expect(r.packageId).toBe('pk1');
    expect(lists).toBe(2);
  });

  it('says unavailable when the owner has not allowed it', async () => {
    const fetchFn = (async () => json({}, 403)) as typeof fetch;
    await expect(requestPersonalArea('i', { ...base, fetchFn })).rejects.toBeInstanceOf(PersonalAreaUnavailable);
  });

  it('carries the portal reason when a build fails', async () => {
    const fetchFn = (async () =>
      json({ area: entry({ lastFailure: pkg('failed', 'too big') }) })) as typeof fetch;
    await expect(requestPersonalArea('i', { ...base, fetchFn })).rejects.toThrow('too big');
  });

  it('gives up after the wait', async () => {
    const fetchFn = (async (url: string) =>
      url.endsWith('offline-requests')
        ? json({ area: entry({ pending: pkg('queued') }) })
        : json({ areas: [entry({ pending: pkg('queued') })] })) as unknown as typeof fetch;
    await expect(requestPersonalArea('i', { ...base, fetchFn, waitMs: -1 })).rejects.toThrow('too long');
  });
});

describe('estimatePersonalArea', () => {
  it('reads the streets option', async () => {
    const fetchFn = (async () =>
      json({ options: [{ basemapId: null, estimatedBytes: 5, overLimit: false }, { basemapId: 'x', estimatedBytes: 9, overLimit: true }] })) as typeof fetch;
    expect(await estimatePersonalArea('i', bbox, 14, fetchFn)).toEqual({ estimatedBytes: 5, overLimit: false, coverage: null });
  });
  it('is null when the portal cannot say', async () => {
    expect(await estimatePersonalArea('i', bbox, 14, (async () => json({}, 403)) as typeof fetch)).toBeNull();
    expect(await estimatePersonalArea('i', bbox, 14, (async () => { throw new Error('x'); }) as typeof fetch)).toBeNull();
  });
});

describe('streetsCoverage', () => {
  const virginia: [number, number, number, number] = [-83.7, 36.5, -75.2, 39.5];
  it('is full inside, partly across the edge, outside beyond it, full when unknown', () => {
    expect(streetsCoverage([-78, 37, -77, 38], virginia)).toBe('full');
    expect(streetsCoverage([-76, 37, -74, 38], virginia)).toBe('partly');
    expect(streetsCoverage([-122.5, 37.7, -122.3, 37.9], virginia)).toBe('outside');
    expect(streetsCoverage([-122.5, 37.7, -122.3, 37.9], null)).toBe('full');
  });
});
