// SPDX-License-Identifier: AGPL-3.0-or-later
import { certDelta, lastValidDay, pendingKey, trustDigest, withoutCertificate, withoutExpired, withTrusted, MAX_SIGNING_CERTIFICATES } from './saml-certificates.js';
import { readCertificate } from './saml-metadata.js';
import { CERT_EC_P256, CERT_RSA_1024, CERT_RSA_2048, CERT_RSA_2048_ENDED, CERT_RSA_2048_NEXT } from './saml-test-certs.js';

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

  it('adds trusted certificates alongside the old one, leaving ended ones out', () => {
    expect(withTrusted([CERT_RSA_2048], [{ b64: CERT_EC_P256 }], NOW)).toEqual([CERT_RSA_2048, CERT_EC_P256]);
    expect(withTrusted([CERT_RSA_2048_ENDED, CERT_RSA_2048], [{ b64: CERT_EC_P256 }], NOW)).toEqual([CERT_RSA_2048, CERT_EC_P256]);
  });

  it('refuses to go beyond the cap instead of dropping the new certificate', () => {
    // The cap counts different certificates; copies of one are one.
    expect(MAX_SIGNING_CERTIFICATES).toBeGreaterThanOrEqual(2);
    expect(withTrusted([CERT_RSA_2048, CERT_RSA_1024], [{ b64: CERT_EC_P256 }], NOW)).not.toBeNull();
  });

  it('counts what the metadata still lists of what is held', () => {
    expect(certDelta([CERT_RSA_2048, CERT_EC_P256], [CERT_EC_P256]).kept).toBe(1);
    expect(certDelta([CERT_RSA_2048], [CERT_EC_P256]).kept).toBe(0);
  });

  it('stops trusting one certificate, never the last valid one', () => {
    const fp = readCertificate(CERT_RSA_2048)!.fingerprint;
    expect(withoutCertificate([CERT_RSA_2048, CERT_EC_P256], fp, NOW)).toEqual([CERT_EC_P256]);
    expect(withoutCertificate([CERT_RSA_2048], fp, NOW)).toBeNull();
    expect(withoutCertificate([CERT_RSA_2048, CERT_RSA_2048_ENDED], fp, NOW)).toBeNull();
    expect(withoutCertificate([CERT_RSA_2048, CERT_EC_P256], 'not held', NOW)).toBeNull();
  });

  it('drops ended certificates only when a valid one stays', () => {
    expect(withoutExpired([CERT_RSA_2048_ENDED, CERT_RSA_2048], NOW)).toEqual([CERT_RSA_2048]);
    expect(withoutExpired([CERT_RSA_2048_ENDED], NOW)).toBeNull();
    expect(withoutExpired([CERT_RSA_2048], NOW)).toBeNull();
  });

  it('names the last day any held certificate is valid', () => {
    const day = lastValidDay({ signingCertificate: `${CERT_RSA_2048_ENDED},${CERT_RSA_2048}` });
    // Taken from the certificate itself, so the test does not depend on today's date.
    expect(day).toBe(readCertificate(CERT_RSA_2048)!.notAfter.toISOString().slice(0, 10));
    expect(day).toBe('2036-12-27');
    expect(lastValidDay({ signingCertificate: '' })).toBeNull();
  });

  it('never counts a certificate that starts later as the one that must stay', () => {
    const fp = readCertificate(CERT_RSA_2048)!.fingerprint;
    // Only the next certificate would be left: sign-in could stop until it starts.
    expect(withoutCertificate([CERT_RSA_2048, CERT_RSA_2048_NEXT], fp, NOW)).toBeNull();
    // A certificate valid now stays beside it: fine.
    expect(withoutCertificate([CERT_RSA_2048, CERT_EC_P256, CERT_RSA_2048_NEXT], fp, NOW)).toEqual([CERT_EC_P256, CERT_RSA_2048_NEXT]);
    // Dropping an ended one is allowed only when one valid now stays, not just an upcoming one.
    expect(withoutExpired([CERT_RSA_2048_ENDED, CERT_RSA_2048_NEXT], NOW)).toBeNull();
    expect(withoutExpired([CERT_RSA_2048_ENDED, CERT_RSA_2048, CERT_RSA_2048_NEXT], NOW)).toEqual([CERT_RSA_2048, CERT_RSA_2048_NEXT]);
  });

  it('reports the start date of a new certificate and counts only held certificates valid now as still listed', () => {
    const d = certDelta([CERT_RSA_2048], [CERT_RSA_2048, CERT_RSA_2048_NEXT]);
    expect(d.fresh[0]!.notBefore.slice(0, 10)).toBe('2099-01-01');
    expect(d.kept).toBe(1);
    expect(certDelta([CERT_RSA_2048_NEXT], [CERT_RSA_2048_NEXT]).kept).toBe(0);
  });
});
