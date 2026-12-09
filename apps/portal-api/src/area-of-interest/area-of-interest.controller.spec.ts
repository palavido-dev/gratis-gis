// SPDX-License-Identifier: AGPL-3.0-or-later

import { AreaOfInterestController, DailyBudget } from './area-of-interest.controller.js';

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

describe('AreaOfInterestController budget key', () => {
  it('counts assistant calls per person, not per vendor address', () => {
    const areas = { register: jest.fn(() => ({ id: 'x' })) };
    const mcpCall = { signedUserId: (t: string) => (t.endsWith('.sig') ? t.split('.')[1]! : null) };
    const c = new AreaOfInterestController(areas as never, mcpCall as never);
    const req = (who: string) => ({ ip: '160.79.104.1', headers: { authorization: `Bearer ggmcp.${who}.sig` } });
    // 1,000 a day is the budget; one person using it up leaves the other untouched.
    for (let i = 0; i < 1000; i++) c.register({ i }, req('p1'));
    expect(() => c.register({}, req('p1'))).toThrow();
    expect(() => c.register({}, req('p2'))).not.toThrow();
  });
});
