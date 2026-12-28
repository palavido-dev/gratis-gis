// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { CollectionGrantReportService } from './collection-grant-report.service.js';

const ORG = 'org-1';
const L_OLD = 'layer-old';
const L_NEW = 'layer-new';

function make(opts: { mapShares?: Array<{ principalType: 'user' | 'group'; principalId: string }>; mapOwner?: string; events?: Array<Record<string, unknown>>; shares?: Array<{ principalType: 'user' | 'group'; principalId: string }>; editors: Record<string, string[]>; data?: Record<string, unknown> }) {
  const prisma = {
    item: {
      findMany: jest.fn(async () => [
        {
          id: 'c1',
          title: 'Sites',
          ownerId: 'owner',
          orgId: ORG,
          updatedAt: new Date('2026-12-01T00:00:00Z'),
          data: {
            mapId: 'm',
            collectorAccess: { actions: 'add-edit', rows: 'all' },
            collectorMapLayers: [`${L_OLD}|a`, `${L_NEW}|`],
            ...(opts.data ?? {}),
          },
        },
      ]),
      findFirst: jest.fn(async () => ({ ownerId: opts.mapOwner ?? 'owner' })),
    },
    itemShare: {
      findMany: jest.fn(async (args: { where: { itemId: string } }) =>
        args.where.itemId === 'm' ? (opts.mapShares ?? []) : (opts.shares ?? [{ principalType: 'user', principalId: 'mgr' }]),
      ),
    },
    adminAuditEvent: { findMany: jest.fn(async () => (opts.events ?? []).map((detail) => ({ action: (detail as { action?: string }).action ?? 'item.share', detail }))), findFirst: jest.fn(async () => ({ at: new Date('2026-01-01T00:00:00Z') })) },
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
    expect(rows[0]).toMatchObject({ collectionId: 'c1', editorIds: ['mgr'], status: 'listed', layers: [`${L_NEW}|`] });
  });

  it('leaves out layers a manager can edit, layers the owner cannot edit, ', async () => {
    expect(await make({ editors: { [L_OLD]: ['owner', 'mgr'], [L_NEW]: ['mgr'] } }).svc.report(ORG)).toEqual([]);
    expect(await make({ editors: {} }).svc.report(ORG)).toEqual([]);
  });

  it('counts members of a group with a Manage share, and skips a collection that grants nothing', async () => {
    const { svc } = make({ shares: [{ principalType: 'group', principalId: 'g' }], editors: { [L_OLD]: ['owner', 'mgr2'], [L_NEW]: ['owner'] } });
    expect((await svc.report(ORG))[0]).toMatchObject({ editorIds: ['mgr2'], status: 'cannot_tell', layers: [`${L_OLD}|a`, `${L_NEW}|`] });
    const off = make({ editors: { [L_NEW]: ['owner'] }, data: { collectorAccess: { actions: 'none' } } });
    expect(await off.svc.report(ORG)).toEqual([]);
  });

  it('counts the map owner and map editors as people who may have chosen the layers', async () => {
    const { svc } = make({ shares: [], mapOwner: 'mapper', mapShares: [{ principalType: 'user', principalId: 'ed' }], editors: { [L_OLD]: ['owner', 'ed', 'mapper'], [L_NEW]: ['owner'] } });
    expect((await svc.report(ORG))[0]).toMatchObject({ editorIds: expect.arrayContaining(['mapper', 'ed']), layers: [`${L_NEW}|`] });
    const fine = make({ shares: [], mapOwner: 'mapper', editors: { [L_OLD]: ['owner', 'mapper'], [L_NEW]: ['mapper'] } });
    expect(await fine.svc.report(ORG)).toEqual([]);
  });

  it('lists a collection nobody else can edit now as cannot_tell', async () => {
    const { svc } = make({ shares: [], editors: { [L_OLD]: ['owner'], [L_NEW]: ['owner'] } });
    expect((await svc.report(ORG))[0]).toMatchObject({ status: 'cannot_tell', editorIds: [], layers: [`${L_OLD}|a`, `${L_NEW}|`] });
  });

  it('counts someone whose share was removed, even while another editor remains', async () => {
    const { svc } = make({
      shares: [{ principalType: 'user', principalId: 'mgr' }],
      events: [{ principalType: 'user', principalId: 'former', permission: 'admin' }],
      editors: { [L_OLD]: ['owner', 'mgr', 'former'], [L_NEW]: ['owner', 'mgr'] },
    });
    expect((await svc.report(ORG))[0]).toMatchObject({ editorIds: expect.arrayContaining(['mgr', 'former']), layers: [`${L_NEW}|`] });
  });

  it('lists a collection as cannot_tell when a group ever had an edit or Manage share', async () => {
    const { svc } = make({
      shares: [],
      events: [{ principalType: 'group', principalId: 'g', permission: 'edit' }],
      editors: { [L_OLD]: ['owner', 'mgr2'], [L_NEW]: ['owner', 'mgr2'] },
    });
    expect((await svc.report(ORG))[0]).toMatchObject({ status: 'cannot_tell' });
  });

  it('ignores a past view share', async () => {
    const { svc } = make({
      shares: [],
      events: [{ principalType: 'user', principalId: 'viewer', permission: 'view' }],
      mapOwner: 'mapper',
      editors: { [L_OLD]: ['owner', 'mapper'], [L_NEW]: ['owner', 'mapper'] },
    });
    expect(await svc.report(ORG)).toEqual([]);
  });

  it('counts removed shares and previous owners that have no share event', async () => {
    const { svc } = make({
      shares: [],
      events: [
        { action: 'item.unshare', principalType: 'user', principalId: 'gone' },
        { action: 'item.owner', previousOwnerId: 'prevowner', ownerId: 'mapper' },
      ],
      mapOwner: 'mapper',
      editors: { [L_OLD]: ['owner', 'mapper', 'gone', 'prevowner'], [L_NEW]: ['owner', 'mapper', 'prevowner'] },
    });
    const rows = await svc.report(ORG);
    expect(rows[0]).toMatchObject({ editorIds: expect.arrayContaining(['gone', 'prevowner']), layers: [`${L_NEW}|`] });
  });
});
