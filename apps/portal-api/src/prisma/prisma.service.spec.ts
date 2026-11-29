// SPDX-License-Identifier: AGPL-3.0-or-later
import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';

import { PrismaService, assertAdapterUsesPool, assertNotArrayTransaction } from './prisma.service';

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
  const saved = { tenancy: process.env.GRATIS_TENANCY, url: process.env.DATABASE_URL };
  afterEach(() => {
    for (const [k, v] of [
      ['GRATIS_TENANCY', saved.tenancy],
      ['DATABASE_URL', saved.url],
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
