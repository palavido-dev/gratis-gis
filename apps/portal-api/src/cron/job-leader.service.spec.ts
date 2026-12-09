// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';
import { JobLeaderService } from './job-leader.service.js';

describe('JobLeaderService', () => {
  const saved = process.env.DATABASE_URL;
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it('leads without a lock when there is no database', async () => {
    delete process.env.DATABASE_URL;
    const svc = new JobLeaderService();
    await svc.onModuleInit();
    expect(svc.shouldRun()).toBe(true);
    await svc.onModuleDestroy();
  });

  it('leads when it gets the lock, whatever ENABLE_CRONS says', async () => {
    process.env.DATABASE_URL = 'postgres://x/y';
    process.env.ENABLE_CRONS = 'false';
    jest.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as never);
    jest.spyOn(Client.prototype, 'end').mockResolvedValue(undefined as never);
    const query = jest
      .spyOn(Client.prototype, 'query')
      .mockResolvedValue({ rows: [{ got: true }] } as never);
    const svc = new JobLeaderService();
    await svc.onModuleInit();
    expect(svc.shouldRun()).toBe(true);
    expect(String(query.mock.calls[0]?.[0])).toContain('pg_try_advisory_lock');
    expect(query.mock.calls[0]?.[1]).toEqual([0x47474953, 2]);
    await svc.onModuleDestroy();
    expect(svc.shouldRun()).toBe(false);
    delete process.env.ENABLE_CRONS;
  });

  it('stays a follower when another worker holds the lock', async () => {
    process.env.DATABASE_URL = 'postgres://x/y';
    jest.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as never);
    jest.spyOn(Client.prototype, 'end').mockResolvedValue(undefined as never);
    jest.spyOn(Client.prototype, 'query').mockResolvedValue({ rows: [{ got: false }] } as never);
    const svc = new JobLeaderService();
    await svc.onModuleInit();
    expect(svc.shouldRun()).toBe(false);
    await svc.onModuleDestroy();
  });

  it('stays a follower when the database cannot be reached', async () => {
    process.env.DATABASE_URL = 'postgres://x/y';
    jest.spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('down') as never);
    jest.spyOn(Client.prototype, 'end').mockResolvedValue(undefined as never);
    const svc = new JobLeaderService();
    await svc.onModuleInit();
    expect(svc.shouldRun()).toBe(false);
    await svc.onModuleDestroy();
  });
});
