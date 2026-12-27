// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import type { OrgRole, Prisma } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';

/** The organization-wide lock every change to who is an admin takes first. Held until the transaction ends. */
async function lockOrgAdmins(tx: Prisma.TransactionClient, orgId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-admins:${orgId}`}, 0)) IS NULL AS locked`;
}

/**
 * Lower an admin's role at sign-in, unless they are the last working
 * admin. The count and the write happen in one transaction under an
 * organization-wide lock, so two admins who both lose admin at the same
 * moment cannot both be lowered: the second one sees the first already
 * lowered and keeps admin.
 *
 * The emergency admin signs in with a password and does not count as the
 * one who remains. Returns what happened to the person.
 */
export async function lowerAdminUnlessLast(
  prisma: PrismaService,
  args: {
    orgId: string;
    userId: string;
    newRole: OrgRole;
    emergencyUserId: string | null;
    emergencyUsername: string | undefined;
    /**
     * The sign-in method everyone must use, when the organization requires
     * its identity provider. Then only admins known to have signed in
     * through it count as another working admin: a password-only admin
     * cannot sign in at all.
     */
    requiredProvider?: string | null;
  },
): Promise<'lowered' | 'kept'> {
  return prisma.$transaction(async (tx) => {
    await lockOrgAdmins(tx, args.orgId);
    const others = await tx.user.count({
      where: {
        orgId: args.orgId,
        orgRole: 'admin',
        deletedAt: null,
        disabledAt: null,
        id: { not: args.userId },
        ...(args.emergencyUserId ? { NOT: { id: args.emergencyUserId } } : {}),
        ...(args.emergencyUsername ? { username: { not: args.emergencyUsername } } : {}),
        ...(args.requiredProvider ? { lastProviderAlias: args.requiredProvider } : {}),
      },
    });
    if (others === 0) return 'kept' as const;
    await tx.user.update({ where: { id: args.userId }, data: { orgRole: args.newRole } });
    return 'lowered' as const;
  });
}

const FLOOR_MESSAGE =
  'Refusing to remove the last active admin in this organization. Promote another user to admin first.';

/**
 * Run the local part of taking admin away from a person (a lower role, a
 * turned-off account, a removal) under the same organization-wide lock the
 * sign-in uses, and refuse it there if it would leave no active admin. The
 * count and the write share one transaction, so two administrators who
 * each remove "the other" admin at the same moment cannot both succeed:
 * the second sees the first and is refused.
 *
 * With `guard` false the write still runs, in the same transaction, but
 * nothing is counted (the person is not an admin, or nothing is removed).
 */
export async function withAdminFloor<T>(
  prisma: PrismaService,
  args: { orgId: string; guard: boolean },
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    if (args.guard) {
      await lockOrgAdmins(tx, args.orgId);
      const active = await tx.user.count({
        where: {
          orgId: args.orgId,
          orgRole: 'admin',
          deletedAt: null,
          disabledAt: null,
          OR: [{ autoDisableAt: null }, { autoDisableAt: { gt: new Date() } }],
        },
      });
      if (active <= 1) throw new BadRequestException(FLOOR_MESSAGE);
    }
    return write(tx);
  });
}
