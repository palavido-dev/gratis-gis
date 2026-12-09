// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  collectionRequiredAccuracy,
  evaluateFix,
  isValidRequiredAccuracy,
  resolveRequiredAccuracy,
} from './gps-accuracy';

describe('resolveRequiredAccuracy', () => {
  it('takes the stricter of the collection and the user', () => {
    expect(resolveRequiredAccuracy(5, 2)).toBe(2);
  });

  it('never lets a user be looser than the collection', () => {
    expect(resolveRequiredAccuracy(5, 20)).toBe(5);
  });

  it('uses whichever one exists', () => {
    expect(resolveRequiredAccuracy(null, 3)).toBe(3);
    expect(resolveRequiredAccuracy(4, null)).toBe(4);
    expect(resolveRequiredAccuracy(undefined, undefined)).toBeNull();
  });

  it('ignores values that are not usable numbers', () => {
    expect(resolveRequiredAccuracy(5, 0)).toBe(5);
    expect(resolveRequiredAccuracy(5, -2)).toBe(5);
    expect(resolveRequiredAccuracy(5, Number.NaN)).toBe(5);
    expect(resolveRequiredAccuracy(5000, null)).toBeNull();
  });
});

describe('evaluateFix', () => {
  it('has nothing to flag without a requirement', () => {
    expect(evaluateFix(900, null)).toEqual({ ok: true, flag: false, reason: null });
    expect(evaluateFix(null, null).flag).toBe(false);
  });

  it('passes a fix at or under the requirement', () => {
    expect(evaluateFix(5, 5).flag).toBe(false);
    expect(evaluateFix(3.2, 5).ok).toBe(true);
  });

  it('flags a fix worse than the requirement', () => {
    expect(evaluateFix(12.4, 5)).toEqual({ ok: false, flag: true, reason: 'accuracy' });
  });

  it('flags a missing fix when a requirement is set', () => {
    expect(evaluateFix(null, 5)).toEqual({ ok: false, flag: true, reason: 'no-fix' });
    expect(evaluateFix(undefined, 5).reason).toBe('no-fix');
    expect(evaluateFix(Number.NaN, 5).reason).toBe('no-fix');
  });
});

describe('collection setting', () => {
  it('reads a valid requirement and ignores an invalid one', () => {
    expect(collectionRequiredAccuracy({ gpsAccuracy: { requiredM: 5 } })).toBe(5);
    expect(collectionRequiredAccuracy({ gpsAccuracy: { requiredM: null } })).toBeNull();
    expect(collectionRequiredAccuracy({ gpsAccuracy: { requiredM: 0 } })).toBeNull();
    expect(collectionRequiredAccuracy({})).toBeNull();
    expect(collectionRequiredAccuracy(undefined)).toBeNull();
  });

  it('accepts the owner range only', () => {
    expect(isValidRequiredAccuracy(0.1)).toBe(true);
    expect(isValidRequiredAccuracy(1000)).toBe(true);
    expect(isValidRequiredAccuracy(0.05)).toBe(false);
    expect(isValidRequiredAccuracy(1001)).toBe(false);
    expect(isValidRequiredAccuracy('5')).toBe(false);
  });
});
