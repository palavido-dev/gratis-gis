// SPDX-License-Identifier: AGPL-3.0-or-later

import { DailyBudget } from './area-of-interest.controller.js';

describe('DailyBudget', () => {
  it('lets an address register up to its limit, then refuses', () => {
    const b = new DailyBudget(3);
    expect([1, 2, 3, 4].map(() => b.take('a'))).toEqual([true, true, true, false]);
  });

  it('counts each address on its own', () => {
    const b = new DailyBudget(1);
    expect(b.take('a')).toBe(true);
    expect(b.take('b')).toBe(true);
    expect(b.take('a')).toBe(false);
  });

  it('starts a new day after 24 hours', () => {
    let t = 0;
    const b = new DailyBudget(1, () => t);
    expect(b.take('a')).toBe(true);
    expect(b.take('a')).toBe(false);
    t = 24 * 60 * 60 * 1000;
    expect(b.take('a')).toBe(true);
  });

  it('also limits the bytes an address sends in a day', () => {
    const b = new DailyBudget(100, Date.now, 1000);
    expect(b.take('a', 600)).toBe(true);
    expect(b.take('a', 600)).toBe(false);
    expect(b.take('b', 600)).toBe(true);
  });
});
