// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Credential key rotation on migrated Postgres, end to end through the
 * services that own each credential: they write under the old key, the
 * rekey runs (and is killed partway), and the same services read every
 * credential back once the old key is gone. Reading through the
 * services, not through the rekey's own source list, is what catches a
 * wrong AAD in that list. Skipped unless TEST_DATABASE_URL is set.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import type { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { readGeocoderSetting, writeGeocoderSetting } from '../geocoder/geocoder-settings.js';
import { BackupService } from '../backup/backup.service.js';
import { OffsiteService } from '../backup/offsite.service.js';
import { AiConfigService } from '../llm/ai-config.service.js';
import { SystemSettingsService } from '../notifications/system-settings.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { FeedRefreshService } from '../feed-refresh/feed-refresh.service.js';
import { decryptFeedSecret } from '../feed-refresh/feed-secret.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { _resetKeyCacheForTests, decryptCredential } from './credential-cipher.js';
import { CREDENTIAL_SOURCES, rekeyCredentials, SimulatedCrash, sourceAad } from './credential-rekey.js';
import { CredentialService } from './credential.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the credential rekey suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_credential_rekey';
const ORG = '30000000-0000-4000-8000-000000000001';
const USER = '30000000-0000-4000-8000-000000000002';
const ITEMS = [
  '30000000-0000-4000-8000-0000000000a1',
  '30000000-0000-4000-8000-0000000000a2',
  '30000000-0000-4000-8000-0000000000a3',
];

const OLD = randomBytes(32).toString('base64');
const NEW = randomBytes(32).toString('base64');

function useKeys(current: string, previous?: string): void {
  process.env.CREDENTIAL_ENCRYPTION_KEY = current;
  if (previous) process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = previous;
  else delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
  _resetKeyCacheForTests();
}

d('credential key rotation on Postgres', () => {
  const url = (() => {
    const u = new URL(TEST_URL ?? 'postgresql://localhost/none');
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  const saved = {
    key: process.env.CREDENTIAL_ENCRYPTION_KEY,
    previous: process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS,
  };
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let credentials: CredentialService;
  let ai: AiConfigService;
  const settings = () =>
    new SystemSettingsService(prisma, { get: () => undefined } as unknown as ConfigService);
  // The off-site service reads its one settings row through this.
  const offsite = () =>
    new OffsiteService(prisma, {
      configRow: async () =>
        (await prisma.backupConfig.findFirst()) ?? (await prisma.backupConfig.create({ data: {} })),
    } as unknown as BackupService);

  /** What every owner reads back through its own service. */
  async function readAll() {
    const items = [];
    for (const id of ITEMS) items.push(await credentials.getCredentialForProxy(id).catch(() => null));
    return {
      items,
      ai: (await ai.loadUsable(ORG))?.apiKey ?? null,
      smtp: (await settings().getSmtpConfig())?.password ?? null,
      geocoder: (await readGeocoderSetting(prisma)).oaToken,
      feed: await readFeedSecret(),
      offsiteSecret: (await offsite().settings()).secretAccessKey,
      offsiteVerifyKey: (await offsite().signingKey()).verifyKey.fingerprintText,
    };
  }

  /** The feed secret, read the way the feed refresh reads it. */
  async function readFeedSecret(): Promise<string | null> {
    const row = await prisma.feedRefresh.findFirst({ where: { itemId: ITEMS[0]! } });
    return row ? decryptFeedSecret(row.id, row) : null;
  }

  let verifyFingerprint = '';
  const expected = {
    items: ITEMS.map((_, i) => ({ kind: 'bearer', token: `item-token-${i}` })),
    ai: 'sk-ai-secret',
    smtp: 'smtp-password',
    geocoder: 'oa-token',
    feed: 'feed-access-key',
    offsiteSecret: 'offsite-secret',
    offsiteVerifyKey: '',
  };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    prisma = client as unknown as PrismaService;
    credentials = new CredentialService(prisma);
    ai = new AiConfigService(prisma);
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'rekey', 'Rekey')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'rekey', 'rekey@example.test', 'Rekey', 'admin')`,
      [USER, ORG],
    );
    for (const id of ITEMS) {
      await pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
         VALUES ($1, $2, $3, 'arcgis-service', 'Service', '{}'::jsonb, now())`,
        [id, ORG, USER],
      );
    }

    // Everything is written by its owning service under the old key.
    useKeys(OLD);
    for (const [i, id] of ITEMS.entries()) {
      await credentials.setCredential(id, USER, { kind: 'bearer', token: `item-token-${i}` });
    }
    await ai.save(ORG, USER, { provider: 'anthropic', model: 'any-model', apiKey: expected.ai });
    await settings().saveSmtpConfig(
      {
        enabled: true,
        host: 'smtp.example.test',
        port: 587,
        secure: false,
        fromAddress: 'gis@example.test',
        fromDisplayName: 'GIS',
        user: 'gis',
        password: expected.smtp,
      },
      USER,
    );
    await writeGeocoderSetting(prisma, {}, { oaToken: expected.geocoder, userId: USER });
    await new FeedRefreshService(prisma).upsert(ORG, USER, ITEMS[0]!, 'layer', {
      url: 'https://feed.example.test/f.geojson',
      format: 'geojson',
      authPlacement: 'header',
      authName: 'x-api-key',
      secret: expected.feed,
      intervalMinutes: 60,
      mode: 'replace',
    });
    // Off-site backups, all on the page: the secret is bound to the
    // endpoint and key id saved with it. The signing key is made here too.
    await offsite().updateConfig(
      {
        endpoint: 'https://s3.example.test',
        bucket: 'offsite-bucket',
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: expected.offsiteSecret,
      },
      USER,
    );
    verifyFingerprint = (await offsite().replaceSigningKey(USER)).to;
    expected.offsiteVerifyKey = verifyFingerprint;
    // One row in the format written before key ids, as an existing
    // install has: strip the v2 prefix the old key just wrote.
    await pool.query(
      `UPDATE item_credential SET encrypted_payload = split_part(encrypted_payload, '.', 3) WHERE item_id = $1`,
      [ITEMS[0]],
    );
    expect(await readAll()).toEqual(expected);
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => undefined);
    await admin.end();
    if (saved.key === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    else process.env.CREDENTIAL_ENCRYPTION_KEY = saved.key;
    if (saved.previous === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
    else process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS = saved.previous;
    _resetKeyCacheForTests();
  });

  it('rotates every credential, survives a crash midway, and reads back without the old key', async () => {
    // Step 1: new key in, old key kept for reading. Nothing has moved
    // yet and every credential still reads.
    useKeys(NEW, OLD);
    expect(await readAll()).toEqual(expected);

    // Dry run: counts only, writes nothing.
    const before = await pool.query(`SELECT encrypted_payload FROM item_credential ORDER BY id`);
    const dry = await rekeyCredentials(pool, { apply: false });
    expect(dry.done).toBe(false);
    expect(dry.tables.map((t) => [t.table, t.total, t.pending])).toEqual([
      ['item_credential', 3, 3],
      ['org_ai_provider', 1, 1],
      ['feed_refresh', 1, 1],
      // A sign-in token only lives for its job; none is stored here.
      ['ago_export_job', 0, 0],
      ['system_setting', 2, 2],
      // Nobody has signed in through a provider here, so both provider check tables are empty.
      ['provider_token', 0, 0],
      ['provider_check_secret', 0, 0],
      ['backup_config', 1, 1],
      ['backup_config', 1, 1],
    ]);
    expect((await pool.query(`SELECT encrypted_payload FROM item_credential ORDER BY id`)).rows).toEqual(before.rows);

    // Step 2: the rekey is killed after two rows. Both keys are still
    // configured, so every credential reads, rewritten or not.
    await expect(rekeyCredentials(pool, { apply: true, crashAfterRows: 2 })).rejects.toBeInstanceOf(SimulatedCrash);
    expect(await readAll()).toEqual(expected);

    // A rerun finishes the job and reports done.
    const run = await rekeyCredentials(pool, { apply: true });
    expect(run.done).toBe(true);
    expect(run.tables.reduce((n, t) => n + t.rekeyed, 0)).toBe(7);
    expect(run.tables.reduce((n, t) => n + t.current, 0)).toBe(2);
    // And a third run has nothing to do.
    const again = await rekeyCredentials(pool, { apply: true });
    expect(again.done).toBe(true);
    expect(again.tables.reduce((n, t) => n + t.rekeyed, 0)).toBe(0);

    // Step 3: the old key is removed. Every owner still reads its
    // credential, and nothing in the database is readable with the
    // old key alone.
    useKeys(NEW);
    expect(await readAll()).toEqual(expected);
    useKeys(OLD);
    for (const src of CREDENTIAL_SOURCES) {
      const { rows } = await pool.query<{ ct: string; iv: string; aad: string }>(
        `SELECT ${src.ciphertext} AS ct, ${src.iv} AS iv, ${src.aadSql} AS aad FROM ${src.table}
         WHERE ${src.ciphertext} IS NOT NULL`,
      );
      for (const row of rows) expect(() => decryptCredential(row.ct, row.iv, sourceAad(src, row.aad))).toThrow();
    }
  });

  it('rotates an off-site secret saved next to an endpoint and key id from the environment', async () => {
    const envKeys = ['BACKUP_OFFSITE_ENDPOINT', 'BACKUP_OFFSITE_ACCESS_KEY_ID'] as const;
    const savedEnv = envKeys.map((k) => process.env[k]);
    try {
      process.env.BACKUP_OFFSITE_ENDPOINT = 'https://env-s3.example.test';
      process.env.BACKUP_OFFSITE_ACCESS_KEY_ID = 'ENVKEYID';
      useKeys(OLD);
      // Endpoint and key id come from the environment; only the secret
      // is saved on the page, bound to those effective values.
      await pool.query(
        `UPDATE backup_config SET offsite_endpoint = NULL, offsite_access_key_id = NULL,
           offsite_secret_encrypted = NULL, offsite_secret_iv = NULL`,
      );
      await offsite().updateConfig({ secretAccessKey: 'env-shape-secret' }, USER);
      expect((await offsite().settings()).secretAccessKey).toBe('env-shape-secret');

      useKeys(NEW, OLD);
      const report = await rekeyCredentials(pool, { apply: true });
      const rows = report.tables.filter((t) => t.table === 'backup_config');
      expect(rows.reduce((n, t) => n + t.rekeyed, 0)).toBe(1);
      expect(rows.reduce((n, t) => n + t.unreadable, 0)).toBe(0);

      // The old key is gone: the secret still opens through the service.
      useKeys(NEW);
      expect((await offsite().settings()).secretAccessKey).toBe('env-shape-secret');
    } finally {
      envKeys.forEach((k, i) => {
        if (savedEnv[i] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[i];
      });
    }
  });

  it('leaves a credential no key can read untouched and reports it', async () => {
    useKeys(NEW);
    const stray = randomBytes(32).toString('base64');
    useKeys(stray);
    await credentials.setCredential(ITEMS[1]!, USER, { kind: 'bearer', token: 'lost' });
    const { rows: [lost] } = await pool.query<{ encrypted_payload: string }>(
      `SELECT encrypted_payload FROM item_credential WHERE item_id = $1`,
      [ITEMS[1]],
    );
    useKeys(NEW);
    const report = await rekeyCredentials(pool, { apply: true });
    expect(report.done).toBe(false);
    expect(report.tables.find((t) => t.table === 'item_credential')?.unreadable).toBe(1);
    const { rows: [after] } = await pool.query<{ encrypted_payload: string }>(
      `SELECT encrypted_payload FROM item_credential WHERE item_id = $1`,
      [ITEMS[1]],
    );
    expect(after!.encrypted_payload).toBe(lost!.encrypted_payload);
  });
});
