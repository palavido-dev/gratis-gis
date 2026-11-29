// SPDX-License-Identifier: AGPL-3.0-or-later
import { Readable } from 'node:stream';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import type { DataLayerEngine } from '../engine/data-layer.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { createArchiveSource } from './archive-source.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const OLD_KEY = 'item-file/22222222-2222-4222-8222-222222222222';
const NEW_KEY = `item-file/o/${ORG}/33333333-3333-4333-8333-333333333333`;

/** A stand-in for the one ledger lookup the archive makes. */
function prismaWith(ledger: Map<string, string>): PrismaService {
  return {
    storageObject: {
      findFirst: async ({ where }: { where: { key: string; orgId: string } }) =>
        ledger.get(where.key) === where.orgId ? { key: where.key } : null,
    },
  } as unknown as PrismaService;
}

describe('archive source and older storage keys', () => {
  const saved = process.env.GRATIS_TENANCY;
  const opened: string[] = [];
  const open = async (key: string) => {
    opened.push(key);
    return { body: Readable.from([Buffer.from('x')]), size: 1 };
  };

  afterEach(() => {
    if (saved === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = saved;
    resetTenancyModeForTests();
    opened.length = 0;
  });

  const sourceFor = (ledger: Map<string, string>) =>
    createArchiveSource(prismaWith(ledger), {} as unknown as DataLayerEngine, open, ORG);

  it('on a many-org install, an older key goes in only when the ledger records it under this org', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();

    // No ledger row at all, even though the ledger might simply not be filled yet.
    await expect(sourceFor(new Map()).openObject(OLD_KEY)).rejects.toMatchObject({
      name: 'ObjectKeyRefusedError',
    });
    // Recorded under another org.
    await expect(
      sourceFor(new Map([[OLD_KEY, '44444444-4444-4444-8444-444444444444']])).openObject(OLD_KEY),
    ).rejects.toMatchObject({ name: 'ObjectKeyRefusedError' });
    expect(opened).toEqual([]);

    // Recorded under this org: read.
    await sourceFor(new Map([[OLD_KEY, ORG]])).openObject(OLD_KEY);
    // A key with this org in its path needs no ledger row.
    await sourceFor(new Map()).openObject(NEW_KEY);
    expect(opened).toEqual([OLD_KEY, NEW_KEY]);
  });

  it("on a one-org install every older key is the org's", async () => {
    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    await sourceFor(new Map()).openObject(OLD_KEY);
    expect(opened).toEqual([OLD_KEY]);
  });
});
