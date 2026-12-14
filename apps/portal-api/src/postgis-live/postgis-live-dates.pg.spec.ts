// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Day comparisons in a live PostGIS layer filter (#950), run against a
// real table with a date, a timestamptz and a text column. Skipped
// unless TEST_DATABASE_URL is set.

import { Pool } from 'pg';
import type { MapLayerFilterClause } from '@gratis-gis/shared-types';

import { compileFilter } from './postgis-live.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the live date filter suite would silently skip.',
  );
}

d('live PostGIS day comparisons', () => {
  let pool: Pool;
  const allowed = new Set(['d', 'ts', 'txt']);
  const TABLE = 'live_dates_itest';

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 1 });
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await pool.query(`CREATE TABLE ${TABLE} (id int, d date, ts timestamptz, txt text)`);
    await pool.query(`
      INSERT INTO ${TABLE} VALUES
        (1, '1999-12-31', '1999-12-31T23:30:00Z', '1999-12-31'),
        (2, '2000-01-01', '2000-01-01T00:00:00Z', '2000-01-01T09:30:00Z'),
        (3, '2024-06-15', '2024-06-15T12:00:00Z', 'not a date'),
        (4, NULL, NULL, NULL)`);
  });

  afterAll(async () => {
    await pool?.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await pool?.end();
  });

  async function ids(clause: MapLayerFilterClause): Promise<number[]> {
    const out = compileFilter({ combinator: 'all', clauses: [clause] }, allowed, 0)!;
    const { rows } = await pool.query<{ id: number }>(
      `SELECT id FROM ${TABLE} WHERE ${out.sql} ORDER BY id`,
      out.params,
    );
    return rows.map((r) => r.id);
  }

  // The timestamptz column reads in the session time zone, which a test
  // server leaves at UTC; the values above are far from midnight there
  // except row 1, which is on the 31st in UTC and nearby zones.
  it.each(['d', 'ts', 'txt'])('a >= day clause works on column %s', async (field) => {
    const got = await ids({ field, op: '>=', value: '2000-01-01' });
    // Row 3 of the text column holds 'not a date' and matches nowhere.
    expect(got).toEqual(field === 'txt' ? [2] : [2, 3]);
  });

  it.each(['d', 'ts'])('a < day clause works on column %s', async (field) => {
    expect(await ids({ field, op: '<', value: '2000-01-01' })).toEqual([1]);
  });
});
