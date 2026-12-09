// SPDX-License-Identifier: AGPL-3.0-or-later
import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUEST_ALLOWED_KEY } from './guest-allowed.decorator.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';

/**
 * Keeps a guest to the routes marked @GuestAllowed(). Runs right after
 * the auth guard, so `req.user` is set. On a @Public() route that is
 * not marked, the guest is treated as signed out, so such a route can
 * never hand an organization-wide answer to a guest. On any other route
 * the answer is 404, the same as for something that is not there.
 *
 * The realtime gateways need a ticket minted over HTTP, and the ticket
 * routes are not marked, so a guest cannot open a socket.
 */
@Injectable()
export class GuestGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ user?: { orgRole?: unknown } | null }>();
    if (req.user?.orgRole !== 'guest') return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(GUEST_ALLOWED_KEY, targets) === true) return true;
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) === true) {
      req.user = null;
      return true;
    }
    throw new NotFoundException();
  }
}
