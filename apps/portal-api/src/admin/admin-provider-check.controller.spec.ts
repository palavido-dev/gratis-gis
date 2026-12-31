// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ProviderCheckSettingsService } from '../auth/provider-check-settings.service.js';
import type { ProviderCheckService } from '../auth/provider-check.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AdminProviderCheckController } from './admin-provider-check.controller.js';
import type { KeycloakAdminService } from './keycloak-admin.service.js';

const user = { id: 'u1', orgId: 'o1' } as unknown as AuthUser;

function make(opts: { hasSecret: boolean; known?: string[] }) {
  const saved: unknown[] = [];
  const check = {
    saveClientSecret: jest.fn(async () => {
      opts.hasSecret = true;
    }),
    prepareProvider: jest.fn(async () => undefined),
    releaseProvider: jest.fn(async () => undefined),
    deleteTokens: jest.fn(async () => 4),
  };
  const prisma = {
    providerCheckSecret: { findFirst: async () => (opts.hasSecret ? { alias: 'entra' } : null) },
    apiKey: { findMany: async () => [{ userId: 'k1' }, { userId: 'k2' }] },
    providerToken: {
      count: async () => 3,
      findFirst: async () => ({ lastAnswer: 'HTTP 400 invalid_grant AADSTS70008', lastTryAt: new Date('2026-12-29T19:08:09Z') }),
      findMany: async () => [{ userId: 'k1' }],
      groupBy: async () => [{ lastState: 'ok', _count: { _all: 3 } }],
      aggregate: async () => ({ _max: { lastOkAt: new Date('2026-12-27T12:00:00Z'), lastTryAt: null } }),
    },
  };
  const settings = {
    forAlias: async () => ({ enabled: true, limitHours: 72, limitSaved: false, enabledAt: null }),
    save: async (_o: string, _a: string, s: unknown) => void saved.push(s),
  };
  const keycloak = { listIdentityProviders: async () => (opts.known ?? ['entra']).map((alias) => ({ alias })) };
  const ctl = new AdminProviderCheckController(
    keycloak as unknown as KeycloakAdminService,
    prisma as unknown as PrismaService,
    settings as unknown as ProviderCheckSettingsService,
    check as unknown as ProviderCheckService,
  );
  return { ctl, check, saved };
}

describe('AdminProviderCheckController', () => {
  it('refuses to switch on until the client secret was entered once', async () => {
    const { ctl, check } = make({ hasSecret: false });
    await expect(ctl.put(user, 'entra', { enabled: true })).rejects.toThrow(/client secret/);
    expect(check.prepareProvider).not.toHaveBeenCalled();
  });

  it('saves the secret, prepares the method and stores the switch and the limit', async () => {
    const { ctl, check, saved } = make({ hasSecret: false });
    const out = await ctl.put(user, 'entra', { enabled: true, limitHours: 48, clientSecret: 's3cret' });
    expect(check.saveClientSecret).toHaveBeenCalledWith('o1', 'entra', 's3cret');
    expect(check.prepareProvider).toHaveBeenCalledWith('entra');
    expect(saved).toEqual([{ enabled: true, limitHours: 48, limitSaved: true }]);
    expect(out.capturedPeople).toBe(3);
    expect(out.keyOwnersWithoutToken).toBe(1);
    expect(out.people).toEqual({ ok: 3 });
    expect(JSON.stringify(out)).not.toContain('s3cret');
    expect(out.hasClientSecret).toBe(true);
  });

  it('switching off needs no secret and no Keycloak change; a null limit means no limit', async () => {
    const { ctl, check, saved } = make({ hasSecret: false });
    await ctl.put(user, 'entra', { enabled: false, limitHours: null });
    expect(check.prepareProvider).not.toHaveBeenCalled();
    expect(saved).toEqual([{ enabled: false, limitHours: null, limitSaved: true }]);
  });

  it('switching off stops Keycloak storing tokens, and drops the portal copies only when asked', async () => {
    const a = make({ hasSecret: true });
    await a.ctl.put(user, 'entra', { enabled: false });
    expect(a.check.releaseProvider).toHaveBeenCalledWith('entra');
    expect(a.check.deleteTokens).not.toHaveBeenCalled();
    const b = make({ hasSecret: true });
    await b.ctl.put(user, 'entra', { enabled: false, clearStoredTokens: true });
    expect(b.check.deleteTokens).toHaveBeenCalledWith('o1', 'entra');
  });

  it('switching off still saves when Keycloak cannot be told, says so, and saving again tries again', async () => {
    const a = make({ hasSecret: true });
    a.check.releaseProvider.mockRejectedValueOnce(new Error('down'));
    const first = await a.ctl.put(user, 'entra', { enabled: false });
    expect(a.saved).toHaveLength(1);
    expect(first.tokenStorageStillOn).toBe(true);
    const second = await a.ctl.put(user, 'entra', { enabled: false });
    expect(a.check.releaseProvider).toHaveBeenCalledTimes(2);
    expect(second.tokenStorageStillOn).toBe(false);
  });

  it('saves the switch before deleting copies, and reports how many were deleted', async () => {
    const a = make({ hasSecret: true });
    const out = await a.ctl.put(user, 'entra', { enabled: false, clearStoredTokens: true });
    expect(a.saved).toHaveLength(1);
    expect(out.deletedTokens).toBe(4);
    const b = make({ hasSecret: true });
    b.check.deleteTokens.mockRejectedValueOnce(new Error('db'));
    const failed = await b.ctl.put(user, 'entra', { enabled: false, clearStoredTokens: true });
    expect(b.saved).toHaveLength(1);
    expect(failed.deleteFailed).toBe(true);
    expect(failed.deletedTokens).toBeUndefined();
    // Saving again tries the delete again.
    const again = await b.ctl.put(user, 'entra', { enabled: false, clearStoredTokens: true });
    expect(again.deleteFailed).toBeUndefined();
    expect(again.deletedTokens).toBe(4);
  });

  it('leaving the limit out keeps what was saved and does not turn the default into a choice', async () => {
    const { ctl, saved } = make({ hasSecret: true });
    await ctl.put(user, 'entra', { enabled: true });
    expect(saved).toEqual([{ enabled: true, limitHours: 72, limitSaved: false }]);
  });

  it('tells the admin what the provider last answered when it was not a plain yes', async () => {
    const { ctl } = make({ hasSecret: true });
    const out = await ctl.get(user, 'entra');
    expect(out.lastProblem).toBe('HTTP 400 invalid_grant AADSTS70008');
    expect(out.lastProblemAt).toBe('2026-12-29T19:08:09.000Z');
    expect(out.problemPeople).toBe(3);
  });

  it('refuses a method that does not exist', async () => {
    const { ctl } = make({ hasSecret: true, known: ['other'] });
    await expect(ctl.put(user, 'entra', { enabled: false })).rejects.toThrow(/does not exist/);
  });
});
