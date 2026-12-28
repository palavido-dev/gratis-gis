// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import type { OrgRole, Prisma } from '@prisma/client';

import { isMultiTenant } from '../common/tenancy.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { exactNameForms } from './username-forms.js';
import { envProviderAlias, envProviderForcedOff } from './provider-only.service.js';

/** The organization-wide lock every change to who is an admin takes first. Held until the transaction ends. */
async function lockOrgAdmins(tx: Prisma.TransactionClient, orgId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-admins:${orgId}`}, 0)) IS NULL AS locked`;
}

/** The refusal for taking the emergency admin away while the provider is required. */
export const EMERGENCY_PROTECTED_MESSAGE = 'Pick another emergency admin first, or turn off the requirement.';

/** What decides who counts as an admin who can get in: the required provider and who the emergency admin is. */
export interface AdminRules {
  /** The sign-in method everyone must use, or null when it is not required. */
  required: string | null;
  /** The emergency admin named in the app. */
  emergencyUserId: string | null;
  /** The emergency admin named by the operator (GRATIS_BREAK_GLASS_USER). */
  emergencyUsername: string | undefined;
}

/**
 * Read the rules for an organization. Both ways of naming the emergency
 * admin are protected, even when only one is in force, so changing the
 * setting cannot make an account unprotected between two requests.
 */
export async function readAdminRules(
  db: { organization: { findFirst: Prisma.TransactionClient['organization']['findFirst'] } },
  orgId: string,
): Promise<AdminRules> {
  const org = await db.organization.findFirst({
    where: { id: orgId },
    select: { signInProviderOnly: true, breakGlassUserId: true },
  });
  const forcedOff = isMultiTenant() || envProviderForcedOff();
  const env = process.env.GRATIS_BREAK_GLASS_USER?.trim();
  return {
    required: forcedOff ? null : (envProviderAlias() ?? org?.signInProviderOnly ?? null),
    emergencyUserId: org?.breakGlassUserId ?? null,
    emergencyUsername: env ? env : undefined,
  };
}

/** Whether this account is the emergency admin, however it was named. */
export function isEmergencyAccount(rules: AdminRules, who: { id: string; username?: string | null }): boolean {
  return (
    (rules.emergencyUserId !== null && who.id === rules.emergencyUserId) ||
    (rules.emergencyUsername !== undefined &&
      typeof who.username === 'string' &&
      who.username.toLowerCase() === rules.emergencyUsername.toLowerCase())
  );
}

/**
 * The one rule for "is there another admin who can get in": active admins
 * other than the person being changed. The emergency admin is left out when
 * asked (it signs in with a password and is the way back in, not a
 * replacement), and with the provider required only admins the portal saw
 * sign in through it count. Used by Admin > Users, group sync and the
 * group-mapping preview, so they cannot disagree.
 */
export async function countOtherWorkingAdmins(
  db: { user: { count: Prisma.TransactionClient['user']['count'] } },
  orgId: string,
  excludeUserId: string,
  rules: AdminRules,
  excludeEmergency: boolean,
): Promise<number> {
  return db.user.count({
    where: {
      orgId,
      orgRole: 'admin',
      deletedAt: null,
      disabledAt: null,
      id: { not: excludeUserId },
      OR: [{ autoDisableAt: null }, { autoDisableAt: { gt: new Date() } }],
      ...(excludeEmergency && rules.emergencyUserId ? { NOT: { id: rules.emergencyUserId } } : {}),
      ...(excludeEmergency && rules.emergencyUsername
        ? { username: { notIn: exactNameForms(rules.emergencyUsername) } }
        : {}),
      ...(rules.required ? { lastProviderAlias: rules.required } : {}),
    },
  });
}

/**
 * Whether taking this person's admin access away would leave nobody who can
 * get in. With the provider required, someone who could not get in anyway
 * (never signed in through it) is not a working admin, so removing them
 * never reduces who can: refused only when the person is a working admin and
 * no other remains. That lets the emergency admin clean up during an outage
 * or a misconfiguration, and cannot be used to remove the last admin who can.
 */
