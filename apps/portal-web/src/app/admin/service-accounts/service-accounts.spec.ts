// SPDX-License-Identifier: AGPL-3.0-or-later
import { flagKey, needsNewContact } from './service-accounts-ui';

describe('service account page helpers', () => {
  it('names the badge of each flag', () => {
    expect(flagKey('unused_90_days')).toBe('adminService.flag.unused_90_days');
  });
  it('asks for a new contact only when the contact is gone, off or missing', () => {
    expect(needsNewContact({ flags: ['no_keys'] })).toBe(false);
    expect(needsNewContact({ flags: ['contact_disabled'] })).toBe(true);
    expect(needsNewContact({ flags: ['contact_removed', 'no_keys'] })).toBe(true);
    expect(needsNewContact({ flags: ['no_contact'] })).toBe(true);
  });
});
