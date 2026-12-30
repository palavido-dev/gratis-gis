// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminSecurityController } from './admin-security.controller.js';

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

  it('removes the method again when the portal cannot record it', async () => {
    const { ctrl, kc, pins } = build({ markFails: true });
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('db down');
    expect(kc.deleteIdentityProvider).toHaveBeenCalledWith('campus');
    expect(pins.forget).toHaveBeenCalledWith('o', 'campus');
  });
});
