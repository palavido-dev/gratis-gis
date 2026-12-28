// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { ProviderOnlyService } from './provider-only.service.js';

const ENV_KEYS = ['GRATIS_TENANCY', 'GRATIS_SIGN_IN_PROVIDER_ONLY', 'GRATIS_BREAK_GLASS_USER', 'GRATIS_BREAK_GLASS_IPS'];

describe('ProviderOnlyService', () => {
  const saved: Record<string, string | undefined> = {};
  let org: Record<string, unknown> | null;
  let users: Array<Record<string, unknown>>;
  const audit = { record: jest.fn(async () => undefined) };
  const prisma = {
    organization: { findFirst: jest.fn(async () => org) },
    user: {
      findFirst: jest.fn(async ({ where }: { where: { username?: string | { equals: string }; id?: string } }) => {
        const name = typeof where.username === 'object' ? where.username.equals : where.username;
        return users.find((u) => (name !== undefined && String(u.username).toLowerCase() === name.toLowerCase()) || u.id === where.id) ?? null;
      }),
    },
  };
  const make = () => new ProviderOnlyService(prisma as never, audit as never);

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    resetTenancyModeForTests();
    org = { signInProviderOnly: null, breakGlassUserId: null, breakGlassAllowedIps: null };
    users = [{ id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: null }];
    audit.record.mockClear();
    prisma.organization.findFirst.mockClear();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetTenancyModeForTests();
  });

  const req = { ip: '203.0.113.7', method: 'GET', path: '/items' };

  describe('start-up check when the server forces the requirement on', () => {
    const warns = (svc: ProviderOnlyService) =>
      jest.spyOn((svc as unknown as { log: { warn: (m: string) => void } }).log, 'warn').mockImplementation(() => undefined);

    it('warns when no emergency admin is named', async () => {
      process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'entra';
      const svc = make();
      const warn = warns(svc);
      await svc.onApplicationBootstrap();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('GRATIS_BREAK_GLASS_USER does not name an active admin'));
    });

    it('warns when the named account is not an active admin', async () => {
      process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'entra';
      process.env.GRATIS_BREAK_GLASS_USER = 'rescu';
      const svc = make();
      const warn = warns(svc);
      await svc.onApplicationBootstrap();
      expect(warn).toHaveBeenCalled();
    });

    it('is quiet when the named admin exists, whatever the case, and when the requirement is not forced', async () => {
      process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'entra';
      process.env.GRATIS_BREAK_GLASS_USER = 'RESCUE';
      const svc = make();
      const warn = warns(svc);
      await svc.onApplicationBootstrap();
      delete process.env.GRATIS_SIGN_IN_PROVIDER_ONLY;
      await svc.onApplicationBootstrap();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('does nothing while the switch is off', async () => {
    await expect(make().enforce({ id: 'u', orgId: 'o' }, null, req)).resolves.toBeUndefined();
  });

  it('refuses a password sign-in and a different provider when on', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: null, breakGlassAllowedIps: null };
    const svc = make();
    await expect(svc.enforce({ id: 'u', orgId: 'o' }, null, req)).rejects.toThrow(UnauthorizedException);
    await expect(svc.enforce({ id: 'u', orgId: 'o' }, 'google', req)).rejects.toThrow(UnauthorizedException);
    await expect(svc.enforce({ id: 'u', orgId: 'o' }, 'entra', req)).resolves.toBeUndefined();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('says which sign-in method to use, with a code a page can read', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: null, breakGlassAllowedIps: null };
    const err = await make().enforce({ id: 'u', orgId: 'o' }, null, req).catch((e: unknown) => e);
    expect((err as UnauthorizedException).getResponse()).toMatchObject({
      statusCode: 401,
      code: 'provider_required',
      provider: 'entra',
    });
  });

  it('lets the break-glass account in by password and audits each request', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: 'bg', breakGlassAllowedIps: null };
    await make().enforce({ id: 'bg', orgId: 'o' }, null, req);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'o', actorUserId: 'bg', action: 'admin.security', targetType: 'break_glass' }),
    );
  });

  it('applies the break-glass address list', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: 'bg', breakGlassAllowedIps: ['198.51.100.0/24'] };
    await expect(make().enforce({ id: 'bg', orgId: 'o' }, null, req)).rejects.toThrow(UnauthorizedException);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('does not widen access when the stored address list is damaged', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: 'bg', breakGlassAllowedIps: 'garbage' };
    await expect(make().enforce({ id: 'bg', orgId: 'o' }, null, req)).rejects.toThrow(UnauthorizedException);
  });

  it('lets the operator force it off whatever the app saved', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: null, breakGlassAllowedIps: null };
    process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'off';
    await expect(make().enforce({ id: 'u', orgId: 'o' }, null, req)).resolves.toBeUndefined();
  });

  it('drops the exemption of an emergency account that is no longer an active admin', async () => {
    org = { signInProviderOnly: 'entra', breakGlassUserId: 'bg', breakGlassAllowedIps: null };
    users = [{ id: 'bg', username: 'rescue', orgRole: 'viewer', deletedAt: null, disabledAt: null }];
    await expect(make().enforce({ id: 'bg', orgId: 'o' }, null, req)).rejects.toThrow(UnauthorizedException);
    users = [{ id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: null }];
    await expect(make().enforce({ id: 'bg', orgId: 'o' }, null, req)).resolves.toBeUndefined();
  });

  it('is off on an install that serves many organizations', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    org = { signInProviderOnly: 'entra', breakGlassUserId: null, breakGlassAllowedIps: null };
    await expect(make().enforce({ id: 'u', orgId: 'o' }, null, req)).resolves.toBeUndefined();
    expect(prisma.organization.findFirst).not.toHaveBeenCalled();
  });

  it('lets the operator force it on with the environment', async () => {
    process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'Entra';
    process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
    process.env.GRATIS_BREAK_GLASS_IPS = '203.0.113.0/24, 10.0.0.1';
    users = [{ id: 'bg', username: 'rescue', orgRole: 'admin', deletedAt: null, disabledAt: null }];
    const p = await make().policyFor('o');
    expect(p).toEqual({ alias: 'entra', breakGlassUserId: 'bg', allowedIps: ['203.0.113.0/24', '10.0.0.1'], source: 'env' });
  });

  it('ignores an environment break-glass user who is not an active admin', async () => {
    process.env.GRATIS_SIGN_IN_PROVIDER_ONLY = 'entra';
    process.env.GRATIS_BREAK_GLASS_USER = 'rescue';
    users = [{ id: 'bg', username: 'rescue', orgRole: 'viewer', deletedAt: null, disabledAt: null }];
    expect((await make().policyFor('o'))?.breakGlassUserId).toBeNull();
  });

  it('serves the cached answer until invalidated', async () => {
    const svc = make();
    await svc.policyFor('o');
    org = { signInProviderOnly: 'entra', breakGlassUserId: null, breakGlassAllowedIps: null };
    expect(await svc.policyFor('o')).toBeNull();
    svc.invalidate();
    expect((await svc.policyFor('o'))?.alias).toBe('entra');
  });
});
