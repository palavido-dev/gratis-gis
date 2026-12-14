// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  groupsFromClaim,
  parseIdpGroupMapping,
  readIdpGroupMappings,
  resolveMappedRole,
} from './idp-group-roles.js';

const base = (over: Record<string, unknown> = {}) =>
  parseIdpGroupMapping({
    claim: 'groups',
    defaultRole: 'viewer',
    mappings: [
      { group: 'gis-editors', role: 'contributor' },
      { group: 'gis-guests', role: 'guest' },
    ],
    ...over,
  });

describe('idp group roles (#1032)', () => {
  it('gives the highest mapped role when several groups match', () => {
    const m = base();
    expect(resolveMappedRole(m, ['gis-guests', 'gis-editors'])).toBe('contributor');
  });

  it('gives the default role to a person in no mapped group', () => {
    expect(resolveMappedRole(base(), ['sales'])).toBe('viewer');
    expect(resolveMappedRole(base(), [])).toBe('viewer');
  });

  it('can map below the default role', () => {
    expect(resolveMappedRole(base(), ['gis-guests'])).toBe('guest');
  });

  it('refuses a mapping to admin without confirmation', () => {
    expect(() =>
      base({ mappings: [{ group: 'it', role: 'admin' }] }),
    ).toThrow(/Confirm/);
    const m = base({ mappings: [{ group: 'it', role: 'admin' }], confirmAdmin: true });
    expect(resolveMappedRole(m, ['it'])).toBe('admin');
  });

  it('ignores a mapped admin whose confirmation is missing from the record', () => {
    const m = { ...base(), mappings: [{ group: 'it', role: 'admin' as const }], adminConfirmed: false };
    expect(resolveMappedRole(m, ['it'])).toBe('viewer');
  });

  it('never lets the default role be admin', () => {
    expect(() => base({ defaultRole: 'admin' })).toThrow();
  });

  it('rejects duplicates, empty names and odd claim names', () => {
    expect(() =>
      base({ mappings: [{ group: 'a', role: 'viewer' }, { group: 'a', role: 'guest' }] }),
    ).toThrow(/twice/);
    expect(() => base({ mappings: [{ group: ' ', role: 'viewer' }] })).toThrow();
    expect(() => base({ claim: 'a b' })).toThrow();
  });

  it('reads a stored map and drops damaged entries', () => {
    const stored = {
      ok: { claim: 'groups', defaultRole: 'viewer', adminConfirmed: false, mappings: [] },
      bad: { claim: 'groups', defaultRole: 'admin', mappings: [] },
      worse: 'x',
    };
    expect(Object.keys(readIdpGroupMappings(stored))).toEqual(['ok']);
    expect(readIdpGroupMappings(null)).toEqual({});
  });

  it('accepts an array or a single string of groups', () => {
    expect(groupsFromClaim(['a', 1, 'b'])).toEqual(['a', 'b']);
    expect(groupsFromClaim('a')).toEqual(['a']);
    expect(groupsFromClaim(undefined)).toEqual([]);
  });
});
