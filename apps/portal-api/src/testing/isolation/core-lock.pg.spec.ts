// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The row-level rules of item, group, user and organization (RB-06
// step 6), checked as the real restricted app login against a small
// fixed data set: who reads which row, what a write may do, and what
// the three owner-rights functions hand back. The big route suite
// (isolation.multi.pg.spec.ts) proves the same rules through the API;
// this one proves the edges of each rule directly.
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
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the core lock suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const DB = 'gg_core_lock';
const A = '4a000000-0000-4000-8000-00000000000a';
const B = '4b000000-0000-4000-8000-00000000000b';
const C = '4c000000-0000-4000-8000-00000000000c';
const UA = '4a000000-0000-4000-8000-000000000001';
const UB = '4b000000-0000-4000-8000-000000000001';

const ITEM = {
  aPrivate: '4a000001-0000-4000-8000-000000000001',
  aOrg: '4a000002-0000-4000-8000-000000000002',
  aPublic: '4a000003-0000-4000-8000-000000000003',
  aTrashedPublic: '4a000004-0000-4000-8000-000000000004',
  bPublic: '4b000005-0000-4000-8000-000000000005',
  bSeeded: '4b000006-0000-4000-8000-000000000006',
};
const GROUP = {
  aOrg: '4a000011-0000-4000-8000-000000000011',
  aPublic: '4a000012-0000-4000-8000-000000000012',
  bPublic: '4b000013-0000-4000-8000-000000000013',
  bTrashedPublic: '4b000014-0000-4000-8000-000000000014',
  bPrivate: '4b000015-0000-4000-8000-000000000015',
};

