// SPDX-License-Identifier: AGPL-3.0-or-later
import { normalizeCustomHostname } from './custom-domain.js';

const BASE = 'gratisgis.com';
const ok = (s: string) => normalizeCustomHostname(s, BASE);

describe('normalizeCustomHostname', () => {
  it('accepts a subdomain and lower-cases it', () => {
    expect(ok('Maps.Example.ORG')).toEqual({ ok: true, hostname: 'maps.example.org' });
  });
  it('strips a scheme, a path and a trailing dot', () => {
    expect(ok('https://maps.example.org/some/path?x=1')).toEqual({
      ok: true,
      hostname: 'maps.example.org',
    });
    expect(ok('maps.example.org.')).toEqual({ ok: true, hostname: 'maps.example.org' });
  });
  it('refuses empty and non-string input', () => {
    expect(ok('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeCustomHostname(undefined, BASE)).toEqual({ ok: false, reason: 'empty' });
  });
  it('refuses a port, credentials and spaces', () => {
    expect(ok('maps.example.org:8443')).toEqual({ ok: false, reason: 'invalid' });
    expect(ok('user@maps.example.org')).toEqual({ ok: false, reason: 'invalid' });
    expect(ok('maps example.org')).toEqual({ ok: false, reason: 'invalid' });
  });
  it('refuses IP addresses', () => {
    expect(ok('203.0.113.7')).toEqual({ ok: false, reason: 'ip_address' });
    expect(ok('[::1]')).toEqual({ ok: false, reason: 'ip_address' });
  });
  it('refuses a bare domain until apex support exists', () => {
    expect(ok('example.org')).toEqual({ ok: false, reason: 'needs_subdomain' });
  });
  it('refuses the install base domain and anything under it', () => {
    expect(ok('gratisgis.com')).toEqual({ ok: false, reason: 'reserved_domain' });
    expect(ok('acme.gratisgis.com')).toEqual({ ok: false, reason: 'reserved_domain' });
    expect(ok('a.b.gratisgis.com')).toEqual({ ok: false, reason: 'reserved_domain' });
  });
  it('does not mistake a lookalike for the base domain', () => {
    expect(ok('maps.notgratisgis.com')).toEqual({ ok: true, hostname: 'maps.notgratisgis.com' });
  });
  it('refuses private-use suffixes', () => {
    expect(ok('maps.corp.internal')).toEqual({ ok: false, reason: 'reserved_domain' });
    expect(ok('a.b.localhost')).toEqual({ ok: false, reason: 'reserved_domain' });
  });
  it('refuses bad labels', () => {
    expect(ok('-maps.example.org')).toEqual({ ok: false, reason: 'invalid' });
    expect(ok('ma_ps.example.org')).toEqual({ ok: false, reason: 'invalid' });
    expect(ok('maps..example.org')).toEqual({ ok: false, reason: 'invalid' });
  });
  it('works with no base domain configured', () => {
    expect(normalizeCustomHostname('maps.example.org', null)).toEqual({
      ok: true,
      hostname: 'maps.example.org',
    });
  });
});
