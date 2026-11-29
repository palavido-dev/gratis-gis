// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * OffsiteService against a real S3 server: multipart upload of a sealed
 * copy, its signed sidecar and folder marker, upload again, retention and
 * a wrong secret. The fake store used by offsite.service.spec.ts cannot
 * show that a real server accepts the Content-MD5 parts, returns the
 * ETags the code checks, or lists the objects retention walks. Run it
 * with MinIO or Silo:
 *
 *   minio server /tmp/minio-data --address 127.0.0.1:59000 &
 *   S3_TEST_ENDPOINT=http://127.0.0.1:59000 \
 *   S3_TEST_ACCESS_KEY=minioadmin S3_TEST_SECRET_KEY=minioadmin \
 *   pnpm jest offsite.s3
 *
 * Skipped unless S3_TEST_ENDPOINT is set.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

import { _resetKeyCacheForTests } from '../items/credential-cipher.js';
import { emptyConfigRow, makePrisma, type Row } from '../testing/offsite-fixtures.js';
import type { BackupService } from './backup.service.js';
import { generateOffsiteKeyPair, unsealStream } from './offsite-crypto.js';
import { OffsiteService } from './offsite.service.js';

const ENDPOINT = process.env.S3_TEST_ENDPOINT;
const d = ENDPOINT ? describe : describe.skip;
const ACCESS = process.env.S3_TEST_ACCESS_KEY ?? 'test';
const SECRET = process.env.S3_TEST_SECRET_KEY ?? 'testsecret';
const DAY = 24 * 60 * 60 * 1000;
const INSTALL = '0f1e2d3c-aaaa-4bbb-8ccc-000000000001';
const PREFIX = 'gratisgis-0f1e2d3c/';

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

async function collect(it: AsyncIterable<unknown>): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const b of it) out.push(Buffer.from(b as Buffer));
  return Buffer.concat(out);
}

d('OffsiteService against a real S3 server', () => {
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
  async function body(k: string): Promise<Buffer> {
    const out = await raw.send(new GetObjectCommand({ Bucket: bucket, Key: k }));
    return collect(out.Body as Readable);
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

  it('uploads a sealed multipart copy, a signed sidecar and a folder marker', async () => {
    const name = addRun('run-up1', 1);
    await runUpload('run-up1');
    const run = runs[0]!;
    expect(run.offsiteStatus).toBe('succeeded');
    const objectKey = `${PREFIX}archives/${name}.enc`;
    expect(run.offsiteKey).toBe(objectKey);
    const present = await keys();
    expect(present).toEqual(
      expect.arrayContaining([objectKey, `${objectKey}.json`, `${PREFIX}gratisgis-install.json`]),
    );
    const stored = await body(objectKey);
    expect(stored.length).toBe(Number(run.offsiteBytes));
    expect(stored.includes(archive.subarray(1000, 1064))).toBe(false);
    const plain = await collect(unsealStream(Readable.from([stored]), key));
    expect(plain.equals(archive)).toBe(true);
    const sidecar = JSON.parse((await body(`${objectKey}.json`)).toString()) as Record<
      string,
      unknown
    >;
    expect(sidecar).toMatchObject({ format: 'GROF1', installId: INSTALL });
  });

  it('upload again reuses a complete signed copy, then goes up as -r2 when the sidecar is gone', async () => {
    const name = addRun('run-re1', 1);
    await runUpload('run-re1');
    const base = `${PREFIX}archives/${name}.enc`;
    const first = { ...runs[0]! };
    runs[0]!.offsiteStatus = 'failed';
    await runUpload('run-re1');
    expect(runs[0]!.offsiteStatus).toBe('succeeded');
    expect(runs[0]!.offsiteKey).toBe(base);
    expect(runs[0]!.offsiteSha256).toBe(first.offsiteSha256);
    expect(await keys()).not.toContain(base.replace('.tar.gz', '-r2.tar.gz'));

    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    await raw.send(new DeleteObjectCommand({ Bucket: bucket, Key: `${base}.json` }));
    runs[0]!.offsiteStatus = 'failed';
    await runUpload('run-re1');
    const second = base.replace('.tar.gz', '-r2.tar.gz');
    expect(runs[0]!.offsiteStatus).toBe('succeeded');
    expect(runs[0]!.offsiteKey).toBe(second);
    const present = await keys();
    expect(present).toContain(second);
    expect(present).toContain(`${second}.json`);
    expect(present).not.toContain(base);
    const plain = await collect(unsealStream(Readable.from([await body(second)]), key));
    expect(plain.equals(archive)).toBe(true);
  });

  it('retention removes older copies and keeps the newest good one', async () => {
    process.env.BACKUP_OFFSITE_PREFIX = `ret-${randomUUID().slice(0, 6)}/`;
    process.env.BACKUP_OFFSITE_RETENTION_DAYS = '30';
    const oldName = addRun('run-ret1', 50);
    const newName = addRun('run-ret2', 40);
    await runUpload('run-ret1');
    await runUpload('run-ret2');
    const present = (await keys()).filter((k) => k.includes('archives/'));
    const mine = (n: string) => present.some((k) => k.includes(n));
    expect(mine(newName)).toBe(true);
    expect(mine(oldName)).toBe(false);
  });

  it('a wrong secret marks the copy failed and leaves the local archive', async () => {
    process.env.BACKUP_OFFSITE_SECRET_ACCESS_KEY = 'not-the-secret-0000';
    const name = addRun('run-bad1', 1);
    await runUpload('run-bad1');
    expect(runs[0]!.offsiteStatus).toBe('failed');
    expect(fs.existsSync(path.join(dir, name))).toBe(true);
    expect(String(runs[0]!.offsiteError)).not.toContain('not-the-secret-0000');
  });
});
