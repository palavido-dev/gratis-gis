// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The lock on area_of_interest (What's Here areas), checked as the real
// restricted logins against a migrated database. The unit specs cover the
// service's choices (which org, which ceiling); this proves the database
// enforces the rule underneath them: an org reads and writes only its own
// areas, a signed-out connection reads none, a row cannot be written into
// another org, rows with no org belong to nobody, and the system login
// can find an area's org from its id and sweep expired rows.
//
// Skipped unless TEST_DATABASE_URL is set; CI sets REQUIRE_PG_SPECS.

import { Client, Pool } from 'pg';

import {
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type LockLogins,
} from './harness.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the area of interest lock suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const DB = 'gg_aoi_lock';
const A = '5a000000-0000-4000-8000-00000000000a';
const B = '5b000000-0000-4000-8000-00000000000b';
const C = '5c000000-0000-4000-8000-00000000000c';
const AREA = {
  a1: 'a1'.repeat(16),
  a2: 'a2'.repeat(16),
  b1: 'b1'.repeat(16),
  none: 'cc'.repeat(16),
};

d('area_of_interest lock, as the app and system logins', () => {
  let owner: Pool;
  let logins: LockLogins;
  const open: Client[] = [];

  async function as(org: string | null, ctx: 'org' | 'anonymous' | 'none'): Promise<Client> {
    const c = new Client({ connectionString: logins.appUrl });
    await c.connect();
    await c.query(
      "SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', $2, false), set_config('gratis.user_id', '', false)",
      [org ?? '', ctx],
    );
    open.push(c);
    return c;
  }
  const ids = async (c: Client): Promise<string[]> =>
    (await c.query<{ id: string }>('SELECT id FROM area_of_interest ORDER BY id')).rows.map((r) => r.id);
  const insert = (c: Client, id: string, org: string | null) =>
    c.query(
      `INSERT INTO area_of_interest (id, org_id, geom, square_meters, bytes)
       SELECT $1, $2::uuid, geom, 0, pg_column_size(geom)
       FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON('{"type":"Point","coordinates":[1,2]}'), 4326) AS geom) g`,
      [id, org],
    );

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 2 });
    for (const [org, slug] of [[A, 'aoi-a'], [B, 'aoi-b'], [C, 'aoi-c']] as const) {
      await owner.query('INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)', [org, slug]);
    }
    const seed = async (id: string, org: string | null) => {
      await insert(owner as unknown as Client, id, org);
    };
    await seed(AREA.a1, A);
    await seed(AREA.a2, A);
    await seed(AREA.b1, B);
    await seed(AREA.none, null);
  });

  afterAll(async () => {
    for (const c of open) await c.end().catch(() => undefined);
    await owner?.end();
    await dropDatabase(TEST_URL!, DB);
    await dropLockLogins(TEST_URL!, logins);
  });

  it('an org reads only its own areas, and an org with none reads none', async () => {
    expect(await ids(await as(A, 'org'))).toEqual([AREA.a1, AREA.a2].sort());
    expect(await ids(await as(B, 'org'))).toEqual([AREA.b1]);
    expect(await ids(await as(C, 'org'))).toEqual([]);
  });

  it('a signed-out or unstamped connection reads no area, and a row with no org belongs to nobody', async () => {
    expect(await ids(await as(null, 'anonymous'))).toEqual([]);
    expect(await ids(await as(null, 'none'))).toEqual([]);
    for (const org of [A, B, C]) {
      const rows = await (await as(org, 'org')).query(
        'SELECT 1 FROM area_of_interest WHERE id = $1',
        [AREA.none],
      );
      expect(rows.rowCount).toBe(0);
    }
  });

  it('an org writes areas only for itself', async () => {
    const a = await as(A, 'org');
    await insert(a, 'd1'.repeat(16), A);
    await expect(insert(a, 'd2'.repeat(16), B)).rejects.toMatchObject({ code: '42501' });
    await expect(insert(a, 'd3'.repeat(16), null)).rejects.toMatchObject({ code: '42501' });
    // The refused rows were not stored.
    expect(
      (await owner.query("SELECT id FROM area_of_interest WHERE id IN ($1, $2)", ['d2'.repeat(16), 'd3'.repeat(16)])).rowCount,
    ).toBe(0);
  });

  it('a signed-out caller can write an area only after being stamped as the org it counts against', async () => {
    const anon = await as(null, 'anonymous');
    await expect(insert(anon, 'e1'.repeat(16), A)).rejects.toMatchObject({ code: '42501' });
    const asA = await as(A, 'org');
    await insert(asA, 'e2'.repeat(16), A);
    expect(await ids(asA)).toContain('e2'.repeat(16));
  });

  it('an org cannot move, touch or delete another org\'s area', async () => {
    const b = await as(B, 'org');
    expect((await b.query('UPDATE area_of_interest SET last_used_at = now() WHERE id = $1', [AREA.a1])).rowCount).toBe(0);
    expect((await b.query('DELETE FROM area_of_interest WHERE id = $1', [AREA.a1])).rowCount).toBe(0);
    await expect(
      b.query('UPDATE area_of_interest SET org_id = $2 WHERE id = $1', [AREA.b1, A]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('counts an org\'s rows and bytes from its own rows alone', async () => {
    const a = await as(A, 'org');
    const { rows } = await a.query<{ n: number; bytes: number }>(
      'SELECT count(*)::int AS n, coalesce(sum(bytes), 0)::int AS bytes FROM area_of_interest WHERE org_id = $1',
      [A],
    );
    expect(rows[0]!.n).toBeGreaterThanOrEqual(2);
    expect(rows[0]!.bytes).toBeGreaterThan(0);
    const b = await as(B, 'org');
    const other = await b.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM area_of_interest WHERE org_id = $1',
      [A],
    );
    expect(other.rows[0]!.n).toBe(0);
  });

  it('the system login finds the org of an area from its id, and sweeps expired rows of every org', async () => {
    const system = new Client({ connectionString: logins.systemUrl });
    await system.connect();
    open.push(system);
    const owned = await system.query<{ org: string | null }>(
      'SELECT org_id::text AS org FROM area_of_interest WHERE id = $1',
      [AREA.b1],
    );
    expect(owned.rows[0]!.org).toBe(B);
    await owner.query(
      "UPDATE area_of_interest SET last_used_at = now() - interval '8 days' WHERE id IN ($1, $2)",
      [AREA.a2, AREA.none],
    );
    const gone = await system.query(
      "DELETE FROM area_of_interest WHERE last_used_at < now() - interval '7 days'",
    );
    expect(gone.rowCount).toBe(2);
    expect(await ids(await as(A, 'org'))).not.toContain(AREA.a2);
  });
});
