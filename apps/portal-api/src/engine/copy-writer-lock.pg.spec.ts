// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The COPY writer opens its own connection, outside Prisma's pool. In
// multi mode that connection reads the layer's item row (the append
// lock), and the item table is locked per org, so the connection has to
// carry the org's stamp. This runs it as the real restricted app login.
//
// Skipped unless TEST_DATABASE_URL is set; CI sets REQUIRE_PG_SPECS.

import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import {
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type LockLogins,
} from '../testing/isolation/harness.js';
import { CopyWriter } from './copy-writer.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the COPY lock suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const DB = 'gg_copy_writer_lock';
const ORG_A = '3a000000-0000-4000-8000-00000000000a';
const ORG_B = '3b000000-0000-4000-8000-00000000000b';
const USER_A = '3a000000-0000-4000-8000-000000000001';
const USER_B = '3b000000-0000-4000-8000-000000000001';
const ITEM_A = '3a000000-0000-4000-8000-0000000000a1';
const ITEM_B = '3b000000-0000-4000-8000-0000000000b1';

d('CopyWriter under the row-level lock', () => {
  let owner: Pool;
  let logins: LockLogins;
  let previous: string | undefined;

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 2 });
    for (const [org, user, item] of [
      [ORG_A, USER_A, ITEM_A],
      [ORG_B, USER_B, ITEM_B],
    ] as const) {
      await owner.query('INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)', [
        org,
        `cw-${org.slice(0, 2)}`,
      ]);
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [user, org, `cw-user-${org.slice(0, 2)}`],
      );
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'map', 'layer', '{}'::jsonb, 'private', now())`,
        [item, org, user],
      );
    }
    previous = process.env.GRATIS_TENANCY;
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = previous;
    resetTenancyModeForTests();
    await owner?.end();
    await dropDatabase(TEST_URL!, DB);
    await dropLockLogins(TEST_URL!, logins);
  });

  it('refuses to be built in multi mode without an org', () => {
    expect(() => new CopyWriter(logins.appUrl)).toThrow(/needs the org id/);
  });

  it('locks the layer item of its own org on the stamped connection', async () => {
    const w = new CopyWriter(logins.appUrl, { orgId: ORG_A });
    try {
      await w.begin();
      await expect(w.dropDuplicateAppendCreates('data_layer:x:layer', ITEM_A)).resolves.toBe(0);
    } finally {
      await w.abort();
    }
  });

  it("does not take another org's item lock: it stops instead of running without one", async () => {
    const w = new CopyWriter(logins.appUrl, { orgId: ORG_A });
    try {
      await w.begin();
      await expect(w.dropDuplicateAppendCreates('data_layer:x:layer', ITEM_B)).rejects.toThrow(
        /could not lock the layer item/,
      );
    } finally {
      await w.abort();
    }
  });
});
