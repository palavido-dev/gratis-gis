// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * StorageService against a real S3 server, for the org-named key
 * layout (`<kind>/o/<orgId>/<id>`). A mock client cannot show that the
 * bucket policy still lets anonymous viewers read public images under
 * nested keys, that presigned and multipart uploads land there, or that
 * GDAL's /vsis3/ opens them. Run it with MinIO:
 *
 *   minio server /tmp/minio-data --address 127.0.0.1:59000 &
 *   S3_TEST_ENDPOINT=http://127.0.0.1:59000 \
 *   S3_TEST_ACCESS_KEY=minioadmin S3_TEST_SECRET_KEY=minioadmin \
 *   pnpm jest storage.s3
 *
 * The GDAL case also needs `gdal_create` and `gdalinfo` on PATH and is
 * skipped without them. Skipped entirely unless S3_TEST_ENDPOINT is set.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';

import { ObjectKeyRefusedError, parseObjectKey } from './object-keys.js';
import { StorageService } from './storage.service.js';

const ENDPOINT = process.env.S3_TEST_ENDPOINT;
const d = ENDPOINT ? describe : describe.skip;
const ACCESS = process.env.S3_TEST_ACCESS_KEY ?? 'test';
const SECRET = process.env.S3_TEST_SECRET_KEY ?? 'testsecret';
const MIB = 1024 * 1024;

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const A = { orgId: ORG_A } as const;
const B = { orgId: ORG_B } as const;

