// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkOrgSlug, RESERVED_SLUGS, BLOCKED_SLUGS, isValidOrgSlug } from './org-slug.js';

describe('checkOrgSlug', () => {
  it.each(['acme', 'city-of-x', 'a1b', 'x'.repeat(40), 'north-county-gis'])('accepts %s', (s) => {
    expect(checkOrgSlug(s)).toEqual({ ok: true, slug: s });
  });

  it.each([
    [undefined, 'not_text'],
    [42, 'not_text'],
    ['ab', 'too_short'],
    ['x'.repeat(41), 'too_long'],
    ['Acme', 'bad_characters'],
    ['ac me', 'bad_characters'],
    ['ac_me', 'bad_characters'],
    ['acme.org', 'bad_characters'],
    ['-acme', 'bad_hyphen'],
    ['acme-', 'bad_hyphen'],
    ['ac--me', 'bad_hyphen'],
  ])('refuses %p as %s', (s, problem) => {
    expect(checkOrgSlug(s)).toEqual({ ok: false, problem });
  });

  it('refuses every reserved and blocked name', () => {
    for (const s of [...RESERVED_SLUGS, ...BLOCKED_SLUGS]) {
      const r = checkOrgSlug(s);
      // Names under three characters fail on length first.
      expect(r.ok).toBe(false);
    }
    for (const s of RESERVED_SLUGS) {
      if (s.length >= 3) expect(checkOrgSlug(s)).toEqual({ ok: false, problem: 'reserved' });
    }
  });

  it.each([
    'adm1n',
    'a-d-m-i-n',
    'aadmin',
    'auth',
    'au7h',
    'ap1',
    'st4tus',
    'us3rcontent',
    'gratis-gis',
  ])('refuses the look-alike %s', (s) => {
    expect(isValidOrgSlug(s)).toBe(false);
  });

  it('does not refuse names that merely contain a reserved word', () => {
    expect(isValidOrgSlug('admin-county')).toBe(true);
    expect(isValidOrgSlug('myapp')).toBe(true);
  });
});
