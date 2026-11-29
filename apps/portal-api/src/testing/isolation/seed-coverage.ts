// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Seed coverage: every table that carries an org id must hold rows of
// org A and of org B after the two-org seed and the suite's probes.
// Otherwise a list probe on that table passes because the table is
// empty, which proves nothing. A table that cannot be filled by the
// suite is listed with the reason, and a listed table that is filled
// fails the check so the list shrinks.

import type { Pool } from 'pg';

import type { TableInfo } from '../query-tripwire.js';
import type { Fixtures } from './seed.js';

/** Tables the seed leaves empty, and why. */
export const EMPTY_TABLE_REASONS: Record<string, string> = {};

export async function seedCoverageProblems(
  pool: Pool,
  tables: TableInfo[],
  fx: Fixtures,
): Promise<string[]> {
  const problems: string[] = [];
  const orgs: Array<[string, string]> = [
    ['A', fx.A.orgId],
    ['B', fx.B.orgId],
  ];
  for (const t of tables) {
    const column = t.hasOrgId ? 'org_id' : 'id';
    const missing: string[] = [];
    for (const [label, orgId] of orgs) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM "${t.table}" WHERE ${column} = $1`,
        [orgId],
      );
      if ((rows[0]?.n ?? 0) === 0) missing.push(label);
    }
    const reason = EMPTY_TABLE_REASONS[t.table];
    if (missing.length > 0 && reason === undefined) {
      problems.push(`${t.table}: no rows for org ${missing.join(' and ')} in the seed`);
    }
    if (missing.length === 0 && reason !== undefined) {
      problems.push(`${t.table}: filled now, remove it from EMPTY_TABLE_REASONS (${reason})`);
    }
  }
  return problems;
}