export async function leavesNoWorkingAdmin(
  db: {
    user: {
      count: Prisma.TransactionClient['user']['count'];
      findFirst: Prisma.TransactionClient['user']['findFirst'];
    };
  },
  orgId: string,
  target: { id: string; username?: string | null },
  rules: AdminRules,
): Promise<boolean> {
  if (rules.required !== null) {
    const row = await db.user.findFirst({ where: { id: target.id, orgId }, select: { lastProviderAlias: true, username: true } });
    const works = row?.lastProviderAlias === rules.required && !isEmergencyAccount(rules, { id: target.id, username: row?.username ?? target.username });
    if (!works) return false;
  }
  return (await countOtherWorkingAdmins(db, orgId, target.id, rules, rules.required !== null)) === 0;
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
    const rules: AdminRules = {
      required: args.requiredProvider ?? null,
      emergencyUserId: args.emergencyUserId,
      emergencyUsername: args.emergencyUsername,
    };
    const others = await countOtherWorkingAdmins(tx, args.orgId, args.userId, rules, true);
    if (others === 0) return 'kept' as const;
    await tx.user.update({ where: { id: args.userId }, data: { orgRole: args.newRole } });
    return 'lowered' as const;
  });
}

const FLOOR_MESSAGE =
  'Refusing to remove the last active admin in this organization. Promote another user to admin first.';
const FLOOR_MESSAGE_PROVIDER =
  'Refusing to remove the last admin who can sign in through the provider. Another admin has to sign in through it first.';

/**
 * Run the local part of taking admin away from a person (a lower role, a
 * turned-off account, a removal) under the same organization-wide lock the
 * sign-in uses, and refuse it there if it would leave no admin who can get
 * in. The count and the write share one transaction, so two administrators
 * who each remove "the other" admin at the same moment cannot both
 * succeed: the second sees the first and is refused. This locked count is
 * the one that decides; any earlier count in a request is only a friendly
 * early answer.
 *
 * While the provider is required the emergency admin is also refused here,
 * in the same transaction, whatever is done to the account: without it
 * nobody could sign in with a password if the provider were down.
 *
 * With `guard` false nothing is counted (the person is not an admin, or
 * nothing is removed) and the write still runs in the same transaction.
 * `protectEmergency` asks for the emergency check on its own.
 */
export async function withAdminFloor<T>(
  prisma: PrismaService,
  args: { orgId: string; guard: boolean; target: { id: string; username?: string | null }; protectEmergency?: boolean },
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    if (args.guard || args.protectEmergency) {
      await lockOrgAdmins(tx, args.orgId);
      const rules = await readAdminRules(tx, args.orgId);
      if (args.protectEmergency && rules.required !== null && isEmergencyAccount(rules, args.target)) {
        throw new BadRequestException(EMERGENCY_PROTECTED_MESSAGE);
      }
      if (args.guard) {
        if (await leavesNoWorkingAdmin(tx, args.orgId, args.target, rules)) throw new BadRequestException(rules.required !== null ? FLOOR_MESSAGE_PROVIDER : FLOOR_MESSAGE);
      }
    }
    return write(tx);
  });
}

/**
 * Whether turning this account off would strand the organization: it is the
 * emergency admin while the provider is required, or the last admin who can
 * get in. Reads only. For callers that mirror a decision made elsewhere (the
 * operator command, the Keycloak sync), which refuse or warn rather than
 * take the lock.
 */
export async function adminAccessRisk(
  prisma: PrismaService,
  orgId: string,
  who: { id: string; username: string; orgRole: OrgRole },
): Promise<'emergency' | 'last' | null> {
  if (who.orgRole !== 'admin') return null;
  const rules = await readAdminRules(prisma, orgId);
  if (rules.required !== null && isEmergencyAccount(rules, who)) return 'emergency';
  return (await leavesNoWorkingAdmin(prisma, orgId, who, rules)) ? 'last' : null;
}
