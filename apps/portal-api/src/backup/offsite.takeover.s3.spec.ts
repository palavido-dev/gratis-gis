// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Key rotation and folder take-over on a real S3 server. Portal A uploads,
 * rotates its signing key and uploads again; portal B, restored from A
 * with A's verify keys, is refused until it takes the folder over, after
 * which A's retention removes nothing and B's removes A's old copies
 * through the kept verify keys. Without A's verify keys B sets A's copies
 * aside and deletes none of them. Run it with MinIO or Silo:
 *
 *   S3_TEST_ENDPOINT=http://127.0.0.1:59000 \
 *   S3_TEST_ACCESS_KEY=minioadmin S3_TEST_SECRET_KEY=minioadmin \
 *   pnpm jest offsite.takeover
 *
 * Skipped unless S3_TEST_ENDPOINT is set.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

import { _resetKeyCacheForTests } from '../items/credential-cipher.js';
import { emptyConfigRow, makePrisma, type Row } from '../testing/offsite-fixtures.js';
import type { BackupService } from './backup.service.js';
import { generateOffsiteKeyPair } from './offsite-crypto.js';
import { OffsiteService } from './offsite.service.js';

const ENDPOINT = process.env.S3_TEST_ENDPOINT;
const d = ENDPOINT ? describe : describe.skip;
const ACCESS = process.env.S3_TEST_ACCESS_KEY ?? 'test';
const SECRET = process.env.S3_TEST_SECRET_KEY ?? 'testsecret';
const DAY = 24 * 60 * 60 * 1000;
const INSTALL = '0f1e2d3c-aaaa-4bbb-8ccc-000000000001';

const ENV_KEYS = [
  'BACKUP_OFFSITE_ENABLED',
  'BACKUP_OFFSITE_ENDPOINT',
  'BACKUP_OFFSITE_BUCKET',
  'BACKUP_OFFSITE_PREFIX',
  'BACKUP_OFFSITE_ACCESS_KEY_ID',
  'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
  'BACKUP_OFFSITE_PUBLIC_KEY',
  'BACKUP_OFFSITE_RETENTION_DAYS',
  'BACKUP_OFFSITE_ALLOW_HTTP',
  'BACKUP_OFFSITE_ALLOW_LOCAL_ENDPOINT',
  'BACKUP_OFFSITE_MAX_UPLOAD_HOURS',
  'CREDENTIAL_ENCRYPTION_KEY',
];

function stamp(ageDays: number): string {
  return new Date(Date.now() - ageDays * DAY).toISOString().replace(/[:.]/g, '-').replace('Z', '');
}

