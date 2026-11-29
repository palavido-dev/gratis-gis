// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Organization lifecycle states (RB-12) and what each one allows.
 *
 * This file is the single table. Everything that enforces a state
 * (sign-in, the request guard, public pages, job claims) reads it
 * through `stateAllows`, so there is one place to change a rule.
 *
 * Only a multi-org install enforces any of this. A self-hosted install
 * keeps every organization `active`, and the guard and the job filters
 * do nothing there.
 */
export const ORG_STATES = [
  'provisioning',
  'trial',
  'active',
  'read_only',
  'suspended',
  'deleting',
] as const;

export type OrgStateName = (typeof ORG_STATES)[number];

/**
 * What a caller wants to do.
 * - `signin`: start a session. Suspended allows admins only.
 * - `read`: read the org's own data.
 * - `write`: change data or upload.
 * - `public`: anonymous or other-org readers of the org's public items
 *   and pages.
 * - `export`: run or download a data export (never blocked by a
 *   billing state, so an org can always take its data out).
 * - `job`: a background job of the org (import, script run, offline
 *   package, search index). Export jobs use `export`.
 * - `delete-job`: the deletion job of an org that is being removed.
 */
export type OrgNeed =
  | 'signin'
  | 'read'
  | 'write'
  | 'public'
  | 'export'
  | 'job'
  | 'delete-job';

export const ORG_NEEDS: readonly OrgNeed[] = [
  'signin',
  'read',
  'write',
  'public',
  'export',
  'job',
  'delete-job',
];

const ALL: ReadonlySet<OrgNeed> = new Set<OrgNeed>([
  'signin',
  'read',
  'write',
  'public',
  'export',
  'job',
]);

/**
 * State to the needs it allows. `suspended` lists `signin` and
 * `export` because both are for org admins only; `orgStateAllows`
 * applies the role check.
 */
const ALLOWED: Record<OrgStateName, ReadonlySet<OrgNeed>> = {
  provisioning: new Set<OrgNeed>(),
  trial: ALL,
  active: ALL,
  read_only: new Set<OrgNeed>(['signin', 'read', 'public', 'export']),
  suspended: new Set<OrgNeed>(['signin', 'export']),
  deleting: new Set<OrgNeed>(['delete-job']),
};

/** Needs that a suspended org grants to its admins only. */
const ADMIN_ONLY_WHEN_SUSPENDED: ReadonlySet<OrgNeed> = new Set<OrgNeed>(['signin', 'export']);

/** A value read from the database, or undefined for a mocked row. */
export function normalizeOrgState(state: unknown): OrgStateName {
  return typeof state === 'string' && (ORG_STATES as readonly string[]).includes(state)
    ? (state as OrgStateName)
    : 'active';
}

/**
 * Whether `state` allows `need`. `isAdmin` matters only for a
 * suspended org: its admins may sign in and export, nobody else.
 */
export function orgStateAllows(
  state: OrgStateName,
  need: OrgNeed,
  options: { isAdmin?: boolean } = {},
): boolean {
  if (!ALLOWED[state].has(need)) return false;
  if (state === 'suspended' && ADMIN_ONLY_WHEN_SUSPENDED.has(need)) {
    return options.isAdmin === true;
  }
  return true;
}

/**
 * The moves an operator may make. Time limits (30 days read-only,
 * 30 days suspended) are applied by the control plane, not here.
 * `deleting` is final. Any state may move to `suspended`.
 */
const MOVES: Record<OrgStateName, readonly OrgStateName[]> = {
  provisioning: ['trial', 'active', 'suspended'],
  trial: ['active', 'read_only', 'suspended'],
  active: ['read_only', 'suspended'],
  read_only: ['active', 'suspended'],
  suspended: ['active', 'deleting'],
  deleting: [],
};

export function allowedOrgMoves(from: OrgStateName): readonly OrgStateName[] {
  return MOVES[from];
}

export function canMoveOrgState(from: OrgStateName, to: OrgStateName): boolean {
  return MOVES[from].includes(to);
}

/** The state the clients see: the stable code a 403 carries. */
export const ORG_READ_ONLY_CODE = 'org_read_only';
export const ORG_SUSPENDED_CODE = 'org_suspended';
export const ORG_UNAVAILABLE_CODE = 'org_unavailable';
