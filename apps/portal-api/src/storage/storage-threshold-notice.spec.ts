// SPDX-License-Identifier: AGPL-3.0-or-later
import { StorageQuotaService } from './storage-quota.service.js';

function build(opts: { level: number; used: number; failNotify?: boolean }) {
  const tx = {
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async function (this: unknown, fn: (tx: unknown) => unknown) { return fn(this); }),
    $queryRaw: jest
      .fn()
      .mockResolvedValueOnce([{ used: BigInt(opts.used), level: opts.level }])
      .mockResolvedValueOnce([{ held: 0n }]),
  };
  const prisma = {
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    user: { findMany: jest.fn(async () => [{ id: 'a1' }, { id: 'a2' }]) },
  };
  const entitlements = {
    get: jest.fn(async () => ({ storageBytesLimit: 100, storageGracePct: 5 })),
  };
  const notifications = {
    notifyMany: jest.fn(async () => {
      if (opts.failNotify) throw new Error('smtp down');
    }),
  };
  const quota = new StorageQuotaService(prisma as never, entitlements as never, notifications as never);
  return { quota, prisma, notifications };
}

describe('storage threshold emails', () => {
  const prev = process.env.GRATIS_TENANCY;
  beforeAll(() => {
    process.env.GRATIS_TENANCY = 'multi';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = prev;
  });

  it('emails the org admins once when a mark is crossed', async () => {
    const { quota, prisma, notifications } = build({ level: 0, used: 81 });
    expect(await quota.evaluateThresholds('org')).toBe(80);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: 'org', orgRole: 'admin', deletedAt: null } }),
    );
    expect(notifications.notifyMany).toHaveBeenCalledWith(['a1', 'a2'], 'storage_threshold', {
      threshold: 80,
      usedBytes: 81,
      limitBytes: 100,
    });
  });

  it('sends nothing when no new mark was crossed', async () => {
    const { quota, notifications } = build({ level: 80, used: 85 });
    expect(await quota.evaluateThresholds('org')).toBeNull();
    expect(notifications.notifyMany).not.toHaveBeenCalled();
  });

  it('keeps the crossing recorded when the email cannot be queued', async () => {
    const { quota } = build({ level: 0, used: 96, failNotify: true });
    expect(await quota.evaluateThresholds('org')).toBe(95);
  });
});