d('scratch: rotation and take-over on a real store', () => {
  const bucket = `offsite-s3-${randomUUID().slice(0, 8)}`;
  const saved: Record<string, string | undefined> = {};
  let raw: S3Client;
  let dir: string;
  let runs: Row[];
  let svc: OffsiteService;
  let key: ReturnType<typeof generateOffsiteKeyPair>;
  // Bigger than one part so the multipart path is used on a real server.
  const archive = randomBytes(6 * 1024 * 1024 + 123);

  async function keys(): Promise<string[]> {
    const out = await raw.send(new ListObjectsV2Command({ Bucket: bucket }));
    return (out.Contents ?? []).map((o) => o.Key!).sort();
  }
  function addRun(id: string, ageDays: number) {
    const filename = `backup-${stamp(ageDays)}-${randomBytes(4).toString('hex')}.tar.gz`;
    fs.writeFileSync(path.join(dir, filename), archive);
    runs.push({
      id,
      status: 'succeeded',
      filename,
      archiveDirectory: dir,
      startedAt: new Date(Date.now() - ageDays * DAY),
      offsiteStatus: null,
      offsiteStartedAt: null,
      offsiteFinishedAt: null,
      offsiteHeartbeatAt: null,
    });
    return filename;
  }
  async function runUpload(id: string) {
    const handle = await svc.startUpload(id);
    await handle?.done;
  }

  beforeAll(async () => {
    raw = new S3Client({
      endpoint: ENDPOINT!,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
    });
    await raw.send(new CreateBucketCommand({ Bucket: bucket }));
  });

  afterAll(() => raw?.destroy());

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    key = generateOffsiteKeyPair();
    Object.assign(process.env, {
      BACKUP_OFFSITE_ENABLED: 'true',
      BACKUP_OFFSITE_ENDPOINT: ENDPOINT!,
      BACKUP_OFFSITE_BUCKET: bucket,
      BACKUP_OFFSITE_ACCESS_KEY_ID: ACCESS,
      BACKUP_OFFSITE_SECRET_ACCESS_KEY: SECRET,
      BACKUP_OFFSITE_PUBLIC_KEY: key.publicKey.text,
      BACKUP_OFFSITE_ALLOW_HTTP: 'true',
      BACKUP_OFFSITE_ALLOW_LOCAL_ENDPOINT: 'true',
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    });
    delete process.env.BACKUP_OFFSITE_RETENTION_DAYS;
    delete process.env.BACKUP_OFFSITE_PREFIX;
    delete process.env.BACKUP_OFFSITE_MAX_UPLOAD_HOURS;
    _resetKeyCacheForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-offsite-s3-'));
    runs = [];
    const configRow = { ...emptyConfigRow(), offsiteInstallId: INSTALL };
    const backup = {
      configRow: jest.fn(async () => configRow),
      getConfig: jest.fn(async () => ({ archiveDirectory: dir })),
      onRunSucceeded: jest.fn(),
    } as unknown as BackupService;
    const notice = { announceOffsite: jest.fn().mockResolvedValue(true) };
    svc = new OffsiteService(makePrisma(runs, configRow) as never, backup, notice as never);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rotation keeps old copies verified; take-over hands retention to the new install', async () => {
    process.env.BACKUP_OFFSITE_PREFIX = `tk-${randomUUID().slice(0, 6)}/`;
    process.env.BACKUP_OFFSITE_RETENTION_DAYS = '30';
    const a1 = addRun('a1', 45);
    await runUpload('a1');
    expect(runs[0]!.offsiteStatus).toBe('succeeded');
    await svc.replaceSigningKey('admin');
    const a2 = addRun('a2', 40);
    await runUpload('a2');
    expect(runs[1]!.offsiteStatus).toBe('succeeded');
    // a1 (older key) is older than retention and not newest: removed only if still verified.
    const listA = (await keys()).filter((k) => k.includes('archives/'));
    expect(listA.some((k) => k.includes(a1))).toBe(false);
    expect(listA.some((k) => k.includes(a2))).toBe(true);

    // Portal B: new install id, same folder, keeps A's verify keys (as the restore script does).
    const rowA = await (svc as unknown as { backup: BackupService }).backup.configRow();
    const rowB = {
      ...emptyConfigRow(),
      offsiteInstallId: '0f1e2d3c-bbbb-4bbb-8ccc-000000000002',
      offsitePreviousVerifyKeys: [rowA.offsiteVerifyKey, ...(rowA.offsitePreviousVerifyKeys ?? [])],
    };
    const runsB: Row[] = [];
    const backupB = {
      configRow: jest.fn(async () => rowB),
      getConfig: jest.fn(async () => ({ archiveDirectory: dir })),
      onRunSucceeded: jest.fn(),
    } as unknown as BackupService;
    const svcB = new OffsiteService(makePrisma(runsB, rowB) as never, backupB, {
      announceOffsite: jest.fn().mockResolvedValue(true),
    } as never);
    const fname = `backup-${stamp(1)}-${randomBytes(4).toString('hex')}.tar.gz`;
    fs.writeFileSync(path.join(dir, fname), archive);
    runsB.push({
      id: 'b1',
      status: 'succeeded',
      filename: fname,
      archiveDirectory: dir,
      startedAt: new Date(Date.now() - DAY),
      offsiteStatus: null,
      offsiteStartedAt: null,
      offsiteFinishedAt: null,
      offsiteHeartbeatAt: null,
    });
    await (
      await svcB.startUpload('b1')
    )?.done;
    expect(runsB[0]!.offsiteStatus).toBe('failed');
    expect(String(runsB[0]!.offsiteError)).toMatch(/0f1e2d3c|another|owns|belongs/i);
    await expect(svcB.takeOverFolder('wrongwro')).rejects.toThrow();
    expect(await svcB.takeOverFolder('0f1e2d3c')).toEqual({ previousOwner: '0f1e2d3c' });
    runsB[0]!.offsiteStatus = 'failed';
    await (
      await svcB.startUpload('b1')
    )?.done;
    expect(runsB[0]!.offsiteStatus).toBe('succeeded');
    // A no longer owns the folder: its retention removes nothing.
    process.env.BACKUP_OFFSITE_RETENTION_DAYS = '1';
    expect(await svc.enforceRetention(await svc.settings())).toBe(0);
    // B's own upload ran its retention (1 day) after it took the folder:
    // a2 (A's, verified through the kept keys, 40 days) went, b1 (newest)
    // stays, and a second pass has nothing left to remove.
    expect(await svcB.enforceRetention(await svcB.settings())).toBe(0);
    const after = (await keys()).filter((k) => k.includes('archives/'));
    expect(after.some((k) => k.includes(a2))).toBe(false);
    expect(after.some((k) => k.includes(fname))).toBe(true);
  });

  it('a B without A verify keys sets A copies aside and deletes none of them', async () => {
    process.env.BACKUP_OFFSITE_PREFIX = `tk2-${randomUUID().slice(0, 6)}/`;
    process.env.BACKUP_OFFSITE_RETENTION_DAYS = '1';
    const a1 = addRun('a1', 10);
    await runUpload('a1');
    const rowB = { ...emptyConfigRow(), offsiteInstallId: '0f1e2d3c-bbbb-4bbb-8ccc-000000000003' };
    const runsB: Row[] = [];
    const notice = { announceOffsite: jest.fn().mockResolvedValue(true) };
    const backupB = {
      configRow: jest.fn(async () => rowB),
      getConfig: jest.fn(async () => ({ archiveDirectory: dir })),
      onRunSucceeded: jest.fn(),
    } as unknown as BackupService;
    const svcB = new OffsiteService(makePrisma(runsB, rowB) as never, backupB, notice as never);
    await svcB.takeOverFolder('0f1e2d3c');
    const fname = `backup-${stamp(0)}-${randomBytes(4).toString('hex')}.tar.gz`;
    fs.writeFileSync(path.join(dir, fname), archive);
    runsB.push({
      id: 'b1',
      status: 'succeeded',
      filename: fname,
      archiveDirectory: dir,
      startedAt: new Date(),
      offsiteStatus: null,
      offsiteStartedAt: null,
      offsiteFinishedAt: null,
      offsiteHeartbeatAt: null,
    });
    await (
      await svcB.startUpload('b1')
    )?.done;
    expect(runsB[0]!.offsiteStatus).toBe('succeeded');
    const after = (await keys()).filter((k) => k.includes('archives/'));
    expect(after.some((k) => k.includes(a1))).toBe(true);
    expect(notice.announceOffsite.mock.calls.map((c) => c[1]?.kind)).toContain('offsite_set_aside');
  });
});
