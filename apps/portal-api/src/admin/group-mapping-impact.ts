// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';
import { mapsConfirmedAdmin, type IdpGroupMapping } from '../auth/idp-group-roles.js';
import type { KeycloakAdminService } from './keycloak-admin.service.js';

export interface AdminStatus {
  id: string;
  username: string;
  fullName: string;
  /**
   * keeps: stays admin (in an admin-mapped group, no admin group is
   *   mapped, or groups never touch them: the emergency admin and
   *   protected accounts).
   * loses: signed in through the provider before, and is in no
   *   admin-mapped group, so loses admin at the next sign-in through it
   *   (unless they are the last working admin).
   * unknown: no groups on record, usually because they have not signed in
   *   through the method. Treated as not confirmed.
   */
  status: 'keeps' | 'loses' | 'unknown';
  /** The groups the provider last reported for them. */
  groups: string[];
}

/**
 * Every active admin of the organization, and what a mapping would do to
 * their admin role at the next sign-in through the method. Reads only.
 */
export async function adminStatuses(
  prisma: PrismaService,
  keycloak: Pick<KeycloakAdminService, 'getUser'>,
  orgId: string,
  mapping: IdpGroupMapping,
): Promise<AdminStatus[]> {
  const adminGroups = new Set(mapping.mappings.filter((m) => m.role === 'admin').map((m) => m.group));
  const mapsAdmin = mapsConfirmedAdmin(mapping);
  const org = await prisma.organization.findFirst({ where: { id: orgId }, select: { breakGlassUserId: true } });
  const envName = process.env.GRATIS_BREAK_GLASS_USER?.trim();
  const rows = await prisma.user.findMany({
    where: { orgId, orgRole: 'admin', deletedAt: null, disabledAt: null },
    select: { id: true, subject: true, username: true, fullName: true, isProtected: true },
    take: 100,
  });
  const out: AdminStatus[] = [];
  for (const row of rows) {
    const base = { id: row.id, username: row.username, fullName: row.fullName };
    const kc = await keycloak.getUser(row.subject ?? row.id).catch(() => null);
    const groups = kc?.attributes?.idp_groups ?? [];
    const untouched = row.isProtected || row.id === org?.breakGlassUserId || (envName && row.username === envName);
    if (!mapsAdmin || untouched || groups.some((g) => adminGroups.has(g))) {
      out.push({ ...base, status: 'keeps', groups });
    } else {
      out.push({ ...base, status: groups.length > 0 ? 'loses' : 'unknown', groups });
    }
  }
  return out;
}
