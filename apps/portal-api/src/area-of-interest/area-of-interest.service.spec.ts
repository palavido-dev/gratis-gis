// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { runAsAnonymous, runAsOrg } from '../common/tenant-context.js';
import { parseAreaItemId } from './area-input.js';
import { AreaOfInterestService } from './area-of-interest.service.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const GEOJSON = '{"type":"Point","coordinates":[1,2]}';
const BODY = { geometry: { type: 'Point', coordinates: [1, 2] } };

type Sql = { strings: readonly string[]; values: unknown[] };
const sql = (strings: readonly string[], values: unknown[]): Sql => ({ strings, values });

/** A fake Prisma that answers by the text of each raw query. */
function fakePrisma(
  opts: { publicItemOrg?: string; orgRows?: number; tableRows?: number; areaOrg?: string } = {},
) {
  const inserts: Sql[] = [];
  const queries: string[] = [];
  const text = (s: Sql) => s.strings.join('?');
  const prisma = {
    item: {
      findFirst: jest.fn(async () =>
        opts.publicItemOrg ? { orgId: opts.publicItemOrg } : null,
      ),
    },
    $queryRaw: jest.fn(async (strings: readonly string[], ...values: unknown[]) => {
      const t = text(sql(strings, values));
      queries.push(t);
      if (t.includes('ST_UnaryUnion')) {
        return [{ geojson: GEOJSON, m2: 0, w: 1, s: 2, e: 1, n: 2, empty: false }];
      }
      if (t.includes('SELECT org_id::text')) return opts.areaOrg ? [{ org: opts.areaOrg }] : [];
      if (t.includes('WITH hit')) return [{ n: 1 }];
      if (t.includes('ST_AsGeoJSON(geom')) return [{ g: GEOJSON, m2: 12 }];
      if (t.includes('WHERE org_id =')) {
        return [{ present: false, n: opts.orgRows ?? 0, bytes: 0 }];
      }
      if (t.includes('pg_column_size(geom)), 0)')) {
        return [{ present: false, n: opts.tableRows ?? 0, bytes: 0 }];
      }
      return [];
    }),
    $executeRaw: jest.fn(async (strings: readonly string[], ...values: unknown[]) => {
      const s = sql(strings, values);
      if (text(s).includes('INSERT INTO area_of_interest')) inserts.push(s);
      return 0;
    }),
  };
  return { prisma, inserts, queries };
}

function service(p: ReturnType<typeof fakePrisma>) {
  return new AreaOfInterestService(p.prisma as never);
}

const idFor = (orgId: string | null) =>
  createHash('sha256')
    .update(orgId === null ? GEOJSON : `${orgId}\n${GEOJSON}`)
    .digest('hex')
    .slice(0, 32);

afterEach(() => {
  delete process.env.GRATIS_TENANCY;
  delete process.env.AOI_MAX_ROWS_PER_ORG;
  resetTenancyModeForTests();
});

describe('parseAreaItemId', () => {
  it('reads a uuid, lets absence through and refuses anything else', () => {
    expect(parseAreaItemId({ itemId: ITEM.toUpperCase() })).toBe(ITEM);
    expect(parseAreaItemId({})).toBeUndefined();
    expect(parseAreaItemId(null)).toBeUndefined();
    expect(() => parseAreaItemId({ itemId: 'x' })).toThrow(BadRequestException);
    expect(() => parseAreaItemId({ itemId: 5 })).toThrow(BadRequestException);
  });
});

describe('AreaOfInterestService in single mode', () => {
  it('tags nothing and keeps the old id', async () => {
    const p = fakePrisma();
    const out = await runAsAnonymous(() => service(p).register(BODY));
    expect(out.id).toBe(idFor(null));
    expect(p.inserts).toHaveLength(1);
    expect(p.inserts[0]!.values).toContain(null);
    expect(p.prisma.item.findFirst).not.toHaveBeenCalled();
  });
});

