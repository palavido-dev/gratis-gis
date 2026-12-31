// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { PresignUploadDto } from './storage.controller.js';
import { StorageService } from './storage.service.js';
import { systemOwner } from './object-keys.js';

const OWNER = { orgId: '00000000-0000-4000-8000-0000000000cc' };

/**
 * The presign size guard, end to end.
 *
 * `sizeBytes` was optional "so older clients keep working", and four
 * call sites in our own web app were the older clients: they left it
 * out, so the per-kind cap never applied to them and the presigned PUT
 * carried no Content-Length condition. The guard is only a guard when
 * every request declares a size, so this pins the three pieces that
 * make it one: the DTO refuses a request without a size, the service
 * refuses an over-cap size, and the URL it signs binds the size so the
 * PUT cannot send more than what was checked.
 *
 * Signing needs no network: SigV4 is arithmetic over the request, so a
 * service built from default config produces a real URL to inspect.
 */
function service(): StorageService {
  const cfg = {
    get: <T>(_key: string, fallback?: T) => fallback,
  } as unknown as ConfigService;
  const svc = new StorageService(cfg);
  // Skip the bucket bootstrap; the test never talks to MinIO.
  (svc as unknown as { bootstrapped: boolean }).bootstrapped = true;
  return svc;
}

function signedHeaders(url: string): string[] {
  const value = new URL(url).searchParams.get('X-Amz-SignedHeaders');
  return value ? value.split(';') : [];
}

