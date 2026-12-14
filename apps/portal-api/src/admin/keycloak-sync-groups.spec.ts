// SPDX-License-Identifier: AGPL-3.0-or-later
import { KeycloakSyncService } from './keycloak-sync.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { KeycloakAdminService, KeycloakUserRep } from './keycloak-admin.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';

const MAPPING = {
  corp: { claim: 'groups', defaultRole: 'viewer', adminConfirmed: false, mappings: [] },
};

function build(
  kcUser: KeycloakUserRep,
  localDisabledAt: Date | null,
  afterFetch?: (row: { disabledAt: Date | null }) => void,
) {
  const calls: string[] = [];
  const row = { disabledAt: localDisabledAt };
  const txRef: { current: unknown } = { current: null };
  const prisma = {
    organization: {
      findMany: jest.fn(async () => [{ id: 'org-1', slug: 'acme', idpGroupMappings: MAPPING }]),
    },
    user: {
      upsert: jest.fn(async () => ({
        id: 'local-1',
        createdAt: new Date(0),
        disabledAt: row.disabledAt,
      })),
      updateMany: jest.fn(
        async (args: {
          where: { disabledAt: null | { not?: null; lt?: Date } };
          data: { disabledAt: Date | null };
        }) => {
          // Honour the disabledAt filter against the stored row, so a
          // guarded enable that should not match really does not.
          const f = args.where.disabledAt;
          const stored = row.disabledAt;
          const matches =
            f === null
              ? stored === null
              : stored !== null && (f.lt === undefined || stored < f.lt);
          if (!matches) return { count: 0 };
          calls.push(args.data.disabledAt === null ? 'enable' : 'disable');
          row.disabledAt = args.data.disabledAt;
          return { count: 1 };
        },
      ),
      findMany: jest.fn(async () => []),
    },
    apiKey: {
      updateMany: jest.fn(async () => {
        calls.push('revoke');
        return { count: 1 };
      }),
    },
    $transaction: jest.fn(
      async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(txRef.current),
    ),
  };
  txRef.current = prisma;

  const kc = {
    isConfigured: () => true,
    listServiceAccountUsernames: jest.fn(async () => new Set<string>()),
    listUsers: jest.fn(async () => {
      // Runs after Keycloak answered: an admin action landing here
      // is newer than the page the reconcile is working from.
      await new Promise((r) => setTimeout(r, 5));
      afterFetch?.(row);
      return [kcUser];
    }),
  };
  const svc = new KeycloakSyncService(
    prisma as unknown as PrismaService,
    kc as unknown as KeycloakAdminService,
    { invalidate: jest.fn() } as unknown as AuthSyncService,
  );
  return { svc, calls, prisma };
}


const base: KeycloakUserRep = {
  id: 'kc-1',
  username: 'ana',
  enabled: true,
  attributes: { org: ['acme'], org_role: ['viewer'] },
};

describe('KeycloakSyncService with provider groups mapped (#1032)', () => {
  it('leaves the stored role alone for an account that carries provider groups', async () => {
    const { svc, prisma } = build(
      { ...base, attributes: { ...base.attributes, idp_groups: ['gis-admins'] } },
      null,
    );
    await svc.reconcileAll();
    const args = (
      prisma.user.upsert.mock.calls as unknown as Array<[{ update: Record<string, unknown> }]>
    )[0]![0];
    expect('orgRole' in args.update).toBe(false);
  });

  it('still mirrors the stored role for an account with no provider groups', async () => {
    const { svc, prisma } = build(base, null);
    await svc.reconcileAll();
    const args = (
      prisma.user.upsert.mock.calls as unknown as Array<[{ update: Record<string, unknown> }]>
    )[0]![0];
    expect(args.update.orgRole).toBe('viewer');
  });
});
