// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ORG_NEEDS,
  ORG_STATES,
  allowedOrgMoves,
  canMoveOrgState,
  normalizeOrgState,
  orgStateAllows,
  type OrgNeed,
  type OrgStateName,
} from './org-state.js';

type Row = Record<OrgNeed, boolean>;

// The runbook's table, written out once more so a change to the rules
// has to change this file too.
const EXPECTED: Record<OrgStateName, Row> = {
  provisioning: {
    signin: false, read: false, write: false, public: false, export: false, job: false, 'delete-job': false,
  },
  trial: {
    signin: true, read: true, write: true, public: true, export: true, job: true, 'delete-job': false,
  },
  active: {
    signin: true, read: true, write: true, public: true, export: true, job: true, 'delete-job': false,
  },
  read_only: {
    signin: true, read: true, write: false, public: true, export: true, job: false, 'delete-job': false,
  },
  // Admins only for sign-in and export; this table is for an admin.
  suspended: {
    signin: true, read: false, write: false, public: false, export: true, job: false, 'delete-job': false,
  },
  deleting: {
    signin: false, read: false, write: false, public: false, export: false, job: false, 'delete-job': true,
  },
};

describe('org state table', () => {
  for (const state of ORG_STATES) {
    for (const need of ORG_NEEDS) {
      it(`${state} / ${need} (admin) is ${EXPECTED[state][need] ? 'allowed' : 'refused'}`, () => {
        expect(orgStateAllows(state, need, { isAdmin: true })).toBe(EXPECTED[state][need]);
      });
    }
  }

  it('lets only admins sign in to, or export from, a suspended org', () => {
    for (const need of ['signin', 'export'] as const) {
      expect(orgStateAllows('suspended', need, { isAdmin: false })).toBe(false);
      expect(orgStateAllows('suspended', need)).toBe(false);
    }
  });

  it('does not let a role change any other state', () => {
    for (const state of ORG_STATES.filter((s) => s !== 'suspended')) {
      for (const need of ORG_NEEDS) {
        expect(orgStateAllows(state, need, { isAdmin: false })).toBe(
          orgStateAllows(state, need, { isAdmin: true }),
        );
      }
    }
  });

  it('treats an unknown or missing state as active', () => {
    expect(normalizeOrgState(undefined)).toBe('active');
    expect(normalizeOrgState('nonsense')).toBe('active');
    expect(normalizeOrgState('read_only')).toBe('read_only');
  });
});

describe('org state moves', () => {
  const ALLOWED: Array<[OrgStateName, OrgStateName]> = [
    ['provisioning', 'trial'],
    ['provisioning', 'active'],
    ['trial', 'active'],
    ['trial', 'read_only'],
    ['active', 'read_only'],
    ['read_only', 'active'],
    ['read_only', 'suspended'],
    ['suspended', 'active'],
    ['suspended', 'deleting'],
    // any state to suspended (operator)
    ['provisioning', 'suspended'],
    ['trial', 'suspended'],
    ['active', 'suspended'],
  ];

  it('allows exactly the runbook moves', () => {
    const got: Array<[OrgStateName, OrgStateName]> = [];
    for (const from of ORG_STATES) {
      for (const to of ORG_STATES) if (canMoveOrgState(from, to)) got.push([from, to]);
    }
    expect(got.sort()).toEqual([...ALLOWED].sort());
  });

  it('makes deleting final', () => {
    expect(allowedOrgMoves('deleting')).toEqual([]);
  });

  it('never moves an org to its own state', () => {
    for (const s of ORG_STATES) expect(canMoveOrgState(s, s)).toBe(false);
  });
});
