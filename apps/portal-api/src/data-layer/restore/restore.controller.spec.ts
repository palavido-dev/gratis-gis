// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import type { ItemsService } from '../../items/items.service.js';
import type { SharingService } from '../../items/sharing.service.js';
import { RestoreController, tileFilters } from './restore.controller.js';
import type { RestoreDiffService } from './restore-diff.service.js';
import type { RestoreSearchService } from './restore-search.service.js';
import type { RestoreApplyService } from './restore-apply.service.js';

const ORG_A = 'a0000000-0000-4000-8000-00000000000a';
const ORG_B = 'b0000000-0000-4000-8000-00000000000b';
const ITEM = 'a0000000-0000-4000-8000-0000000000f1';
const body = { from: '2026-12-16T10:30:00Z', to: '2026-12-16T11:00:00Z' };

function make(item: Record<string, unknown>, canAdmin: boolean) {
  const diff = {
    summary: jest.fn().mockResolvedValue({ ok: 1 }),
    changes: jest.fn().mockResolvedValue({ items: [], nextAfter: null }),
    sessions: jest.fn().mockResolvedValue([]),
  };
  const sharing = { canAdmin: jest.fn().mockReturnValue(canAdmin) };
  const items = { get: jest.fn().mockResolvedValue(item) };
  const c = new RestoreController(
    items as unknown as ItemsService,
    sharing as unknown as SharingService,
    diff as unknown as RestoreDiffService,
    {} as unknown as RestoreSearchService,
    {
      listRuns: jest.fn().mockResolvedValue({ items: [] }),
      getRun: jest.fn().mockResolvedValue({ id: 'r' }),
      runRows: jest.fn().mockResolvedValue({ items: [], nextAfter: null }),
      undo: jest.fn().mockResolvedValue({ run: { id: 'r' } }),
      cancel: jest.fn().mockResolvedValue({ run: { id: 'r' } }),
    } as unknown as RestoreApplyService,
  );
  return { c, diff, sharing };
}
const RUN = '29100000-0000-4000-8000-0000000000a1';
const layerItem = (orgId: string) => ({
  id: ITEM,
  orgId,
  ownerId: 'u-owner',
  type: 'data_layer',
  data: {
    version: 3,
    layers: [{ id: 'obs', label: 'Obs', geometryType: 'point', syncVersion: 0, fields: [] }],
  },
});
const userIn = (orgId: string) => ({ id: 'u-admin', orgId, orgRole: 'admin' }) as AuthUser;

describe('RestoreController access', () => {
  const was = process.env.PORTAL_RESTORE_TO_A_TIME;
  beforeEach(() => {
    process.env.PORTAL_RESTORE_TO_A_TIME = '1';
  });
  afterAll(() => {
    if (was === undefined) delete process.env.PORTAL_RESTORE_TO_A_TIME;
    else process.env.PORTAL_RESTORE_TO_A_TIME = was;
  });

  const calls: Array<[string, (c: RestoreController, u: AuthUser) => Promise<unknown>]> = [
    ['summary', (c, u) => c.summary(u, ITEM, 'obs', body)],
    ['changes', (c, u) => c.changes(u, ITEM, 'obs', body)],
    ['sessions', (c, u) => c.sessions(u, ITEM, 'obs', body)],
    ['available', (c, u) => c.available(u, ITEM, 'obs')],
    ['runs', (c, u) => c.runs(u, ITEM, 'obs')],
    ['run', (c, u) => c.run(u, ITEM, 'obs', RUN)],
    ['runRows', (c, u) => c.runRows(u, ITEM, 'obs', RUN, {})],
    ['undo', (c, u) => c.undo(u, ITEM, 'obs', RUN)],
    ['cancel', (c, u) => c.cancel(u, ITEM, 'obs', RUN)],
  ];

  it.each(calls)(
    '%s: an admin of another organisation gets 404 for a public layer, and nothing is read',
    async (_n, call) => {
      // items.get hands back a public item of another org; canAdmin would say yes to an admin role.
      const { c, diff } = make(layerItem(ORG_A), true);
      await expect(call(c, userIn(ORG_B))).rejects.toBeInstanceOf(NotFoundException);
      expect(diff.summary).not.toHaveBeenCalled();
      expect(diff.changes).not.toHaveBeenCalled();
      expect(diff.sessions).not.toHaveBeenCalled();
    },
  );

  it.each(calls)('%s: someone who is not owner or admin gets 403', async (_n, call) => {
    const { c, diff } = make(layerItem(ORG_A), false);
    await expect(call(c, userIn(ORG_A))).rejects.toBeInstanceOf(ForbiddenException);
    expect(diff.summary).not.toHaveBeenCalled();
  });

  it.each(calls)(
    '%s: the owner or an admin of the same organisation passes the check',
    async (_n, call) => {
      const { c, sharing } = make(layerItem(ORG_A), true);
      await expect(call(c, userIn(ORG_A))).resolves.toBeDefined();
      expect(sharing.canAdmin).toHaveBeenCalled();
    },
  );

  it.each([undefined, '', '0', 'no'])(
    'with the switch off (%p) every route answers 404 and reads nothing',
    async (v) => {
      if (v === undefined) delete process.env.PORTAL_RESTORE_TO_A_TIME;
      else process.env.PORTAL_RESTORE_TO_A_TIME = v;
      const { c, diff, sharing } = make(layerItem(ORG_A), true);
      for (const [, call] of calls)
        await expect(call(c, userIn(ORG_A))).rejects.toBeInstanceOf(NotFoundException);
      await expect(c.apply(userIn(ORG_A), ITEM, 'obs', 'sid', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(c.undo(userIn(ORG_A), ITEM, 'obs', 'rid')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(diff.summary).not.toHaveBeenCalled();
      expect(sharing.canAdmin).not.toHaveBeenCalled();
    },
  );

  it('an unknown layer is a 404 before any permission is revealed', async () => {
    const { c } = make(layerItem(ORG_A), true);
    await expect(c.summary(userIn(ORG_A), ITEM, 'nope', body)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('tile filters', () => {
  it('accepts the values the POST routes accept', () => {
    expect(
      tileFilters({
        editor: ITEM,
        bbox: '-1,-2,3,4',
        area: '{"type":"Polygon","coordinates":[]}',
      }),
    ).toEqual({
      editor: ITEM,
      bbox: [-1, -2, 3, 4],
      area: { type: 'Polygon', coordinates: [] },
    });
  });

  it('refuses a person id, box or area the POST routes would refuse', () => {
    expect(() => tileFilters({ editor: 'someone' })).toThrow(BadRequestException);
    expect(() => tileFilters({ bbox: '1,2,x,4' })).toThrow(BadRequestException);
    expect(() => tileFilters({ area: '[1,2]' })).toThrow(BadRequestException);
    expect(() => tileFilters({ area: 'null' })).toThrow(BadRequestException);
  });
});
