// SPDX-License-Identifier: AGPL-3.0-or-later
import { ArchiveImportService } from './archive-importer.js';

type Row = Record<string, unknown>;

/** Matching people from an archive must never land on a service account in the target org. */
describe('archive import: matching people', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const target: Row[] = [
    { id: 's1', orgId: ORG, kind: 'service', email: 'service-abc123def456@local.gratisgis', deletedAt: null, disabledAt: null, createdAt: new Date(1), username: 'svc.a.aaaaaa' },
    { id: 'p1', orgId: ORG, kind: 'person', email: 'ana@example.org', deletedAt: null, disabledAt: null, createdAt: new Date(2), username: 'ana' },
  ];
  const prisma = {
    item: { findMany: jest.fn(async () => []) },
    group: { findMany: jest.fn(async () => []) },
    user: {
      findMany: jest.fn(async (a: { where: Row }) => {
        const w = a.where;
        if (w.kind !== undefined) return target.filter((u) => u.kind === w.kind && u.orgId === w.orgId);
        if (w.orgId !== undefined) return target;
        return [];
      }),
      findFirst: jest.fn(async () => null),
    },
  };
  const importer = new ArchiveImportService(prisma as never, {} as never, {} as never);
  const user = (id: string, email: string, over: Row = {}): Row => ({ id, email, username: `u.${id}`, fullName: id, orgRole: 'contributor', kind: 'person', deletedAt: null, serviceContactId: null, serviceNote: null, createdAt: new Date(), ...over });

  it('matches a person by address, but not onto a service account that has that address', async () => {
    const l = { items: [], groups: [], users: [user('a1', 'ana@example.org'), user('a2', 'service-abc123def456@local.gratisgis')] };
    const maps = await (importer as unknown as { buildIdMaps(l: unknown, org: string): Promise<{ userTarget: Map<string, string>; matchedUsers: number; newUsers: { id: string }[] }> }).buildIdMaps(l, ORG);
    expect(maps.userTarget.get('a1')).toBe('p1');
    expect(maps.userTarget.get('a2')).not.toBe('s1');
    expect(maps.matchedUsers).toBe(1);
    expect(maps.newUsers).toHaveLength(1);
  });
});
