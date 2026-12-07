// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The worker process under the lock (RB-06 step 8). The API suites run
// the HTTP side as the restricted logins; this boots the real worker
// module graph the same way (multi mode, app login for work, system
// login for system work, database locked) and runs the real search
// index worker end to end:
//
//   * the process boots: the dependency graph compiles and the boot
//     checks (app login, lock on, system login) pass;
//   * a queued build is claimed as system work and run as its org;
//   * the DDL goes through the owner-rights functions as the app login;
//   * an org's build never touches another org's indexes, so the
//     install-wide orphan sweep has to run as system work;
//   * nothing checks out a connection without a tenant context.
//
// Own database and roles, so it runs beside the other pg suites.

import { randomUUID } from 'node:crypto';

import { Test } from '@nestjs/testing';
import { Pool } from 'pg';

import { PrismaService } from '../../prisma/prisma.service.js';
import { SearchIndexWorker } from '../../data-layer/search-index.worker.js';
import { DataLayerSearchIndexService } from '../../data-layer/search-index.service.js';
import { ScriptRunnerWorker } from '../../scripts/script-runner.worker.js';
import { WorkerAppModule } from '../../worker.module.js';
import { resetTenancyModeForTests } from '../../common/tenancy.js';
import { createLockLogins, createMigratedDatabase, dropDatabase, dropLockLogins } from './harness.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the worker lock suite would silently skip.',
  );
}

jest.setTimeout(300_000);

const DB = 'gg_workers_lock';

const ENV: Record<string, string> = {
  ENABLE_CRONS: 'false',
  NODE_ENV: 'test',
  KEYCLOAK_URL: 'http://isolation.test',
  KEYCLOAK_REALM: 'gratis-gis',
  S3_ENDPOINT: 'http://127.0.0.1:9',
  S3_ACCESS_KEY: 'test',
  S3_SECRET_KEY: 'test',
  S3_BUCKET: 'gratisgis',
  CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  PORTAL_BASE_URL: 'https://portal.example.test',
  PORTAL_SCRIPTS_ENABLED: 'false',
  UPDATE_CHECK: 'off',
  GRATIS_TENANCY: 'multi',
  GRATIS_TENANCY_TRACE: '1',
  DB_POOL_MAX: '6',
};

