// SPDX-License-Identifier: AGPL-3.0-or-later
import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';

import {
  PrismaService,
  assertAdapterUsesPool,
  assertNotArrayTransaction,
  splitPoolSizes,
} from './prisma.service';

describe('assertAdapterUsesPool', () => {
  it('passes when the adapter resolves the same pg as portal-api', () => {
    // Fails if the lockfile ever resolves two copies of pg, which would
    // make @prisma/adapter-pg ignore the pool PrismaService builds.
    expect(() => assertAdapterUsesPool(Pool)).not.toThrow();
  });

  it('throws when the adapter would see a different Pool class', () => {
    class OtherPool {}
    expect(() => assertAdapterUsesPool(Pool, OtherPool)).toThrow(/different copy of `pg`/);
  });
});

describe('array $transaction in multi mode', () => {
  const saved = {
    tenancy: process.env.GRATIS_TENANCY,
    url: process.env.DATABASE_URL,
    system: process.env.SYSTEM_DATABASE_URL,
  };
  afterEach(() => {
    for (const [k, v] of [
      ['GRATIS_TENANCY', saved.tenancy],
      ['DATABASE_URL', saved.url],
      ['SYSTEM_DATABASE_URL', saved.system],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetTenancyModeForTests();
  });

  it('is refused in multi mode', () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    expect(() => assertNotArrayTransaction([])).toThrow(/not allowed when GRATIS_TENANCY=multi/);
  });

  it('is allowed in single mode, and a callback is allowed in multi mode', () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    expect(() => assertNotArrayTransaction([])).not.toThrow();
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    expect(() => assertNotArrayTransaction(async () => undefined)).not.toThrow();
    expect(() => assertNotArrayTransaction(undefined)).not.toThrow();
  });

  it('is refused by a real PrismaService before any query is sent', async () => {
    process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    process.env.SYSTEM_DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const prisma = new PrismaService();
    try {
      expect(() => prisma.$transaction([prisma.user.findMany()])).toThrow(
        /not allowed when GRATIS_TENANCY=multi/,
      );
    } finally {
      await prisma.$disconnect();
    }
  });
});

describe('splitPoolSizes', () => {
  it('gives the system pool a fifth by default and keeps the total', () => {
    expect(splitPoolSizes(25, undefined)).toEqual({ app: 20, system: 5 });
    expect(splitPoolSizes(25, '')).toEqual({ app: 20, system: 5 });
    expect(splitPoolSizes(8, undefined)).toEqual({ app: 6, system: 2 });
    expect(splitPoolSizes(4, undefined)).toEqual({ app: 3, system: 1 });
  });

  it('takes an explicit share, never leaving the app pool empty', () => {
    expect(splitPoolSizes(8, '3')).toEqual({ app: 5, system: 3 });
    expect(splitPoolSizes(4, '1')).toEqual({ app: 3, system: 1 });
    expect(splitPoolSizes(4, '9')).toEqual({ app: 1, system: 3 });
  });

  it('refuses a bad share or a total too small to split', () => {
    expect(() => splitPoolSizes(25, '0')).toThrow(/DB_SYSTEM_POOL_MAX/);
    expect(() => splitPoolSizes(25, 'lots')).toThrow(/DB_SYSTEM_POOL_MAX/);
    expect(() => splitPoolSizes(1, undefined)).toThrow(/at least 2/);
  });
});