function hasGdal(): boolean {
  try {
    execFileSync('gdalinfo', ['--version'], { stdio: 'ignore' });
    execFileSync('gdal_create', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function readAll(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks);
}

function sha(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

d('StorageService against a real S3 server', () => {
  const bucket = `storage-s3-${randomUUID().slice(0, 8)}`;
  let storage: StorageService;
  let raw: S3Client;

  beforeAll(async () => {
    const env: Record<string, string> = {
      MINIO_ENDPOINT: ENDPOINT!,
      MINIO_ACCESS_KEY: ACCESS,
      MINIO_SECRET_KEY: SECRET,
      MINIO_BUCKET: bucket,
    };
    const cfg = {
      get: (k: string, dflt?: unknown) => env[k] ?? dflt,
    } as unknown as ConfigService;
    storage = new StorageService(cfg);
    await storage.onModuleInit();
    raw = new S3Client({
      endpoint: ENDPOINT!,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
    });
  });

  afterAll(() => {
    raw?.destroy();
  });

  async function presignAndPut(
    kind: 'item-thumb' | 'user-avatar' | 'item-file',
    body: Buffer,
    contentType: string,
  ) {
    const p = await storage.presignUpload(kind, A, contentType, body.length);
    const res = await fetch(p.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType, 'Content-Length': String(body.length) },
      body,
    });
    return { p, res };
  }

  it('presigned uploads land under the org-named key', async () => {
    const body = randomBytes(2048);
    const { p, res } = await presignAndPut('item-thumb', body, 'image/png');
    expect(res.status).toBe(200);
    expect(p.key.startsWith(`item-thumb/o/${ORG_A}/`)).toBe(true);
    expect(parseObjectKey(p.key)).toMatchObject({ kind: 'item-thumb', orgId: ORG_A });
    expect(await storage.headObjectSize(p.key, A)).toBe(body.length);
  });

  it('anonymous GET reads public images under nested keys', async () => {
    for (const kind of ['item-thumb', 'user-avatar'] as const) {
      const body = randomBytes(1024);
      const { p, res } = await presignAndPut(kind, body, 'image/png');
      expect(res.status).toBe(200);
      expect(p.publicUrl).toBe(`${ENDPOINT}/${bucket}/${p.key}`);
      const get = await fetch(p.publicUrl);
      expect(get.status).toBe(200);
      expect(sha(Buffer.from(await get.arrayBuffer()))).toBe(sha(body));
    }
  });

  it('anonymous GET is still refused on private kinds under nested keys', async () => {
    const body = randomBytes(1024);
    const { p, res } = await presignAndPut('item-file', body, 'application/pdf');
    expect(res.status).toBe(200);
    expect(p.publicUrl.startsWith('/api/portal/storage/private/item-file/')).toBe(true);
    const direct = await fetch(`${ENDPOINT}/${bucket}/${p.key}`);
    expect(direct.status).toBe(403);
  });

  it('a presigned PUT with a different content type or size is refused', async () => {
    const body = randomBytes(1024);
    const p = await storage.presignUpload('item-thumb', A, 'image/png', body.length);
    const wrongType = await fetch(p.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/html', 'Content-Length': String(body.length) },
      body,
    });
    expect(wrongType.status).toBe(403);
    const bigger = randomBytes(4096);
    const wrongSize = await fetch(p.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(bigger.length) },
      body: bigger,
    });
    expect(wrongSize.status).toBeGreaterThanOrEqual(400);
    expect(await storage.objectExists(p.key, A)).toBe(false);
  });

  it('multipart upload through presigned part URLs completes under a nested key', async () => {
    const { key } = await storage.uploadBuffer('item-tile-layer', A, Buffer.from('seed'));
    // A fresh key of the same kind and org, as the tile-layer upload builds.
    const target = key.replace(/[^/]+$/, randomUUID());
    expect(target.startsWith(`item-tile-layer/o/${ORG_A}/`)).toBe(true);
    const uploadId = await storage.createMultipartUpload(target, A);
    const parts = [randomBytes(5 * MIB), randomBytes(MIB + 17)];
    for (const [i, part] of parts.entries()) {
      const url = await storage.presignUploadPart(target, A, uploadId, i + 1, part.length, 300);
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Length': String(part.length) },
        body: part,
      });
      expect(res.status).toBe(200);
    }
    const listed = await storage.listUploadedParts(target, A, uploadId);
    expect(listed.map((p) => p.size)).toEqual(parts.map((p) => p.length));
    await storage.completeMultipartUpload(target, A, uploadId, listed);
    const whole = Buffer.concat(parts);
    expect(await storage.headObjectSize(target, A)).toBe(whole.length);
    const got = await storage.streamObject(target, A);
    expect(sha(await readAll(got.body))).toBe(sha(whole));
    const ranged = await storage.streamObject(target, A, 'bytes=10-19');
    expect(ranged.statusCode).toBe(206);
    expect((await readAll(ranged.body)).equals(whole.subarray(10, 20))).toBe(true);
  });

  it('lists open multipart uploads under a prefix', async () => {
    // MinIO and Silo answer ListMultipartUploads with nothing for a
    // prefix that is not a whole key, so the open import upload count
    // must not rely on the server filtering by prefix.
    const prefix = `ingest-upload/o/${ORG_A}/${randomUUID()}/`;
    const mine = `${prefix}10b-${randomUUID()}`;
    const other = `ingest-upload/o/${ORG_B}/${randomUUID()}/10b-${randomUUID()}`;
    const idMine = await storage.createMultipartUpload(mine, A);
    const idOther = await storage.createMultipartUpload(other, B);
    try {
      expect(await storage.listMultipartUploadsUnder(prefix, A)).toEqual([mine]);
      const all = await storage.listMultipartUploadsUnder('ingest-upload/', {
        system: 'test',
      });
      expect(all).toEqual(expect.arrayContaining([mine, other]));
    } finally {
      await storage.abortMultipartUpload(mine, A, idMine);
      await storage.abortMultipartUpload(other, B, idOther);
    }
    expect(await storage.listMultipartUploadsUnder(prefix, A)).toEqual([]);
  });

  it('refuses every call for a key that names another organization', async () => {
    const { key } = await storage.uploadBuffer('item-file', A, Buffer.from('org a only'));
    await expect(storage.streamObject(key, B)).rejects.toBeInstanceOf(ObjectKeyRefusedError);
    await expect(storage.headObjectSize(key, B)).rejects.toBeInstanceOf(ObjectKeyRefusedError);
    await expect(storage.vsis3Path(key, B)).rejects.toBeInstanceOf(ObjectKeyRefusedError);
    await expect(storage.createMultipartUpload(key, B)).rejects.toBeInstanceOf(
      ObjectKeyRefusedError,
    );
    await expect(storage.deleteObject(key, B)).rejects.toBeInstanceOf(ObjectKeyRefusedError);
    expect(await storage.objectExists(key, A)).toBe(true);
    expect(await storage.deleteObject(key, A)).toBe(true);
    expect(await storage.objectExists(key, A)).toBe(false);
  });

  it('still reads and deletes a file under the older flat key', async () => {
    const key = `item-file/${randomUUID()}`;
    const body = Buffer.from('written before the upgrade');
    await raw.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
    const got = await storage.streamObject(key, A);
    expect((await readAll(got.body)).equals(body)).toBe(true);
    expect(await storage.deleteObject(key, A)).toBe(true);
  });

  (hasGdal() ? it : it.skip)('GDAL /vsis3/ opens a raster under a nested key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-s3-'));
    try {
      const tif = join(dir, 'tiny.tif');
      execFileSync('gdal_create', [
        '-of',
        'GTiff',
        '-outsize',
        '16',
        '16',
        '-bands',
        '1',
        '-burn',
        '7',
        '-a_srs',
        'EPSG:4326',
        '-a_ullr',
        '0',
        '1',
        '1',
        '0',
        tif,
      ]);
      const { key } = await storage.uploadLocalFile('item-tile-layer', A, tif, 'image/tiff');
      expect(key.startsWith(`item-tile-layer/o/${ORG_A}/`)).toBe(true);
      const path = await storage.vsis3Path(key, A);
      const { endpoint, accessKeyId, secretAccessKey } = storage.vsis3Config();
      const url = new URL(endpoint);
      const out = execFileSync('gdalinfo', ['-json', '-stats', path], {
        env: {
          ...process.env,
          AWS_S3_ENDPOINT: url.host,
          AWS_HTTPS: url.protocol === 'https:' ? 'YES' : 'NO',
          AWS_VIRTUAL_HOSTING: 'FALSE',
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
          GDAL_PAM_ENABLED: 'NO',
        },
      }).toString();
      const info = JSON.parse(out) as { size: number[]; bands: Array<{ mean?: number }> };
      expect(info.size).toEqual([16, 16]);
      expect(info.bands[0]?.mean).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
