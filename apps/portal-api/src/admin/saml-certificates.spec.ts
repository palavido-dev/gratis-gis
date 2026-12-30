// SPDX-License-Identifier: AGPL-3.0-or-later
import { certDelta, lastValidDay, pendingKey, trustDigest, withoutExpired, withTrusted, MAX_SIGNING_CERTIFICATES } from './saml-certificates.js';
import { CERT_EC_P256, CERT_RSA_1024, CERT_RSA_2048, CERT_RSA_2048_ENDED } from './saml-test-certs.js';

const NOW = new Date();

describe('certificate changes in provider metadata', () => {
  it('finds a new certificate and one that went, by fingerprint', () => {
    const d = certDelta([CERT_RSA_2048], [CERT_EC_P256]);
    expect(d.fresh.map((c) => c.b64)).toEqual([CERT_EC_P256]);
    expect(d.gone).toHaveLength(1);
  });

  it('sees nothing when the same certificates are listed, in any order or spacing', () => {
    const d = certDelta([CERT_RSA_2048, CERT_EC_P256], [` ${CERT_EC_P256}\n`, CERT_RSA_2048]);
    expect(d.fresh).toEqual([]);
    expect(d.gone).toEqual([]);
  });

  it('ignores certificates that cannot be read', () => {
    const d = certDelta([CERT_RSA_2048], [CERT_RSA_2048, 'not-a-certificate']);
    expect(d.fresh).toEqual([]);
    expect(d.gone).toEqual([]);
  });

  it('keeps one key for one change and another for a different change', () => {
    const a = { fresh: [{ fingerprint: 'AA', notAfter: 'x' }], gone: [], entityChanged: false };
    expect(pendingKey(a)).toBe(pendingKey({ ...a, fresh: [{ fingerprint: 'AA', notAfter: 'y' }] }));
    expect(pendingKey(a)).not.toBe(pendingKey({ ...a, entityChanged: true }));
    expect(pendingKey(a)).not.toBe(pendingKey({ ...a, fresh: [{ fingerprint: 'BB', notAfter: 'x' }] }));
  });

  it('makes the trust digest from the new fingerprints only, in any order', () => {
    expect(trustDigest([{ fingerprint: 'A' }, { fingerprint: 'B' }])).toBe(trustDigest([{ fingerprint: 'B' }, { fingerprint: 'A' }]));
    expect(trustDigest([{ fingerprint: 'A' }])).not.toBe(trustDigest([{ fingerprint: 'B' }]));
  });

  it('adds trusted certificates alongside the old one and never beyond the cap', () => {
    expect(withTrusted([CERT_RSA_2048], [{ b64: CERT_EC_P256 }], NOW)).toEqual([CERT_RSA_2048, CERT_EC_P256]);
    const many = Array.from({ length: MAX_SIGNING_CERTIFICATES + 3 }, () => CERT_RSA_2048);
    expect(withTrusted(many, [{ b64: CERT_EC_P256 }], NOW).length).toBe(MAX_SIGNING_CERTIFICATES);
  });

  it('puts an ended certificate behind the valid ones when the cap is hit', () => {
    const out = withTrusted([CERT_RSA_2048_ENDED, CERT_RSA_1024, CERT_RSA_1024, CERT_RSA_1024, CERT_RSA_1024, CERT_RSA_1024], [{ b64: CERT_EC_P256 }], NOW);
    expect(out).toContain(CERT_EC_P256);
    expect(out).not.toContain(CERT_RSA_2048_ENDED);
  });

  it('drops ended certificates only when a valid one stays', () => {
    expect(withoutExpired([CERT_RSA_2048_ENDED, CERT_RSA_2048], NOW)).toEqual([CERT_RSA_2048]);
    expect(withoutExpired([CERT_RSA_2048_ENDED], NOW)).toBeNull();
    expect(withoutExpired([CERT_RSA_2048], NOW)).toBeNull();
  });

  it('names the last day any held certificate is valid', () => {
    const day = lastValidDay({ signingCertificate: `${CERT_RSA_2048_ENDED},${CERT_RSA_2048}` });
    expect(day).toBe(new Date(NOW.getFullYear() + 10, 11, 27).toISOString().slice(0, 4) + '-12-27');
    expect(lastValidDay({ signingCertificate: '' })).toBeNull();
  });
});
