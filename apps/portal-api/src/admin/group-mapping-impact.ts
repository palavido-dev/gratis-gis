// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OrgRole } from '@prisma/client';

import { resolveSignInRole, type IdpGroupMapping } from '../auth/idp-group-roles.js';
import { envProviderAlias } from '../auth/provider-only.service.js';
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
  /** The search for people who would gain admin failed or hit its limit, so the list may be short. */
  gainsUnknown: boolean;
  /** Nobody who can run the organization would be admin afterwards, and nobody could be. */
  noWorkingAdmin: boolean;
  /**
   * Admins who stay admin, but are not known to have signed in through the
   * required provider, so they may not be able to sign in at all. If they are
   * the only ones left, the save asks for a confirmation instead of refusing.
   */
  unprovenOnly: boolean;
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
  keycloak: Pick<KeycloakAdminService, 'getUser' | 'findUsersByAttribute'> &
    Partial<Pick<KeycloakAdminService, 'isLinkedToProvider'>>,
  orgId: string,
  mapping: IdpGroupMapping | null,
): Promise<MappingImpact> {
  const org = await prisma.organization.findFirst({
    where: { id: orgId },
    select: { breakGlassUserId: true, signInProviderOnly: true },
  });
  // With the provider required, only people known to have signed in through
  // it can run the organization.
  const required = envProviderAlias() ?? org?.signInProviderOnly ?? null;
  const envName = process.env.GRATIS_BREAK_GLASS_USER?.trim();
  const isEmergency = (r: { id: string; username: string }) =>
    r.id === org?.breakGlassUserId || (envName !== undefined && envName !== '' && r.username === envName);
  const roleAfter = (groups: string[], account: OrgRole): OrgRole =>
    mapping === null ? account : resolveSignInRole(mapping, groups, account).role;

  // Every active admin, in pages.
  const rows: Array<{ id: string; subject: string | null; username: string; fullName: string; isProtected: boolean; lastProviderAlias: string | null }> = [];
  for (let cursor: string | undefined; ; ) {
    const page = await prisma.user.findMany({
      where: { orgId, orgRole: 'admin', deletedAt: null, disabledAt: null },
      select: { id: true, subject: true, username: true, fullName: true, isProtected: true, lastProviderAlias: true },
      orderBy: { id: 'asc' },
      take: 200,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    rows.push(...page);
    if (page.length < 200) break;
    cursor = page[page.length - 1]!.id;
  }

  // A person is proven for the required provider when the portal saw them
  // sign in through it, or when their Keycloak account is already linked to it.
  const proven = async (row: { id: string; subject?: string | null; lastProviderAlias: string | null }): Promise<boolean> => {
    if (required === null || row.lastProviderAlias === required) return true;
    return (await keycloak.isLinkedToProvider?.(row.subject ?? row.id, required)) === true;
  };

  const admins: AdminStatus[] = [];
  let working = 0;
  let unproven = 0;
  let unknownGroups = 0;
  for (const row of rows) {
    const base = { id: row.id, username: row.username, fullName: row.fullName };
    const kc = await keycloak.getUser(row.subject ?? row.id).catch(() => null);
    const groups = kc?.attributes?.idp_groups ?? [];
    // Groups never touch the emergency admin or a protected account.
    const untouched = row.isProtected || isEmergency(row);
    const keeps = untouched || (kc !== null && roleAfter(groups, accountRole(kc.attributes)) === 'admin');
    if (keeps) {
      admins.push({ ...base, status: 'keeps', groups });
      if (!isEmergency(row)) {
        if (await proven(row)) working += 1;
        else unproven += 1;
      }
    } else {
      const status = kc !== null && groups.length > 0 ? 'loses' : 'unknown';
      admins.push({ ...base, status, groups });
      if (status === 'unknown' && !isEmergency(row)) unknownGroups += 1;
    }
  }

  // Hand-given admins the portal had lowered, who would come back.
  const gains: AdminGain[] = [];
  let gainsUnknown = false;
  try {
    const { users: flagged, capped } = await keycloak.findUsersByAttribute('org_role', 'admin');
    gainsUnknown = capped;
    const names = flagged.map((u) => u.username).filter((n): n is string => typeof n === 'string');
    const lowered = names.length
      ? await prisma.user.findMany({
          where: { orgId, username: { in: names }, orgRole: { not: 'admin' }, deletedAt: null, disabledAt: null },
          select: { id: true, subject: true, username: true, fullName: true, lastProviderAlias: true },
        })
      : [];
    const byName = new Map(flagged.map((u) => [u.username, u]));
    for (const row of lowered) {
      if (isEmergency(row)) continue;
      const kc = byName.get(row.username);
      if (roleAfter(kc?.attributes?.idp_groups ?? [], accountRole(kc?.attributes)) === 'admin') {
        gains.push({ username: row.username, fullName: row.fullName });
        if (await proven(row)) working += 1;
        else unproven += 1;
      }
    }
  } catch {
    // Say the check could not be finished, never that nobody would gain admin.
    gainsUnknown = true;
  }

  // Nobody is known to work. If some admins are only unproven for the
  // provider, or their groups are not known yet (they have not signed in),
  // that is a question to confirm, not a refusal.
  const none = rows.length > 0 && working === 0;
  const doubtful = unproven > 0 || unknownGroups > 0;
  return { admins, gains, gainsUnknown, noWorkingAdmin: none && !doubtful, unprovenOnly: none && doubtful };
}
