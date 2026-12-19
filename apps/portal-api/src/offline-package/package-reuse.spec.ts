// SPDX-License-Identifier: AGPL-3.0-or-later
import { pickReusablePackage, REUSE_MAX_AGE_MS, type ReuseCandidate, type ReuseRequest } from './package-reuse.js';

const NOW = new Date('2026-12-19T12:00:00Z');
const req: ReuseRequest = { itemId: 'i2', areaId: 'a2', bbox: [-79.9, 35.1, -79.1, 35.9], minZoom: 0, maxZoom: 16, tileCount: 1000 };
const base: ReuseCandidate = {
  id: 'p1', itemId: 'i1', areaId: 'a1', bbox: [-80, 35, -79, 36], minZoom: 0, maxZoom: 17,
  tileCount: 2000, skippedTiles: 0, sizeBytes: 5_000_000, storageKey: 'offline-package/o/x',
  finishedAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
};
const pick = (c: Partial<ReuseCandidate>[], r: Partial<ReuseRequest> = {}) =>
  pickReusablePackage(c.map((x) => ({ ...base, ...x })), { ...req, ...r }, NOW)?.id ?? null;

describe('pickReusablePackage', () => {
  it('takes a package that covers the box at an equal or deeper zoom', () => {
    expect(pick([{ id: 'deeper', maxZoom: 18 }])).toBe('deeper');
    expect(pick([{ id: 'equal', maxZoom: 16 }])).toBe('equal');
  });
  it('refuses a shallower package, a smaller box or a missing file', () => {
    expect(pick([{ maxZoom: 15 }])).toBeNull();
    expect(pick([{ bbox: [-79.8, 35.1, -79.1, 35.9] }])).toBeNull();
    expect(pick([{ storageKey: null }])).toBeNull();
    expect(pick([{ minZoom: 2 }])).toBeNull();
  });
  it('refuses a package with blank tiles', () => {
    expect(pick([{ skippedTiles: 3 }])).toBeNull();
  });
  it('refuses one older than 90 days', () => {
    expect(pick([{ finishedAt: new Date(NOW.getTime() - REUSE_MAX_AGE_MS - 1000) }])).toBeNull();
    expect(pick([{ finishedAt: new Date(NOW.getTime() - REUSE_MAX_AGE_MS + 1000) }])).toBe('p1');
  });
  it('judges age by when the tiles were fetched, so a copy of a copy is as old as the original', () => {
    const old = new Date(NOW.getTime() - REUSE_MAX_AGE_MS - 1000);
    const yesterday = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
    expect(pick([{ finishedAt: yesterday, tilesBuiltAt: old }])).toBeNull();
    expect(pick([{ finishedAt: old, tilesBuiltAt: yesterday }])).toBe('p1');
  });
  it('on a refresh, only takes tiles newer than the package being replaced', () => {
    const d = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
    expect(pick([{ tilesBuiltAt: d(80) }], { replacesTilesBuiltAt: d(85) })).toBe('p1');
    expect(pick([{ tilesBuiltAt: d(80) }], { replacesTilesBuiltAt: d(60) })).toBeNull();
    expect(pick([{ tilesBuiltAt: d(80) }], { replacesTilesBuiltAt: d(80) })).toBeNull();
  });
  it('never reuses the same area, so a refresh rebuilds', () => {
    expect(pick([{ itemId: 'i2', areaId: 'a2' }])).toBeNull();
  });
  it('refuses a file far larger than the new area needs', () => {
    expect(pick([{ tileCount: 3001 }])).toBeNull();
    expect(pick([{ tileCount: 3000 }])).toBe('p1');
  });
  it('prefers the smallest file, then the newest', () => {
    expect(pick([{ id: 'big', sizeBytes: 9_000_000 }, { id: 'small', sizeBytes: 4_000_000 }])).toBe('small');
    expect(
      pick([
        { id: 'old', finishedAt: new Date(NOW.getTime() - 5 * 86_400_000) },
        { id: 'new', finishedAt: new Date(NOW.getTime() - 1 * 86_400_000) },
      ]),
    ).toBe('new');
  });
});
