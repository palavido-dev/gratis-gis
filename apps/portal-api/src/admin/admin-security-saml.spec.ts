// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AdminSecurityController } from './admin-security.controller.js';
import { CERT_RSA_2048 } from './saml-test-certs.js';
import { samlFactsDigest } from './saml-metadata.js';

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
      ensureAliasClaim: jest.fn(async () => undefined),
      aliasClaimMissingClients: jest.fn(async () => [] as string[]),
      serverTime: jest.fn(async () => null as Date | null),
      listIdentityProviders: jest.fn(async () => (opts.existing ?? []).map((alias) => ({ alias }))),
      createSamlProvider: jest.fn(async () => {
        if (opts.createFails) throw new BadGatewayException('nope');
        return { warnings: [], certificates: [{ fingerprint: 'f', notAfter: 'x' }], entityId: 'https://idp.example.org/saml' };
      }),
      deleteIdentityProvider: jest.fn(async () => undefined),
    };
    const signIns = { markChanged: jest.fn(async () => { if (opts.markFails) throw new Error('db down'); }) };
    const pins = { withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()), markSignedOut: jest.fn(async () => true), set: jest.fn(async () => undefined), forget: jest.fn(async () => undefined), usedNames: jest.fn(async () => opts.used ?? []) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, signIns as never, undefined, pins as never);
    return { ctrl, kc, signIns, pins, audit };
  }

  it('identifies people by the chosen attribute, refuses an email, and records the choice', async () => {
    const { ctrl, kc, pins } = build();
    const attr = 'urn:oasis:names:tc:SAML:attribute:pairwise-id';
    await expect(ctrl.createSaml(user, { ...(dto as object), identifyAttribute: attr } as never)).resolves.toMatchObject({ ok: true });
    expect(kc.createSamlProvider).toHaveBeenCalledWith(expect.objectContaining({ identifyAttribute: attr }));
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://idp.example.org/saml', 'entra', null, attr);
    const b = build();
    await expect(b.ctrl.createSaml(user, { ...(dto as object), identifyAttribute: 'mail' } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(b.kc.createSamlProvider).not.toHaveBeenCalled();
    // Any attribute outside the listed ones needs the admin's confirmation, and an editable one is refused even then.
    await expect(b.ctrl.createSaml(user, { ...(dto as object), identifyAttribute: 'customUserId' } as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(b.ctrl.createSaml(user, { ...(dto as object), identifyAttribute: 'displayName', identifyAttributeConfirmed: true } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(b.kc.createSamlProvider).not.toHaveBeenCalled();
    await expect(b.ctrl.createSaml(user, { ...(dto as object), identifyAttribute: 'customUserId', identifyAttributeConfirmed: true } as never)).resolves.toMatchObject({ ok: true });
    expect(b.kc.createSamlProvider).toHaveBeenCalledWith(expect.objectContaining({ identifyAttribute: 'customUserId' }));
  });

  it('is refused unless the SAML switch is on', async () => {
    delete process.env.GRATIS_SAML;
    const { ctrl, kc } = build();
    await expect(ctrl.createSaml(user, dto)).rejects.toThrow('not available yet');
    expect(kc.createSamlProvider).not.toHaveBeenCalled();
  });

  it('writes nothing in the portal until the method is saved, then records it', async () => {
    const { ctrl, signIns, pins, audit } = build();
    await expect(ctrl.createSaml(user, dto)).resolves.toMatchObject({ ok: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://idp.example.org/saml', 'entra', null, null);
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
      ensureAliasClaim: jest.fn(async () => undefined),
      aliasClaimMissingClients: jest.fn(async () => [] as string[]),
      serverTime: jest.fn(async () => null as Date | null),
      listIdentityProviders: jest.fn(async () =>
        Object.entries(methods).filter(([, m]) => m !== null).map(([alias]) => ({ alias, providerId: 'saml' })),
      ),
      readSamlMethod: jest.fn(async (a: string) => methods[a] ?? null),
    };
    const pins = { withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()), markSignedOut: jest.fn(async () => true), watch: jest.fn(async () => null), list: jest.fn(async () => pinned), get: jest.fn(async () => pinned.a ?? null), set: jest.fn(async () => undefined) };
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
    const pins = { withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()), markSignedOut: jest.fn(async () => true), list: jest.fn(async () => ({})), usedNames: jest.fn(async () => removed) };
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
      ensureAliasClaim: jest.fn(async () => undefined),
      aliasClaimMissingClients: jest.fn(async () => [] as string[]),
      serverTime: jest.fn(async () => null as Date | null),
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
    const checks = {
      authTimeMissing: (a: string) => a === 'campus',
      forAlias: async () => ({ enabled: false, limitHours: null, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, enabledAt: null }),
    };
    const kc = {
      ensureAliasClaim: jest.fn(async () => undefined),
      aliasClaimMissingClients: jest.fn(async () => [] as string[]),
      serverTime: jest.fn(async () => null as Date | null),
      listIdentityProviders: jest.fn(async () => [{ alias: 'campus', providerId: 'saml', enabled: true }]),
      readSamlMethod: jest.fn(async () => ({ config: { idpEntityId: 'https://idp' } })),
      listProviderAddresses: jest.fn(async () => []),
    };
    const pins = { withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()), markSignedOut: jest.fn(async () => true), watch: jest.fn(async () => null), list: jest.fn(async () => ({ campus: { entityId: 'https://idp', preset: 'other' } })) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, undefined, undefined, undefined, pins as never, undefined, checks as never);
    const { methods } = await ctrl.checkSaml(user);
    expect(methods[0]).toMatchObject({ alias: 'campus', authTimeMissing: true });
    expect(methods[0]).toMatchObject({ aliasClaimMissing: false });
    kc.aliasClaimMissingClients.mockResolvedValueOnce(['portal-web']);
    expect((await ctrl.checkSaml(user)).methods[0]).toMatchObject({ aliasClaimMissing: true });
    // A failed read says nothing, so it is not shown as a problem.
    kc.aliasClaimMissingClients.mockRejectedValueOnce(new Error('down'));
    expect((await ctrl.checkSaml(user)).methods[0]).toMatchObject({ aliasClaimMissing: false });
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
  const factsFor = (entityId: string, fp = 'new-fp') => ({
    entityId,
    signOnUrl: 'https://idp.example.org/sso',
    wantAuthnRequestsSigned: 'false',
    certificates: [{ fingerprint: fp, notAfter: '2030-01-01T00:00:00.000Z' }],
  });

  function build(
    opts: { found?: string; fp?: string; pinned?: string | null; replaceFails?: boolean; pinFails?: boolean; undoWorks?: boolean; required?: boolean; auditFails?: boolean; noProviderCheck?: boolean } = {},
  ) {
    const undo = jest.fn(async () => opts.undoWorks !== false);
    const facts = factsFor(opts.found ?? OLD, opts.fp);
    const kc = {
      ensureAliasClaim: jest.fn(async () => undefined),
      aliasClaimMissingClients: jest.fn(async () => [] as string[]),
      serverTime: jest.fn(async () => null as Date | null),
      readSamlMethod: jest.fn(async () => ({
        config: { idpEntityId: OLD, wantAssertionsSigned: 'false', singleSignOnServiceUrl: 'https://idp.example.org/sso' },
      })),
      inspectSamlMetadata: jest.fn(async () => ({
        imported: { idpEntityId: facts.entityId },
        entityId: facts.entityId,
        warnings: ['w'],
        certificates: facts.certificates,
        facts,
        digest: samlFactsDigest(facts),
      })),
      linkedUserIds: jest.fn(async () => ['kc-never-opened']),
      replaceSamlMetadata: jest.fn(async () => {
        if (opts.replaceFails) throw new BadGatewayException('nope');
        return { undo };
      }),
    };
    const pinned = opts.pinned === undefined ? OLD : opts.pinned;
    const pins = {
      withLock: jest.fn(async (_o: string, _a: string, fn: () => Promise<unknown>) => fn()), markSignedOut: jest.fn(async () => true),
      get: jest.fn(async () => (pinned === null ? null : { entityId: pinned, preset: 'entra' })),
      set: jest.fn(async () => {
        if (opts.pinFails) throw new Error('db down');
      }),
    };
    const audit = {
      record: jest.fn(async (e: { detail?: { phase?: string } }) => {
        if (opts.auditFails && e.detail?.phase === 'started') throw new Error('audit down');
      }),
    };
    const providerOnly = { policyFor: jest.fn(async () => (opts.required ? { alias: 'campus' } : null)) };
    const providerCheck = { endMethodSessions: jest.fn(async () => ({ total: 3, failed: 1 })) };
    const ctrl = new AdminSecurityController(
      kc as never,
      {} as never,
      providerOnly as never,
      audit as never,
      undefined,
      undefined,
      pins as never,
      undefined,
      undefined,
      (opts.noProviderCheck ? undefined : providerCheck) as never,
    );
    return { ctrl, kc, pins, audit, undo, providerCheck, digest: samlFactsDigest(facts) };
  }
  const xml = { metadataXml: XML } as never;
  const accept = (digest: string, more: Record<string, unknown> = {}) => ({ metadataXml: XML, acceptDigest: digest, ...more }) as never;

  it('is refused unless the SAML switch is on, and needs the address or the file, not both', async () => {
    const a = build();
    delete process.env.GRATIS_SAML;
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toThrow('not available yet');
    process.env.GRATIS_SAML = 'on';
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', {} as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(a.ctrl.replaceSamlMetadata(user, 'campus', { metadataXml: XML, metadataUrl: 'https://x.example' } as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('always shows a preview first, also when the provider ID is the same, and changes nothing', async () => {
    const { ctrl, kc, pins, audit, digest } = build();
    const out = await ctrl.replaceSamlMetadata(user, 'campus', xml);
    expect(out).toMatchObject({
      ok: false,
      needsConfirm: true,
      entityIdChanged: false,
      required: false,
      digest,
      current: { entityId: OLD, signOnUrl: 'https://idp.example.org/sso' },
      next: { entityId: OLD, certificates: [{ fingerprint: 'new-fp' }] },
    });
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(pins.set).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('replaces the metadata once the digest of what was shown comes back, keeping the pin and its type', async () => {
    const { ctrl, kc, pins, audit, digest } = build();
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept(digest))).resolves.toMatchObject({ ok: true, entityIdChanged: false, warnings: ['w'] });
    expect(kc.replaceSamlMetadata).toHaveBeenCalledWith(expect.objectContaining({ alias: 'campus', preset: 'entra' }));
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', OLD, 'entra', null);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded', detail: expect.objectContaining({ op: 'replace-metadata', entityIdChanged: false, phase: 'finished' }) }));
  });

  it('refuses a digest that is not the one of the metadata held now, and changes nothing', async () => {
    const { ctrl, kc, pins } = build();
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept('0'.repeat(64)))).rejects.toBeInstanceOf(ConflictException);
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept('0'.repeat(64)))).rejects.toThrow('changed since you checked it');
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    expect(pins.set).not.toHaveBeenCalled();
  });

  it('the digest moves when the certificate, the sign-on address or the ID moves', () => {
    const base = factsFor(OLD);
    expect(samlFactsDigest(base)).toBe(samlFactsDigest({ ...base, certificates: [...base.certificates] }));
    expect(samlFactsDigest(base)).not.toBe(samlFactsDigest(factsFor(OLD, 'other-fp')));
    expect(samlFactsDigest(base)).not.toBe(samlFactsDigest({ ...base, signOnUrl: 'https://evil.example/sso' }));
    expect(samlFactsDigest(base)).not.toBe(samlFactsDigest(factsFor('https://new.example.org/saml')));
  });

  it('flags a changed provider ID in the preview and applies it only with the digest that covers it', async () => {
    const { ctrl, kc, pins, audit, digest } = build({ found: 'https://new.example.org/saml' });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({ needsConfirm: true, entityIdChanged: true, current: { entityId: OLD }, next: { entityId: 'https://new.example.org/saml' } });
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept(digest))).resolves.toMatchObject({ ok: true, entityIdChanged: true });
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://new.example.org/saml', 'entra', null);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ entityIdChanged: true, previousEntityId: OLD, entityId: 'https://new.example.org/saml' }) }));
  });

  it('refuses a changed provider ID while everyone is required to use the method, but a new certificate with the same ID is allowed', async () => {
    const changed = build({ found: 'https://new.example.org/saml', required: true });
    await expect(changed.ctrl.replaceSamlMetadata(user, 'campus', xml)).rejects.toBeInstanceOf(ConflictException);
    await expect(changed.ctrl.replaceSamlMetadata(user, 'campus', accept(changed.digest))).rejects.toThrow('Turn the requirement off first');
    expect(changed.kc.replaceSamlMetadata).not.toHaveBeenCalled();
    const same = build({ required: true });
    await expect(same.ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({ needsConfirm: true, required: true });
    await expect(same.ctrl.replaceSamlMetadata(user, 'campus', accept(same.digest))).resolves.toMatchObject({ ok: true });
  });

  it('holds a method that was never pinned to the ID Keycloak holds now', async () => {
    const { ctrl } = build({ pinned: null, found: 'https://new.example.org/saml' });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', xml)).resolves.toMatchObject({ needsConfirm: true, entityIdChanged: true, current: { entityId: OLD } });
  });

  it('writes the audit entry before the change, with the old and new IDs, fingerprints and sign-on address', async () => {
    const { ctrl, kc, audit, digest } = build({ found: 'https://new.example.org/saml' });
    await ctrl.replaceSamlMetadata(user, 'campus', accept(digest));
    const first = audit.record.mock.calls[0]![0] as { detail: Record<string, unknown> };
    expect(first.detail).toMatchObject({
      phase: 'started',
      source: 'file',
      previousEntityId: OLD,
      entityId: 'https://new.example.org/saml',
      previousSignOnUrl: 'https://idp.example.org/sso',
      signOnUrl: 'https://idp.example.org/sso',
      certificates: ['new-fp'],
    });
    expect(audit.record.mock.invocationCallOrder[0]!).toBeLessThan(kc.replaceSamlMetadata.mock.invocationCallOrder[0]!);
  });

  it('changes nothing when the audit entry cannot be written first', async () => {
    const { ctrl, kc, digest } = build({ auditFails: true });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept(digest))).rejects.toThrow('audit down');
    expect(kc.replaceSamlMetadata).not.toHaveBeenCalled();
  });

  it('records a failure and does not touch the pin when Keycloak refuses the new settings', async () => {
    const { ctrl, pins, audit, digest } = build({ replaceFails: true });
    await expect(ctrl.replaceSamlMetadata(user, 'campus', accept(digest))).rejects.toBeInstanceOf(BadGatewayException);
    expect(pins.set).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
  });

  it('puts the old settings back when the portal cannot keep the new ID', async () => {
    const ok = build({ pinFails: true });
    await expect(ok.ctrl.replaceSamlMetadata(user, 'campus', accept(ok.digest))).rejects.toThrow('db down');
    expect(ok.undo).toHaveBeenCalled();
    const bad = build({ pinFails: true, undoWorks: false });
    await expect(bad.ctrl.replaceSamlMetadata(user, 'campus', accept(bad.digest))).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('signs out everyone who uses the method only when asked, after the change, and says how many', async () => {
    const plain = build();
    await plain.ctrl.replaceSamlMetadata(user, 'campus', accept(plain.digest));
    expect(plain.providerCheck.endMethodSessions).not.toHaveBeenCalled();
    const out = build();
    await expect(out.ctrl.replaceSamlMetadata(user, 'campus', accept(out.digest, { signOutEveryone: true }))).resolves.toMatchObject({ ok: true, signedOut: 3, signOutFailed: 1 });
    expect(out.providerCheck.endMethodSessions).toHaveBeenCalledWith('o', 'campus', ['kc-never-opened']);
    // The sign-out time is written before the sessions are ended, so tokens issued before it are refused meanwhile.
    expect(out.pins.markSignedOut.mock.invocationCallOrder[0]!).toBeLessThan(out.providerCheck.endMethodSessions.mock.invocationCallOrder[0]!);
    expect(out.kc.replaceSamlMetadata.mock.invocationCallOrder[0]!).toBeLessThan(out.providerCheck.endMethodSessions.mock.invocationCallOrder[0]!);
  });

  it('flags a sign-out that stopped partway or is not available, so the page does not say everyone was signed out', async () => {
    const partial = build();
    await expect(partial.ctrl.replaceSamlMetadata(user, 'campus', accept(partial.digest, { signOutEveryone: true }))).resolves.toMatchObject({ ok: true, signOutError: true, signOutFailed: 1 });
    const none = build({ noProviderCheck: true });
    const out = await none.ctrl.replaceSamlMetadata(user, 'campus', accept(none.digest, { signOutEveryone: true }));
    expect(out).toMatchObject({ ok: true, signOutError: true, signOutUnavailable: true });
    expect(out).not.toHaveProperty('signedOut');
    const clean = build();
    clean.providerCheck.endMethodSessions.mockResolvedValueOnce({ total: 2, failed: 0 });
    const good = await clean.ctrl.replaceSamlMetadata(user, 'campus', accept(clean.digest, { signOutEveryone: true }));
    expect(good).toMatchObject({ ok: true, signedOut: 2, signOutFailed: 0 });
    expect(good).not.toHaveProperty('signOutError');
  });

  it('takes the cut from the sign-in server\'s clock, and shows a failure when the time could not be kept', async () => {
    const t = new Date('2026-12-30T10:00:01Z');
    const ok = build();
    ok.kc.serverTime.mockResolvedValueOnce(t);
    await ok.ctrl.signOutAllSaml(user, 'campus');
    expect(ok.pins.markSignedOut).toHaveBeenCalledWith('o', 'campus', t);
    const down = build();
    down.pins.markSignedOut.mockRejectedValueOnce(new Error('db down'));
    await expect(down.ctrl.signOutAllSaml(user, 'campus')).resolves.toMatchObject({ ok: false });
    // No saved record and none could be made: red, not green.
    const none = build();
    none.pins.markSignedOut.mockResolvedValue(false);
    const out = await none.ctrl.signOutAllSaml(user, 'campus');
    expect(out).toMatchObject({ ok: false });
    expect(out.signOutFailed).toBeGreaterThan(0);
  });

  it('makes the saved record of a method that has none, then keeps the time', async () => {
    const { ctrl, pins, kc } = build();
    pins.markSignedOut.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    (kc.readSamlMethod as jest.Mock).mockResolvedValue({ config: { idpEntityId: 'https://idp.example.org/saml' } });
    const out = await ctrl.signOutAllSaml(user, 'campus');
    expect(pins.set).toHaveBeenCalledWith('o', 'campus', 'https://idp.example.org/saml', 'other', null);
    expect(out).toMatchObject({ ok: false, signedOut: 2, signOutFailed: 1 });
  });

  it('signs everyone out again on request, and says how many could not be', async () => {
    const { ctrl, providerCheck, audit, pins } = build();
    await expect(ctrl.signOutAllSaml(user, 'campus')).resolves.toEqual({ ok: false, signedOut: 2, signOutFailed: 1 });
    expect(providerCheck.endMethodSessions).toHaveBeenCalledWith('o', 'campus', ['kc-never-opened']);
    expect(pins.markSignedOut).toHaveBeenCalledWith('o', 'campus', expect.any(Date));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed', detail: expect.objectContaining({ op: 'sign-out-all', failed: 1 }) }));
    delete process.env.GRATIS_SAML;
    await expect(ctrl.signOutAllSaml(user, 'campus')).rejects.toThrow('not available yet');
  });
});

