// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The export to ArcGIS against a real PostGIS and the fixture ArcGIS
// server (#870): the sign-in flow, the dry run, the run, the id map in
// the database, and the rules around the token.
//
// Skipped unless TEST_DATABASE_URL is set (needs PostGIS, like the other
// *.pg.spec.ts suites).

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => ({ address: '151.101.1.1', family: 4 })),
}));
jest.mock('./export-oauth.js', () => ({
  ...jest.requireActual('./export-oauth.js'),
  exchangeCode: jest.fn(),
}));

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { ConflictException, NotFoundException } from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { exchangeCode, openState } from './export-oauth.js';
import { ExportAgoService, type AgoExportJobDto } from './export-ago.service.js';
import { FakeAgo } from './fake-ago.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(120_000);

const ORG_A = '51000000-0000-4000-8000-00000000000a';
const ORG_B = '51000000-0000-4000-8000-00000000000b';
const ADMIN_A = '52000000-0000-4000-8000-00000000000a';
const ADMIN_B = '52000000-0000-4000-8000-00000000000b';
const LAYER_A = '53000000-0000-4000-8000-00000000000a';
const FILE_A = '53000000-0000-4000-8000-0000000000a1';
const LAYER_B = '53000000-0000-4000-8000-00000000000b';
const CONN_A = '54000000-0000-4000-8000-00000000000a';
const FILE_KEY = `item-file/o/${ORG_A}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`;

const userA = { id: ADMIN_A, orgId: ORG_A, username: 'admin-a', orgRole: 'admin' } as AuthUser;
const ADMIN_A2 = '52000000-0000-4000-8000-0000000000a2';
const userA2 = { id: ADMIN_A2, orgId: ORG_A, username: 'admin-a2', orgRole: 'admin' } as AuthUser;
const userB = { id: ADMIN_B, orgId: ORG_B, username: 'admin-b', orgRole: 'admin' } as AuthUser;

