// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';

import { deriveServerSigningKey } from '../storage/signing-key.js';
import { ESRI_TOKEN_KEY_LABEL, signEsriToken } from './esri-token.js';
import { EsriTokenService } from './esri-token.service.js';
import type { ProviderOnlyPolicy } from './provider-only.js';

const SECRET = 'spec-only-signing-value-'.repeat(2);

function build(policy: ProviderOnlyPolicy | null) {
  const cfg = { get: (n: string) => (n === 'GRATIS_SIGNING_SECRET' ? SECRET : undefined) } as unknown as ConfigService;
  const prisma = {
    user: { findFirst: async () => ({ deletedAt: null, disabledAt: null, autoDisableAt: null, orgRole: 'admin' }) },
  };
  const authSync = {
    principalForUserId: async (id: string) => ({ id, orgId: 'o', username: 'u' }),
    upsertFromClaims: async (c: { sub: string }) => ({ id: c.sub, orgId: 'o', username: 'u' }),
  };
  const providerOnly = {
    policyFor: jest.fn(async () => policy),
    enforce: jest.fn(async () => undefined),
  };
  const svc = new EsriTokenService(prisma as never, {} as never, authSync as never, cfg, providerOnly as never);
  return { svc, providerOnly };
}

const policy = (bg: string | null): ProviderOnlyPolicy => ({
  alias: 'entra',
  breakGlassUserId: bg,
  allowedIps: [],
  source: 'org',
});

function passwordToken(uid: string): string {
  return signEsriToken({ uid, exp: Date.now() + 60_000 }, deriveServerSigningKey(SECRET, ESRI_TOKEN_KEY_LABEL));
}

function fakeKeycloakAccepting(sub: string) {
  const payload = Buffer.from(JSON.stringify({ sub, preferred_username: 'u', name: 'U' })).toString('base64url');
  return jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ access_token: `h.${payload}.s` }), { status: 200 }),
  );
}

describe('Esri tokens with provider-only sign-in', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads back a password token as before while the switch is off', async () => {
    const { svc } = build(null);
    await expect(svc.resolve(passwordToken('u1'))).resolves.toMatchObject({ id: 'u1' });
  });

  it('stops a password token made before the switch went on', async () => {
    const { svc } = build(policy('bg'));
    await expect(svc.resolve(passwordToken('u1'))).rejects.toThrow(UnauthorizedException);
  });

  it('still honors the break-glass account password token', async () => {
    const { svc } = build(policy('bg'));
    await expect(svc.resolve(passwordToken('bg'))).resolves.toMatchObject({ id: 'bg' });
  });

  it('refuses a password for everyone but the break-glass account', async () => {
    fakeKeycloakAccepting('u1');
    const { svc } = build(policy('bg'));
    await expect(svc.generate('u', 'pw', 30)).rejects.toThrow('Invalid username or password.');
  });

  it('gives the break-glass account a token, checking its address and auditing it', async () => {
    fakeKeycloakAccepting('bg');
    const { svc, providerOnly } = build(policy('bg'));
    await expect(svc.generate('u', 'pw', 30, Date.now(), '203.0.113.7')).resolves.toHaveProperty('token');
    expect(providerOnly.enforce).toHaveBeenCalledWith(
      { id: 'bg', orgId: 'o', username: 'u' },
      null,
      expect.objectContaining({ ip: '203.0.113.7' }),
    );
  });

  it('gives a password token to anyone while the switch is off', async () => {
    fakeKeycloakAccepting('u1');
    const { svc } = build(null);
    await expect(svc.generate('u', 'pw', 30)).resolves.toHaveProperty('token');
  });
});
