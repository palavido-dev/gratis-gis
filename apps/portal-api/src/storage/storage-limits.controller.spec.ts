// SPDX-License-Identifier: AGPL-3.0-or-later
import { StorageLimitsController } from './storage-limits.controller.js';
import { StorageQuotaService } from './storage-quota.service.js';

describe('StorageLimitsController', () => {
  it('reads the limits of the signed-in person\'s own organization only', async () => {
    const limits = jest.fn().mockResolvedValue({ quotaFreeBytes: 5, maxUploadBytes: null });
    const c = new StorageLimitsController({ limits } as unknown as StorageQuotaService);
    await expect(c.get({ orgId: 'org-1' } as never)).resolves.toEqual({ quotaFreeBytes: 5, maxUploadBytes: null });
    expect(limits).toHaveBeenCalledWith('org-1');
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
