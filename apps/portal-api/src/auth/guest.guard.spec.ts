// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GuestAllowed } from './guest-allowed.decorator.js';
import { GuestGuard } from './guest.guard.js';
import { Public } from './public.decorator.js';

class Routes {
  closed() {}
  @GuestAllowed() open() {}
  @Public() openToAnonymous() {}
  @Public() @GuestAllowed() publicAndOpen() {}
}

function run(handler: () => void, user: unknown) {
  const req: { user: unknown } = { user };
  const ctx = {
    getHandler: () => handler,
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => req }),
  };
  const guard = new GuestGuard(new Reflector());
  return { result: () => guard.canActivate(ctx as never), req };
}

describe('GuestGuard', () => {
  const r = new Routes();
  const guest = { orgRole: 'guest' };

  it('lets every other role through, marked or not', () => {
    for (const role of ['viewer', 'contributor', 'admin']) {
      expect(run(r.closed, { orgRole: role }).result()).toBe(true);
    }
    expect(run(r.closed, null).result()).toBe(true);
  });

  it('answers a guest 404 on an unmarked route', () => {
    expect(() => run(r.closed, guest).result()).toThrow(NotFoundException);
  });

  it('lets a guest reach a marked route as themselves', () => {
    const c = run(r.open, guest);
    expect(c.result()).toBe(true);
    expect(c.req.user).toBe(guest);
  });

  it('treats a guest as signed out on an unmarked public route', () => {
    const c = run(r.openToAnonymous, guest);
    expect(c.result()).toBe(true);
    expect(c.req.user).toBeNull();
  });

  it('keeps the guest on a public route that is marked', () => {
    const c = run(r.publicAndOpen, guest);
    expect(c.result()).toBe(true);
    expect(c.req.user).toBe(guest);
  });
});
