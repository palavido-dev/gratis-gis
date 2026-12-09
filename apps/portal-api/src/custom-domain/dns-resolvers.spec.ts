// SPDX-License-Identifier: AGPL-3.0-or-later
import { PUBLIC_RESOLVERS, configuredServers, systemDns } from './dns-check';

describe('resolver choice', () => {
  it('defaults to public resolvers', () => {
    expect(configuredServers(undefined)).toEqual(PUBLIC_RESOLVERS);
    expect(configuredServers('')).toEqual(PUBLIC_RESOLVERS);
  });
  it('takes an operator list', () => {
    expect(configuredServers('9.9.9.9, 149.112.112.112')).toEqual(['9.9.9.9', '149.112.112.112']);
  });
  it('drops entries that are not addresses', () => {
    expect(configuredServers('9.9.9.9,example.com')).toEqual(['9.9.9.9']);
    expect(configuredServers('nonsense')).toEqual(PUBLIC_RESOLVERS);
  });
  it('system means the host resolver', () => {
    expect(configuredServers('system')).toEqual([]);
  });
  it('builds a lookup for any list', () => {
    expect(typeof systemDns(['9.9.9.9']).txt).toBe('function');
    expect(typeof systemDns([]).cname).toBe('function');
  });
});
