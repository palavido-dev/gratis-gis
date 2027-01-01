// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The restamp pass's one SQL statement against Postgres: it writes only the stamp key, leaves the form's edit time alone,
 * and does nothing to a form that was saved since it was read. The table is a minimal copy in a throwaway schema, like the
 * other pg specs. Skipped unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client as PgClient } from 'pg';

import { setFormStampSql, type RawExec } from './form-engine-restamp-sql.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the restamp pg suite would silently skip.');
}

jest.setTimeout(60_000);

d('setFormStampSql', () => {
  const schema = `gg_restamp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let admin: PgClient;
  let client: PrismaClient;
  const edited = '2026-03-04 05:06:07';

  beforeAll(async () => {
    admin = new PgClient({ connectionString: TEST_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path = ${schema}`);
    await admin.query(`CREATE TABLE item (id uuid PRIMARY KEY, type text NOT NULL, data_json jsonb NOT NULL, updated_at timestamp(3) NOT NULL)`);
    const url = new URL(TEST_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString(), max: 2 }, { schema }) });
  });

  afterAll(async () => {
    await client?.$disconnect();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  async function insert(data: object, type = 'form'): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO item (id, type, data_json, updated_at) VALUES ($1, $2, $3, $4)`, [id, type, JSON.stringify(data), edited]);
    return id;
  }

  const read = async (id: string) =>
    (await admin.query(`SELECT data_json, to_char(updated_at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM item WHERE id = $1`, [id])).rows[0] as {
      data_json: Record<string, unknown>;
      at: string;
    };

  const raw = () => client as unknown as RawExec;

  it('writes only the stamp and leaves the edit time alone', async () => {
    const data = { title: 'T', questions: [], requiredEngineVersion: 1 };
    const id = await insert(data);
    expect(await setFormStampSql(raw(), id, 4, data)).toBe(1);
    const row = await read(id);
    expect(row.data_json).toEqual({ title: 'T', questions: [], requiredEngineVersion: 4 });
    expect(row.at).toBe(edited);
  });

  it('does nothing to a form that was saved since it was read', async () => {
    const read1 = { title: 'Old', questions: [], requiredEngineVersion: 1 };
    const id = await insert({ title: 'New, saved by the author', questions: [], requiredEngineVersion: 1 });
    expect(await setFormStampSql(raw(), id, 4, read1)).toBe(0);
    expect((await read(id)).data_json.title).toBe('New, saved by the author');
    expect((await read(id)).data_json.requiredEngineVersion).toBe(1);
  });

  it('only ever touches a form', async () => {
    const data = { requiredEngineVersion: 1 };
    const id = await insert(data, 'map');
    expect(await setFormStampSql(raw(), id, 4, data)).toBe(0);
  });
});