d('portal-worker on the restricted logins', () => {
  const saved = new Map<string, string | undefined>();
  let owner: Pool;
  let lock: ReturnType<typeof createLockLogins>;
  let prisma: PrismaService;
  let worker: SearchIndexWorker;
  let scriptWorker: ScriptRunnerWorker;
  let close: () => Promise<void>;

  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const itemA = randomUUID();
  const itemB = randomUUID();
  const layer = (id: string) => ({
    id,
    geometryType: 'point',
    fields: [{ name: 'OWNER', type: 'string', searchable: true }],
  });
  const scope = (item: string) => `data_layer:${item}:layer-1`;

  function setEnv(name: string, value: string): void {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    process.env[name] = value;
  }

  async function status(buildId: string): Promise<string> {
    const r = await owner.query('SELECT status FROM search_index_build WHERE id = $1', [buildId]);
    return r.rows[0].status as string;
  }

  async function waitFor(fn: () => Promise<boolean>, ms = 30_000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('timed out waiting for the worker');
  }

  async function indexNames(): Promise<string[]> {
    const r = await owner.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_ggs_%' ORDER BY 1`,
    );
    return r.rows.map((x: { indexname: string }) => x.indexname);
  }

  beforeAll(async () => {
    const ownerUrl = await createMigratedDatabase(TEST_URL!, DB);
    lock = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: ownerUrl, max: 2 });
    for (const [id, slug, uid, item] of [
      [orgA, 'a', userA, itemA],
      [orgB, 'b', userB, itemB],
    ] as const) {
      await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [id, `wk-${slug}`]);
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [uid, id, `wk-user-${slug}`],
      );
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', $4, $5::jsonb, 'private'::"ItemAccess", now())`,
        [item, id, uid, `layer ${slug}`, JSON.stringify({ version: 3, layers: [layer('layer-1')] })],
      );
    }

    for (const [k, v] of Object.entries(ENV)) setEnv(k, v);
    setEnv('DATABASE_URL', lock.appUrl);
    setEnv('SYSTEM_DATABASE_URL', lock.systemUrl);
    resetTenancyModeForTests();

    const moduleRef = await Test.createTestingModule({ imports: [WorkerAppModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    worker = moduleRef.get(SearchIndexWorker);
    scriptWorker = moduleRef.get(ScriptRunnerWorker);
    // The boot checks the worker process runs at start: the app login is
    // a restricted one, the lock is on, the system login is the other kind.
    await prisma.onModuleInit();
    close = async () => {
      (worker as unknown as { running: boolean }).running = false;
      await moduleRef.close();
    };
  });

  afterAll(async () => {
    await close?.();
    await owner?.end();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetTenancyModeForTests();
    await dropDatabase(TEST_URL!, DB);
    if (lock) await dropLockLogins(TEST_URL!, lock);
  });

  it('builds the indexes of two orgs from their own queued requests, and keeps each org\'s indexes through the other\'s build', async () => {
    const buildA = randomUUID();
    const buildB = randomUUID();
    await owner.query(
      `INSERT INTO search_index_build (id, org_id, requested_by, created_at) VALUES ($1, $2, $3, now() - interval '1 minute'), ($4, $5, $6, now())`,
      [buildA, orgA, userA, buildB, orgB, userB],
    );
    // The real loop: claims as system work, runs the build as the org.
    await worker.onModuleInit();
    await waitFor(async () => (await status(buildA)) !== 'queued' && (await status(buildA)) !== 'running'
      && (await status(buildB)) !== 'queued' && (await status(buildB)) !== 'running');

    const results = await owner.query(
      `SELECT id, status, error, result FROM search_index_build WHERE id IN ($1, $2)`,
      [buildA, buildB],
    );
    for (const row of results.rows) {
      expect({ status: row.status, error: row.error }).toEqual({ status: 'succeeded', error: null });
    }

    const nameA = DataLayerSearchIndexService.indexName(scope(itemA), 'OWNER');
    const nameB = DataLayerSearchIndexService.indexName(scope(itemB), 'OWNER');
    // B's build ran after A's, with A's index already there: the orphan
    // sweep must not have taken either for an orphan.
    expect(await indexNames()).toEqual([nameA, nameB].sort());
    for (const row of results.rows) {
      expect(row.result.orphansDropped).toEqual([]);
      // Each build ran as its own org: it saw its one layer, not the other org's.
      expect(row.result.scannedItems).toBe(1);
      expect(row.result.created).toHaveLength(1);
    }
  });

  it('a later build for one org leaves the other org\'s indexes alone', async () => {
    const again = randomUUID();
    await owner.query(`INSERT INTO search_index_build (id, org_id, requested_by) VALUES ($1, $2, $3)`, [again, orgA, userA]);
    await waitFor(async () => !['queued', 'running'].includes(await status(again)));
    expect(await status(again)).toBe('succeeded');
    expect((await indexNames()).length).toBe(2);
  });

  it('removes an index the layer no longer asks for, and an orphan of a deleted layer, as system work', async () => {
    await owner.query(`UPDATE item SET data_json = $2::jsonb WHERE id = $1`, [
      itemA,
      JSON.stringify({ version: 3, layers: [{ ...layer('layer-1'), fields: [{ name: 'OWNER', type: 'string' }] }] }),
    ]);
    // An index whose layer is gone from every org (the item was purged).
    const ghost = `data_layer:${randomUUID()}:layer-1`;
    const ghostName = DataLayerSearchIndexService.indexName(ghost, 'OWNER');
    await owner.query(
      `SELECT gg_create_observation_text_index($1, 'OWNER', $2)`,
      [ghostName, ghost],
    );
    expect((await indexNames()).length).toBe(3);

    const build = randomUUID();
    await owner.query(`INSERT INTO search_index_build (id, org_id, requested_by) VALUES ($1, $2, $3)`, [build, orgA, userA]);
    await waitFor(async () => !['queued', 'running'].includes(await status(build)));
    expect(await status(build)).toBe('succeeded');
    expect(await indexNames()).toEqual([DataLayerSearchIndexService.indexName(scope(itemB), 'OWNER')]);
  });

  it('the script runner claims as system work and starts the run as its org (key minted as the app login)', async () => {
    const script = randomUUID();
    await owner.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
       VALUES ($1, $2, $3, 'script', 'wk script', '{}'::jsonb, 'private'::"ItemAccess", now())`,
      [script, orgB, userB],
    );
    const run = randomUUID();
    await owner.query(
      `INSERT INTO script_run (id, script_id, org_id, user_id, state, source_snapshot)
       VALUES ($1, $2, $3, $4, 'queued', 'print(1)')`,
      [run, script, orgB, userB],
    );
    // No executor in this test, so the run fails at dispatch. What this
    // proves is that every database step before that ran under the lock:
    // the claim saw the other org's queue, the key was minted for the
    // org's user, and the failure was written back (not left 'running').
    setEnv('SCRIPT_EXECUTOR_URL', 'http://127.0.0.1:9');
    await (scriptWorker as unknown as { tick(): Promise<void> }).tick();
    await waitFor(async () => {
      const r = await owner.query('SELECT state FROM script_run WHERE id = $1', [run]);
      return !['queued', 'running'].includes(r.rows[0].state);
    });
    const done = await owner.query('SELECT state, api_key_id, error FROM script_run WHERE id = $1', [run]);
    expect(done.rows[0].state).toBe('failed');
    expect(done.rows[0].error).not.toMatch(/Could not start the run/);
  });

  it('checked out no connection without a tenant context, except the boot checks themselves', () => {
    // The boot checks (db-role-check.ts) read the role and the lock on the
    // pool before any work starts. Anything else would see no rows of a
    // locked table, which looks like an empty result.
    const others = [...prisma.noContextSites().keys()].filter((site) => !site.includes('db-role-check.ts'));
    expect(others).toEqual([]);
  });
});
