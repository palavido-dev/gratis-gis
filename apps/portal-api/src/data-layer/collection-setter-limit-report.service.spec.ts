// SPDX-License-Identifier: AGPL-3.0-or-later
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
  ];
  const people: Record<string, unknown> = {
    owner: { id: 'owner', orgId: ORG },
    limited: { id: 'limited', orgId: ORG },
    full: { id: 'full', orgId: ORG },
    county: { id: 'county', orgId: ORG },
  };
  const service = new CollectionSetterLimitReportService(
    { item: { findMany: jest.fn(async () => collections) } } as never,
    { get: jest.fn(async () => ({ id: L, shares: [] })) } as never,
    {
      featureScopeFor: jest.fn(async (who: { id: string }) => ({
        rowScope: who.id === 'limited' ? 'own' : 'all',
        geoLimit: who.id === 'county' ? { type: 'Polygon' } : null,
      })),
    } as never,
    { principalForUserId: jest.fn(async (id: string) => people[id] ?? null) } as never,
  );

  it('lists only lending collections whose setter is not the owner and holds a limited edit right', async () => {
    const rows = await service.report(ORG);
    expect(rows.map((r) => r.collectionId)).toEqual(['c1', 'c5']);
    expect(rows[0]!.layers).toEqual([{ ref: `${L}|sites`, limit: 'own-records' }]);
    expect(rows[1]!.layers).toEqual([{ ref: `${L}|sites`, limit: 'area' }]);
  });
});
