// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseAllowedIps, ipAllowed, judge, type ProviderOnlyPolicy } from './provider-only.js';

const policy = (over: Partial<ProviderOnlyPolicy> = {}): ProviderOnlyPolicy => ({
  alias: 'entra',
  breakGlassUserId: 'bg',
  allowedIps: [],
  source: 'org',
  ...over,
});

describe('judge', () => {
  it('lets a token from the required provider through', () => {
    expect(judge(policy(), { userId: 'u', idpAlias: 'entra', ip: '1.2.3.4' })).toBe('ok');
  });

  it.each([
    ['a password sign-in (no alias)', null],
    ['an unset alias', undefined],
    ['another provider', 'google'],
    ['a similar alias', 'entra2'],
  ])('refuses %s', (_l, idpAlias) => {
    expect(judge(policy(), { userId: 'u', idpAlias, ip: '1.2.3.4' })).toBe('refused');
  });

  it('lets only the break-glass account use a password', () => {
    expect(judge(policy(), { userId: 'bg', idpAlias: null, ip: '1.2.3.4' })).toBe('break_glass');
    expect(judge(policy({ breakGlassUserId: null }), { userId: 'bg', idpAlias: null, ip: '1.2.3.4' })).toBe('refused');
  });

  it('limits the break-glass account to its addresses', () => {
    const p = policy({ allowedIps: ['203.0.113.0/24'] });
    expect(judge(p, { userId: 'bg', idpAlias: null, ip: '203.0.113.9' })).toBe('break_glass');
    expect(judge(p, { userId: 'bg', idpAlias: null, ip: '198.51.100.1' })).toBe('emergency_address');
    expect(judge(p, { userId: 'bg', idpAlias: null, ip: undefined })).toBe('emergency_address');
  });

  it('does not let the address list restrict the provider path', () => {
    const p = policy({ allowedIps: ['203.0.113.0/24'] });
    expect(judge(p, { userId: 'u', idpAlias: 'entra', ip: '198.51.100.1' })).toBe('ok');
  });
});

describe('ipAllowed', () => {
  it('allows everything on an empty list', () => {
    expect(ipAllowed([], '8.8.8.8')).toBe(true);
  });
  it('matches an exact address, a range and an IPv4-mapped address', () => {
    expect(ipAllowed(['10.1.2.3'], '10.1.2.3')).toBe(true);
    expect(ipAllowed(['10.1.2.3'], '10.1.2.4')).toBe(false);
    expect(ipAllowed(['10.0.0.0/8'], '10.200.1.1')).toBe(true);
    expect(ipAllowed(['10.0.0.0/8'], '::ffff:10.200.1.1')).toBe(true);
    expect(ipAllowed(['2001:db8::/32'], '2001:db8::5')).toBe(true);
    expect(ipAllowed(['2001:db8::/32'], '2001:db9::5')).toBe(false);
  });
  it('refuses junk', () => {
    expect(ipAllowed(['10.0.0.0/8'], 'not-an-ip')).toBe(false);
  });
});

describe('parseAllowedIps', () => {
  it('accepts addresses and ranges and trims them', () => {
    expect(parseAllowedIps([' 203.0.113.7 ', '10.0.0.0/8'])).toEqual(['203.0.113.7', '10.0.0.0/8']);
    expect(parseAllowedIps(undefined)).toEqual([]);
  });
  it.each([['host.example'], ['10.0.0.0/33'], ['10.0.0.0/8/1'], ['']])('rejects %p', (bad) => {
    expect(() => parseAllowedIps([bad])).toThrow();
  });
  it('rejects a list that is too long or not a list', () => {
    expect(() => parseAllowedIps(Array.from({ length: 21 }, () => '10.0.0.1'))).toThrow();
    expect(() => parseAllowedIps('10.0.0.1')).toThrow();
  });
});
