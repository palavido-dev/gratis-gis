// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

import type { AuthSyncService } from './auth-sync.service.js';
import type { ProviderOnlyService } from './provider-only.service.js';
import { JwtStrategy, assertAccessTokenType, assertIdentityClaims, type KeycloakClaims } from './jwt.strategy.js';

const good = {
  sub: 'u-1',
  preferred_username: 'ann',
  name: 'Ann',
  azp: 'portal-web',
  typ: 'Bearer',
} as KeycloakClaims;

describe('assertIdentityClaims', () => {
  it('accepts a payload with both claims', () => {
    expect(() => assertIdentityClaims(good)).not.toThrow();
  });

  it.each([
    ['no sub', { ...good, sub: undefined }],
    ['empty sub', { ...good, sub: '' }],
    ['blank sub', { ...good, sub: '   ' }],
    ['numeric sub', { ...good, sub: 7 }],
    ['no preferred_username', { ...good, preferred_username: undefined }],
    ['empty preferred_username', { ...good, preferred_username: '' }],
    ['object preferred_username', { ...good, preferred_username: { $ne: null } }],
    ['null payload', null],
    ['a string payload', 'nope'],
  ])('rejects %s', (_label, payload) => {
    expect(() => assertIdentityClaims(payload)).toThrow(UnauthorizedException);
  });
});

describe('assertAccessTokenType', () => {
  it('accepts a Bearer access token', () => {
    expect(() => assertAccessTokenType(good)).not.toThrow();
  });

  it.each([['an ID token', 'ID'], ['a refresh token', 'Refresh'], ['no type', undefined], ['a number', 7]])(
    'rejects %s',
    (_label, typ) => {
      expect(() => assertAccessTokenType({ ...good, typ })).toThrow(UnauthorizedException);
    },
  );
});

describe('JwtStrategy.validate', () => {
  const upsert = jest.fn(async (c: KeycloakClaims) => ({ id: c.sub, orgId: 'o-1' }));
  const enforce = jest.fn(async () => undefined);
  const strategy = new JwtStrategy(
    { upsertFromClaims: upsert } as unknown as AuthSyncService,
    { enforce } as unknown as ProviderOnlyService,
  );
  const req = { ip: '203.0.113.7', method: 'GET', path: '/items' };
  beforeEach(() => {
    upsert.mockClear();
    enforce.mockClear();
  });

  it('never reaches the user lookup with a missing claim', async () => {
    await expect(
      strategy.validate(req, { ...good, preferred_username: undefined } as unknown as KeycloakClaims),
    ).rejects.toThrow(UnauthorizedException);
    expect(upsert).not.toHaveBeenCalled();
    await expect(
      strategy.validate(req, { ...good, sub: '' } as unknown as KeycloakClaims),
    ).rejects.toThrow('Invalid token');
  });

  it('passes a complete payload on, saying it came through no provider', async () => {
    await expect(strategy.validate(req, good)).resolves.toEqual({ id: 'u-1', orgId: 'o-1', signedInVia: null, signedInAt: null, signedInClient: 'portal-web' });
    expect(upsert).toHaveBeenCalledWith(good);
    expect(enforce).toHaveBeenCalledWith({ id: 'u-1', orgId: 'o-1' }, null, req);
  });

  it('marks a replay of an offline record only when the header says so', async () => {
    await expect(strategy.validate({ ...req, headers: { 'x-gratis-offline-replay': '1' } } as never, good)).resolves.toMatchObject({ offlineReplay: true });
    await expect(strategy.validate({ ...req, headers: { 'x-gratis-offline-replay': '0' } } as never, good)).resolves.not.toHaveProperty('offlineReplay');
    await expect(strategy.validate(req, good)).resolves.not.toHaveProperty('offlineReplay');
  });

  it('carries the time of the real sign-in, never the issue time of a refreshed token', async () => {
    await expect(strategy.validate(req, { ...good, auth_time: 1000, iat: 2000 } as KeycloakClaims)).resolves.toMatchObject({ signedInAt: 1000 });
    // No auth_time: nothing is proven, however fresh the token is.
    await expect(strategy.validate(req, { ...good, iat: 2000 } as KeycloakClaims)).resolves.toMatchObject({ signedInAt: null });
  });

  it('reports the provider alias the token carries', async () => {
    const out = await strategy.validate(req, { ...good, idp_alias: 'entra' });
    expect(out.signedInVia).toBe('entra');
    expect(enforce).toHaveBeenCalledWith({ id: 'u-1', orgId: 'o-1' }, 'entra', req);
  });

  it('refuses when the provider-only check refuses', async () => {
    enforce.mockRejectedValueOnce(new UnauthorizedException('no'));
    await expect(strategy.validate(req, good)).rejects.toThrow(UnauthorizedException);
  });
});
