// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Assistant connections against real PostgreSQL: the row-level security
// policies of the five oauth tables as a login that cannot bypass them,
// and the service with row-level security OUT of the picture (a
// superuser connection, as after the RLS rollback script), to show every
// query still names its org.

import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { s256 } from './oauth-core.js';
import { OauthService, type OauthCtx } from './oauth.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the oauth suite would silently skip.');
}

jest.setTimeout(240_000);

const DB = 'gg_oauth';
const ROLE = 'gg_oauth_app';
const ORG_A = '70000000-0000-4000-8000-00000000000a';
const ORG_B = '70000000-0000-4000-8000-00000000000b';
const USER_A = '70000000-0000-4000-8000-0000000000a1';
const USER_B = '70000000-0000-4000-8000-0000000000b1';
const TABLES = ['oauth_client', 'oauth_grant', 'oauth_pending', 'oauth_code', 'oauth_token'] as const;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(50);

const ctxOf = (org: string, host: string): OauthCtx => ({ orgId: org, hostname: host, issuer: `https://${host}` });
const CTX_A = ctxOf(ORG_A, 'a.oauth.example');
const CTX_B = ctxOf(ORG_B, 'b.oauth.example');

d('assistant connections in Postgres', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let pool: Pool;
  let client: PrismaClient;
  let svc: OauthService;
  let granted: { clientA: string; access: string; refresh: string; unusedA: string };

  const asApp = async (org: string | null): Promise<Client> => {
    const c = new Client({ connectionString: url });
    await c.connect();
    await c.query(`SET ROLE ${ROLE}`);
    await c.query("SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', $2, false)", [
      org ?? '',
      org ? 'org' : 'none',
    ]);
    return c;
  };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES.join(', ')} TO ${ROLE}`);
    for (const [org, slug, user] of [
      [ORG_A, 'oauth-a', USER_A],
      [ORG_B, 'oauth-b', USER_B],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name, mcp_enabled) VALUES ($1, $2, $2, true)`, [org, slug]);
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [user, org, slug],
      );
    }
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    svc = new OauthService(client as unknown as PrismaService);

    // A full connection in org A, plus an unused client, made through the service.
    const c = await svc.register(CTX_A, { client_name: 'Claude', redirect_uris: [REDIRECT] });
    const unused = await svc.register(CTX_A, { client_name: 'Unused', redirect_uris: [REDIRECT] });
    const p = await svc.startAuthorize(CTX_A, {
      client_id: c.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: s256(VERIFIER),
      code_challenge_method: 'S256',
    });
    const done = await svc.approve(CTX_A, { id: USER_A, orgId: ORG_A, orgRole: 'admin' }, p.handle, ['mcp:read']);
    const t = await svc.token(CTX_A, {
      grant_type: 'authorization_code',
      code: new URL(done.redirect).searchParams.get('code'),
      redirect_uri: REDIRECT,
      client_id: c.client_id,
      code_verifier: VERIFIER,
    });
    granted = { clientA: c.client_id, unusedA: unused.client_id, access: t.access_token, refresh: t.refresh_token };
    // Org B has one row of its own in each table.
    const cb = await svc.register(CTX_B, { client_name: 'B', redirect_uris: [REDIRECT] });
    const pb = await svc.startAuthorize(CTX_B, {
      client_id: cb.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: s256(VERIFIER),
      code_challenge_method: 'S256',
    });
    const db = await svc.approve(CTX_B, { id: USER_B, orgId: ORG_B, orgRole: 'admin' }, pb.handle, ['mcp:read']);
    await svc.token(CTX_B, {
      grant_type: 'authorization_code',
      code: new URL(db.redirect).searchParams.get('code'),
      redirect_uri: REDIRECT,
      client_id: cb.client_id,
      code_verifier: VERIFIER,
    });
    await svc.startAuthorize(CTX_B, {
      client_id: cb.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: s256(VERIFIER),
      code_challenge_method: 'S256',
    });
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    if (TEST_URL) {
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
      await admin.end();
    }
  });

  describe('row-level security, as a login that cannot bypass it', () => {
    it.each(TABLES)('%s shows an org its own rows, and a missing stamp nothing', async (table) => {
      const a = await asApp(ORG_A);
      const b = await asApp(ORG_B);
      const none = await asApp(null);
      try {
        const ra = (await a.query(`SELECT org_id FROM ${table}`)).rows;
        const rb = (await b.query(`SELECT org_id FROM ${table}`)).rows;
        expect(ra.length).toBeGreaterThan(0);
        expect(rb.length).toBeGreaterThan(0);
        expect(ra.every((r) => r.org_id === ORG_A)).toBe(true);
        expect(rb.every((r) => r.org_id === ORG_B)).toBe(true);
        expect((await none.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
      } finally {
        await Promise.all([a.end(), b.end(), none.end()]);
      }
    });

    it("org B cannot read, change or delete org A's token, even by its exact hash", async () => {
      const hash = (await pool.query(`SELECT token_hash FROM oauth_token WHERE org_id = $1 LIMIT 1`, [ORG_A])).rows[0].token_hash;
      const b = await asApp(ORG_B);
      try {
        expect((await b.query(`SELECT 1 FROM oauth_token WHERE token_hash = $1`, [hash])).rowCount).toBe(0);
        expect((await b.query(`UPDATE oauth_token SET expires_at = now() WHERE token_hash = $1`, [hash])).rowCount).toBe(0);
        expect((await b.query(`DELETE FROM oauth_token WHERE token_hash = $1`, [hash])).rowCount).toBe(0);
        expect((await b.query(`DELETE FROM oauth_client WHERE id = $1`, [granted.clientA])).rowCount).toBe(0);
      } finally {
        await b.end();
      }
      expect((await pool.query(`SELECT 1 FROM oauth_token WHERE token_hash = $1`, [hash])).rowCount).toBe(1);
    });

    it('refuses a row written for another org', async () => {
      const b = await asApp(ORG_B);
      try {
        await expect(
          b.query(`INSERT INTO oauth_client (org_id, name, redirect_uris) VALUES ($1, 'x', ARRAY['https://x.example/cb'])`, [ORG_A]),
        ).rejects.toThrow(/row-level security/);
        await expect(
          b.query(`UPDATE oauth_client SET org_id = $1 WHERE org_id = $2`, [ORG_A, ORG_B]),
        ).rejects.toThrow(/row-level security/);
      } finally {
        await b.end();
      }
    });

    it('allows only access and refresh as a token kind, and deleting a client removes its grants and tokens', async () => {
      await expect(
        pool.query(
          `INSERT INTO oauth_token (org_id, grant_id, kind, token_hash, resource, expires_at)
           SELECT org_id, id, 'bogus', 'h-bogus', 'r', now() FROM oauth_grant LIMIT 1`,
        ),
      ).rejects.toThrow(/oauth_token_kind_check/);
      const cb = (await pool.query(`SELECT id FROM oauth_client WHERE org_id = $1 AND name = 'B'`, [ORG_B])).rows[0].id;
      await pool.query(`DELETE FROM oauth_client WHERE id = $1`, [cb]);
      expect((await pool.query(`SELECT 1 FROM oauth_grant WHERE client_id = $1`, [cb])).rowCount).toBe(0);
      expect((await pool.query(`SELECT 1 FROM oauth_token WHERE org_id = $1`, [ORG_B])).rowCount).toBe(0);
    });
  });

  describe('the service with row-level security out of the picture (superuser connection)', () => {
    it('resolves a token at its own org and address, and nowhere else', async () => {
      expect(await svc.resolveAccess(CTX_A, granted.access)).toMatchObject({ userId: USER_A, orgId: ORG_A });
      expect(await svc.resolveAccess(CTX_B, granted.access)).toBeNull();
      expect(await svc.resolveAccess(ctxOf(ORG_A, 'maps.a.example'), granted.access)).toBeNull();
    });

    it("org B cannot use org A's client or refresh token, or revoke org A's grant", async () => {
      await expect(
        svc.token(CTX_B, { grant_type: 'refresh_token', refresh_token: granted.refresh, client_id: granted.clientA }),
      ).rejects.toMatchObject({ code: 'invalid_client' });
      await svc.revokeToken(CTX_B, granted.access);
      await svc.revokeToken(CTX_B, granted.refresh);
      expect(await svc.resolveAccess(CTX_A, granted.access)).not.toBeNull();
    });

    it("org B's registrations and sweeps never remove org A's clients", async () => {
      for (let i = 0; i < 205; i++) await svc.register(CTX_B, { redirect_uris: [REDIRECT] });
      await svc.sweep(CTX_B);
      const left = (await pool.query(`SELECT id FROM oauth_client WHERE org_id = $1`, [ORG_A])).rows.map((r) => r.id);
      expect(left).toEqual(expect.arrayContaining([granted.clientA, granted.unusedA]));
      const b = (await pool.query(`SELECT count(*)::int AS n FROM oauth_client WHERE org_id = $1`, [ORG_B])).rows[0].n;
      expect(b).toBeLessThanOrEqual(200);
    });

    it("a person of another org cannot approve org A's parked request", async () => {
      const p = await svc.startAuthorize(CTX_A, {
        client_id: granted.clientA,
        redirect_uri: REDIRECT,
        response_type: 'code',
        code_challenge: s256(VERIFIER),
        code_challenge_method: 'S256',
      });
      await expect(svc.approve(CTX_B, { id: USER_B, orgId: ORG_B, orgRole: 'admin' }, p.handle, ['mcp:read'])).rejects.toThrow();
      expect(await svc.describePending(CTX_B, p.handle)).toBeNull();
      expect(await svc.describePending(CTX_A, p.handle)).not.toBeNull();
    });
  });
});
