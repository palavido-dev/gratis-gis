// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { Request } from 'express';

import { runWithHost } from '../common/tenant-host.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { orgQueryRaw } from '../testing/org-lookup-fake.js';
import { OpenDataController } from './open-data.controller.js';

const ITEM = '11111111-1111-7111-8111-111111111111';
const req = { headers: { host: 'portal.example.test' }, protocol: 'https' } as unknown as Request;

function make(found: unknown) {
  const findFirst = jest.fn().mockResolvedValue(found);
  const orgFind = jest.fn().mockResolvedValue({ name: 'Acme County', slug: 'acme' });
  const controller = new OpenDataController({
    item: { findFirst },
    organization: { findFirst: orgFind },
  } as never);
  return { controller, findFirst };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: ITEM,
  title: 'Parcels',
  description: 'All parcels',
  tags: ['land'],
  license: 'CC0-1.0',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-02-01'),
  bbox: [-1, -1, 1, 1],
  orgId: 'o',
  publicGeoBoundaryId: null,
  data: {
    version: 3,
    layers: [
      { id: 'a', name: 'Parcels', geometryType: 'polygon', fields: [{ name: 'apn', type: 'string' }] },
      { id: 'visits', name: 'Visits', geometryType: null, fields: [] },
    ],
  },
  ...over,
});

describe('OpenDataController indexing switch', () => {
  const ask = async (org: unknown, slug?: string) =>
    new OpenDataController({
      organization: { findFirst: jest.fn().mockResolvedValue(org) },
    } as never).indexing(slug);

  it('is off unless the org turned it on', async () => {
    expect(await ask({ searchIndexing: false })).toEqual({ enabled: false });
    expect(await ask({})).toEqual({ enabled: false });
    expect(await ask(null)).toEqual({ enabled: false });
  });

  it('is on when the org allowed it', async () => {
    expect(await ask({ searchIndexing: true })).toEqual({ enabled: true });
    expect(await ask({ searchIndexing: true }, 'acme')).toEqual({ enabled: true });
  });
});

describe('OpenDataController primary address', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    resetTenancyModeForTests();
  });
  const ask = async (host: string | null) => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    resetTenancyModeForTests();
    const lookup = orgQueryRaw((k) =>
      k.slug === 'acme' ? { id: 'o', slug: 'acme', name: 'Acme', searchIndexing: true } : null,
    );
    const controller = new OpenDataController({
      $queryRaw: (q: { strings: string[] }) =>
        q.strings.join('?').includes('gg_org_primary_host')
          ? Promise.resolve([{ host }])
          : lookup(q as never),
    } as never);
    return controller.indexing('acme');
  };

  it('names the verified custom domain as the primary address', async () => {
    expect(await ask('maps.acme.org')).toEqual({ enabled: true, origin: 'https://maps.acme.org' });
  });

  it('falls back to the org address under the base domain', async () => {
    expect(await ask(null)).toEqual({ enabled: true, origin: 'https://acme.cloud.test' });
  });
});

describe('OpenDataController', () => {
  it('only answers for a public, open, live data layer', async () => {
    const { controller, findFirst } = make(null);
    await expect(controller.dataset(ITEM, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({
      type: 'data_layer',
      access: 'public',
      openData: true,
      deletedAt: null,
    });
  });

  it('404s a malformed id without a lookup', async () => {
    const { controller, findFirst } = make(null);
    await expect(controller.dataset('nope', req)).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('returns a curated shape with downloads and API links', async () => {
    const { controller } = make(row());
    const out = await controller.dataset(ITEM, req);
    expect(out).not.toHaveProperty('data');
    expect(out).not.toHaveProperty('ownerId');
    expect(out.org).toEqual({ name: 'Acme County', slug: 'acme' });
    expect(out.layers).toHaveLength(2);
    const [a, visits] = out.layers;
    expect(a!.downloads.map((d) => d.format)).toEqual(['geojson', 'csv', 'shapefile', 'gdb']);
    expect(a!.api.ogcCollection).toContain(`${ITEM}__a`);
    expect(visits!.downloads).toHaveLength(4);
  });

  it('offers no downloads for a table of a clipped item', async () => {
    const { controller } = make(row({ publicGeoBoundaryId: '22222222-2222-7222-8222-222222222222' }));
    const out = await controller.dataset(ITEM, req);
    expect(out.layers[0]!.downloads).toHaveLength(4);
    expect(out.layers[0]!.offered).toBe(true);
    expect(out.layers[1]!.downloads).toHaveLength(0);
    expect(out.layers[1]!.offered).toBe(false);
  });

  it('the catalog counts only open data layers of the org and clamps paging', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([row({ tags: ['land'] })])
      .mockResolvedValueOnce([{ tags: ['land', 'water'] }, { tags: ['land'] }]);
    const count = jest.fn().mockResolvedValue(1);
    const controller = new OpenDataController({
      item: { findMany, count },
      organization: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'o',
          slug: 'acme',
          name: 'Acme',
          landingTitle: null,
          landingSubtitle: null,
          state: 'active',
        }),
      },
      $queryRaw: jest.fn(),
    } as never);
    const out = await controller.catalog('acme', ' parcels ', undefined, '9999', '-5');
    const where = count.mock.calls[0]![0].where;
    expect(where).toMatchObject({ orgId: 'o', type: 'data_layer', access: 'public', openData: true, deletedAt: null });
    expect(findMany.mock.calls[0]![0]).toMatchObject({ take: 100, skip: 0 });
    expect(out.tags[0]).toEqual({ name: 'land', count: 2 });
    expect(out.items[0]!.layerCount).toBe(2);
  });
});

describe('OpenDataController dataset at an org address', () => {
  it('looks only in the org of the address', async () => {
    const { controller, findFirst } = make(null);
    await runWithHost({ slug: 'a', orgId: 'org-a', host: 'a.example.test' }, async () => {
      await expect(controller.dataset(ITEM, req)).rejects.toBeInstanceOf(NotFoundException);
    });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({ orgId: 'org-a' });
  });

  it('does not limit the org without an address', async () => {
    const { controller, findFirst } = make(null);
    await expect(controller.dataset(ITEM, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(findFirst.mock.calls[0]![0].where).not.toHaveProperty('orgId');
  });
});
