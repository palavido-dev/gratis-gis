// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OrgRole } from '@prisma/client';

/**
 * Provider groups mapped to portal roles (#1032).
 *
 * The mapping for each sign-in method sits on the organization row
 * (`idp_group_mappings`, keyed by the method's alias). On every sign-in
 * through a mapped method the role comes from the groups the provider
 * reports: the highest mapped role wins, and a person in no mapped group
 * gets the method's default role. Admin is never reached by accident:
 * a mapping to admin is only saved when an admin confirmed it, and only
 * counts while that confirmation is on the record.
 */

export const MAPPABLE_ROLES = ['guest', 'viewer', 'contributor', 'admin'] as const;

const RANK: Record<string, number> = { guest: 0, viewer: 1, contributor: 2, admin: 3 };

export interface IdpGroupMapping {
  /** Claim in the provider's token that lists the person's groups. */
  claim: string;
  /** Role for a person in no mapped group. Never admin. */
  defaultRole: Exclude<OrgRole, 'admin'>;
  /** An admin confirmed that at least one group maps to admin. */
  adminConfirmed: boolean;
  mappings: Array<{ group: string; role: OrgRole }>;
}

export const MAX_MAPPINGS = 200;
const MAX_GROUP_LEN = 256;
const CLAIM_RE = /^[A-Za-z0-9_:.\-/]{1,100}$/;

function isRole(v: unknown): v is OrgRole {
  return typeof v === 'string' && Object.hasOwn(RANK, v);
}

/** Validate an admin's input. Throws an Error with a plain message. */
export function parseIdpGroupMapping(input: unknown): IdpGroupMapping {
  const o = (input ?? {}) as Record<string, unknown>;
  const claim = typeof o.claim === 'string' ? o.claim.trim() : 'groups';
  if (!CLAIM_RE.test(claim)) {
    throw new Error('Enter the name of the groups claim, for example groups.');
  }
  const defaultRole = o.defaultRole ?? 'viewer';
  if (!isRole(defaultRole) || defaultRole === 'admin') {
    throw new Error('The role for people in no mapped group cannot be admin.');
  }
  const rows = Array.isArray(o.mappings) ? o.mappings : [];
  if (rows.length > MAX_MAPPINGS) {
    throw new Error(`At most ${MAX_MAPPINGS} groups can be mapped.`);
  }
  const seen = new Set<string>();
  const mappings: IdpGroupMapping['mappings'] = [];
  for (const r of rows) {
    const row = (r ?? {}) as Record<string, unknown>;
    const group = typeof row.group === 'string' ? row.group.trim() : '';
    if (group === '' || group.length > MAX_GROUP_LEN) {
      throw new Error('Each mapping needs a group name.');
    }
    if (!isRole(row.role)) throw new Error(`Pick a role for ${group}.`);
    if (seen.has(group)) throw new Error(`The group ${group} is listed twice.`);
    seen.add(group);
    mappings.push({ group, role: row.role });
  }
  const mapsAdmin = mappings.some((m) => m.role === 'admin');
  if (mapsAdmin && o.confirmAdmin !== true) {
    throw new Error(
      'Mapping a group to admin gives everyone in that group full control of the organization. Confirm it to save.',
    );
  }
  return { claim, defaultRole, adminConfirmed: mapsAdmin, mappings };
}

/** Read the stored map and keep only well formed entries. */
export function readIdpGroupMappings(raw: unknown): Record<string, IdpGroupMapping> {
  const out: Record<string, IdpGroupMapping> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [alias, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    try {
      // The confirmation is read from the record, not required again:
      // an unconfirmed admin mapping stays stored but never counts.
      const parsed = parseIdpGroupMapping({ ...(value as object), confirmAdmin: true });
      out[alias] = {
        ...parsed,
        adminConfirmed: (value as { adminConfirmed?: unknown }).adminConfirmed === true,
      };
    } catch {
      // A hand-edited or damaged entry is ignored: that method then
      // behaves as if it had no mapping.
    }
  }
  return out;
}

/** Group names from a token claim: an array, or one string. */
export function groupsFromClaim(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((g): g is string => typeof g === 'string');
  if (typeof raw === 'string' && raw !== '') return [raw];
  return [];
}

/**
 * What the provider said about a person's groups at one sign-in.
 * - `list`: it sent their groups (the list can be empty only when `none`).
 * - `none`: it sent no groups, so the person is in none.
 * - `overage`: it left the groups out because there are too many to list
 *   (Microsoft Entra does this above 200 and sends a pointer instead). The
 *   groups are unknown, which is not the same as none.
 */
export type GroupsState =
  | { state: 'list'; groups: string[] }
  | { state: 'none'; groups: [] }
  | { state: 'overage'; groups: [] };

export function groupsStateFromClaims(groups: unknown, overage: unknown): GroupsState {
  const list = groupsFromClaim(groups);
  if (list.length > 0) return { state: 'list', groups: list };
  if (groupsFromClaim(overage).length > 0) return { state: 'overage', groups: [] };
  return { state: 'none', groups: [] };
}

/**
 * The role for one sign-in. Highest mapped role wins; no match gives the
 * default role. A mapped admin only counts when `adminConfirmed` is set.
 */
export function resolveMappedRole(mapping: IdpGroupMapping, groups: string[]): OrgRole {
  const have = new Set(groups);
  let best: OrgRole | null = null;
  for (const m of mapping.mappings) {
    if (!have.has(m.group)) continue;
    if (m.role === 'admin' && !mapping.adminConfirmed) continue;
    if (best === null || RANK[m.role]! > RANK[best]!) best = m.role;
  }
  return best ?? mapping.defaultRole;
}

/** True when a group is mapped to admin and an admin confirmed it. */
export function mapsConfirmedAdmin(mapping: IdpGroupMapping): boolean {
  return mapping.adminConfirmed && mapping.mappings.some((m) => m.role === 'admin');
}

export interface SignInRole {
  role: OrgRole;
  /**
   * The person is an admin by hand (or from the installer), the groups
   * would not make them one, and an admin group is mapped. Groups lower
   * them, unless they are the last working admin.
   */
  groupsLowerAdmin: boolean;
}

/**
 * The role for one sign-in through a mapped method.
 *
 * `tokenRole` is the role the Keycloak account itself carries. Only an
 * admin by hand or from the installer writes it; a role that came from
 * groups is kept in the portal only, so it is not mistaken for one.
 * - No admin group is mapped: an admin stays admin, and the groups set
 *   every other role.
 * - An admin group is mapped: admin is for the people in it.
 */
export function resolveSignInRole(
  mapping: IdpGroupMapping,
  groups: string[],
  tokenRole: OrgRole | undefined,
): SignInRole {
  const fromGroups = resolveMappedRole(mapping, groups);
  if (tokenRole !== 'admin' || fromGroups === 'admin') {
    return { role: fromGroups, groupsLowerAdmin: false };
  }
  if (!mapsConfirmedAdmin(mapping)) return { role: 'admin', groupsLowerAdmin: false };
  return { role: fromGroups, groupsLowerAdmin: true };
}
