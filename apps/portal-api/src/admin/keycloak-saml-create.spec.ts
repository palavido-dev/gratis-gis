// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, BadRequestException } from '@nestjs/common';

import { KeycloakAdminService } from './keycloak-admin.service.js';
import { CERT_RSA_2048 } from './saml-test-certs.js';

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
const XML = `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.org/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:NameIDFormat>${PERSISTENT}</md:NameIDFormat></md:IDPSSODescriptor></md:EntityDescriptor>`;

describe('KeycloakAdminService.createSamlProvider', () => {
  const imported = {
    singleSignOnServiceUrl: 'https://idp.example.org/sso',
    idpEntityId: 'https://idp.example.org/saml',
    signingCertificate: CERT_RSA_2048,
    validateSignature: 'true',
    nameIDPolicyFormat: PERSISTENT,
    // What an unsafe or odd file could bring in; the enforced settings must win.
    forceAuthn: 'true',
    useMetadataDescriptorUrl: 'true',
    metadataDescriptorUrl: 'https://idp.example.org/metadata',
  };

  function build(opts: { readBack?: (created: Record<string, unknown>) => Record<string, unknown>; importStatus?: number } = {}) {
    const svc = new KeycloakAdminService({} as never, {} as never);
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let created: Record<string, unknown> = {};
    (svc as never as { getAccessToken: () => Promise<string> }).getAccessToken = async () => 't';
    (svc as never as { adminUrl: (p: string) => string }).adminUrl = (p) => `http://kc${p}`;
    globalThis.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      calls.push({ url: u, method, body });
      if (u.endsWith('/import-config')) {
        return new Response(JSON.stringify(imported), { status: opts.importStatus ?? 200 });
      }
      if (method === 'POST' && u.endsWith('/identity-provider/instances')) {
        created = body as Record<string, unknown>;
        return new Response(null, { status: 201 });
      }
      if (method === 'GET' && /\/instances\/[^/]+$/.test(u)) {
        const row = opts.readBack ? opts.readBack(created) : created;
        return new Response(JSON.stringify(row), { status: 200 });
      }
      return new Response(null, { status: method === 'DELETE' ? 204 : 201 });
    }) as never;
    return { svc, calls };
  }

  const input = { alias: 'campus', displayName: 'Campus', metadataXml: XML, preset: 'entra' as const, orgSlug: 'acme', domain: null };

  it('reads a failure of the sign-in server as our problem (a bad gateway), never as refused metadata', async () => {
    for (const status of [401, 403, 500, 503]) {
      const { svc } = build({ importStatus: status });
      await expect(svc.importSamlMetadata(XML)).rejects.toBeInstanceOf(BadGatewayException);
    }
    const { svc } = build({ importStatus: 400 });
    await expect(svc.importSamlMetadata(XML)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('creates a SAML method with the enforced settings over what the file said, plus its mappers', async () => {
    const { svc, calls } = build();
    const out = await svc.createSamlProvider(input);
    expect(out.certificates).toHaveLength(1);
    expect(out.entityId).toBe('https://idp.example.org/saml');
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/identity-provider/instances'))!;
    const body = post.body as { providerId: string; trustEmail: boolean; storeToken: boolean; config: Record<string, string> };
    expect(body.providerId).toBe('saml');
    expect(body.trustEmail).toBe(true);
    expect(body.storeToken).toBe(false);
    expect(body.config).toMatchObject({
      validateSignature: 'true',
      wantAssertionsSigned: 'true',
      idpEntityId: 'https://idp.example.org/saml',
      useMetadataDescriptorUrl: 'false',
      forceAuthn: 'false',
      allowedClockSkew: '60',
      nameIDPolicyFormat: PERSISTENT,
    });
    expect(body.config.metadataDescriptorUrl).toBeUndefined();
    const names = calls.filter((c) => c.url.endsWith('/mappers')).map((c) => (c.body as { name: string }).name);
    expect(names).toEqual(['org', 'org_role', 'email', 'first_name', 'last_name', 'username']);
    // An attribute importer into the user name, not a name template: a template with no email would leave the name
    // empty and block the sign-in, while the importer simply does nothing and the name stays the persistent id.
    const username = calls.find((c) => (c.body as { name?: string } | undefined)?.name === 'username')!.body as {
      identityProviderMapper: string;
      config: Record<string, string>;
    };
    expect(username.identityProviderMapper).toBe('saml-user-attribute-idp-mapper');
    expect(username.config['user.attribute']).toBe('username');
    expect(username.config['attribute.name']).toMatch(/claims\/name$/);
    expect(username.config.template).toBeUndefined();
  });

  it('sends the file as an upload to Keycloak, never an address for Keycloak to fetch', async () => {
    const { svc, calls } = build();
    await svc.createSamlProvider(input);
    const imp = calls.find((c) => c.url.endsWith('/import-config'))!;
    expect(imp.body).toBeInstanceOf(FormData);
    expect((imp.body as FormData).get('fromUrl')).toBeNull();
    expect((imp.body as FormData).get('file')).not.toBeNull();
  });

  it('removes the method and fails when what Keycloak stored does not read back as safe', async () => {
    for (const patch of [{ validateSignature: 'false' }, { idpEntityId: '' }, { useMetadataDescriptorUrl: 'true' }]) {
      const { svc, calls } = build({ readBack: (c) => ({ ...c, config: { ...(c.config as object), ...patch } }) });
      await expect(svc.createSamlProvider(input)).rejects.toBeInstanceOf(BadGatewayException);
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/instances/campus'))).toBe(true);
    }
  });

  it('removes the method when it comes back as another kind', async () => {
    const { svc, calls } = build({ readBack: (c) => ({ ...c, providerId: 'oidc' }) });
    await expect(svc.createSamlProvider(input)).rejects.toBeInstanceOf(BadGatewayException);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('refuses unsafe files before calling Keycloak', async () => {
    const { svc, calls } = build();
    await expect(svc.createSamlProvider({ ...input, metadataXml: '<!DOCTYPE a>' + XML })).rejects.toBeInstanceOf(BadRequestException);
    expect(calls).toHaveLength(0);
  });

  it('says so when Keycloak cannot read the file', async () => {
    const { svc } = build({ importStatus: 400 });
    await expect(svc.createSamlProvider(input)).rejects.toThrow(/could not be read/);
  });

  it('reports a changed entity ID against the one the portal kept', async () => {
    const { svc } = build();
    globalThis.fetch = jest.fn(async () =>
      new Response(
        JSON.stringify({
          providerId: 'saml',
          config: { validateSignature: 'true', signingCertificate: CERT_RSA_2048, idpEntityId: 'https://evil.example/saml', nameIDPolicyFormat: PERSISTENT, principalType: 'SUBJECT', allowedClockSkew: '60', postBindingResponse: 'true' },
        }),
        { status: 200 },
      ),
    ) as never;
    await expect(svc.samlProblems('campus', 'https://idp.example.org/saml')).resolves.toEqual(["the provider's entity ID changed"]);
    await expect(svc.samlProblems('campus')).resolves.toEqual([]);
  });

  it('reports a stored method that has drifted', async () => {
    const { svc } = build();
    globalThis.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ providerId: 'saml', config: { validateSignature: 'false', signingCertificate: CERT_RSA_2048, idpEntityId: 'x', nameIDPolicyFormat: PERSISTENT, principalType: 'SUBJECT', allowedClockSkew: '60', postBindingResponse: 'true' } }), { status: 200 }),
    ) as never;
    await expect(svc.samlProblems('campus')).resolves.toEqual(['signature checking is off']);
  });
});