describe('AreaOfInterestService install-wide ceiling', () => {
  it('still refuses a row with no org (single mode) when the table is full', async () => {
    const p = fakePrisma({ tableRows: 50_000 });
    await expect(runAsAnonymous(() => service(p).register(BODY))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('AreaOfInterestService in multi mode', () => {
  beforeEach(() => {
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
  });

  it('tags a signed-in caller\'s area with their own org', async () => {
    const p = fakePrisma();
    const out = await runAsOrg(ORG_A, () => service(p).register(BODY));
    expect(out.id).toBe(idFor(ORG_A));
    expect(p.inserts[0]!.values).toContain(ORG_A);
  });

  it('gives the same shape in two orgs two ids', async () => {
    const a = await runAsOrg(ORG_A, () => service(fakePrisma()).register(BODY));
    const b = await runAsOrg(ORG_B, () => service(fakePrisma()).register(BODY));
    expect(a.id).not.toBe(b.id);
  });

  it('tags an anonymous caller\'s area with the org of the public item it names', async () => {
    const p = fakePrisma({ publicItemOrg: ORG_B });
    const out = await runAsAnonymous(() => service(p).register({ ...BODY, itemId: ITEM }));
    expect(out.id).toBe(idFor(ORG_B));
    expect(p.inserts[0]!.values).toContain(ORG_B);
  });

  it('refuses an anonymous caller who names no item, or one that is not public', async () => {
    await expect(
      runAsAnonymous(() => service(fakePrisma()).register(BODY)),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      runAsAnonymous(() => service(fakePrisma()).register({ ...BODY, itemId: ITEM })),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a new shape when the org is at its own ceiling', async () => {
    process.env.AOI_MAX_ROWS_PER_ORG = '10';
    const p = fakePrisma({ orgRows: 10, tableRows: 0 });
    await expect(runAsOrg(ORG_A, () => service(p).register(BODY))).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(p.inserts).toHaveLength(0);
  });

  it('reads an id as expired for a caller with no org to read it as', async () => {
    await expect(service(fakePrisma()).touch('a'.repeat(32))).rejects.toBeInstanceOf(
      GoneException,
    );
  });

  it('resolves a signed-out read as the org that saved the area, and hands back its shape', async () => {
    const p = fakePrisma({ areaOrg: ORG_A });
    const out = await runAsAnonymous(() => service(p).resolve('a'.repeat(32)));
    expect(out).toEqual({ id: 'a'.repeat(32), geometry: GEOJSON, squareMeters: 12 });
    // The mark-used query ran, and only after the area's org was known.
    expect(p.queries.some((q) => q.includes('WITH hit'))).toBe(true);
  });

  it('reads an id nobody holds as expired for a signed-out reader', async () => {
    await expect(
      runAsAnonymous(() => service(fakePrisma()).resolve('b'.repeat(32))),
    ).rejects.toBeInstanceOf(GoneException);
  });

  it('only accepts a public map, app, dashboard or layer as the item an area is for', async () => {
    const p = fakePrisma({ publicItemOrg: ORG_A });
    await runAsAnonymous(() => service(p).register({ ...BODY, itemId: ITEM }));
    expect(p.prisma.item.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          access: 'public',
          type: { in: ['map', 'web_app', 'dashboard', 'data_layer'] },
        }),
      }),
    );
  });

  it('gives a signed-out caller half of the org\'s room', async () => {
    process.env.AOI_MAX_ROWS_PER_ORG = '10';
    const p = fakePrisma({ publicItemOrg: ORG_A, orgRows: 5 });
    await expect(
      runAsAnonymous(() => service(p).register({ ...BODY, itemId: ITEM })),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    // A signed-in member of the same org still fits.
    const q = fakePrisma({ orgRows: 5 });
    await expect(runAsOrg(ORG_A, () => service(q).register(BODY))).resolves.toBeDefined();
  });

  it('does not hold an org\'s row to the install-wide ceiling', async () => {
    const p = fakePrisma({ orgRows: 0, tableRows: 1_000_000 });
    await expect(runAsOrg(ORG_A, () => service(p).register(BODY))).resolves.toBeDefined();
  });
});