d('item, group, user and organization lock, as the app login', () => {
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
  const ids = async (c: Client, table: string): Promise<string[]> =>
    (await c.query<{ id: string }>(`SELECT id FROM "${table}" ORDER BY id`)).rows.map((r) => r.id);

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 2 });
    for (const [org, user, slug] of [
      [A, UA, 'cl-a'],
      [B, UB, 'cl-b'],
    ] as const) {
      await owner.query(
        `INSERT INTO organization (id, slug, name, landing_title, embed_origins)
         VALUES ($1, $2, $3, 'Landing', ARRAY['https://x.example.test'])`,
        [org, slug, `Org ${slug}`],
      );
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $4, 'admin')`,
        [user, org, `u-${slug}`, `Full ${slug}`],
      );
    }
    await owner.query('INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)', [C, 'cl-c']);
    const item = (
      itemId: string,
      org: string,
      user: string,
      access: string,
      trashed = false,
      seedKind: string | null = null,
    ) =>
      owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, deleted_at, seed_kind, updated_at)
         VALUES ($1::uuid, $2, $3, 'basemap', $1::text, '{}'::jsonb, $4::"ItemAccess", $5, $6, now())`,
        [itemId, org, user, access, trashed ? new Date() : null, seedKind],
      );
    await item(ITEM.aPrivate, A, UA, 'private');
    await item(ITEM.aOrg, A, UA, 'org');
    await item(ITEM.aPublic, A, UA, 'public');
    await item(ITEM.aTrashedPublic, A, UA, 'public', true);
    await item(ITEM.bPublic, B, UB, 'public');
    await item(ITEM.bSeeded, B, UB, 'private', false, 'osm');
    const group = (gid: string, org: string, user: string, access: string, trashed = false) =>
      owner.query(
        `INSERT INTO "group" (id, org_id, title, access, owner_id, deleted_at)
         VALUES ($1::uuid, $2, $1::text, $3::"GroupAccess", $4, $5)`,
        [gid, org, access, user, trashed ? new Date() : null],
      );
    await group(GROUP.aOrg, A, UA, 'org');
    await group(GROUP.aPublic, A, UA, 'public');
    await group(GROUP.bPublic, B, UB, 'public');
    await group(GROUP.bTrashedPublic, B, UB, 'public', true);
    await group(GROUP.bPrivate, B, UB, 'private');
  });

  afterAll(async () => {
    for (const c of open) await c.end().catch(() => undefined);
    await owner?.end();
    await dropDatabase(TEST_URL!, DB);
    await dropLockLogins(TEST_URL!, logins);
  });

  describe('item', () => {
    it("an org reads its own items in every state, and other orgs' live public ones", async () => {
      const a = await as(A, 'org');
      expect(await ids(a, 'item')).toEqual(
        [
          ITEM.aPrivate,
          ITEM.aOrg,
          ITEM.aPublic,
          ITEM.aTrashedPublic,
          ITEM.bPublic,
        ].sort(),
      );
      const b = await as(B, 'org');
      expect(await ids(b, 'item')).toEqual(
        [ITEM.aPublic, ITEM.bPublic, ITEM.bSeeded].sort(),
      );
    });

    it('a third org and an anonymous caller see only live public items', async () => {
      for (const c of [await as(C, 'org'), await as(null, 'anonymous')]) {
        expect(await ids(c, 'item')).toEqual([ITEM.aPublic, ITEM.bPublic].sort());
      }
    });

    it('a connection that was never stamped sees nothing, public or not', async () => {
      expect(await ids(await as(null, 'none'), 'item')).toEqual([]);
      const bare = new Client({ connectionString: logins.appUrl });
      await bare.connect();
      open.push(bare);
      expect(await ids(bare, 'item')).toEqual([]);
    });

    it("an org cannot change or delete another org's public item, or move its own", async () => {
      const b = await as(B, 'org');
      const upd = await b.query("UPDATE item SET title = 'x' WHERE id = $1", [ITEM.aPublic]);
      expect(upd.rowCount).toBe(0);
      const del = await b.query('DELETE FROM item WHERE id = $1', [ITEM.aPublic]);
      expect(del.rowCount).toBe(0);
      await expect(
        b.query('UPDATE item SET org_id = $1 WHERE id = $2', [A, ITEM.bPublic]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        b.query(
          `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
           VALUES (gen_random_uuid(), $1, $2, 'basemap', 't', '{}'::jsonb, now())`,
          [A, UB],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('an insert returns its own row', async () => {
      const b = await as(B, 'org');
      const r = await b.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'basemap', 'mine', '{}'::jsonb, now()) RETURNING id`,
        [B, UB],
      );
      expect(r.rows).toHaveLength(1);
      await b.query('DELETE FROM item WHERE id = $1', [r.rows[0].id]);
    });

    it('deleting a seeded starter still records it on the org row (a trigger updates organization)', async () => {
      const b = await as(B, 'org');
      await b.query('BEGIN');
      try {
        await b.query('DELETE FROM item WHERE id = $1', [ITEM.bSeeded]);
        const seen = await b.query<{ d: string[] }>(
          'SELECT dismissed_seed_kinds AS d FROM organization WHERE id = $1',
          [B],
        );
        expect(seen.rows[0]?.d).toEqual(['basemap/osm']);
      } finally {
        await b.query('ROLLBACK');
      }
    });
  });

  describe('group', () => {
    it('an org reads its own groups only, public or not', async () => {
      const a = await as(A, 'org');
      expect(await ids(a, 'group')).toEqual([GROUP.aOrg, GROUP.aPublic].sort());
      const b = await as(B, 'org');
      expect(await ids(b, 'group')).toEqual(
        [GROUP.bPublic, GROUP.bTrashedPublic, GROUP.bPrivate].sort(),
      );
    });

    it('an anonymous caller and an unstamped one see no groups', async () => {
      expect(await ids(await as(null, 'anonymous'), 'group')).toEqual([]);
      expect(await ids(await as(null, 'none'), 'group')).toEqual([]);
    });

    it("an org cannot change another org's public group", async () => {
      const a = await as(A, 'org');
      expect((await a.query("UPDATE \"group\" SET title = 'x' WHERE id = $1", [GROUP.bPublic])).rowCount).toBe(0);
      expect((await a.query('DELETE FROM "group" WHERE id = $1', [GROUP.bPublic])).rowCount).toBe(0);
    });
  });

  describe('user', () => {
    it('an org sees its own users and no other, even the owner of a public item it can read', async () => {
      expect(await ids(await as(A, 'org'), 'user')).toEqual([UA]);
      expect(await ids(await as(B, 'org'), 'user')).toEqual([UB]);
      expect(await ids(await as(C, 'org'), 'user')).toEqual([]);
      expect(await ids(await as(null, 'anonymous'), 'user')).toEqual([]);
      expect(await ids(await as(null, 'none'), 'user')).toEqual([]);
    });

    it("an org cannot change another org's user or create one there", async () => {
      const a = await as(A, 'org');
      expect((await a.query("UPDATE \"user\" SET full_name = 'x' WHERE id = $1", [UB])).rowCount).toBe(0);
      await expect(
        a.query(
          `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
           VALUES (gen_random_uuid(), $1, 'intruder', 'i@example.test', 'I', 'viewer')`,
          [B],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('organization', () => {
    it('an org reads and updates its own row only', async () => {
      const a = await as(A, 'org');
      expect(await ids(a, 'organization')).toEqual([A]);
      expect(
        (await a.query("UPDATE organization SET landing_title = 'new' WHERE id = $1", [A])).rowCount,
      ).toBe(1);
      expect(
        (await a.query("UPDATE organization SET landing_title = 'new' WHERE id = $1", [B])).rowCount,
      ).toBe(0);
      await a.query("UPDATE organization SET landing_title = 'Landing' WHERE id = $1", [A]);
    });

    it('nobody creates or deletes an org through the app login', async () => {
      const a = await as(A, 'org');
      await expect(
        a.query("INSERT INTO organization (id, slug, name) VALUES (gen_random_uuid(), 'sneak', 'sneak')"),
      ).rejects.toMatchObject({ code: '42501' });
      expect((await a.query('DELETE FROM organization WHERE id = $1', [A])).rowCount).toBe(0);
    });

    it('an anonymous caller and an unstamped one read no org row directly', async () => {
      expect(await ids(await as(null, 'anonymous'), 'organization')).toEqual([]);
      expect(await ids(await as(null, 'none'), 'organization')).toEqual([]);
    });
  });

  describe('gg_org_by_slug and gg_org_by_id', () => {
    it('hand back the named public fields of one org to any stamped connection', async () => {
      for (const c of [await as(B, 'org'), await as(null, 'anonymous')]) {
        const r = await c.query('SELECT * FROM gg_org_by_slug($1)', ['cl-a']);
        expect(r.rows).toHaveLength(1);
        expect(Object.keys(r.rows[0]).sort()).toEqual(
          [
            'embed_origins',
            'id',
            'landing_featured_item_ids',
            'landing_hero_image_url',
            'landing_show_public_items',
            'landing_subtitle',
            'landing_title',
            'name',
            'search_indexing',
            'slug',
            'state',
          ].sort(),
        );
        expect(r.rows[0].id).toBe(A);
        const byId = await c.query('SELECT * FROM gg_org_by_id($1::uuid)', [A]);
        expect(byId.rows[0]?.slug).toBe('cl-a');
      }
    });

    it('answer nothing for an unknown slug, a pattern, or an unstamped connection', async () => {
      const b = await as(B, 'org');
      expect((await b.query('SELECT * FROM gg_org_by_slug($1)', ['nope'])).rows).toHaveLength(0);
      expect((await b.query('SELECT * FROM gg_org_by_slug($1)', ['cl-%'])).rows).toHaveLength(0);
      const none = await as(null, 'none');
      expect((await none.query('SELECT * FROM gg_org_by_slug($1)', ['cl-a'])).rows).toHaveLength(0);
      expect((await none.query('SELECT * FROM gg_org_by_id($1::uuid)', [A])).rows).toHaveLength(0);
    });
  });

  describe('gg_org_primary_host', () => {
    const primary = async (c: Client, org: string): Promise<string | null> =>
      (await c.query<{ h: string | null }>('SELECT gg_org_primary_host($1::uuid) AS h', [org])).rows[0]!.h;

    it('hands back the oldest verified domain only, and nothing without a stamp', async () => {
      await owner.query(
        `INSERT INTO org_custom_domain (org_id, hostname, state, verify_token) VALUES
           ($1, 'pending.cl-a.example.test', 'pending', 't1'),
           ($1, 'maps.cl-a.example.test', 'verified', 't2')`,
        [A],
      );
      for (const c of [await as(B, 'org'), await as(null, 'anonymous')]) {
        expect(await primary(c, A)).toBe('maps.cl-a.example.test');
        expect(await primary(c, B)).toBeNull();
      }
      const none = await as(null, 'none');
      expect(await primary(none, A)).toBeNull();
    });

    it('skips a pending domain and one that is failing its DNS check', async () => {
      await owner.query(`DELETE FROM org_custom_domain WHERE org_id = $1`, [A]);
      await owner.query(
        `INSERT INTO org_custom_domain (org_id, hostname, state, verify_token, failing_since) VALUES
           ($1, 'pending.cl-a.example.test', 'pending', 't1', NULL),
           ($1, 'failing.cl-a.example.test', 'verified', 't2', now())`,
        [A],
      );
      expect(await primary(await as(B, 'org'), A)).toBeNull();
      await owner.query(`DELETE FROM org_custom_domain WHERE org_id = $1`, [A]);
    });
  });

  describe('gg_public_item_credits', () => {
    const credits = async (c: Client, items: string[]) =>
      (
        await c.query('SELECT * FROM gg_public_item_credits($1::uuid[])', [items])
      ).rows as Array<Record<string, unknown>>;

    it('names the owner and org of a live public item, and only those columns', async () => {
      for (const c of [await as(B, 'org'), await as(null, 'anonymous'), await as(C, 'org')]) {
        const rows = await credits(c, [ITEM.aPublic]);
        expect(rows).toHaveLength(1);
        expect(Object.keys(rows[0]!).sort()).toEqual(
          ['item_id', 'org_name', 'owner_avatar_url', 'owner_full_name', 'owner_id', 'owner_username'].sort(),
        );
        expect(rows[0]).toMatchObject({
          item_id: ITEM.aPublic,
          owner_username: 'u-cl-a',
          owner_full_name: 'Full cl-a',
          org_name: 'Org cl-a',
        });
      }
    });

    it('says nothing about a private, org-only or trashed item', async () => {
      const b = await as(B, 'org');
      expect(
        await credits(b, [ITEM.aPrivate, ITEM.aOrg, ITEM.aTrashedPublic, ITEM.bSeeded]),
      ).toEqual([]);
    });

    it('says nothing to an unstamped connection', async () => {
      expect(await credits(await as(null, 'none'), [ITEM.aPublic])).toEqual([]);
    });
  });
});