describe('PresignUploadDto', () => {
  it('refuses a request that leaves the size out', async () => {
    const dto = plainToInstance(PresignUploadDto, {
      kind: 'item-thumb',
      contentType: 'image/png',
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toEqual(['sizeBytes']);
  });

  it('refuses a negative or fractional size', async () => {
    for (const sizeBytes of [-1, 1.5]) {
      const dto = plainToInstance(PresignUploadDto, {
        kind: 'item-thumb',
        contentType: 'image/png',
        sizeBytes,
      });
      const errors = await validate(dto);
      expect(errors.map((e) => e.property)).toEqual(['sizeBytes']);
    }
  });

  it('accepts a complete request', async () => {
    const dto = plainToInstance(PresignUploadDto, {
      kind: 'feature-attachment',
      contentType: 'application/pdf',
      sizeBytes: 1024,
    });
    await expect(validate(dto)).resolves.toEqual([]);
  });
});

describe('StorageService.presignUpload size guard', () => {
  it('refuses an over-cap size with the cap in the message', async () => {
    // 5 MB is the thumbnail cap.
    await expect(
      service().presignUpload('item-thumb', OWNER, 'image/png', 5 * 1024 * 1024 + 1),
    ).rejects.toThrow(/too large.*5 MB/);
  });

  it('applies the per-kind cap, not one global number', async () => {
    // 6 MB is over the thumbnail cap and well under the attachment one.
    const six = 6 * 1024 * 1024;
    await expect(
      service().presignUpload('item-thumb', OWNER, 'image/png', six),
    ).rejects.toThrow(/too large/);
    await expect(
      service().presignUpload('feature-attachment', OWNER, 'image/png', six),
    ).resolves.toMatchObject({ maxBytes: 25 * 1024 * 1024 });
  });

  it('refuses a size that is not a real byte count', async () => {
    await expect(
      service().presignUpload('item-thumb', OWNER, 'image/png', -1),
    ).rejects.toThrow('Invalid upload size.');
    await expect(
      service().presignUpload('item-thumb', OWNER, 'image/png', Number.NaN),
    ).rejects.toThrow('Invalid upload size.');
  });

  it('signs the size into the URL, so the PUT cannot exceed it', async () => {
    // A header in X-Amz-SignedHeaders is part of the signature: a PUT
    // whose Content-Length differs from the presigned one fails the
    // signature check at the bucket. Without this the size check above
    // would only be advice.
    const { uploadUrl, contentType } = await service().presignUpload('item-file', OWNER,
      'application/zip',
      4096,
    );
    expect(signedHeaders(uploadUrl)).toContain('content-length');
    // The type is signed too, so a PUT cannot swap image/png for
    // text/html on a public prefix.
    expect(signedHeaders(uploadUrl)).toContain('content-type');
    expect(contentType).toBe('application/zip');
  });

  it('accepts an empty file, which is a legitimate zero', async () => {
    await expect(
      service().presignUpload('item-file', OWNER, 'text/plain', 0),
    ).resolves.toMatchObject({ key: expect.stringMatching(/^item-file\/o\//) });
  });
});

describe('StorageService.presignUploadPart', () => {
  it('signs the part length, so a part PUT cannot carry more bytes', async () => {
    const url = await service().presignUploadPart(
      'ingest-upload/u/k',
      systemOwner('test'),
      'upload-1',
      3,
      16 * 1024 * 1024,
      3600,
    );
    expect(signedHeaders(url)).toContain('content-length');
    const params = new URL(url).searchParams;
    expect(params.get('partNumber')).toBe('3');
    expect(params.get('uploadId')).toBe('upload-1');
    // A browser cannot add checksum headers, so none may be signed.
    expect(signedHeaders(url).filter((h) => h.includes('checksum'))).toEqual([]);
    expect([...params.keys()].filter((k) => k.toLowerCase().includes('checksum'))).toEqual([]);
  });
});

describe('unused upload grant cap (#1236)', () => {
  const asked = (n: number) => ({ $queryRaw: jest.fn(async () => [{ n }]) });

  it('refuses a presign once a person holds the cap of unused grants', async () => {
    const { assertGrantRate, MAX_UNUSED_GRANTS_PER_HOUR } = await import('./key-ownership.js');
    await expect(
      assertGrantRate(asked(MAX_UNUSED_GRANTS_PER_HOUR) as never, 'feature-attachment', 'u1'),
    ).rejects.toThrow(/Too many uploads/);
  });

  it('allows a presign under the cap, and skips kinds that hold no grant', async () => {
    const { assertGrantRate, MAX_UNUSED_GRANTS_PER_HOUR } = await import('./key-ownership.js');
    await expect(
      assertGrantRate(asked(MAX_UNUSED_GRANTS_PER_HOUR - 1) as never, 'feature-attachment', 'u1'),
    ).resolves.toBeUndefined();
    const full = asked(MAX_UNUSED_GRANTS_PER_HOUR);
    await expect(assertGrantRate(full as never, 'map-icon' as never, 'u1')).resolves.toBeUndefined();
    expect(full.$queryRaw).not.toHaveBeenCalled();
  });

  it('counts only grants no stored object answers to, so registered uploads never add up', async () => {
    const { assertGrantRate } = await import('./key-ownership.js');
    const db = asked(0);
    await assertGrantRate(db as never, 'feature-attachment', 'u1');
    const sql = (db.$queryRaw.mock.calls[0] as unknown as [{ sql?: string; strings?: string[] }])[0];
    const text = (sql.sql ?? (sql.strings ?? []).join('?')).replace(/\s+/g, ' ');
    expect(text).toMatch(/NOT EXISTS \(SELECT 1 FROM storage_object o WHERE o\.key = g\.key\)/);
    expect(text).toMatch(/g\.created_at >=/);
  });

  it('tells a refused client when to retry', async () => {
    const { StorageController } = await import('./storage.controller.js');
    const { MAX_UNUSED_GRANTS_PER_HOUR, GRANT_RETRY_AFTER_SECONDS } = await import('./key-ownership.js');
    const c = new StorageController(
      {} as never,
      asked(MAX_UNUSED_GRANTS_PER_HOUR) as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const res = { setHeader: jest.fn() };
    await expect(
      c.presignUpload(
        { id: 'u1', orgRole: 'viewer', capabilities: new Set() } as never,
        { kind: 'feature-attachment', contentType: 'image/jpeg', sizeBytes: 10 } as never,
        res as never,
      ),
    ).rejects.toThrow(/Too many uploads/);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', String(GRANT_RETRY_AFTER_SECONDS));
  });
});

describe('open upload byte limit over a long import', () => {
  it('lets 400 GB go through one file after another, because each finished upload frees its bytes', async () => {
    const { assertLargeGrantRoom, recordUploadGrant, releaseUploadGrant } = await import('./key-ownership.js');
    const rows = new Map<string, { sizeBytes: bigint; expiresAt: Date }>();
    const db = {
      storageUploadGrant: {
        aggregate: jest.fn(async () => ({
          _sum: { sizeBytes: [...rows.values()].reduce((n, r) => n + r.sizeBytes, 0n) },
        })),
        findFirst: jest.fn(async () => ({ expiresAt: [...rows.values()][0]?.expiresAt ?? new Date() })),
        count: jest.fn(async () => 0),
        create: jest.fn(async ({ data }: { data: { key: string; sizeBytes: bigint; expiresAt: Date } }) => {
          rows.set(data.key, data);
          return {};
        }),
        updateMany: jest.fn(async ({ where, data }: { where: { key: string }; data: { sizeBytes: bigint } }) => {
          const r = rows.get(where.key);
          if (r) r.sizeBytes = data.sizeBytes;
          return { count: r ? 1 : 0 };
        }),
        deleteMany: jest.fn(async () => ({})),
      },
    };
    const GB = 1024 ** 3;
    for (let i = 0; i < 50; i += 1) {
      const key = `item-tile-layer/f${i}`;
      await assertLargeGrantRoom(db as never, 'item-tile-layer', 'u1', 8 * GB, {});
      await recordUploadGrant(db as never, 'item-tile-layer', key, 'u1', { sizeBytes: 8 * GB, ttlMs: 24 * 3600_000 });
      await releaseUploadGrant(db as never, key);
    }
    expect(rows.size).toBe(50);
  });

  it('takes the waiting time from an upload that still holds bytes, not a freed one', async () => {
    const { assertLargeGrantRoom } = await import('./key-ownership.js');
    const GB = 1024 ** 3;
    const soonFreed = { sizeBytes: 0n, expiresAt: new Date(Date.now() + 3 * 60_000) };
    const lateOpen = { sizeBytes: BigInt(96 * GB), expiresAt: new Date(Date.now() + 20 * 3600_000) };
    const rows = [soonFreed, lateOpen];
    const db = {
      storageUploadGrant: {
        aggregate: jest.fn(async () => ({ _sum: { sizeBytes: lateOpen.sizeBytes } })),
        findFirst: jest.fn(async ({ where }: { where: { sizeBytes?: { gt: number } } }) => {
          const live = rows.filter((r) => (where.sizeBytes ? r.sizeBytes > BigInt(where.sizeBytes.gt) : true));
          live.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
          return live[0] ? { expiresAt: live[0].expiresAt } : null;
        }),
      },
    };
    const err = await assertLargeGrantRoom(db as never, 'item-tile-layer', 'u1', 8 * GB, {}).catch((e) => e);
    expect(err.message).toMatch(/try again in about 20 hours/);
    expect(err.retryAfterSeconds).toBeGreaterThan(19 * 3600);
  });

  it('refuses while uploads are open, and the message gives a real wait', async () => {
    const { assertLargeGrantRoom } = await import('./key-ownership.js');
    const GB = 1024 ** 3;
    const db = {
      storageUploadGrant: {
        aggregate: jest.fn(async () => ({ _sum: { sizeBytes: BigInt(96 * GB) } })),
        findFirst: jest.fn(async () => ({ expiresAt: new Date(Date.now() + 3 * 3600_000) })),
      },
    };
    const err = await assertLargeGrantRoom(db as never, 'item-tile-layer', 'u1', 8 * GB, {}).catch((e) => e);
    expect(err.message).toMatch(/try again in about 3 hours/);
    expect(err.message).toMatch(/frees its room at once/);
  });
});

describe('open upload byte limit', () => {
  const GB = 1024 ** 3;
  const dbWithOpen = (openBytes: number) => ({
    storageUploadGrant: {
      count: jest.fn(async () => 0),
      aggregate: jest.fn(async () => ({ _sum: { sizeBytes: BigInt(openBytes) } })),
      findFirst: jest.fn(async () => ({ expiresAt: new Date(Date.now() + 120_000) })),
    },
  });

  it('defaults to 100 GB, and reads the setting, 0 and off', async () => {
    const { maxOpenUploadBytes } = await import('./key-ownership.js');
    expect(maxOpenUploadBytes({})).toBe(100 * GB);
    expect(maxOpenUploadBytes({ GRATIS_MAX_OPEN_UPLOAD_GB: '250' })).toBe(250 * GB);
    expect(maxOpenUploadBytes({ GRATIS_MAX_OPEN_UPLOAD_GB: '0' })).toBeNull();
    expect(maxOpenUploadBytes({ GRATIS_MAX_OPEN_UPLOAD_GB: 'off' })).toBeNull();
    expect(maxOpenUploadBytes({ GRATIS_MAX_OPEN_UPLOAD_GB: 'abc' })).toBe(100 * GB);
  });

  it('refuses an upload that would pass the limit, in plain words, with a wait', async () => {
    const { assertLargeGrantRoom, GrantRateError } = await import('./key-ownership.js');
    const err = await assertLargeGrantRoom(dbWithOpen(95 * GB) as never, 'item-tile-layer', 'u1', 8 * GB, {}).catch((e) => e);
    expect(err).toBeInstanceOf(GrantRateError);
    expect(err.message).toMatch(/Finish or cancel an upload/);
    expect(err.message).toMatch(/try again in about 2 minutes/);
    expect(err.message).toMatch(/limit of 100 GB/);
    expect(err.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('lets an upload that fits through, counts only open uploads, and skips when off', async () => {
    const { assertLargeGrantRoom } = await import('./key-ownership.js');
    const db = dbWithOpen(90 * GB);
    await expect(assertLargeGrantRoom(db as never, 'item-tile-layer', 'u1', 8 * GB, {})).resolves.toBeUndefined();
    const where = (db.storageUploadGrant.aggregate.mock.calls[0] as unknown as [{ where: { expiresAt: { gt: Date } } }])[0].where;
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
    await expect(
      assertLargeGrantRoom(dbWithOpen(500 * GB) as never, 'item-tile-layer', 'u1', 8 * GB, { GRATIS_MAX_OPEN_UPLOAD_GB: 'off' }),
    ).resolves.toBeUndefined();
  });

  it('takes the person lock before checking, for large kinds only', async () => {
    const { withLargeGrantLock } = await import('./key-ownership.js');
    const tx = { storageUploadGrant: {}, $executeRaw: jest.fn(async () => 0) };
    const prisma = { $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
    await withLargeGrantLock(prisma as never, 'item-tile-layer', 'u1', async () => 'ok');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    await withLargeGrantLock(prisma as never, 'item-thumb', 'u1', async () => 'ok');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('large upload presign gate', () => {
  it('refuses a large upload past the per-window allowance', async () => {
    const { assertLargeGrantRoom, MAX_OPEN_LARGE_GRANTS } = await import('./key-ownership.js');
    const prisma = {
      storageUploadGrant: {
        count: jest.fn(async () => MAX_OPEN_LARGE_GRANTS),
        aggregate: jest.fn(async () => ({ _sum: { sizeBytes: null } })),
        findFirst: jest.fn(async () => null),
      },
    };
    await expect(
      assertLargeGrantRoom(prisma as never, 'item-tile-layer', 'u1'),
    ).rejects.toThrow(/large uploads in progress/);
    // Small kinds are not counted.
    await expect(
      assertLargeGrantRoom(prisma as never, 'item-thumb', 'u1'),
    ).resolves.toBeUndefined();
  });

  it('lets a 78 tile batch through both checks, then names the wait when full', async () => {
    const { assertGrantRate, assertLargeGrantRoom, GrantRateError, MAX_OPEN_LARGE_GRANTS } =
      await import('./key-ownership.js');
    let issued = 0;
    const oldest = new Date(Date.now() - 9 * 60 * 1000);
    const prisma = {
      storageUploadGrant: {
        count: jest.fn(async () => issued),
        aggregate: jest.fn(async () => ({ _sum: { sizeBytes: null } })),
        findFirst: jest.fn(async () => ({ createdAt: oldest })),
      },
      $queryRaw: jest.fn(async () => [{ n: issued }]),
    };
    for (let tile = 0; tile < 78; tile++) {
      await assertGrantRate(prisma as never, 'item-point-cloud', 'u1');
      await assertLargeGrantRoom(prisma as never, 'item-point-cloud', 'u1');
      issued += 1;
    }
    issued = MAX_OPEN_LARGE_GRANTS;
    const err = await assertLargeGrantRoom(prisma as never, 'item-point-cloud', 'u1').catch((e) => e);
    expect(err).toBeInstanceOf(GrantRateError);
    // The oldest grant ages out in about a minute.
    expect(err.retryAfterSeconds).toBeGreaterThan(0);
    expect(err.retryAfterSeconds).toBeLessThanOrEqual(61);
  });

  it('does not count a 120 tile batch against the hourly cap, or the cap against the batch', async () => {
    const { assertGrantRate, MAX_UNUSED_GRANTS_PER_HOUR } = await import('./key-ownership.js');
    const queried = { $queryRaw: jest.fn(async () => [{ n: MAX_UNUSED_GRANTS_PER_HOUR }]) };
    // Large kinds skip the hourly check entirely.
    await expect(assertGrantRate(queried as never, 'item-point-cloud', 'u1')).resolves.toBeUndefined();
    await expect(assertGrantRate(queried as never, 'item-tile-layer', 'u1')).resolves.toBeUndefined();
    expect(queried.$queryRaw).not.toHaveBeenCalled();
    // And the count for small kinds leaves their keys out.
    await expect(assertGrantRate(queried as never, 'feature-attachment', 'u1')).rejects.toThrow();
    const sql = JSON.stringify((queried.$queryRaw.mock.calls[0] as unknown[])[0]);
    expect(sql).toContain('item-point-cloud/%');
    expect(sql).toContain('item-tile-layer/%');
    expect(sql).toContain('NOT');
  });

  it('refuses a large presign from a viewer', async () => {
    const { StorageController } = await import('./storage.controller.js');
    const { ROLE_BASELINES } = await import('../auth/capabilities.js');
    const c = new StorageController(
      {} as never,
      { storageUploadGrant: { count: async () => 0 } } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      c.presignUpload(
        { id: 'u1', capabilities: new Set(ROLE_BASELINES.viewer) } as never,
        { kind: 'item-tile-layer', contentType: 'image/tiff', sizeBytes: 10 } as never,
      ),
    ).rejects.toThrow(/contributor or admin/);
  });
});
