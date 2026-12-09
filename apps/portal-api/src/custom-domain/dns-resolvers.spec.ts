// SPDX-License-Identifier: AGPL-3.0-or-later
import { PUBLIC_RESOLVERS, systemDns } from './dns-check';

describe('systemDns', () => {
  it('asks public resolvers, not the host resolver', () => {
    expect(PUBLIC_RESOLVERS).toEqual(['1.1.1.1', '8.8.8.8']);
    expect(typeof systemDns().txt).toBe('function');
  });
  it('accepts an explicit server list', () => {
    expect(() => systemDns(['9.9.9.9'])).not.toThrow();
  });
});
