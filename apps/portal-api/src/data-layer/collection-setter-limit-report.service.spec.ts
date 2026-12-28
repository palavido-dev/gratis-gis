// SPDX-License-Identifier: AGPL-3.0-or-later
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import { CollectionSetterLimitReportService } from './collection-setter-limit-report.service.js';

const ORG = 'org-1';
const L = '50000000-0000-4000-8000-000000000001';
const lend = { collectorAccess: { actions: 'add-edit' }, collectorMapLayers: [`${L}|sites`], mapId: 'm' };

describe('collections that lend less because of who set them', () => {
  const collections = [
    { id: 'c1', title: 'Set by a limited editor', ownerId: 'owner', data: { ...lend, collectorAccessSetBy: 'limited' } },
    { id: 'c2', title: 'Set by the owner', ownerId: 'owner', data: { ...lend, collectorAccessSetBy: 'owner' } },
    { id: 'c3', title: 'Set by a full editor', ownerId: 'owner', data: { ...lend, collectorAccessSetBy: 'full' } },
    { id: 'c4', title: 'Lends nothing', ownerId: 'owner', data: { ...lend, collectorAccess: { actions: 'none' }, collectorAccessSetBy: 'limited' } },
    { id: 'c5', title: 'Area limited', ownerId: 'owner', data: { ...lend, collectorAccessSetBy: 'county' } },
    {
      id: 'c6',
      title: 'Crew in another county',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: { type: 'Polygon', coordinates: [[[9, 9]]] }, geoBoundaryId: null }],
    },
    {
      id: 'c7',
      title: 'Crew in the same county',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: { type: 'Polygon' }, geoBoundaryId: null }],
    },
    {
      id: 'c8',
      title: 'Crew by boundary',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: null, geoBoundaryId: 'b1' }],
    },
    {
      id: 'c10',
      title: 'Crew by a missing boundary',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: null, geoBoundaryId: 'gone' }],
    },
    {
      id: 'c11',
      title: 'One crew in the same county, one elsewhere',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [
        { geoLimit: { type: 'Polygon' }, geoBoundaryId: null },
        { geoLimit: { type: 'Polygon', coordinates: [[[9, 9]]] }, geoBoundaryId: null },
      ],
    },
    {
      id: 'c12',
      title: 'One crew with no area, one elsewhere',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [
        { geoLimit: null, geoBoundaryId: null },
        { geoLimit: { type: 'Polygon', coordinates: [[[9, 9]]] }, geoBoundaryId: null },
      ],
    },
    {
      id: 'c13',
      title: 'Shared with the organization, and a crew elsewhere',
      ownerId: 'owner',
      access: 'org',
      orgGeoBoundaryId: null,
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: { type: 'Polygon', coordinates: [[[9, 9]]] }, geoBoundaryId: null }],
    },
    {
      id: 'c14',
      title: 'A share with a boundary and an area',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'county' },
      shares: [{ geoLimit: { type: 'Polygon', coordinates: [[[9, 9]]] }, geoBoundaryId: 'b1' }],
    },
    {
      id: 'c15',
      title: 'The setter own boundary is gone',
      ownerId: 'owner',
      data: { ...lend, collectorAccessSetBy: 'gone' },
    },
    {
      id: 'c16',
      title: 'Shared with the organization through a boundary elsewhere',
      ownerId: 'owner',
      access: 'org',
      orgGeoBoundaryId: 'far',
      data: { ...lend, collectorAccessSetBy: 'county' },
    },
    {
      id: 'c9',
      title: 'Form first',
      ownerId: 'owner',
      data: { collectorAccess: { actions: 'add' }, targets: [{ dataLayerId: L, layerKey: 'sites' }], collectorAccessSetBy: 'limited' },
    },
  ];
  const people: Record<string, unknown> = {
    owner: { id: 'owner', orgId: ORG },
    limited: { id: 'limited', orgId: ORG },
    full: { id: 'full', orgId: ORG },
    county: { id: 'county', orgId: ORG },
    gone: { id: 'gone', orgId: ORG },
  };
  const service = new CollectionSetterLimitReportService(
    {
      item: {
        findMany: jest.fn(async (args: { where: { type?: string } }) =>
          args.where.type === 'geo_boundary' ? [{ id: 'b1', data: { geometry: { type: 'Polygon' } } }] : collections,
        ),
      },
    } as never,
    { get: jest.fn(async () => ({ id: L, shares: [] })) } as never,
    {
      featureScopeFor: jest.fn(async (who: { id: string }) => ({
        rowScope: who.id === 'limited' ? 'own' : 'all',
        geoLimit: who.id === 'county' ? { type: 'Polygon' } : who.id === 'gone' ? CLOSED_GEO_LIMIT : null,
      })),
    } as never,
    { principalForUserId: jest.fn(async (id: string) => people[id] ?? null) } as never,
  );

  it('lists only lending collections whose setter is not the owner and holds a limited edit right', async () => {
    const rows = await service.report(ORG);
    expect(rows.map((r) => r.collectionId)).toEqual(['c1', 'c5', 'c6', 'c7', 'c8', 'c10', 'c11', 'c12', 'c13', 'c14', 'c15', 'c16', 'c9']);
    expect(rows[0]!.layers).toEqual([{ ref: `${L}|sites`, limit: 'own-records' }]);
    expect(rows[1]!.layers).toEqual([{ ref: `${L}|sites`, limit: 'area' }]);
  });

  it('says which collections would close completely, and includes form-first ones', async () => {
    const rows = Object.fromEntries((await service.report(ORG)).map((r) => [r.collectionId, r]));
    expect(rows.c1).toMatchObject({ closes: false });
    // The owner holds no area, so only a differing share area closes the lend.
    expect(rows.c5).toMatchObject({ closes: false });
    expect(rows.c6).toMatchObject({ closes: true });
    expect(rows.c7).toMatchObject({ closes: false });
    // A boundary share is read as the shape it gives, as the write check does: the same shape does not close,
    // a boundary that is gone does.
    expect(rows.c8).toMatchObject({ closes: false });
    expect(rows.c10).toMatchObject({ closes: true });
    // Only some of the ways in are closed: some people can write, others cannot.
    expect(rows.c11).toMatchObject({ closes: false, closesSome: true });
    expect(rows.c12).toMatchObject({ closes: false, closesSome: true });
    // Shared with the organization with no area: the organization path is open, so the crew elsewhere is only some.
    expect(rows.c13).toMatchObject({ closes: false, closesSome: true });
    // The boundary wins over an inline area, as when a feature is written.
    expect(rows.c14).toMatchObject({ closes: false, closesSome: false });
    // The setter's own area is gone: nothing can be written.
    expect(rows.c15).toMatchObject({ closes: true });
    // The organization tier's boundary is a way in too, and it is missing.
    expect(rows.c16).toMatchObject({ closes: true });
    expect(rows.c6).toMatchObject({ closes: true, closesSome: false });
    expect(rows.c9!.layers).toEqual([{ ref: `${L}|sites`, limit: 'own-records' }]);
  });
});
