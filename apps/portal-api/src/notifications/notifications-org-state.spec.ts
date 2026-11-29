// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ConfigService } from '@nestjs/config';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { EmailTransport } from './email-transport.js';
import type { NotificationTemplateService } from './notification-template.service.js';
import { NotificationsWorker } from './notifications.worker.js';

function build() {
  const findMany = jest.fn().mockResolvedValue([]);
  const prisma = {
    notification: { findMany, updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  } as unknown as PrismaService;
  const cfg = {
    get: (key: string) => (key === 'NOTIFICATIONS_ENABLED' ? 'true' : undefined),
  } as unknown as ConfigService;
  const worker = new NotificationsWorker(
    prisma,
    { isAvailable: jest.fn().mockResolvedValue(true) } as unknown as EmailTransport,
    cfg,
    {} as NotificationTemplateService,
    { shouldRun: () => true } as unknown as LeaderElectionService,
  );
  return { worker, findMany };
}

function drainWhere(findMany: jest.Mock): Record<string, unknown> | undefined {
  const call = findMany.mock.calls.find(
    ([a]) => (a as { take?: number }).take !== undefined,
  );
  return (call?.[0] as { where: Record<string, unknown> } | undefined)?.where;
}

describe('notification drain and the org lifecycle state', () => {
  afterEach(() => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
  });

  it('multi mode: only recipients of trial or active orgs are sent to', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const { worker, findMany } = build();
    await worker.tick();
    expect(drainWhere(findMany)).toMatchObject({
      user: { org: { state: { in: ['trial', 'active'] } } },
    });
  });

  it('single mode: the drain query is unchanged', async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    const { worker, findMany } = build();
    await worker.tick();
    expect(drainWhere(findMany)).not.toHaveProperty('user');
  });
});
