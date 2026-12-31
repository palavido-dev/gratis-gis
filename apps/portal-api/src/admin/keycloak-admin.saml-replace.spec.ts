// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, NotFoundException } from '@nestjs/common';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';

const OLD_ID = 'https://idp.example.org/saml';
const NEW_ID = 'https://idp2.example.org/saml';

describe('KeycloakAdminService.replaceSamlMetadata', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let row: { alias: string; providerId: string; displayName: string; config: Record<string, string> };
  const puts: Array<{ config: Record<string, string> }> = [];

  function install(opts: { breakReadBack?: boolean; failPut?: number; missing?: boolean; failRestore?: boolean } = {}) {
    let putCount = 0;
    globalThis.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (opts.missing) return json({}, 404);
      if ((init?.method ?? 'GET') === 'PUT') {
        putCount += 1;
        const body = JSON.parse(String(init?.body)) as typeof row;
        puts.push({ config: body.config });
        const isRestore = putCount >= 2;
        if ((opts.failPut !== undefined && putCount === opts.failPut) || (isRestore && opts.failRestore)) return json({}, 500);
        row = body;
        return new Response(null, { status: 204 });
      }
      // Reading back: a settings change that did not stick, when asked.
      if (opts.breakReadBack && putCount === 1) return json({ ...row, config: { ...row.config, validateSignature: 'false' } });
      return json(row);
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    puts.length = 0;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 't', expiresAt: Date.now() + 60_000 };
    row = {
      alias: 'campus',
      providerId: 'saml',
      displayName: 'Campus',
      config: {
        idpEntityId: OLD_ID,
        singleSignOnServiceUrl: 'https://idp.example.org/sso',
        singleLogoutServiceUrl: 'https://idp.example.org/slo',
        signingCertificate: 'OLDCERT',
        gratisDomain: 'example.org',
        entityId: 'https://portal.example.org/realms/r',
        syncMode: 'IMPORT',
        artifactResolutionServiceUrl: 'https://idp.example.org/artifact',
        attributeConsumingServiceIndex: '1',
        enabledFromMetadata: 'true',
        validateSignature: 'true',
        wantAssertionsSigned: 'false',
        useMetadataDescriptorUrl: 'false',
        allowedClockSkew: '60',
        postBindingResponse: 'true',
        forceAuthn: 'false',
        principalType: 'SUBJECT',
        nameIDPolicyFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
        backchannelSupported: 'false',
      },
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const imported = { idpEntityId: NEW_ID, singleSignOnServiceUrl: 'https://idp2.example.org/sso', signingCertificate: 'NEWCERT' };

  it('replaces the provider settings as a set and keeps the portal-owned ones', async () => {
    install();
    const r = await svc.replaceSamlMetadata({ alias: 'campus', imported, preset: 'other' });
    expect(row.config.idpEntityId).toBe(NEW_ID);
    expect(row.config.signingCertificate).toBe('NEWCERT');
    expect(row.config.singleSignOnServiceUrl).toBe('https://idp2.example.org/sso');
    // The old metadata's logout address does not linger; the domain and the portal's own ID stay.
    expect(row.config.singleLogoutServiceUrl).toBeUndefined();
    // Nor does any other setting the old metadata brought, whatever this Keycloak version imports.
    expect(row.config.artifactResolutionServiceUrl).toBeUndefined();
    expect(row.config.attributeConsumingServiceIndex).toBeUndefined();
    expect(row.config.enabledFromMetadata).toBeUndefined();
    expect(row.config.gratisDomain).toBe('example.org');
    expect(row.config.entityId).toBe('https://portal.example.org/realms/r');
    expect(row.config.validateSignature).toBe('true');
    expect(typeof r.undo).toBe('function');
  });

  it('puts the old settings back when the new ones do not read back as safe', async () => {
    install({ breakReadBack: true });
    const before = JSON.parse(JSON.stringify(row)) as typeof row;
    await expect(svc.replaceSamlMetadata({ alias: 'campus', imported, preset: 'other' })).rejects.toThrow(/old settings were put back/);
    expect(row).toEqual(before);
  });

  it('says so plainly when the old settings could not be put back either', async () => {
    install({ breakReadBack: true, failRestore: true });
    await expect(svc.replaceSamlMetadata({ alias: 'campus', imported, preset: 'other' })).rejects.toThrow(/could not be put back/);
  });

  it('changes nothing when Keycloak refuses the new settings', async () => {
    install({ failPut: 1 });
    const before = JSON.parse(JSON.stringify(row)) as typeof row;
    await expect(svc.replaceSamlMetadata({ alias: 'campus', imported, preset: 'other' })).rejects.toBeInstanceOf(BadGatewayException);
    expect(row).toEqual(before);
  });

  it('refuses a method that does not exist', async () => {
    install({ missing: true });
    await expect(svc.replaceSamlMetadata({ alias: 'nope', imported, preset: 'other' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
