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
  opts: { mapped: boolean; local: boolean },
) {
  const calls: string[] = [];
  const row = { disabledAt: null as Date | null };
  const txRef: { current: unknown } = { current: null };
  const prisma = {
    organization: {
      findMany: jest.fn(async () => [{ id: 'org-1', slug: 'acme', idpGroupMappings: opts.mapped ? MAPPING : null }]),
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
      findMany: jest.fn(async () =>
        opts.local ? [{ id: 'local-1', username: 'ana', orgId: 'org-1', disabledAt: null }] : [],
      ),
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
  const update = (prisma: ReturnType<typeof build>['prisma']) =>
    (prisma.user.upsert.mock.calls as unknown as Array<[{ update: Record<string, unknown>; create: Record<string, unknown> }]>)[0]![0];

  it("leaves an existing row's role alone in an org that maps groups, even with no stored groups", async () => {
    const { svc, prisma } = build(base, { mapped: true, local: true });
    await svc.reconcileAll();
    expect('orgRole' in update(prisma).update).toBe(false);
  });

  it('sets the stored role on a new row', async () => {
    const { svc, prisma } = build(base, { mapped: true, local: false });
    await svc.reconcileAll();
    expect(update(prisma).create.orgRole).toBe('viewer');
  });

  it('still mirrors the stored role in an org with no mapping', async () => {
    const { svc, prisma } = build(base, { mapped: false, local: true });
    await svc.reconcileAll();
    expect(update(prisma).update.orgRole).toBe('viewer');
  });
});
