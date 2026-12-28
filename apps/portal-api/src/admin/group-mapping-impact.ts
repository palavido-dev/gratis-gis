// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OrgRole } from '@prisma/client';

import { resolveSignInRole, type IdpGroupMapping } from '../auth/idp-group-roles.js';
import { isEmergencyAccount, readAdminRules } from '../auth/last-admin.js';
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
  /**
   * The provider sent a pointer instead of the group list (the person is in
   * too many groups to list). Their groups are unknown and their role stays
   * as it is, so they are shown as keeping it, not as having no groups.
   */
  tooManyGroups?: boolean;
  /** The groups the provider last reported for them. */
  groups: string[];
  /**
   * With the provider required, for an admin who stays admin and is not the
   * emergency admin: whether the portal saw them sign in through it. 'linked'
   * means their Keycloak account is linked to it but no accepted sign-in is
   * on record, which does not prove they can get in (the link outlives a
   * disabled provider account or a removed group).
   */
  provider?: 'signed-in' | 'linked' | 'never';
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
  /**
   * The provider is required and nobody but the emergency admin would be left
   * who is known to get in. The confirmation says so plainly. Without an
   * emergency admin the save is refused instead (`noWorkingAdmin`).
   */
  onlyEmergency: boolean;
}

/** Run `fn` over `items` with at most `limit` calls in flight, keeping the order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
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
  // The rules every admin check shares: with the provider required, only
  // people the portal saw sign in through it can run the organization, and
  // the emergency admin is the way back in, not one of them.
  const rules = await readAdminRules(prisma, orgId);
  const required = rules.required;
  const isEmergency = (r: { id: string; username: string }) => isEmergencyAccount(rules, r);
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

  // A person is proven for the required provider only when the portal saw
  // them sign in through it. A Keycloak link alone is not proof.
  const proven = (row: { lastProviderAlias: string | null }): boolean => required === null || row.lastProviderAlias === required;

  const looked = await mapLimit(rows, 5, async (row) => ({
    row,
    kc: await keycloak.getUser(row.subject ?? row.id).catch(() => null),
  }));

  const admins: AdminStatus[] = [];
  let working = 0;
  let unproven = 0;
  let unknownGroups = 0;
  let hasEmergency = false;
  const providerOf = async (row: { id: string; subject: string | null; lastProviderAlias: string | null }) =>
    required === null || proven(row)
      ? ('signed-in' as const)
      : (await keycloak.isLinkedToProvider?.(row.subject ?? row.id, required)) === true
        ? ('linked' as const)
        : ('never' as const);
  for (const { row, kc } of looked) {
    const base = { id: row.id, username: row.username, fullName: row.fullName };
    const groups = kc?.attributes?.idp_groups ?? [];
    // "Too many groups" is not "no groups": sign-in keeps this person's role.
    const tooMany = groups.length === 0 && Boolean(kc?.attributes?.idp_groups_overage?.[0]);
    // Groups never touch the emergency admin or a protected account.
    const untouched = row.isProtected || isEmergency(row);
    const marker = tooMany && !untouched ? { tooManyGroups: true as const } : {};
    const keeps = untouched || tooMany || (kc !== null && roleAfter(groups, accountRole(kc.attributes)) === 'admin');
    if (keeps) {
      if (isEmergency(row)) {
        hasEmergency = true;
        admins.push({ ...base, status: 'keeps', groups });
      } else if (proven(row)) {
        working += 1;
        admins.push({ ...base, status: 'keeps', groups, ...(required !== null ? { provider: 'signed-in' as const } : {}), ...marker });
      } else {
        unproven += 1;
        admins.push({ ...base, status: 'keeps', groups, provider: await providerOf(row), ...marker });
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
        if (proven(row)) working += 1;
        else unproven += 1;
      }
    }
  } catch {
    // Say the check could not be finished, never that nobody would gain admin.
    gainsUnknown = true;
  }

  // Nobody is known to work. If some admins are only unproven for the
  // provider, or their groups are not known yet (they have not signed in),
  // that is a question to confirm, not a refusal. With the provider required,
  // the emergency admin is still a way in, so that too is a question to
  // confirm, said plainly; with no emergency admin it is a refusal.
  const none = rows.length > 0 && working === 0;
  const doubtful = unproven > 0 || unknownGroups > 0;
  const onlyEmergency = none && required !== null && hasEmergency;
  const noEmergency = none && required !== null && !hasEmergency;
  return {
    admins,
    gains,
    gainsUnknown,
    noWorkingAdmin: noEmergency || (none && required === null && !doubtful),
    unprovenOnly: none && !noEmergency && (doubtful || onlyEmergency),
    onlyEmergency,
  };
}
