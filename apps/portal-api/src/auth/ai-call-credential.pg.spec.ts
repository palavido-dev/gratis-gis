// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The in-portal assistant's per-call credential against real PostgreSQL,
// with two orgs: it resolves only at the address it was minted for, only
// for a live member of the org it names, and the assistant's own switches
// table is row-level secured by org.

import { join } from 'node:path';

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import { AiQuotaService } from '../llm/ai-quota.service.js';
import { AiSettingsService } from '../llm/ai-settings.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { runWithHost } from '../common/tenant-host.js';
import { AiCallCredentialService } from './ai-call-credential.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the ai-call suite would silently skip.');
}

jest.setTimeout(240_000);

const DB = 'gg_ai_call';
const ROLE = 'gg_ai_call_app';
const ORG_A = '71000000-0000-4000-8000-00000000000a';
const ORG_B = '71000000-0000-4000-8000-00000000000b';
const USER_A = '71000000-0000-4000-8000-0000000000a1';
const USER_A_OFF = '71000000-0000-4000-8000-0000000000a2';
const USER_A_GUEST = '71000000-0000-4000-8000-0000000000a3';
const USER_B = '71000000-0000-4000-8000-0000000000b1';
const HOST_A = 'a.ai.example';
const HOST_B = 'b.ai.example';

d('assistant call credential in Postgres', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let pool: Pool;
  let client: PrismaClient;
  let svc: AiCallCredentialService;
  let settings: AiSettingsService;
  const read = { routeAllowed: true, method: 'GET' };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON org_ai_settings TO ${ROLE}`);
    for (const [org, slug] of [
      [ORG_A, 'ai-a'],
      [ORG_B, 'ai-b'],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [org, slug]);
    }
    const users: Array<[string, string, string, string, string | null]> = [
      [USER_A, ORG_A, 'ua', 'contributor', null],
      [USER_A_OFF, ORG_A, 'uoff', 'contributor', 'now()'],
      [USER_A_GUEST, ORG_A, 'ug', 'guest', null],
      [USER_B, ORG_B, 'ub', 'contributor', null],
    ];
    for (const [id, org, name, role, disabled] of users) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role, disabled_at)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, $4, ${disabled ?? 'NULL'})`,
        [id, org, name, role],
      );
    }
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    const authSync = {
      principalForUserId: async (id: string) => {
        const u = await client.user.findFirst({ where: { id } });
        return u ? { id: u.id, orgId: u.orgId, orgRole: u.orgRole } : null;
      },
    };
    svc = new AiCallCredentialService(
      client as unknown as PrismaService,
      authSync as never,
      { get: (_k: string, def: string) => def } as never,
    );
    settings = new AiSettingsService(client as unknown as PrismaService);
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
  });

  const mint = (userId: string, orgId: string, host: string) => svc.mint({ userId, orgId, host, turnId: 't' });

  it('resolves a live member at the address the question was asked at', async () => {
    const p = await svc.resolve(mint(USER_A, ORG_A, HOST_A), { ...read, host: HOST_A });
    expect(p).toMatchObject({ id: USER_A, orgId: ORG_A, authKind: 'ai_call' });
  });

  it('refuses it at another org\'s address, and for a person who is not in the org it names', async () => {
    await expect(svc.resolve(mint(USER_A, ORG_A, HOST_A), { ...read, host: HOST_B })).rejects.toBeInstanceOf(UnauthorizedException);
    // Validly signed, but org B does not contain person A.
    await expect(svc.resolve(mint(USER_A, ORG_B, HOST_B), { ...read, host: HOST_B })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.resolve(mint(USER_B, ORG_A, HOST_A), { ...read, host: HOST_A })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses when the address resolves to a different org than the claim names', async () => {
    const cred = mint(USER_A, ORG_A, HOST_A);
    const other = { slug: 'ai-b', orgId: ORG_B, host: HOST_A } as const;
    await expect(runWithHost(other, () => svc.resolve(cred, { ...read, host: HOST_A }))).rejects.toBeInstanceOf(UnauthorizedException);
    const same = { slug: 'ai-a', orgId: ORG_A, host: HOST_A } as const;
    await expect(runWithHost(same, () => svc.resolve(cred, { ...read, host: HOST_A }))).resolves.toMatchObject({ id: USER_A });
  });

  it('stops at once for a disabled person and for a guest', async () => {
    await expect(svc.resolve(mint(USER_A_OFF, ORG_A, HOST_A), { ...read, host: HOST_A })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.resolve(mint(USER_A_GUEST, ORG_A, HOST_A), { ...read, host: HOST_A })).rejects.toBeInstanceOf(UnauthorizedException);
    await pool.query(`UPDATE "user" SET deleted_at = now() WHERE id = $1`, [USER_B]);
    await expect(svc.resolve(mint(USER_B, ORG_B, HOST_B), { ...read, host: HOST_B })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses an unmarked route and any method but GET', async () => {
    await expect(
      svc.resolve(mint(USER_A, ORG_A, HOST_A), { routeAllowed: false, method: 'GET', host: HOST_A }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      svc.resolve(mint(USER_A, ORG_A, HOST_A), { routeAllowed: true, method: 'POST', host: HOST_A }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps each org\'s assistant switches apart, in the service and under row-level security', async () => {
    expect(await settings.get(ORG_A)).toMatchObject({ chatEnabled: false, toolsSupported: null, contextTokens: null });
    await settings.save(ORG_A, USER_A, { chatEnabled: true, contextTokens: 100 });
    expect(await settings.get(ORG_A)).toMatchObject({ chatEnabled: true, toolsSupported: null, contextTokens: 2048 });
    expect((await settings.get(ORG_B)).chatEnabled).toBe(false);
    await pool.query(
      `INSERT INTO org_ai_settings (org_id, chat_enabled, updated_by) VALUES ($1, true, $2)
       ON CONFLICT (org_id) DO NOTHING`,
      [ORG_B, USER_A],
    ).catch(() => undefined);
    const asApp = async (org: string): Promise<Client> => {
      const c = new Client({ connectionString: url });
      await c.connect();
      await c.query(`SET ROLE ${ROLE}`);
      await c.query("SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', 'org', false)", [org]);
      return c;
    };
    const a = await asApp(ORG_A);
    try {
      const rows = await a.query('SELECT org_id FROM org_ai_settings');
      expect(rows.rows.map((r: { org_id: string }) => r.org_id)).toEqual([ORG_A]);
      await expect(
        a.query(`INSERT INTO org_ai_settings (org_id, updated_by) VALUES ($1, $2)`, [ORG_B, USER_A]),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await a.end();
    }
  });

  it('applies each org\'s own daily cap only to that org, and reads its usage from its own rows', async () => {
    const quota = new AiQuotaService(client as unknown as PrismaService);
    await settings.save(ORG_A, USER_A, { orgDailyCalls: 7, userDailyCalls: 3 });
    expect(await quota.limitsFor(ORG_A)).toEqual({ org: 7, user: 3 });
    expect(await quota.limitsFor(ORG_B)).toEqual({ org: 0, user: 0 });
    await quota.addTokens({ id: USER_A, orgId: ORG_A } as never, 120);
    expect(await quota.usage(ORG_A)).toEqual([expect.objectContaining({ tokens: 120 })]);
    expect(await quota.usage(ORG_B)).toEqual([]);
  });
});
