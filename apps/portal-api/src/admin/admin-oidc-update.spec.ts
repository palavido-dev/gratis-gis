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
});
