// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import {
  isInternalAddress,
  matchOperatorToken,
  operatorCredentials,
  tenantOrigin,
} from './operator-config.js';
import { OperatorAuthGuard } from './operator-auth.guard.js';

const sha = (t: string): string => createHash('sha256').update(t).digest('hex');

describe('operatorCredentials', () => {
  it('reads one or two hashes, with or without a label', () => {
    const c = operatorCredentials(`${sha('a')}, plane:${sha('b')}`);
    expect(c.map((x) => x.label)).toEqual(['operator', 'plane']);
  });
  it('drops entries that are not 64 hex characters, and keeps at most two', () => {
    expect(operatorCredentials('abc,not-hex,' + sha('a'))).toHaveLength(1);
    expect(operatorCredentials([sha('1'), sha('2'), sha('3')].join(','))).toHaveLength(2);
    expect(operatorCredentials('')).toEqual([]);
    expect(operatorCredentials(undefined)).toEqual([]);
  });
  it('matches the right token only', () => {
    const c = operatorCredentials(`x:${sha('right')}`);
    expect(matchOperatorToken('right', c)).toBe('x');
    expect(matchOperatorToken('wrong', c)).toBeNull();
    expect(matchOperatorToken('', c)).toBeNull();
    // The hash itself is not the token.
    expect(matchOperatorToken(sha('right'), c)).toBeNull();
  });
});

describe('isInternalAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.1',
    '192.168.1.5',
    '::1',
    'fd12::1',
    '::ffff:10.0.0.4',
  ])('accepts %s', (a) => expect(isInternalAddress(a)).toBe(true));
  it.each([
    '8.8.8.8',
    '172.32.0.1',
    '172.15.0.1',
    '192.169.0.1',
    '2001:db8::1',
    '::ffff:8.8.8.8',
    '',
    'nonsense',
  ])('refuses %s', (a) => expect(isInternalAddress(a)).toBe(false));
  it('refuses nothing at all', () => expect(isInternalAddress(undefined)).toBe(false));
});

describe('tenantOrigin', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it('is null with no base domain, and built from the slug otherwise', () => {
    delete process.env.CLOUD_BASE_DOMAIN;
    expect(tenantOrigin('acme')).toBeNull();
    process.env.CLOUD_BASE_DOMAIN = 'Example.Test';
    expect(tenantOrigin('acme')).toBe('https://acme.example.test');
    process.env.OPERATOR_TENANT_SCHEME = 'http';
    process.env.CLOUD_BASE_DOMAIN = 'localhost:3000';
    expect(tenantOrigin('acme')).toBe('http://acme.localhost:3000');
    process.env.CLOUD_BASE_DOMAIN = 'bad domain/';
    expect(tenantOrigin('acme')).toBeNull();
  });
});

describe('OperatorAuthGuard', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    resetTenancyModeForTests();
  });

  function ctx(req: Record<string, unknown>): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({ setHeader: () => undefined }),
      }),
    } as unknown as ExecutionContext;
  }
  const good = (): Record<string, unknown> => ({
    headers: { authorization: 'Bearer secret' },
    socket: { remoteAddress: '10.0.0.9' },
  });

  it('opens only for multi mode, an internal caller and the right token', () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.OPERATOR_API_TOKEN_SHA256 = `plane:${sha('secret')}`;
    resetTenancyModeForTests();
    const guard = new OperatorAuthGuard();
    const req = good();
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect(req.operatorCaller).toBe('plane');

    expect(() =>
      guard.canActivate(ctx({ ...good(), socket: { remoteAddress: '8.8.8.8' } })),
    ).toThrow(/Not Found/);
    expect(() =>
      guard.canActivate(
        ctx({
          ...good(),
          headers: { authorization: 'Bearer secret', 'x-forwarded-for': '1.2.3.4' },
        }),
      ),
    ).toThrow(/Not Found/);
    expect(() =>
      guard.canActivate(ctx({ ...good(), headers: { authorization: 'Bearer nope' } })),
    ).toThrow(/Unauthorized/);
    expect(() => guard.canActivate(ctx({ ...good(), headers: {} }))).toThrow(/Unauthorized/);
    expect(() =>
      guard.canActivate(ctx({ ...good(), headers: { authorization: 'Basic secret' } })),
    ).toThrow(/Unauthorized/);
  });

  it('is closed in single mode and with no hash configured', () => {
    process.env.OPERATOR_API_TOKEN_SHA256 = sha('secret');
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    expect(() => new OperatorAuthGuard().canActivate(ctx(good()))).toThrow(/Not Found/);
    process.env.GRATIS_TENANCY = 'multi';
    delete process.env.OPERATOR_API_TOKEN_SHA256;
    resetTenancyModeForTests();
    expect(() => new OperatorAuthGuard().canActivate(ctx(good()))).toThrow(/Not Found/);
  });
});
