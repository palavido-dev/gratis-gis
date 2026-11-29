// SPDX-License-Identifier: AGPL-3.0-or-later
import { PartitionMaintenanceService } from './partition-maintenance.service.js';

describe('PartitionMaintenanceService (#758)', () => {
  function service(opts: { leader: boolean; fail?: boolean }) {
    const calls: string[] = [];
    const prisma = {
      $executeRawUnsafe: async (sql: string) => {
        calls.push(sql);
        if (opts.fail) throw new Error('boom');
        return 0;
      },
    };
    const svc = new PartitionMaintenanceService(
      prisma as never,
      { shouldRun: () => opts.leader } as never,
    );
    return { svc, calls };
  }

  it('calls the maintenance procedure on the leader', async () => {
    const { svc, calls } = service({ leader: true });
    await svc.handleCron();
    expect(calls).toEqual(['CALL partman.run_maintenance_proc()']);
  });

  it('does nothing on a replica that is not the leader', async () => {
    const { svc, calls } = service({ leader: false });
    await svc.handleCron();
    expect(calls).toEqual([]);
  });

  it('logs a failure instead of throwing, so the next hour still runs', async () => {
    const { svc, calls } = service({ leader: true, fail: true });
    await expect(svc.handleCron()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