describe('AdminSecurityController SAML limits', () => {
  beforeEach(() => {
    process.env.GRATIS_SAML = 'on';
  });
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });
  const user = { id: 'a', orgId: 'o', orgSlug: 'acme' } as unknown as AuthUser;

  function build(saved: { enabled?: boolean; limitHours?: number | null; limitSaved?: boolean; keyWindowDays?: number; keyWindowSaved?: boolean } = {}) {
    const state = { enabled: false, limitHours: 24 as number | null, limitSaved: false, keyWindowDays: 7, keyWindowSaved: false, ...saved };
    const checks = {
      forAlias: jest.fn(async () => ({ ...state, enabledAt: null })),
      save: jest.fn(async (_o: string, _a: string, s: { limitHours: number | null; limitSaved: boolean; keyWindowDays?: number }) => {
        state.limitHours = s.limitHours;
        state.limitSaved = s.limitSaved;
        if (s.keyWindowDays !== undefined) {
          state.keyWindowDays = s.keyWindowDays;
          state.keyWindowSaved = true;
        }
      }),
      authTimeMissing: () => false,
    };
    const kc = { readSamlMethod: jest.fn(async () => ({ config: { idpEntityId: 'https://idp' } })) };
    const audit = { record: jest.fn(async () => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, audit as never, undefined, undefined, undefined, undefined, checks as never);
    return { ctrl, checks, kc, audit };
  }

  it('reads the defaults when nothing was saved, and the saved values after', async () => {
    const a = build();
    await expect(a.ctrl.putSamlLimits(user, 'campus', { keyWindowDays: 30 } as never)).resolves.toMatchObject({
      limitHours: 24,
      keyWindowDays: 30,
      defaults: { limitHours: 24, keyWindowDays: 7 },
    });
    expect(a.checks.save).toHaveBeenCalledWith('o', 'campus', expect.objectContaining({ keyWindowDays: 30, limitSaved: false }));
    await expect(a.ctrl.putSamlLimits(user, 'campus', { limitHours: 48 } as never)).resolves.toMatchObject({ limitHours: 48, keyWindowDays: 30 });
    expect(a.audit.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ previousLimitHours: 24, previousKeyWindowDays: 30, limitHours: 48, keyWindowDays: 30 }) }),
    );
  });

  it('keeps a saved key window when only the sign-in hours change', async () => {
    const a = build({ keyWindowDays: 14, keyWindowSaved: true });
    await a.ctrl.putSamlLimits(user, 'campus', { limitHours: 12 } as never);
    const arg = a.checks.save.mock.calls[0]![2];
    expect(arg.keyWindowDays).toBeUndefined();
  });

  it('is refused unless the switch is on, needs one value, and a method that exists', async () => {
    const a = build();
    await expect(a.ctrl.putSamlLimits(user, 'campus', {} as never)).rejects.toBeInstanceOf(BadRequestException);
    a.kc.readSamlMethod.mockResolvedValueOnce(null as never);
    await expect(a.ctrl.putSamlLimits(user, 'campus', { keyWindowDays: 5 } as never)).rejects.toThrow('does not exist');
    delete process.env.GRATIS_SAML;
    await expect(a.ctrl.putSamlLimits(user, 'campus', { keyWindowDays: 5 } as never)).rejects.toThrow('not available yet');
  });
});
