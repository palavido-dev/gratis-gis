// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

import type { AuthSyncService } from './auth-sync.service.js';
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
  const upsert = jest.fn(async (c: KeycloakClaims) => ({ id: c.sub }));
  const strategy = new JwtStrategy({ upsertFromClaims: upsert } as unknown as AuthSyncService);
  beforeEach(() => upsert.mockClear());

  it('never reaches the user lookup with a missing claim', async () => {
    await expect(
      strategy.validate({ ...good, preferred_username: undefined } as unknown as KeycloakClaims),
    ).rejects.toThrow(UnauthorizedException);
    expect(upsert).not.toHaveBeenCalled();
    await expect(
      strategy.validate({ ...good, sub: '' } as unknown as KeycloakClaims),
    ).rejects.toThrow('Invalid token');
  });

  it('passes a complete payload on', async () => {
    await expect(strategy.validate(good)).resolves.toEqual({ id: 'u-1' });
    expect(upsert).toHaveBeenCalledWith(good);
  });
});