describe('PrismaService pools', () => {
  const saved = {
    tenancy: process.env.GRATIS_TENANCY,
    url: process.env.DATABASE_URL,
    system: process.env.SYSTEM_DATABASE_URL,
    max: process.env.DB_POOL_MAX,
  };
  afterEach(() => {
    for (const [k, v] of [
      ['GRATIS_TENANCY', saved.tenancy],
      ['DATABASE_URL', saved.url],
      ['SYSTEM_DATABASE_URL', saved.system],
      ['DB_POOL_MAX', saved.max],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetTenancyModeForTests();
  });

  it('single mode has one plain pool and no system counters', async () => {
    process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    delete process.env.GRATIS_TENANCY;
    delete process.env.SYSTEM_DATABASE_URL;
    process.env.DB_POOL_MAX = '7';
    resetTenancyModeForTests();
    const prisma = new PrismaService();
    try {
      const stats = prisma.poolStats();
      expect(stats.max).toBe(7);
      expect('system' in stats).toBe(false);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('multi mode needs SYSTEM_DATABASE_URL: there is no fallback to the app login', () => {
    process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    delete process.env.SYSTEM_DATABASE_URL;
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    expect(() => new PrismaService()).toThrow(/SYSTEM_DATABASE_URL must be set in multi mode/);
  });

  it('multi mode splits DB_POOL_MAX and reports both pools and the checkout counters', async () => {
    process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    process.env.SYSTEM_DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
    process.env.GRATIS_TENANCY = 'multi';
    process.env.DB_POOL_MAX = '25';
    resetTenancyModeForTests();
    const prisma = new PrismaService();
    try {
      const stats = prisma.poolStats();
      expect(stats.max).toBe(20);
      expect('system' in stats && stats.system.max).toBe(5);
      expect('checkouts' in stats && Object.keys(stats.checkouts).sort()).toEqual([
        'checkouts',
        'dirty',
        'failed',
        'skipped',
        'stamped',
        'system',
      ]);
    } finally {
      await prisma.$disconnect();
    }
  });
});

describe('PrismaService shutdown drains', () => {
  function bare(): PrismaService {
    const svc = Object.create(PrismaService.prototype) as PrismaService;
    (svc as unknown as { drains: Map<string, () => Promise<void>> }).drains = new Map();
    (svc as unknown as { abandons: Map<string, () => void> }).abandons = new Map();
    (svc as unknown as { shutdownLog: unknown }).shutdownLog = { warn: jest.fn() };
    return svc;
  }

  it('runs every drain, and ends the database only after them', async () => {
    const order: string[] = [];
    const svc = bare();
    svc.$disconnect = jest.fn(async () => {
      order.push('disconnect');
    });
    svc.registerShutdownDrain('a', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('a');
    });
    svc.registerShutdownDrain('b', async () => {
      order.push('b');
    });
    await svc.onApplicationShutdown();
    expect(order.slice(0, 2).sort()).toEqual(['a', 'b']);
    expect(order[2]).toBe('disconnect');
  });

  it('closes the database anyway when a drain does not finish in time', async () => {
    jest.useFakeTimers();
    try {
      const svc = bare();
      svc.$disconnect = jest.fn(async () => undefined);
      svc.registerShutdownDrain('stuck', () => new Promise<void>(() => undefined));
      const done = svc.onApplicationShutdown();
      await jest.advanceTimersByTimeAsync(5000);
      await done;
      expect(svc.$disconnect).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('tells a drain that did not finish to stop starting new work before the close', async () => {
    jest.useFakeTimers();
    try {
      const svc = bare();
      const order: string[] = [];
      svc.$disconnect = jest.fn(async () => { order.push('close'); });
      const abandoned = jest.fn(() => { order.push('abandon'); });
      svc.registerShutdownDrain('stuck', () => new Promise<void>(() => undefined), abandoned);
      svc.registerShutdownDrain('fine', async () => undefined, jest.fn());
      const done = svc.onApplicationShutdown();
      await jest.advanceTimersByTimeAsync(5000);
      await done;
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['abandon', 'close']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a drain that throws does not stop the others or the close', async () => {
    const svc = bare();
    svc.$disconnect = jest.fn(async () => undefined);
    const ran = jest.fn();
    svc.registerShutdownDrain('bad', async () => {
      throw new Error('boom');
    });
    svc.registerShutdownDrain('good', async () => {
      ran();
    });
    await svc.onApplicationShutdown();
    expect(ran).toHaveBeenCalled();
    expect(svc.$disconnect).toHaveBeenCalledTimes(1);
  });
});
