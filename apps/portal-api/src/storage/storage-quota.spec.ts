// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  REARM_POINTS,
  STORAGE_LIMIT_CODE,
  StorageLimitReachedException,
  fitsUnder,
  nextThresholdLevel,
  storageCap,
} from './storage-quota.js';

describe('storageCap', () => {
  it('is the limit for everything except field photos', () => {
    expect(storageCap(1000, 5, false)).toBe(1000);
  });
  it('adds the grace percent for field photos', () => {
    expect(storageCap(1000, 5, true)).toBe(1050);
    expect(storageCap(1000, 0, true)).toBe(1000);
    expect(storageCap(1000, -3, true)).toBe(1000);
  });
});

describe('fitsUnder', () => {
  it('counts used, held and the new bytes together', () => {
    expect(fitsUnder(900, 50, 50, 1000)).toBe(true);
    expect(fitsUnder(900, 50, 51, 1000)).toBe(false);
  });
});

describe('nextThresholdLevel', () => {
  it('announces each mark once as usage rises', () => {
    expect(nextThresholdLevel(0, 79, 100)).toEqual({ level: 0, crossed: null });
    expect(nextThresholdLevel(0, 80, 100)).toEqual({ level: 80, crossed: 80 });
    expect(nextThresholdLevel(80, 85, 100)).toEqual({ level: 80, crossed: null });
    expect(nextThresholdLevel(80, 95, 100)).toEqual({ level: 95, crossed: 95 });
    expect(nextThresholdLevel(95, 100, 100)).toEqual({ level: 100, crossed: 100 });
    expect(nextThresholdLevel(100, 130, 100)).toEqual({ level: 100, crossed: null });
  });
  it('announces only the highest mark when usage jumps past several', () => {
    expect(nextThresholdLevel(0, 120, 100)).toEqual({ level: 100, crossed: 100 });
  });
  it('re-arms only after usage drops 5 points below the mark', () => {
    expect(REARM_POINTS).toBe(5);
    // 100 stays announced down to 95 (not below 95)
    expect(nextThresholdLevel(100, 95, 100)).toEqual({ level: 100, crossed: null });
    // below 95: 100 is re-armed, and 95 itself is still reached, so 95 is announced
    expect(nextThresholdLevel(100, 94, 100)).toEqual({ level: 95, crossed: null });
    // a dip to 76 re-arms 80 (below 75 is needed), 76 is still above it
    expect(nextThresholdLevel(80, 76, 100)).toEqual({ level: 80, crossed: null });
    expect(nextThresholdLevel(80, 74, 100)).toEqual({ level: 0, crossed: null });
    // and the mark fires again after the dip
    expect(nextThresholdLevel(0, 81, 100)).toEqual({ level: 80, crossed: 80 });
  });
  it('re-announces a mark that was re-armed and crossed again in one step', () => {
    expect(nextThresholdLevel(100, 70, 100)).toEqual({ level: 0, crossed: null });
    expect(nextThresholdLevel(95, 99, 100)).toEqual({ level: 95, crossed: null });
  });
  it('does nothing for a zero limit', () => {
    expect(nextThresholdLevel(0, 10, 0)).toEqual({ level: 0, crossed: null });
  });
});

describe('StorageLimitReachedException', () => {
  it('is a 413 with the code and the figures', () => {
    const e = new StorageLimitReachedException(1200, 1000);
    expect(e.getStatus()).toBe(413);
    expect(e.getResponse()).toMatchObject({
      statusCode: 413,
      code: STORAGE_LIMIT_CODE,
      used: 1200,
      limit: 1000,
    });
    expect(STORAGE_LIMIT_CODE).toBe('storage_limit_reached');
  });
});

describe('single mode', () => {
  it('has no limit and makes no database call', async () => {
    const calls: string[] = [];
    const trap = new Proxy(
      {},
      {
        get: (_t, prop) => {
          calls.push(String(prop));
          throw new Error(`unexpected database use: ${String(prop)}`);
        },
      },
    );
    const { EntitlementService, UNLIMITED } = await import('./entitlement.service.js');
    const { StorageQuotaService } = await import('./storage-quota.service.js');
    const ent = new EntitlementService(trap as never);
    const quota = new StorageQuotaService(trap as never, ent, { shouldRun: () => true } as never);
    expect(await ent.get('o')).toBe(UNLIMITED);
    expect(await quota.reserve('o', 'k', 10 ** 15)).toBe(false);
    await expect(quota.settle('o', 'k', 10 ** 15)).resolves.toBeUndefined();
    await expect(quota.assertRoom('o', 10 ** 15)).resolves.toBeUndefined();
    await expect(quota.isLimited('o')).resolves.toBe(false);
    await expect(quota.evaluateThresholds('o')).resolves.toBeNull();
    await expect(quota.sweepExpiredHolds()).resolves.toBe(0);
    await expect(quota.release('o', 'k')).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});
