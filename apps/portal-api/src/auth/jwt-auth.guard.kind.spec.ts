// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A person signed in through the JWT strategy is marked as such, so code
// that accepts only that kind of caller can require it explicitly.

import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { JwtAuthGuard } from './jwt-auth.guard.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';

function guard(isPublic: boolean) {
  const reflector = { getAllAndOverride: (key: string) => (key === IS_PUBLIC_KEY ? isPublic : undefined) };
  return new JwtAuthGuard(reflector as never, {} as never, {} as never);
}
const ctx = { getHandler: () => undefined, getClass: () => undefined } as unknown as ExecutionContext;

describe('JwtAuthGuard.handleRequest', () => {
  it.each([false, true])('marks a plain JWT principal as jwt (public route: %s)', (isPublic) => {
    const g = guard(isPublic);
    const user = { id: 'u1', orgId: 'o1' };
    expect(g.handleRequest(null, user, undefined, ctx)).toEqual({ id: 'u1', orgId: 'o1', authKind: 'jwt' });
    expect(user).toEqual({ id: 'u1', orgId: 'o1' });
  });

  it('keeps a kind that is already set', () => {
    const g = guard(false);
    expect(g.handleRequest(null, { id: 'u1', authKind: 'custom_session' }, undefined, ctx)).toMatchObject({ authKind: 'custom_session' });
  });

  it('still refuses no user on a private route and reads it as signed out on a public one', () => {
    expect(() => guard(false).handleRequest(null, null, undefined, ctx)).toThrow(UnauthorizedException);
    expect(guard(true).handleRequest(null, null, undefined, ctx)).toBeNull();
  });
});
