// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OrgRole } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';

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
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-admins:${args.orgId}`}, 0)) IS NULL AS locked`;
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