d('export to ArcGIS', () => {
  const dbName = 'gg_export_ago';
  const dbUrl = (() => {
    const u = new URL(TEST_URL!);
    u.pathname = `/${dbName}`;
    return u.toString();
  })();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let pool: Pool;
  let prisma: PrismaClient;
  let svc: ExportAgoService;
  let ago: FakeAgo;

  const connections = {
    getById: async (u: AuthUser, id: string) => {
      if (u.orgId !== ORG_A || id !== CONN_A) throw new NotFoundException();
      return { id, orgUrl: 'https://acme.maps.arcgis.com', clientId: 'client-a' };
    },
  };

  beforeAll(async () => {
    process.env.PORTAL_BASE_URL = 'https://portal.example';
    process.env.CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const p = prisma as unknown as PrismaService;
    const engine = new DataLayerEngine(new EngineService(p), p, new TileCacheService());
    const storage = {
      streamObject: async (key: string) => {
        if (key !== FILE_KEY) throw new Error(`unexpected key ${key}`);
        const buf = Buffer.from('%PDF-1.7 manual');
        return { body: Readable.from([buf]), contentLength: buf.length };
      },
    } as unknown as StorageService;
    svc = new ExportAgoService(
      p,
      connections as never,
      engine,
      storage,
      new AdminAuditService(p),
      { shouldRun: () => true } as never,
    );

    for (const [id, slug] of [[ORG_A, 'org-a'], [ORG_B, 'org-b']] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $3)`, [id, slug, slug]);
    }
    for (const [id, org, name] of [[ADMIN_A, ORG_A, 'admin-a'], [ADMIN_B, ORG_B, 'admin-b'], [ADMIN_A2, ORG_A, 'admin-a2']] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $3, 'admin'::"OrgRole")`,
        [id, org, name, `${name}@example.test`],
      );
    }
    const layerData = {
      version: 3,
      layers: [
        {
          id: 'poi',
          name: 'Points',
          geometryType: 'point',
          fields: [{ name: 'name', label: 'Name', type: 'string', nullable: true }],
        },
      ],
    };
    const item = (id: string, org: string, owner: string, type: string, title: string, data: unknown) =>
      pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, $4::"ItemType", $5, $6::jsonb, now())`,
        [id, org, owner, type, title, JSON.stringify(data)],
      );
    await item(LAYER_A, ORG_A, ADMIN_A, 'data-layer', 'Alpha points', layerData);
    await item(LAYER_B, ORG_B, ADMIN_B, 'data-layer', 'SECRET-BETA points', layerData);
    await item(FILE_A, ORG_A, ADMIN_A, 'file', 'Manual', { storageKey: FILE_KEY, fileName: 'manual.pdf' });
    const principal = { sub: ADMIN_A, displayName: 'seed' };
    await engine.writeFeaturesCreate(
      Array.from({ length: 3 }, (_, i) => ({
        itemId: LAYER_A,
        layerId: 'poi',
        principal,
        globalId: undefined,
        properties: { name: `alpha ${i}` },
        geometry: { type: 'Point', coordinates: [i, 1] },
      })) as never,
    );
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prisma?.$disconnect();
    await pool?.end();
  });

  beforeEach(() => {
    ago = new FakeAgo();
    globalThis.fetch = ago.fetch as typeof fetch;
    (exchangeCode as jest.Mock).mockReset();
    (exchangeCode as jest.Mock).mockResolvedValue({
      token: 'tok-secret',
      username: ago.username,
      expiresAt: new Date(Date.now() + 2 * 3600_000),
    });
  });

  async function signIn(categories = ['feature_layers', 'files']): Promise<AgoExportJobDto> {
    const { state } = await svc.startSignIn(userA, {
      connectionId: CONN_A,
      redirectUri: 'https://portal.example/callback',
      categories,
      acknowledge: true,
    });
    return svc.completeSignIn(userA, { code: 'one-time-code', state });
  }

  async function settle(id: string, until: string[]): Promise<AgoExportJobDto> {
    for (let i = 0; i < 200; i++) {
      const j = await svc.get(userA, id);
      if (until.includes(j.status)) {
        // The runner gives its slot back after it writes the status, once
        // the rest of its work has unwound. A fixed sleep lost that race
        // on a busy CI box ("Another export is running on this server"),
        // so wait for the slot itself.
        const inner = svc as unknown as { running: number };
        for (let w = 0; w < 200 && inner.running > 0; w++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return j;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`job ${id} never reached ${until.join('/')}`);
  }

  it('needs the admin to agree before it gives a sign-in address', async () => {
    await expect(
      svc.startSignIn(userA, { connectionId: CONN_A, redirectUri: 'https://portal.example/cb', categories: ['files'], acknowledge: false }),
    ).rejects.toThrow(/agree/);
    await expect(
      svc.startSignIn(userA, { connectionId: CONN_A, redirectUri: 'http://portal.example/cb', categories: ['files'], acknowledge: true }),
    ).rejects.toThrow(/https/);
    const { authorizeUrl, state } = await svc.startSignIn(userA, {
      connectionId: CONN_A,
      redirectUri: 'https://portal.example/cb',
      categories: ['files'],
      acknowledge: true,
    });
    const u = new URL(authorizeUrl);
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('code_challenge')).toBeTruthy();
    expect(authorizeUrl).not.toContain('code_verifier');
    // Only the admin who started it can finish it.
    expect(openState(state, ADMIN_A)?.orgId).toBe(ORG_A);
    expect(openState(state, ADMIN_B)).toBeNull();
    await expect(svc.completeSignIn(userB, { code: 'x', state })).rejects.toThrow(/expired or is not yours/);
  });

  it('keeps the token encrypted and out of every answer, and records the consent', async () => {
    const job = await signIn(['files']);
    expect(JSON.stringify(job)).not.toContain('tok-secret');
    const row = (await pool.query(`SELECT * FROM ago_export_job WHERE id = $1`, [job.id])).rows[0];
    expect(row.encrypted_token).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain('tok-secret');
    expect(row.consent).toMatchObject({ acknowledged: true, categories: ['files'], targetHost: 'acme.maps.arcgis.com' });
    const audit = await pool.query(`SELECT action, outcome FROM admin_audit_event WHERE target_id = $1`, [job.id]);
    expect(audit.rows).toEqual([{ action: 'export.ago.consent', outcome: 'succeeded' }]);
    // What was not agreed to cannot be planned.
    await expect(svc.startPlan(userA, job.id, { categories: ['feature_layers'] })).rejects.toThrow(/agreed to send/);
  });

  it("does not show one org's export to another", async () => {
    const job = await signIn();
    await expect(svc.get(userB, job.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.cancel(userB, job.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(await svc.list(userB)).toEqual([]);
  });

  it('runs only after a dry run, and only what the dry run showed', async () => {
    const job = await signIn();
    await expect(svc.startRun(userA, job.id, {})).rejects.toBeInstanceOf(ConflictException);
    await svc.startPlan(userA, job.id, {});
    const planned = await settle(job.id, ['planned', 'failed']);
    expect(planned.status).toBe('planned');
    expect(planned.plan!.layers[0]).toMatchObject({ title: 'Alpha points', status: 'create' });
    expect(planned.plan!.layers[0]!.layers[0]).toMatchObject({ features: 3 });
    expect(planned.plan!.files[0]).toMatchObject({ title: 'Manual', status: 'create' });
    // Org B's data is nowhere in it.
    expect(JSON.stringify(planned.plan)).not.toContain('SECRET-BETA');
    // The dry run sent nothing.
    expect(ago.log.filter((r) => /createService|addItem|addFeatures/.test(r.path))).toHaveLength(0);
    await expect(svc.startRun(userA, job.id, { onChanged: 'replace' })).rejects.toThrow(/dry run again/);
    await expect(svc.startRun(userA, job.id, { excludeItemIds: [FILE_A] })).rejects.toThrow(/dry run again/);
  });

  it('sends, remembers what it sent, wipes the token, and a second sign-in sends nothing new', async () => {
    const first = await signIn();
    await svc.startPlan(userA, first.id, {});
    await settle(first.id, ['planned']);
    await svc.startRun(userA, first.id, {});
    const done = await settle(first.id, ['succeeded', 'failed']);
    expect(done.status).toBe('succeeded');
    expect(done.report!.failed).toEqual([]);
    expect(done.report!.sent.map((s) => [s.title, s.features ?? null])).toEqual([
      ['Alpha points', 3],
      ['Manual', null],
    ]);
    expect([...ago.services.values()][0]!.layers[0]!.features).toHaveLength(3);
    expect(done.tokenExpiresAt).toBeNull();
    expect((await pool.query(`SELECT encrypted_token, token_iv FROM ago_export_job WHERE id = $1`, [first.id])).rows[0]).toEqual({
      encrypted_token: null,
      token_iv: null,
    });
    const maps = await pool.query(`SELECT kind, state FROM ago_export_map WHERE org_id = $1 ORDER BY kind`, [ORG_A]);
    expect(maps.rows).toEqual([
      { kind: 'feature_layer', state: 'done' },
      { kind: 'file', state: 'done' },
    ]);
    const runAudit = await pool.query(`SELECT action FROM admin_audit_event WHERE target_id = $1 ORDER BY at`, [first.id]);
    expect(runAudit.rows.map((r) => r.action)).toEqual(['export.ago.consent', 'export.ago.run']);

    // Later: a new sign-in. The dry run says "unchanged", the run sends nothing.
    ago.log.length = 0;
    const second = await signIn();
    await svc.startPlan(userA, second.id, {});
    const plan2 = await settle(second.id, ['planned']);
    expect(plan2.plan!.layers[0]!.status).toBe('unchanged');
    expect(plan2.plan!.files[0]!.status).toBe('unchanged');
    await svc.startRun(userA, second.id, {});
    const done2 = await settle(second.id, ['succeeded', 'failed']);
    expect(done2.report!.sent).toEqual([]);
    expect(ago.log.filter((r) => /createService|addItem|addFeatures|addToDefinition/.test(r.path))).toHaveLength(0);
    // Org B has no map rows.
    expect((await pool.query(`SELECT count(*)::int AS n FROM ago_export_map WHERE org_id = $1`, [ORG_B])).rows[0].n).toBe(0);
  });

  it('sends a web map, a group and sharing through the real database and remembers them', async () => {
    const MAP_A = '77777777-7777-4777-8777-777777777777';
    const GROUP_A = '88888888-8888-4888-8888-888888888888';
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at) VALUES ($1, $2, $3, 'map'::"ItemType", 'Alpha map', $4::jsonb, 'org', now())`,
      [
        MAP_A,
        ORG_A,
        ADMIN_A,
        JSON.stringify({
          version: 1,
          basemap: '',
          center: [0, 0],
          zoom: 3,
          layers: [{ id: 'l1', title: 'Alpha points', visible: true, opacity: 1, source: { kind: 'data-layer', itemId: LAYER_A, layerKey: 'poi' } }],
        }),
      ],
    );
    await pool.query(`INSERT INTO "group" (id, org_id, title, description, access, owner_id) VALUES ($1, $2, 'Crew', 'd', 'private', $3)`, [GROUP_A, ORG_A, ADMIN_A]);
    ago = new FakeAgo({ privileges: null });
    globalThis.fetch = ago.fetch as typeof fetch;
    const all = ['feature_layers', 'files', 'web_maps', 'groups', 'sharing'];
    const job = await signIn(all);
    await svc.startPlan(userA, job.id, {});
    const planned = await settle(job.id, ['planned']);
    expect(planned.plan!.webMaps).toEqual([expect.objectContaining({ title: 'Alpha map', layers: 1, status: 'create' })]);
    expect(planned.plan!.groups).toEqual([expect.objectContaining({ title: 'Crew', status: 'create' })]);
    await svc.startRun(userA, job.id, {});
    const done = await settle(job.id, ['succeeded', 'failed']);
    expect(done.report!.failed).toEqual([]);
    expect(done.report!.sent.map((s) => s.kind).sort()).toEqual(['feature_layer', 'file', 'group', 'web_map']);
    const rows = await pool.query(`SELECT kind, state FROM ago_export_map WHERE org_id = $1 ORDER BY kind`, [ORG_A]);
    expect(rows.rows.map((r) => r.kind)).toEqual(['feature_layer', 'file', 'group', 'web_map']);
    expect([...ago.items.values()].find((i) => i.type === 'Web Map')!.org).toBe(true);
    expect(ago.calls('/share').every((c) => c.params.everyone === 'false')).toBe(true);

    // The next sign-in finds all of it unchanged.
    const again = await signIn(all);
    await svc.startPlan(userA, again.id, {});
    const plan2 = await settle(again.id, ['planned']);
    expect(plan2.plan!.webMaps[0]!.status).toBe('unchanged');
    expect(plan2.plan!.groups[0]!.status).toBe('unchanged');
    await pool.query(`DELETE FROM "group" WHERE id = $1`, [GROUP_A]);
    await pool.query(`DELETE FROM item WHERE id = $1`, [MAP_A]);
    await pool.query(`DELETE FROM ago_export_map WHERE org_id = $1`, [ORG_A]);
  });

  it('refuses to run when the ArcGIS user lacks a privilege the run needs', async () => {
    ago = new FakeAgo({ privileges: ['portal:user:createItem'] });
    globalThis.fetch = ago.fetch as typeof fetch;
    const job = await signIn();
    await svc.startPlan(userA, job.id, {});
    const planned = await settle(job.id, ['planned']);
    expect(planned.plan!.blockers.map((b: { text: string }) => b.text).join(' ')).toMatch(/portal:publisher:publishFeatures/);
    await expect(svc.startRun(userA, job.id, {})).rejects.toThrow(/cannot be sent yet/);
  });

  it('stops with a clear message when the sign-in expires part way, and keeps what was sent', async () => {
    const realFetch = ago.fetch;
    const job = await signIn(['files']);
    await svc.startPlan(userA, job.id, {});
    await settle(job.id, ['planned']);
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      if (String(a[0]).includes('/addItem')) return new Response(JSON.stringify({ error: { code: 498, message: 'Invalid token.' } }), { status: 200 });
      return realFetch(...a);
    }) as typeof fetch;
    // A file already sent would be skipped; use a fresh target.
    await pool.query(`DELETE FROM ago_export_map`);
    await svc.startRun(userA, job.id, {});
    const failed = await settle(job.id, ['failed', 'succeeded']);
    expect(failed.status).toBe('failed');
    expect(failed.errorMessage).toMatch(/Sign in again/);
    expect(failed.tokenExpiresAt).toBeNull();
  });

  it('only the admin who signed in can plan or run, though any admin can look', async () => {
    const job = await signIn();
    await expect(svc.startPlan(userA2, job.id, {})).rejects.toThrow(/Only the admin who signed in/);
    expect((await svc.get(userA2, job.id)).id).toBe(job.id);
    await svc.startPlan(userA, job.id, {});
    await settle(job.id, ['planned']);
    await expect(svc.startRun(userA2, job.id, {})).rejects.toThrow(/Only the admin who signed in/);
  });

  it('allows one active export per org', async () => {
    const busy = await signIn();
    await pool.query(`UPDATE ago_export_job SET status = 'running', last_heartbeat_at = now() WHERE id = $1`, [busy.id]);
    const other = await signIn();
    await expect(svc.startPlan(userA, other.id, {})).rejects.toThrow(/already has an export/);
    await pool.query(`UPDATE ago_export_job SET status = 'cancelled', encrypted_token = NULL WHERE id = $1`, [busy.id]);
    await svc.startPlan(userA, other.id, {});
    await settle(other.id, ['planned']);
  });

  it('takes the server slot at once, gives it back when a start fails, and refuses when it is full', async () => {
    const job = await signIn();
    const inner = svc as unknown as { running: number };
    inner.running = 1;
    await expect(svc.startPlan(userA, job.id, {})).rejects.toThrow(/Another export is running/);
    expect(inner.running).toBe(1);
    inner.running = 0;
    await expect(svc.startPlan(userA2, job.id, {})).rejects.toThrow(/Only the admin/);
    expect(inner.running).toBe(0);
  });

  it('cancel drops the token of a sign-in that was never used', async () => {
    const job = await signIn();
    const cancelled = await svc.cancel(userA, job.id);
    expect(cancelled.status).toBe('cancelled');
    expect((await pool.query(`SELECT encrypted_token FROM ago_export_job WHERE id = $1`, [job.id])).rows[0].encrypted_token).toBeNull();
  });

  it('the sweep drops a token past its life and fails a job nobody is running', async () => {
    const job = await signIn();
    await pool.query(`UPDATE ago_export_job SET token_expires_at = now() - interval '1 minute' WHERE id = $1`, [job.id]);
    const stuck = await signIn();
    await pool.query(`UPDATE ago_export_job SET status = 'running', last_heartbeat_at = now() - interval '1 hour' WHERE id = $1`, [stuck.id]);
    await svc.recoverStale();
    expect((await pool.query(`SELECT encrypted_token FROM ago_export_job WHERE id = $1`, [job.id])).rows[0].encrypted_token).toBeNull();
    const after = await svc.get(userA, stuck.id);
    expect(after.status).toBe('failed');
    expect(after.errorMessage).toMatch(/Sign in again/);
    expect((await pool.query(`SELECT encrypted_token FROM ago_export_job WHERE id = $1`, [stuck.id])).rows[0].encrypted_token).toBeNull();
  });
});
