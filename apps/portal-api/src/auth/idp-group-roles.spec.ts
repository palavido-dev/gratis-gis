// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  groupsStateFromClaims,
  groupsFromClaim,
  parseIdpGroupMapping,
  readIdpGroupMappings,
  resolveMappedRole,
  resolveSignInRole,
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

describe('role for a sign-in through a mapped method', () => {
  const noAdminGroup = base();
  const withAdminGroup = base({
    mappings: [
      { group: 'gis-admins', role: 'admin' },
      { group: 'gis-editors', role: 'contributor' },
    ],
    confirmAdmin: true,
  });

  it('keeps an admin who was made admin by hand when no group maps to admin', () => {
    expect(resolveSignInRole(noAdminGroup, [], 'admin')).toEqual({ role: 'admin', groupsLowerAdmin: false });
    expect(resolveSignInRole(noAdminGroup, ['gis-editors'], 'admin').role).toBe('admin');
  });

  it('still sets every other role from the groups', () => {
    expect(resolveSignInRole(noAdminGroup, ['gis-editors'], 'viewer').role).toBe('contributor');
    expect(resolveSignInRole(noAdminGroup, [], 'viewer').role).toBe('viewer');
  });

  it('does not keep admin for someone whose Keycloak account is not admin', () => {
    // A role that came from groups is not written to the account.
    expect(resolveSignInRole(noAdminGroup, [], 'contributor').role).toBe('viewer');
  });

  it('makes admin for people in the admin group', () => {
    expect(resolveSignInRole(withAdminGroup, ['gis-admins'], 'viewer').role).toBe('admin');
  });

  it('lowers an admin outside the admin group once one is mapped, and says so', () => {
    expect(resolveSignInRole(withAdminGroup, ['gis-editors'], 'admin')).toEqual({
      role: 'contributor',
      groupsLowerAdmin: true,
    });
  });

  it('ignores an admin group nobody confirmed', () => {
    const unconfirmed = readIdpGroupMappings({
      idp: { claim: 'groups', defaultRole: 'viewer', adminConfirmed: false, mappings: [{ group: 'a', role: 'admin' }] },
    }).idp!;
    expect(resolveSignInRole(unconfirmed, [], 'admin').role).toBe('admin');
  });
});

describe('groupsStateFromClaims', () => {
  it('tells a list, none and too many apart', () => {
    expect(groupsStateFromClaims(['a', 'b'], undefined)).toEqual({ state: 'list', groups: ['a', 'b'] });
    expect(groupsStateFromClaims('a', undefined)).toEqual({ state: 'list', groups: ['a'] });
    expect(groupsStateFromClaims(undefined, undefined)).toEqual({ state: 'none', groups: [] });
    expect(groupsStateFromClaims([], [])).toEqual({ state: 'none', groups: [] });
    expect(groupsStateFromClaims(undefined, 'src1')).toEqual({ state: 'overage', groups: [] });
    expect(groupsStateFromClaims([], ['src1'])).toEqual({ state: 'overage', groups: [] });
  });
  it('trusts a list over a marker', () => {
    expect(groupsStateFromClaims(['a'], 'src1').state).toBe('list');
  });
});
