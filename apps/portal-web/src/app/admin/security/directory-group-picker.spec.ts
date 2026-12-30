// SPDX-License-Identifier: AGPL-3.0-or-later
import { lookupUrl, reasonKey } from './directory-group-picker';

describe('directory group picker', () => {
  it('builds the lookup address with a search and a paging cursor only when given', () => {
    expect(lookupUrl('microsoft', '', null)).toBe('/api/portal/admin/security/oidc/microsoft/directory-groups');
    expect(lookupUrl('microsoft', '  gis team ', null)).toBe('/api/portal/admin/security/oidc/microsoft/directory-groups?q=gis+team');
    expect(lookupUrl('a/b', '', 'abc')).toBe('/api/portal/admin/security/oidc/a%2Fb/directory-groups?cursor=abc');
  });
  it('has a plain message for every reason', () => {
    expect(reasonKey('no_secret')).toBe('adminSecurity.dgNoSecret');
    expect(reasonKey('no_permission')).toBe('adminSecurity.dgNoPermission');
    expect(reasonKey('secret_rejected')).toBe('adminSecurity.dgSecretRejected');
    expect(reasonKey('unavailable')).toBe('adminSecurity.dgUnavailable');
    expect(reasonKey('not_microsoft')).toBe('adminSecurity.dgUnavailable');
  });
});
