// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { CERT_RSA_2048 } from './saml-test-certs.js';

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
const XML = `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.org/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:NameIDFormat>${PERSISTENT}</md:NameIDFormat></md:IDPSSODescriptor></md:EntityDescriptor>`;

describe('AdminSecurityController.createSaml', () => {
  beforeEach(() => {
    process.env.GRATIS_SAML = 'on';
  });
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });

  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  const dto = { alias: 'campus', displayName: 'Campus', metadataXml: XML, preset: 'entra' } as never;

  function build(opts: { existing?: string[]; used?: string[]; createFails?: boolean; markFails?: boolean } = {}) {
    const kc = {
      listIdentityProviders: jest.fn(async () => (opts.existing ?? []).map((alias) => ({ alias }))),
      createSamlProvider: jest.fn(async () => {
        if (opts.createFails) throw new BadGatewayException('nope');
        return { warnings: [], certificates: [{ fingerprint: 'f', notAfter: 'x' }], entityId: 'https://idp.example.org/saml' };
      }),
      deleteIdentityProvider: jest.fn(async () => undefined),
    };
    const signIns = { markChanged: jest.fn(async () => { if (opts.markFails) throw new Error('db down'); }) };
    const pins = { set: jest.fn(async () => undefined), forget: jest.fn(async () => undefined), usedNames: jest.fn(async () => opts.used ?? []) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, signIns as never, undefined, pins as never);
    return { ctrl, kc, signIns, pins, audit };
  }

  it('is refused unless the SAML switch is on', async () => {
    delete process.env.GRATIS_SAML;
    const { ctrl, kc } = build();
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('not available yet');
    expect(kc.createSamlProvider).not.toHaveBeenCalled();
  });

  it('writes nothing in the portal until the method is saved, then records it', async () => {
    const { ctrl, signIns, pins, audit } = build();
    await expect(ctrl.createSaml(user, dto)).resolves.toMatchObject({ ok: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://idp.example.org/saml', 'entra');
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

  it('refuses a name a removed method used, and says to reopen the form', async () => {
    const { ctrl, kc } = build({ used: ['campus'] });
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('Reopen the form');
    expect(kc.createSamlProvider).not.toHaveBeenCalled();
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
  const pin = (entityId: string, preset: 'entra' | 'other' = 'other') => ({ entityId, preset });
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

  function build(methods: Record<string, { config: Record<string, string> } | null>, pinned: Record<string, { entityId: string; preset: 'entra' | 'other' }>) {
    const kc = {
      listIdentityProviders: jest.fn(async () =>
        Object.entries(methods).filter(([, m]) => m !== null).map(([alias]) => ({ alias, providerId: 'saml' })),
      ),
      readSamlMethod: jest.fn(async (a: string) => methods[a] ?? null),
    };
    const pins = { list: jest.fn(async () => pinned), get: jest.fn(async () => pinned.a ?? null), set: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, {} as never, undefined, pins as never);
    return { ctrl, kc, pins, audit };
  }

  it('reports each case: ok or changed, missing after a restore, and not pinned yet', async () => {
    const { ctrl } = build(
      { a: good, b: { config: { ...good.config, idpEntityId: 'https://other.example.org/x' } }, c: good },
      { a: pin('https://idp.example.org/saml'), b: pin('https://idp.example.org/saml'), gone: pin('https://idp.example.org/saml') },
    );
    const { methods } = await ctrl.checkSaml(user);
    const by = Object.fromEntries(methods.map((m: { alias: string; state: string }) => [m.alias, m.state]));
    expect(by).toMatchObject({ a: 'ok', b: 'changed', gone: 'missing_method', c: 'not_pinned' });
  });

  it('pins the entity ID the admin saw, with its preset, and records old and new', async () => {
    const { ctrl, pins, audit } = build({ a: good }, { a: pin('https://old.example.org/x') });
    const ok = { entityId: 'https://idp.example.org/saml', preset: 'other' } as never;
    await expect(ctrl.pinSaml(user, 'a', ok)).resolves.toEqual({ ok: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'a', 'https://idp.example.org/saml', 'other');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ previousEntityId: 'https://old.example.org/x', entityId: 'https://idp.example.org/saml' }) }),
    );
  });

  it('keeps the stored preset on a repin, so Entra cannot be repinned as Other', async () => {
    const { ctrl, pins } = build({ a: good }, { a: pin('https://idp.example.org/saml', 'entra') });
    await expect(
      ctrl.pinSaml(user, 'a', { entityId: 'https://idp.example.org/saml', preset: 'other' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(pins.set).not.toHaveBeenCalled();
  });

  it('refuses when Keycloak holds a different entity ID than the one shown, or a setting is off', async () => {
    const { ctrl, pins } = build({ a: good, b: { config: { ...good.config, validateSignature: 'false' } } }, {});
    await expect(ctrl.pinSaml(user, 'a', { entityId: 'https://elsewhere.example.org', preset: 'other' } as never)).rejects.toBeInstanceOf(ConflictException);
    await expect(ctrl.pinSaml(user, 'b', { entityId: 'https://idp.example.org/saml', preset: 'other' } as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.pinSaml(user, 'zz', { entityId: 'x', preset: 'other' } as never)).rejects.toThrow('does not exist');
    expect(pins.set).not.toHaveBeenCalled();
  });

  it('checks the Entra signed-assertion rule for a method pinned as Entra', async () => {
    const { ctrl } = build({ a: good }, { a: pin('https://idp.example.org/saml', 'entra') });
    const { methods } = await ctrl.checkSaml(user);
    expect(methods[0]).toMatchObject({ state: 'unsafe', signedAssertions: false, spEntityId: null });
  });

  it('shows only this organization\'s methods when one realm serves several', async () => {
    const prev = process.env.GRATIS_TENANCY;
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    try {
      const { ctrl, kc } = build({ a: good, other: good }, {});
      (kc as Record<string, unknown>).listProviderAddresses = jest.fn(async () => [
        { alias: 'a', owner: { state: 'bound', slug: 'acme' } },
        { alias: 'other', owner: { state: 'bound', slug: 'rival' } },
      ]);
      const { methods } = await ctrl.checkSaml(user);
      expect(methods.map((m: { alias: string }) => m.alias)).toEqual(['a']);
    } finally {
      if (prev === undefined) delete process.env.GRATIS_TENANCY;
      else process.env.GRATIS_TENANCY = prev;
      resetTenancyModeForTests();
    }
  });
});

describe('AdminSecurityController.nextSamlAlias', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  beforeEach(() => {
    process.env.GRATIS_SAML = 'on';
  });
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });
  function build(existing: string[], removed: string[] = []) {
    const kc = { listIdentityProviders: jest.fn(async () => existing.map((alias) => ({ alias }))) };
    const pins = { list: jest.fn(async () => ({})), usedNames: jest.fn(async () => removed) };
    return new AdminSecurityController(kc as never, {} as never, {} as never, undefined, undefined, undefined, pins as never);
  }

  it('gives the same name when the form is closed and opened again, until a method uses it', async () => {
    const first = await build([]).nextSamlAlias(user);
    const again = await build([]).nextSamlAlias(user);
    expect(again).toEqual(first);
    expect(first.alias).toMatch(/^saml-[0-9a-f]{6}$/);
    const next = await build([first.alias]).nextSamlAlias(user);
    expect(next.alias).not.toBe(first.alias);
    expect(await build([first.alias]).nextSamlAlias(user)).toEqual(next);
  });

  it('never gives out the name of a removed method, nor accepts it for a new one', async () => {
    const first = await build([]).nextSamlAlias(user);
    const again = await build([], [first.alias]).nextSamlAlias(user);
    expect(again.alias).not.toBe(first.alias);
  });

  it('gives different organizations different names', async () => {
    const a = await build([]).nextSamlAlias(user);
    const b = await build([]).nextSamlAlias({ ...user, orgId: 'other' } as AuthUser);
    expect(b.alias).not.toBe(a.alias);
  });

  it('is off while the SAML switch is off', async () => {
    delete process.env.GRATIS_SAML;
    await expect(build([]).nextSamlAlias(user)).rejects.toThrow('not available yet');
  });
});

describe('AdminSecurityController.samlRemovalImpact', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  const counts = { linked: 10, noEmail: 3, noPassword: 6, noEmailNoPassword: 2, partial: false };
  function build(mail: boolean, opts: { locked?: boolean; members?: () => Promise<unknown> } = {}) {
    const kc = {
      linkedMembers: jest.fn(opts.members ?? (async () => counts)),
      mailConfigured: jest.fn(async () => mail),
    };
    const providerOnly = { policyFor: jest.fn(async () => (opts.locked ? { alias: 'campus' } : null)) };
    return new AdminSecurityController(kc as never, {} as never, providerOnly as never);
  }
  it('with no outgoing mail, counts only people with no password as stuck', async () => {
    await expect(build(false).samlRemovalImpact(user, 'campus')).resolves.toMatchObject({ linked: 10, stuck: 6, mailConfigured: false });
  });
  it('with mail, counts people with no email and no password', async () => {
    await expect(build(true).samlRemovalImpact(user, 'campus')).resolves.toMatchObject({ linked: 10, stuck: 2, mailConfigured: true });
  });
  it('counts passwords for nothing when "require this provider" has locked them', async () => {
    await expect(build(false, { locked: true }).samlRemovalImpact(user, 'campus')).resolves.toMatchObject({ stuck: 10 });
    await expect(build(true, { locked: true }).samlRemovalImpact(user, 'campus')).resolves.toMatchObject({ stuck: 3 });
  });
  it('calls a zero unknown when not everyone could be read', async () => {
    const r = await build(true, { members: async () => ({ ...counts, noEmailNoPassword: 0, partial: true }) }).samlRemovalImpact(user, 'campus');
    expect(r).toMatchObject({ stuck: null, partial: true });
  });
  it('calls the count unknown when Keycloak fails, and when it takes too long', async () => {
    await expect(build(true, { members: async () => { throw new Error('down'); } }).samlRemovalImpact(user, 'campus')).resolves.toMatchObject({ stuck: null, linked: null });
    jest.useFakeTimers();
    try {
      const p = build(true, { members: () => new Promise(() => undefined) }).samlRemovalImpact(user, 'campus');
      await jest.advanceTimersByTimeAsync(10_500);
      await expect(p).resolves.toMatchObject({ stuck: null, linked: null });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('AdminSecurityController sign-in time notice', () => {
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  it('shows on the check, and refuses "require this provider" for that method', async () => {
    const checks = { authTimeMissing: (a: string) => a === 'campus' };
    const kc = {
      listIdentityProviders: jest.fn(async () => [{ alias: 'campus', providerId: 'saml', enabled: true }]),
      readSamlMethod: jest.fn(async () => ({ config: { idpEntityId: 'https://idp' } })),
      listProviderAddresses: jest.fn(async () => []),
    };
    const pins = { list: jest.fn(async () => ({ campus: { entityId: 'https://idp', preset: 'other' } })) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, undefined, undefined, undefined, pins as never, undefined, checks as never);
    const { methods } = await ctrl.checkSaml(user);
    expect(methods[0]).toMatchObject({ alias: 'campus', authTimeMissing: true });
    await expect(ctrl.putProviderOnly(user, { enabled: true, alias: 'campus' } as never)).rejects.toThrow('sign-in setup is incomplete');
  });
});

describe('AdminSecurityController.replaceSamlMetadata', () => {
  beforeEach(() => {
    process.env.GRATIS_SAML = 'on';
  });
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;
  const OLD = 'https://idp.example.org/saml';

  function build(opts: { found?: string; pinned?: string | null; replaceFails?: boolean; pinFails?: boolean; undoWorks?: boolean } = {}) {
    const undo = jest.fn(async () => opts.undoWorks !== false);
    const kc = {
      readSamlMethod: jest.fn(async () => ({ config: { idpEntityId: OLD, wantAssertionsSigned: 'false' } })),
      inspectSamlMetadata: jest.fn(async () => ({
        imported: { idpEntityId: opts.found ?? OLD },
        entityId: opts.found ?? OLD,
        warnings: ['w'],
        certificates: [{ fingerprint: 'f', notAfter: 'x' }],
      })),
      replaceSamlMetadata: jest.fn(async () => {
        if (opts.replaceFails) throw new BadGatewayException('nope');
        return { undo };
      }),
    };
    const pinned = opts.pinned === undefined ? OLD : opts.pinned;
    const pins = {
      get: jest.fn(async () => (pinned === null ? null : { entityId: pinned, preset: 'entra' })),
      set: jest.fn(async () => {
        if (opts.pinFails) throw new Error('db down');
      }),
    };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, undefined, undefined, pins as never);
    return { ctrl, kc, pins, audit, undo };
  }
  const xml = { metadataXml: XML } as never;

  it('is refused unless the SAML switch is on, and needs the address or the file, not both', async () => {
    const a = build();
    delete process.env.GRATIS_SAML;
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toThrow('not available yet');
    process.env.GRATIS_SAML = 'on';
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', {} as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', { metadataXml: XML, metadataUrl: 'https://x.example' } as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('replaces the metadata when the provider ID is the same, keeping the pin and its type', async () => {
    const { ctrl, kc, pins, audit } = build();
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({ ok: true, entityIdChanged: false, warnings: ['w'] });
    expect(kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ alias: 'campus', preset: 'entra' }));
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', OLD, 'entra');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded', detail: expect.objectContaining({ op: 'replace-metadata', entityIdChanged: false }) }));
  });

  it('changes nothing when the provider ID changed and the admin has not accepted the new one', async () => {
    const { ctrl, kc, pins } = build({ found: 'https://new.example.org/saml' });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({
      ok: false,
      needsConfirm: true,
      currentEntityId: OLD,
      newEntityId: 'https://new.example.org/saml',
    });
    // Accepting a different ID than the one found does not count either.
    await expect(ctrl.replaceSamlMetadata(user, 'campus', { metadataXml: XML, acceptEntityId: 'https://other.example.org' } as never)).resolves.toMatchObject({ needsConfirm: true });
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(pins.set).not.toHaveBeenCalled();
  });

  it('applies a changed provider ID once the admin accepted exactly that one, and keeps it as the new pin', async () => {
    const { ctrl, kc, pins, audit } = build({ found: 'https://new.example.org/saml' });
    await expect(
      ctrl.replaceSamlMetadata(user, 'campus', { metadataXml: XML, acceptEntityId: 'https://new.example.org/saml' } as never),
    ).resolves.toMatchObject({ ok: true, entityIdChanged: true });
    expect(kc.replaceSamlMetadata).toHaveBeenCalled();
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://new.example.org/saml', 'entra');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ entityIdChanged: true }) }));
  });

  it('holds a method that was never pinned to the ID Keycloak holds now', async () => {
    const { ctrl } = build({ pinned: null, found: 'https://new.example.org/saml' });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({ needsConfirm: true, currentEntityId: OLD });
  });

  it('records a failure and does not touch the pin when Keycloak refuses the new settings', async () => {
    const { ctrl, pins, audit } = build({ replaceFails: true });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toBeInstanceOf(BadGatewayException);
    expect(pins.set).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('puts the old settings back when the portal cannot keep the new ID', async () => {
    const ok = build({ pinFails: true });
    await expect(ok.ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toThrow('db down');
    expect(ok.undo).toHaveBeenCalled();
    const bad = build({ pinFails: true, undoWorks: false });
    await expect(bad.ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toBeInstanceOf(BadGatewayException);
  });
});
