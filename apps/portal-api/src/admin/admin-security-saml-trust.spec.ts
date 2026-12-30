// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { trustDigest } from './saml-certificates.js';
import { readCertificate } from './saml-metadata.js';
import { CERT_EC_P256, CERT_RSA_1024, CERT_RSA_2048, CERT_RSA_2048_ENDED, CERT_RSA_2048_NEXT } from './saml-test-certs.js';

jest.mock('./saml-metadata.js', () => {
  const real = jest.requireActual('./saml-metadata.js');
  return { ...real, fetchSamlMetadata: jest.fn(async () => '<x/>') };
});

const ENTITY = 'https://idp.example.org/saml';

describe('AdminSecurityController.trustSamlCertificates', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  beforeEach(() => {
    process.env.GRATIS_SAML = 'on';
    resetTenancyModeForTests();
  });
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });

  function build(opts: { listed?: string[]; entity?: string; url?: string | null; replaceFails?: boolean } = {}) {
    const config = { idpEntityId: ENTITY, signingCertificate: CERT_RSA_2048, singleSignOnServiceUrl: 'https://idp.example.org/sso' };
    const kc = {
      readSamlMethod: jest.fn(async () => ({ config })),
      inspectSamlMetadata: jest.fn(async () => ({ imported: { signingCertificate: (opts.listed ?? [CERT_RSA_2048, CERT_EC_P256]).join(',') }, entityId: opts.entity ?? ENTITY })),
      replaceSamlMetadata: jest.fn(async () => {
        if (opts.replaceFails) throw new Error('nope');
        return { undo: async () => true };
      }),
    };
    const pins = {
      get: jest.fn(async () => ({ entityId: ENTITY, preset: 'entra' })),
      watch: jest.fn(async () => ({ metadataUrl: opts.url === undefined ? 'https://idp.example.org/meta' : opts.url })),
      setWatch: jest.fn(async () => undefined),
      withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()),
    };
    const expiries = { set: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, undefined, expiries as never, pins as never);
    return { ctrl, kc, pins, expiries, audit };
  }
  const shownFor = async (b64: string[]) => {
    const { certDelta } = await import('./saml-certificates.js');
    return trustDigest(certDelta([CERT_RSA_2048], [CERT_RSA_2048, ...b64]).fresh);
  };
  // The digest the admin was shown: that of the one new certificate.
  const shown = async () => {
    const { certDelta } = await import('./saml-certificates.js');
    return trustDigest(certDelta([CERT_RSA_2048], [CERT_RSA_2048, CERT_EC_P256]).fresh);
  };

  it('adds the new certificate alongside the old one, clears the pending change and keeps the notice date', async () => {
    const { ctrl, kc, pins, expiries, audit } = build();
    await expect(ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).resolves.toMatchObject({ ok: true });
    expect(kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ alias: 'campus', preset: 'entra', certificatesOnly: { expected: CERT_RSA_2048, next: `${CERT_RSA_2048},${CERT_EC_P256}` } }));
    expect(pins.setWatch).toHaveBeenCalledWith('o', 'campus', expect.objectContaining({ pending: null }));
    expect(expiries.set).toHaveBeenCalledWith('o', 'campus', 'cert', expect.any(String));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ op: 'trust-certificates', phase: 'finished' }) }));
  });

  it('refuses when the certificates changed since the admin looked', async () => {
    const { ctrl, kc } = build();
    await expect(ctrl.trustSamlCertificates(user, 'campus', { digest: 'something-else' })).rejects.toBeInstanceOf(ConflictException);
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('refuses a provider that now has a different ID, and a method with no metadata address', async () => {
    const a = build({ entity: 'https://evil.example/saml' });
    await expect(a.ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).rejects.toBeInstanceOf(ConflictException);
    const b = build({ url: null });
    await expect(b.ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).rejects.toBeInstanceOf(BadRequestException);
    expect(a.kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(b.kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('refuses when there is nothing new, and when the switch is off', async () => {
    const a = build({ listed: [CERT_RSA_2048] });
    await expect(a.ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).rejects.toBeInstanceOf(ConflictException);
    delete process.env.GRATIS_SAML;
    await expect(build().ctrl.trustSamlCertificates(user, 'campus', { digest: 'x' })).rejects.toThrow('not available yet');
  });

  it('never trusts a weak or ended certificate, even when the provider lists it', async () => {
    const weak = build({ listed: [CERT_RSA_2048, CERT_RSA_1024] });
    await expect(weak.ctrl.trustSamlCertificates(user, 'campus', { digest: await shownFor([CERT_RSA_1024]) })).rejects.toBeInstanceOf(BadRequestException);
    const ended = build({ listed: [CERT_RSA_2048, CERT_RSA_2048_ENDED] });
    await expect(ended.ctrl.trustSamlCertificates(user, 'campus', { digest: await shownFor([CERT_RSA_2048_ENDED]) })).rejects.toBeInstanceOf(BadRequestException);
    expect(weak.kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(ended.kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('trusts a certificate that starts later, so a rotation can be approved ahead of time, and does it holding the lock', async () => {
    const a = build({ listed: [CERT_RSA_2048, CERT_RSA_2048_NEXT] });
    await expect(a.ctrl.trustSamlCertificates(user, 'campus', { digest: await shownFor([CERT_RSA_2048_NEXT]) })).resolves.toMatchObject({ ok: true });
    expect(a.pins.withLock).toHaveBeenCalled();
    expect(a.kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ certificatesOnly: { expected: CERT_RSA_2048, next: `${CERT_RSA_2048},${CERT_RSA_2048_NEXT}` } }));
  });

  it('will not stop trusting the only certificate valid now when one that starts later would be left', async () => {
    const a = build();
    (a.kc.readSamlMethod as jest.Mock).mockResolvedValue({ config: { idpEntityId: ENTITY, signingCertificate: `${CERT_RSA_2048},${CERT_RSA_2048_NEXT}` } });
    await expect(a.ctrl.stopTrustingSamlCertificate(user, 'campus', { fingerprint: readCertificate(CERT_RSA_2048)!.fingerprint })).rejects.toBeInstanceOf(ConflictException);
    expect(a.kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('stops trusting a certificate the provider dropped, but never the last valid one', async () => {
    const a = build();
    const fp = readCertificate(CERT_RSA_2048)!.fingerprint;
    (a.kc.readSamlMethod as jest.Mock).mockResolvedValue({ config: { idpEntityId: ENTITY, signingCertificate: `${CERT_RSA_2048},${CERT_EC_P256}` } });
    await expect(a.ctrl.stopTrustingSamlCertificate(user, 'campus', { fingerprint: fp })).resolves.toMatchObject({ ok: true });
    expect(a.kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ certificatesOnly: { expected: `${CERT_RSA_2048},${CERT_EC_P256}`, next: CERT_EC_P256 } }));
    const b = build();
    await expect(b.ctrl.stopTrustingSamlCertificate(user, 'campus', { fingerprint: fp })).rejects.toBeInstanceOf(ConflictException);
    expect(b.kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('records a failed save and leaves the pending change in place', async () => {
    const { ctrl, pins, audit } = build({ replaceFails: true });
    await expect(ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).rejects.toThrow('nope');
    expect(pins.setWatch).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });
});
