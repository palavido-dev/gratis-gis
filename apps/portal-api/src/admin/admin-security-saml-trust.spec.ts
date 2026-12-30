// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { trustDigest } from './saml-certificates.js';
import { CERT_EC_P256, CERT_RSA_2048 } from './saml-test-certs.js';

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
    };
    const expiries = { set: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, undefined, expiries as never, pins as never);
    return { ctrl, kc, pins, expiries, audit };
  }
  // The digest the admin was shown: that of the one new certificate.
  const shown = async () => {
    const { certDelta } = await import('./saml-certificates.js');
    return trustDigest(certDelta([CERT_RSA_2048], [CERT_RSA_2048, CERT_EC_P256]).fresh);
  };

  it('adds the new certificate alongside the old one, clears the pending change and keeps the notice date', async () => {
    const { ctrl, kc, pins, expiries, audit } = build();
    await expect(ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).resolves.toMatchObject({ ok: true });
    expect(kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ alias: 'campus', preset: 'entra', imported: expect.objectContaining({ signingCertificate: `${CERT_RSA_2048},${CERT_EC_P256}` }) }));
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

  it('records a failed save and leaves the pending change in place', async () => {
    const { ctrl, pins, audit } = build({ replaceFails: true });
    await expect(ctrl.trustSamlCertificates(user, 'campus', { digest: await shown() })).rejects.toThrow('nope');
    expect(pins.setWatch).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });
});
