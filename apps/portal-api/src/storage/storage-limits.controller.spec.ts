// SPDX-License-Identifier: AGPL-3.0-or-later
import { INGEST_MAX_UPLOAD_BYTES } from '../ingest/ingest-upload-handle.js';
import { StorageLimitsController } from './storage-limits.controller.js';
import { StorageQuotaService } from './storage-quota.service.js';

describe('StorageLimitsController', () => {
  const contributor = { orgId: 'org-1', capabilities: new Set(['can_publish_items']) } as never;
  const make = (l: { quotaFreeBytes: number | null; maxUploadBytes: number | null }) => {
    const limits = jest.fn().mockResolvedValue(l);
    return { limits, c: new StorageLimitsController({ limits } as unknown as StorageQuotaService) };
  };

  it('reads the limits of the signed-in person\'s own organization only', async () => {
    const { c, limits } = make({ quotaFreeBytes: 5, maxUploadBytes: null });
    await expect(c.get(contributor)).resolves.toEqual({ quotaFreeBytes: 5, maxUploadBytes: INGEST_MAX_UPLOAD_BYTES });
    expect(limits).toHaveBeenCalledWith('org-1');
  });

  it('gives the smaller of the organization\'s limit and the import route\'s fixed cap', async () => {
    await expect(make({ quotaFreeBytes: null, maxUploadBytes: 1000 }).c.get(contributor)).resolves.toMatchObject({ maxUploadBytes: 1000 });
    await expect(make({ quotaFreeBytes: null, maxUploadBytes: INGEST_MAX_UPLOAD_BYTES * 2 }).c.get(contributor)).resolves.toMatchObject({ maxUploadBytes: INGEST_MAX_UPLOAD_BYTES });
  });

  it('refuses a person who may not import files', async () => {
    const { c, limits } = make({ quotaFreeBytes: 5, maxUploadBytes: null });
    await expect(c.get({ orgId: 'org-1', capabilities: new Set() } as never)).rejects.toThrow('contributor or admin');
    expect(limits).not.toHaveBeenCalled();
  });
});

describe('StorageQuotaService.limits', () => {
  const make = (limitBytes: number | null, used: number, held: number, ent: unknown) => {
    const svc = Object.create(StorageQuotaService.prototype) as StorageQuotaService & Record<string, unknown>;
    svc.snapshot = jest.fn().mockResolvedValue({ usedBytes: used, heldBytes: held, limitBytes, graceBytes: 0, percent: null });
    Object.assign(svc, { entitlements: { get: jest.fn().mockResolvedValue(ent) } });
    return svc;
  };

  it('is no limit when the organization has no quota', async () => {
    await expect(make(null, 10, 0, null).limits('o')).resolves.toEqual({ quotaFreeBytes: null, maxUploadBytes: null });
  });

  it('is the limit minus used and held, never below zero', async () => {
    await expect(make(100, 60, 10, null).limits('o')).resolves.toMatchObject({ quotaFreeBytes: 30 });
    await expect(make(100, 90, 20, null).limits('o')).resolves.toMatchObject({ quotaFreeBytes: 0 });
  });
});
