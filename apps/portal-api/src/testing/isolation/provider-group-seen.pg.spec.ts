// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The groups-seen table (Admin > Sign-in pick list), checked as the real
// restricted logins against a migrated database. Sign-in records groups
// as system work (auth-sync), so the real `recordGroupsSeen` is run as the
// system login: it must be able to write a row for the person's org. An
// org then reads only its own rows, and cannot write another org's.
//
// Skipped unless TEST_DATABASE_URL is set; CI sets REQUIRE_PG_SPECS.

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import { recordGroupsSeen } from '../../auth/provider-groups-seen.js';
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
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the groups seen suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const DB = 'gg_group_seen';
const A = '6a000000-0000-4000-8000-00000000000a';
const B = '6b000000-0000-4000-8000-00000000000b';

d('provider_group_seen, as the app and system logins', () => {
  let owner: Pool;
  let logins: LockLogins;
  let system: PrismaClient;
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
  const groups = async (c: Client): Promise<string[]> =>
    (await c.query<{ provider_group_id: string }>('SELECT provider_group_id FROM provider_group_seen ORDER BY provider_group_id')).rows.map(
      (r) => r.provider_group_id,
    );

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 2 });
    for (const [org, slug] of [[A, 'gs-a'], [B, 'gs-b']] as const) {
      await owner.query('INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)', [org, slug]);
    }
    system = new PrismaClient({ adapter: new PrismaPg({ connectionString: logins.systemUrl, max: 2 }) });
  });

  afterAll(async () => {
    for (const c of open) await c.end().catch(() => undefined);
    await system?.$disconnect();
    await owner?.end();
    await dropDatabase(TEST_URL!, DB);
    await dropLockLogins(TEST_URL!, logins);
  });

  it('a sign-in (system work) records the groups for the person\'s org', async () => {
    await recordGroupsSeen(system as never, A, 'entra', ['g-1', 'g-2']);
    await recordGroupsSeen(system as never, B, 'entra', ['g-9']);
    expect((await owner.query('SELECT provider_group_id FROM provider_group_seen WHERE org_id = $1 ORDER BY 1', [A])).rows).toEqual([
      { provider_group_id: 'g-1' },
      { provider_group_id: 'g-2' },
    ]);
  });

  it('an org reads only its own groups', async () => {
    expect(await groups(await as(A, 'org'))).toEqual(['g-1', 'g-2']);
    expect(await groups(await as(B, 'org'))).toEqual(['g-9']);
    expect(await groups(await as(null, 'none'))).toEqual([]);
    expect(await groups(await as(null, 'anonymous'))).toEqual([]);
  });

  it('an org names its own group but cannot write or rename another org\'s', async () => {
    const a = await as(A, 'org');
    expect((await a.query("UPDATE provider_group_seen SET label = 'Admins' WHERE provider_group_id = 'g-1'")).rowCount).toBe(1);
    expect((await a.query("UPDATE provider_group_seen SET label = 'Hijack' WHERE provider_group_id = 'g-9'")).rowCount).toBe(0);
    await expect(
      a.query("INSERT INTO provider_group_seen (org_id, alias, provider_group_id) VALUES ($1, 'entra', 'x')", [B]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
