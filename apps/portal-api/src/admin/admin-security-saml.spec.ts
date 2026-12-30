// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { CERT_RSA_2048 } from './saml-test-certs.js';

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
const XML = `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.org/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:NameIDFormat>${PERSISTENT}</md:NameIDFormat></md:IDPSSODescriptor></md:EntityDescriptor>`;

describe('AdminSecurityController.createSaml', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  const dto = { alias: 'campus', displayName: 'Campus', metadataXml: XML, preset: 'entra' } as never;

  function build(opts: { existing?: string[]; createFails?: boolean; markFails?: boolean } = {}) {
    const kc = {
      listIdentityProviders: jest.fn(async () => (opts.existing ?? []).map((alias) => ({ alias }))),
      createSamlProvider: jest.fn(async () => {
        if (opts.createFails) throw new BadGatewayException('nope');
        return { warnings: [], certificates: [{ fingerprint: 'f', notAfter: 'x' }], entityId: 'https://idp.example.org/saml' };
      }),
      deleteIdentityProvider: jest.fn(async () => undefined),
    };
    const signIns = { markChanged: jest.fn(async () => { if (opts.markFails) throw new Error('db down'); }) };
    const pins = { set: jest.fn(async () => undefined), forget: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, signIns as never, undefined, pins as never);
    return { ctrl, kc, signIns, pins, audit };
  }

  it('writes nothing in the portal until the method is saved, then records it', async () => {
    const { ctrl, signIns, pins, audit } = build();
    await expect(ctrl.createSaml(user, dto)).resolves.toMatchObject({ ok: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://idp.example.org/saml');
    expect(signIns.markChanged).toHaveBeenCalledWith('o', 'campus');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded', targetType: 'saml' }));
  });

  it('leaves a working method alone when the name is already used', async () => {
    const { ctrl, kc, signIns, pins } = build({ existing: ['campus'] });
    await expect(ctrl.createSaml(user, dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(kc.createSamlProvider).not.toHaveBeenCalled();
    expect(signIns.markChanged).not.toHaveBeenCalled();
    expect(pins.set).not.toHaveBeenCalled();
  });

  it('leaves nothing behind in the portal when the add fails, and records the failure', async () => {
    const { ctrl, signIns, pins, audit } = build({ createFails: true });
    await expect(ctrl.createSaml(user, dto)).rejects.toBeInstanceOf(BadGatewayException);
    expect(signIns.markChanged).not.toHaveBeenCalled();
    expect(pins.set).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed', targetType: 'saml' }));
  });

  it('says so when the undo itself fails', async () => {
    const { ctrl, kc } = build({ markFails: true });
    kc.deleteIdentityProvider.mockRejectedValueOnce(new Error('kc down'));
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('Remove it from the list');
  });

  it('removes the method again when the portal cannot record it', async () => {
    const { ctrl, kc, pins } = build({ markFails: true });
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('db down');
    expect(kc.deleteIdentityProvider).toHaveBeenCalledWith('campus');
    expect(pins.forget).toHaveBeenCalledWith('o', 'campus');
  });
});

describe('AdminSecurityController SAML check and pin', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  const good = {
    config: {
      idpEntityId: 'https://idp.example.org/saml',
      signingCertificate: CERT_RSA_2048,
      validateSignature: 'true',
      useMetadataDescriptorUrl: 'false',
      allowedClockSkew: '60',
      postBindingResponse: 'true',
      forceAuthn: 'false',
      principalType: 'SUBJECT',
      nameIDPolicyFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      backchannelSupported: 'false',
      trustEmail: 'true',
      storeToken: 'false',
      syncMode: 'IMPORT',
    } as Record<string, string>,
  };

  function build(methods: Record<string, { config: Record<string, string> } | null>, pinned: Record<string, string>) {
    const kc = {
      listIdentityProviders: jest.fn(async () =>
        Object.entries(methods).filter(([, m]) => m !== null).map(([alias]) => ({ alias, providerId: 'saml' })),
      ),
      readSamlMethod: jest.fn(async (a: string) => methods[a] ?? null),
    };
    const pins = { list: jest.fn(async () => pinned), set: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, {} as never, undefined, pins as never);
    return { ctrl, pins };
  }

  it('reports each case: ok or changed, missing after a restore, and not pinned yet', async () => {
    const { ctrl } = build(
      { a: good, b: { config: { ...good.config, idpEntityId: 'https://other.example.org/x' } }, c: good },
      { a: 'https://idp.example.org/saml', b: 'https://idp.example.org/saml', gone: 'https://idp.example.org/saml' },
    );
    const { methods } = await ctrl.checkSaml(user);
    const by = Object.fromEntries(methods.map((m: { alias: string; state: string }) => [m.alias, m.state]));
    expect(by).toMatchObject({ a: 'ok', b: 'changed', gone: 'missing_method', c: 'not_pinned' });
  });

  it('pins the current entity ID, but not while a required setting is off', async () => {
    const { ctrl, pins } = build({ a: good, b: { config: { ...good.config, validateSignature: 'false' } } }, {});
    await expect(ctrl.pinSaml(user, 'a')).resolves.toEqual({ ok: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'a', 'https://idp.example.org/saml');
    await expect(ctrl.pinSaml(user, 'b')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.pinSaml(user, 'zz')).rejects.toThrow('does not exist');
  });
});
