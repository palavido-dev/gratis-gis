// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AdminSecurityController } from './admin-security.controller.js';

jest.mock('./oidc-url.js', () => ({
  ...jest.requireActual('./oidc-url.js'),
  assertPublicHttps: jest.fn(async (u: string) => new URL(u.trim()).toString()),
}));

describe('AdminSecurityController provider edit', () => {
  const current = {
    alias: 'microsoft',
    displayName: 'Microsoft',
    enabled: true,
    domain: null,
    clientId: 'client-1',
    authorizationUrl: 'https://login.example.com/authorize',
    tokenUrl: 'https://login.example.com/token',
    defaultRole: 'viewer' as const,
    secretSet: true,
  };
  const user = { id: 'a', orgId: 'o', orgSlug: 'o' } as unknown as AuthUser;

  function build(policyAlias: string | null) {
    const kc = {
      getOidcProvider: jest.fn(async () => current),
      updateOidcProvider: jest.fn(async () => ({ identityChanged: false })),
    };
    const providerOnly = {
      policyFor: jest.fn(async () => (policyAlias ? { alias: policyAlias, source: 'org' } : null)),
    };
    const audit = { record: jest.fn(async (_e: unknown) => undefined) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, providerOnly as never, audit as never);
    return { kc, audit, ctrl };
  }

  it('changes the name and replaces the secret while the method is required', async () => {
    const { kc, ctrl } = build('microsoft');
    await ctrl.update(user, 'microsoft', { displayName: ' Work account ', clientSecret: 'new-secret' } as never);
    expect(kc.updateOidcProvider).toHaveBeenCalledWith('microsoft', {
      displayName: 'Work account',
      clientSecret: 'new-secret',
    });
  });

  it('locks the client ID and addresses while the method is required', async () => {
    const { kc, ctrl } = build('microsoft');
    await expect(ctrl.update(user, 'microsoft', { clientId: 'client-2' } as never)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(kc.updateOidcProvider).not.toHaveBeenCalled();
  });

  it('accepts the same client ID and addresses back while required', async () => {
    const { kc, ctrl } = build('microsoft');
    await ctrl.update(user, 'microsoft', { clientId: 'client-1', tokenUrl: current.tokenUrl } as never);
    expect(kc.updateOidcProvider).toHaveBeenCalled();
  });

  it('compares addresses the way they are stored, so a different spelling of a changed address stays locked', async () => {
    const { kc, ctrl } = build('microsoft');
    // Same address, written without the path's trailing slash it is stored with: not a change.
    await ctrl.update(user, 'microsoft', { authorizationUrl: 'https://login.example.com/authorize' } as never);
    expect(kc.updateOidcProvider).toHaveBeenCalledTimes(1);
    // A different address, even one that normalizes close to the stored one, is refused.
    await expect(
      ctrl.update(user, 'microsoft', { authorizationUrl: 'https://login.example.com/authorize/' } as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(kc.updateOidcProvider).toHaveBeenCalledTimes(1);
  });

  it('changes the client ID when another method is the required one', async () => {
    const { kc, ctrl } = build('okta');
    await ctrl.update(user, 'microsoft', { clientId: 'client-2', clientSecret: 'new' } as never);
    expect(kc.updateOidcProvider).toHaveBeenCalledWith('microsoft', { clientId: 'client-2', clientSecret: 'new' });
  });

  it('never writes the secret to the audit log, only which fields changed', async () => {
    const { audit, ctrl } = build(null);
    await ctrl.update(user, 'microsoft', { clientSecret: 'top-secret-value', displayName: 'X' } as never);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('top-secret-value');
    expect(audit.record.mock.calls[0]?.[0]).toMatchObject({ detail: { op: 'update', changed: ['clientSecret', 'displayName'] } });
  });

  it('marks the method changed before the save, refuses the edit if that fails, and marks again after', async () => {
    const order: string[] = [];
    const kc = {
      getOidcProvider: jest.fn(async () => current),
      updateOidcProvider: jest.fn(async () => {
        order.push('save');
        return { identityChanged: true };
      }),
    };
    const signIns = {
      markChanged: jest.fn(async () => {
        order.push('mark');
      }),
    };
    const providerOnly = { policyFor: jest.fn(async () => null) };
    const ctrl = new AdminSecurityController(kc as never, {} as never, providerOnly as never, { record: jest.fn() } as never, signIns as never);
    await ctrl.update(user, 'microsoft', { clientSecret: 'x' } as never);
    expect(order).toEqual(['mark', 'save', 'mark']);
    await ctrl.update(user, 'microsoft', { displayName: 'Only a name' } as never);
    expect(order.slice(3)).toEqual(['save', 'mark']);
    signIns.markChanged.mockRejectedValueOnce(new Error('db down'));
    kc.updateOidcProvider.mockClear();
    await expect(ctrl.update(user, 'microsoft', { clientSecret: 'y' } as never)).rejects.toThrow('db down');
    expect(kc.updateOidcProvider).not.toHaveBeenCalled();
  });

  it('marks a new method changed before it is created, and creates nothing if that fails', async () => {
    const order: string[] = [];
    const kc = {
      createOidcProvider: jest.fn(async () => {
        order.push('create');
      }),
    };
    const signIns = {
      markChanged: jest.fn(async () => {
        order.push('mark');
      }),
    };
    const ctrl = new AdminSecurityController(kc as never, {} as never, {} as never, { record: jest.fn() } as never, signIns as never);
    const dto = {
      alias: 'entra',
      displayName: 'Entra',
      clientId: 'c',
      clientSecret: 's',
      authorizationUrl: 'https://login.example.com/authorize',
      tokenUrl: 'https://login.example.com/token',
    };
    await ctrl.create(user, dto as never);
    expect(order).toEqual(['mark', 'create']);
    signIns.markChanged.mockRejectedValueOnce(new Error('db down'));
    kc.createOidcProvider.mockClear();
    await expect(ctrl.create(user, dto as never)).rejects.toThrow('db down');
    expect(kc.createOidcProvider).not.toHaveBeenCalled();
  });
});
