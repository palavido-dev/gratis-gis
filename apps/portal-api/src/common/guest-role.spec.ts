// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetTenancyModeForTests } from './tenancy.js';
import { assertMayHaveGuest, DEFAULT_GUEST_CAP, guestCap } from './guest-role.js';

function db(members: number, invited: number) {
  return {
    user: { count: jest.fn().mockResolvedValue(members) },
    orgInvite: { count: jest.fn().mockResolvedValue(invited) },
  };
}

describe('assertMayHaveGuest', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    resetTenancyModeForTests();
  });
  function hosted() {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'example.test';
    process.env.GRATIS_GUEST_ROLE = '1';
    resetTenancyModeForTests();
  }

  it('ignores every other role', async () => {
    await expect(assertMayHaveGuest(db(99, 99), 'o', 'viewer')).resolves.toBeUndefined();
    await expect(assertMayHaveGuest(db(99, 99), 'o', undefined)).resolves.toBeUndefined();
  });

  it('refuses where organizations have no addresses of their own', async () => {
    delete process.env.GRATIS_TENANCY;
    delete process.env.CLOUD_BASE_DOMAIN;
    resetTenancyModeForTests();
    await expect(assertMayHaveGuest(db(0, 0), 'o', 'guest')).rejects.toThrow(/not available/);
  });

  it('refuses while the guest switch is off, even with addresses', async () => {
    hosted();
    delete process.env.GRATIS_GUEST_ROLE;
    await expect(assertMayHaveGuest(db(0, 0), 'o', 'guest')).rejects.toThrow(/not available/);
  });

  it('allows a guest under the cap, counting pending invites', async () => {
    hosted();
    await expect(assertMayHaveGuest(db(10, 5), 'o', 'guest')).resolves.toBeUndefined();
    await expect(
      assertMayHaveGuest(db(DEFAULT_GUEST_CAP - 1, 1), 'o', 'guest'),
    ).rejects.toThrow(/limit of guests/);
  });

  it('does not count a person who is already a guest', async () => {
    hosted();
    await expect(
      assertMayHaveGuest(db(DEFAULT_GUEST_CAP, 0), 'o', 'guest', 'guest'),
    ).resolves.toBeUndefined();
  });

  it('reads the cap from GRATIS_GUEST_CAP', () => {
    process.env.GRATIS_GUEST_CAP = '3';
    expect(guestCap()).toBe(3);
    process.env.GRATIS_GUEST_CAP = '';
    expect(guestCap()).toBe(DEFAULT_GUEST_CAP);
    process.env.GRATIS_GUEST_CAP = 'x';
    expect(guestCap()).toBe(DEFAULT_GUEST_CAP);
  });
});
