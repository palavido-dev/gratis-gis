// SPDX-License-Identifier: AGPL-3.0-or-later
import { OrgSlots, perOrgSlotLimit } from './org-slots.js';
import { resetTenancyModeForTests } from './tenancy.js';

describe('OrgSlots', () => {
  const before = process.env.GRATIS_TENANCY;
  afterEach(() => {
    if (before === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = before;
    resetTenancyModeForTests();
  });

  it('has no per-org limit with one organization', () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    expect(perOrgSlotLimit(4)).toBeNull();
    const slots = new OrgSlots(4);
    for (let i = 0; i < 10; i++) slots.take('a');
    expect(slots.atShare('a')).toBe(false);
  });

  it('keeps half the slots for others with many organizations', () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    expect(perOrgSlotLimit(4)).toBe(2);
    expect(perOrgSlotLimit(3)).toBe(2);
    expect(perOrgSlotLimit(2)).toBe(1);
    expect(perOrgSlotLimit(1)).toBe(1);
    const slots = new OrgSlots(4);
    slots.take('a');
    expect(slots.atShare('a')).toBe(false);
    slots.take('a');
    expect(slots.atShare('a')).toBe(true);
    expect(slots.atShare('b')).toBe(false);
    slots.release('a');
    expect(slots.atShare('a')).toBe(false);
    slots.release('a');
    expect(slots.heldBy('a')).toBe(0);
  });
});
