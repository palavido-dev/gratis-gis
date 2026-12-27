// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OrgRole } from '@prisma/client';

import { resolveSignInRole, type IdpGroupMapping } from '../auth/idp-group-roles.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { KeycloakAdminService } from './keycloak-admin.service.js';

export interface AdminStatus {
  id: string;
  username: string;
  fullName: string;
  /**
   * keeps: stays admin at the next provider sign-in.
   * loses: has groups on record and would not be admin.
   * unknown: would not be admin, but nothing is on record for them (usually
   *   they have not signed in through the method), so this is a best guess.
   */
  status: 'keeps' | 'loses' | 'unknown';
  /** The groups the provider last reported for them. */
  groups: string[];
}

export interface AdminGain {
  username: string;
  fullName: string;
}

export interface MappingImpact {
  admins: AdminStatus[];
  /**
   * People who are not admin in the portal now but would be: an admin given
   * by hand whose role groups had lowered, when the mapping goes away or no
   * longer maps an admin group.
   */
  gains: AdminGain[];
  /** Nobody who can run the organization would be admin afterwards. */
  noWorkingAdmin: boolean;
}

const ROLES: ReadonlySet<string> = new Set(['guest', 'viewer', 'contributor', 'admin']);

function accountRole(attrs: Record<string, string[]> | undefined): OrgRole {
  const raw = attrs?.org_role?.[0];
  if (raw === 'publisher') return 'contributor';
  return raw !== undefined && ROLES.has(raw) ? (raw as OrgRole) : 'viewer';
}

/**
 * What a mapping would do to admin roles at the next sign-in through its
 * method, worked out the way sign-in works it out. `mapping` is null for
 * turning the mapping off. Reads only.
 */
export async function mappingImpact(
  prisma: PrismaService,
  keycloak: Pick<KeycloakAdminService, 'getUser' | 'findUsersByAttribute'>,
  orgId: string,
  mapping: IdpGroupMapping | null,
): Promise<MappingImpact> {
  const org = await prisma.organization.findFirst({ where: { id: orgId }, select: { breakGlassUserId: true } });
  const envName = process.env.GRATIS_BREAK_GLASS_USER?.trim();
  const isEmergency = (r: { id: string; username: string }) =>
    r.id === org?.breakGlassUserId || (envName !== undefined && envName !== '' && r.username === envName);
  const roleAfter = (groups: string[], account: OrgRole): OrgRole =>
    mapping === null ? account : resolveSignInRole(mapping, groups, account).role;

  // Every active admin, in pages.
  const rows: Array<{ id: string; subject: string | null; username: string; fullName: string; isProtected: boolean }> = [];
  for (let cursor: string | undefined; ; ) {
    const page = await prisma.user.findMany({
      where: { orgId, orgRole: 'admin', deletedAt: null, disabledAt: null },
      select: { id: true, subject: true, username: true, fullName: true, isProtected: true },
      orderBy: { id: 'asc' },
      take: 200,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    rows.push(...page);
    if (page.length < 200) break;
    cursor = page[page.length - 1]!.id;
  }

  const admins: AdminStatus[] = [];
  let working = 0;
  for (const row of rows) {
    const base = { id: row.id, username: row.username, fullName: row.fullName };
    const kc = await keycloak.getUser(row.subject ?? row.id).catch(() => null);
    const groups = kc?.attributes?.idp_groups ?? [];
    // Groups never touch the emergency admin or a protected account.
    const untouched = row.isProtected || isEmergency(row);
    const keeps = untouched || (kc !== null && roleAfter(groups, accountRole(kc.attributes)) === 'admin');
    if (keeps) {
      admins.push({ ...base, status: 'keeps', groups });
      if (!isEmergency(row)) working += 1;
    } else {
      admins.push({ ...base, status: kc !== null && groups.length > 0 ? 'loses' : 'unknown', groups });
    }
  }

  // Hand-given admins the portal had lowered, who would come back.
  const gains: AdminGain[] = [];
  try {
    const flagged = await keycloak.findUsersByAttribute('org_role', 'admin');
    const names = flagged.map((u) => u.username).filter((n): n is string => typeof n === 'string');
    const lowered = names.length
      ? await prisma.user.findMany({
          where: { orgId, username: { in: names }, orgRole: { not: 'admin' }, deletedAt: null, disabledAt: null },
          select: { id: true, username: true, fullName: true },
        })
      : [];
    const byName = new Map(flagged.map((u) => [u.username, u]));
    for (const row of lowered) {
      if (isEmergency(row)) continue;
      const kc = byName.get(row.username);
      if (roleAfter(kc?.attributes?.idp_groups ?? [], accountRole(kc?.attributes)) === 'admin') {
        gains.push({ username: row.username, fullName: row.fullName });
        working += 1;
      }
    }
  } catch {
    // The search is a preview aid. A failure must not hide the losses.
  }

  return { admins, gains, noWorkingAdmin: rows.length > 0 && working === 0 };
}
