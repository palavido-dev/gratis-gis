// SPDX-License-Identifier: AGPL-3.0-or-later
import { challengeName, challengeValue, checkCustomDomain, checkLiveDomain, type DnsLookup } from './dns-check.js';

const H = 'maps.example.org';
const T = 'acme.cloud.test';
const TOKEN = 'abc123';

function dns(o: Partial<{ txt: string[]; cname: string[]; addr: Record<string, string[]>; fail: boolean }>): DnsLookup {
  const boom = () => { if (o.fail) throw new Error('SERVFAIL'); };
  return {
    txt: async (h) => { boom(); return h === challengeName(H) ? (o.txt ?? []) : []; },
    cname: async (h) => { boom(); return h === H ? (o.cname ?? []) : []; },
    addresses: async (h) => { boom(); return o.addr?.[h] ?? []; },
  };
}

describe('checkCustomDomain', () => {
  const good = { txt: [challengeValue(TOKEN)], cname: ['acme.cloud.test.'] };
  it('passes with the token and a CNAME to the org address (any case, trailing dot)', async () => {
    expect(await checkCustomDomain(dns(good), H, TOKEN, T)).toEqual({ ok: true });
    expect(await checkCustomDomain(dns({ ...good, cname: ['ACME.Cloud.Test'] }), H, TOKEN, T)).toEqual({ ok: true });
  });
  it('needs the TXT record, with the right value', async () => {
    expect(await checkCustomDomain(dns({ cname: good.cname }), H, TOKEN, T)).toEqual({ ok: false, reason: 'no_txt' });
    expect(await checkCustomDomain(dns({ ...good, txt: ['gratisgis-verify=other'] }), H, TOKEN, T)).toEqual({ ok: false, reason: 'wrong_txt' });
  });
  it('refuses a CNAME to another org or another site', async () => {
    expect(await checkCustomDomain(dns({ ...good, cname: ['other.cloud.test'] }), H, TOKEN, T)).toEqual({ ok: false, reason: 'no_route' });
  });
  it('accepts flattened addresses that all match the target', async () => {
    const d = dns({ txt: good.txt, addr: { [H]: ['203.0.113.7'], [T]: ['203.0.113.7', '203.0.113.8'] } });
    expect(await checkCustomDomain(d, H, TOKEN, T)).toEqual({ ok: true });
    const bad = dns({ txt: good.txt, addr: { [H]: ['198.51.100.1'], [T]: ['203.0.113.7'] } });
    expect(await checkCustomDomain(bad, H, TOKEN, T)).toEqual({ ok: false, reason: 'no_route' });
    expect(await checkCustomDomain(dns({ txt: good.txt }), H, TOKEN, T)).toEqual({ ok: false, reason: 'no_route' });
  });
  it('reports a DNS failure without throwing', async () => {
    expect(await checkCustomDomain(dns({ fail: true }), H, TOKEN, T)).toEqual({ ok: false, reason: 'dns_error' });
  });
});

describe('checkLiveDomain', () => {
  const goodTxt = [challengeValue(TOKEN)];
  it('passes on either proof alone', async () => {
    expect(await checkLiveDomain(dns({ txt: goodTxt, cname: ['elsewhere.net'] }), H, TOKEN, T)).toEqual({ ok: true });
    expect(await checkLiveDomain(dns({ cname: ['acme.cloud.test'] }), H, TOKEN, T)).toEqual({ ok: true });
  });
  it('does not accept matching addresses without the TXT token', async () => {
    const d = dns({ addr: { [H]: ['203.0.113.7'], [T]: ['203.0.113.7'] } });
    expect(await checkLiveDomain(d, H, TOKEN, T)).toEqual({ ok: false, reason: 'no_route' });
  });
  it('fails only when neither holds', async () => {
    expect(await checkLiveDomain(dns({ cname: ['elsewhere.net'] }), H, TOKEN, T)).toEqual({ ok: false, reason: 'no_route' });
  });
  it('is a DNS error, not a failure, when DNS cannot be read', async () => {
    expect(await checkLiveDomain(dns({ fail: true }), H, TOKEN, T)).toEqual({ ok: false, reason: 'dns_error' });
  });
});
