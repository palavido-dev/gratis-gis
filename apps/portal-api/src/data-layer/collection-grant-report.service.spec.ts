// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { CollectionGrantReportService } from './collection-grant-report.service.js';

const ORG = 'org-1';
const L_OLD = 'layer-old';
const L_NEW = 'layer-new';

function make(opts: { shares?: Array<{ principalType: 'user' | 'group'; principalId: string }>; editors: Record<string, string[]>; data?: Record<string, unknown> }) {
  const prisma = {
    item: {
      findMany: jest.fn(async () => [
        {
          id: 'c1',
          title: 'Sites',
          ownerId: 'owner',
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          data: {
            mapId: 'm',
            collectorAccess: { actions: 'add-edit', rows: 'all' },
            collectorMapLayers: [`${L_OLD}|a`, `${L_NEW}|`],
            ...(opts.data ?? {}),
          },
        },
      ]),
    },
    itemShare: { findMany: jest.fn(async () => opts.shares ?? [{ principalType: 'user', principalId: 'mgr' }]) },
    groupMember: { findMany: jest.fn(async () => [{ userId: 'mgr2' }]) },
  };
  const items = {
    assertCanEditData: jest.fn(async (who: { id: string }, layerId: string) => {
      if (!(opts.editors[layerId] ?? []).includes(who.id)) throw new ForbiddenException();
    }),
  };
  const authSync = { principalForUserId: jest.fn(async (id: string) => ({ id, orgId: ORG })) };
  const svc = new CollectionGrantReportService(prisma as never, items as never, authSync as never);
  return { svc, prisma };
}

describe('collection grant report', () => {
  it('lists a recorded layer that the owner can edit and no manager can', async () => {
    const { svc } = make({ editors: { [L_OLD]: ['owner', 'mgr'], [L_NEW]: ['owner'] } });
    const rows = await svc.report(ORG);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ collectionId: 'c1', managerIds: ['mgr'], layers: [`${L_NEW}|`] });
  });

  it('leaves out layers a manager can edit, layers the owner cannot edit, and collections with no managers', async () => {
    expect(await make({ editors: { [L_OLD]: ['owner', 'mgr'], [L_NEW]: ['mgr'] } }).svc.report(ORG)).toEqual([]);
    expect(await make({ editors: {} }).svc.report(ORG)).toEqual([]);
    expect(await make({ shares: [], editors: { [L_NEW]: ['owner'] } }).svc.report(ORG)).toEqual([]);
    expect(await make({ shares: [{ principalType: 'user', principalId: 'owner' }], editors: { [L_NEW]: ['owner'] } }).svc.report(ORG)).toEqual([]);
  });

  it('counts members of a group with a Manage share, and skips a collection that grants nothing', async () => {
    const { svc } = make({ shares: [{ principalType: 'group', principalId: 'g' }], editors: { [L_OLD]: ['owner', 'mgr2'], [L_NEW]: ['owner'] } });
    expect((await svc.report(ORG))[0]).toMatchObject({ managerIds: ['mgr2'], layers: [`${L_NEW}|`] });
    const off = make({ editors: { [L_NEW]: ['owner'] }, data: { collectorAccess: { actions: 'none' } } });
    expect(await off.svc.report(ORG)).toEqual([]);
  });
});
