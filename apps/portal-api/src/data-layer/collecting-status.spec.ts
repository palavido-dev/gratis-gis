// SPDX-License-Identifier: AGPL-3.0-or-later
import { collectingSwitchedOff } from './collecting-status.js';

const grants = { actions: 'add-edit', rows: 'all' };
const prismaWith = (users: string[], deleted: string[] = []) =>
  ({
    user: {
      findFirst: jest.fn(async ({ where }: { where: { id: string; deletedAt?: null } }) =>
        users.includes(where.id) && !(where.deletedAt === null && deleted.includes(where.id)) ? { id: where.id } : null,
      ),
    },
  }) as never;
const item = (data: Record<string, unknown>) => ({ data, ownerId: 'owner', orgId: 'org' });

describe('collectingSwitchedOff', () => {
  it('is off when nothing is granted', async () => {
    expect(await collectingSwitchedOff(prismaWith([]), item({ mapId: 'm' }))).toBe(false);
  });
  it('is on for a map collection with no layer record', async () => {
    expect(await collectingSwitchedOff(prismaWith([]), item({ mapId: 'm', collectorAccess: grants }))).toBe(true);
  });
  it('is off for a recorded map collection set by the owner', async () => {
    const d = { mapId: 'm', collectorAccess: grants, collectorMapLayers: ['a|'], collectorAccessSetBy: 'owner' };
    expect(await collectingSwitchedOff(prismaWith([]), item(d))).toBe(false);
  });
  it('is on when the recorded setter has left', async () => {
    const d = { targets: [], collectorAccess: grants, collectorAccessSetBy: 'gone' };
    expect(await collectingSwitchedOff(prismaWith([]), item(d))).toBe(true);
    expect(await collectingSwitchedOff(prismaWith(['gone']), item(d))).toBe(false);
  });
  it('is on when the recorded setter was soft-deleted', async () => {
    const d = { targets: [], collectorAccess: grants, collectorAccessSetBy: 'gone' };
    expect(await collectingSwitchedOff(prismaWith(['gone'], ['gone']), item(d))).toBe(true);
  });
});
