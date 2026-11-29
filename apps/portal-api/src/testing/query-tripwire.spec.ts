// SPDX-License-Identifier: AGPL-3.0-or-later
import { runAsAnonymous, runAsOrg, runAsSystem } from '../common/tenant-context.js';
import {
  inspectQuery,
  installQueryTripwire,
  parseSchema,
  scopeOf,
  type TableInfo,
} from './query-tripwire.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const SCHEMA = `
model Item {
  id    String @id
  orgId String @map("org_id")
  slug  String @unique
  @@unique([orgId, title])
  @@map("item")
}
model OrgAiProvider {
  id    String @id
  orgId String @map("org_id")
}
model Plain {
  id String @id
}
model Organization {
  id String @id
}
`;
const item = parseSchema(SCHEMA).find((t) => t.model === 'Item') as TableInfo;

describe('parseSchema', () => {
  it('reads tables, org ids and keys', () => {
    const all = parseSchema(SCHEMA);
    expect(all.map((t) => [t.model, t.hasOrgId, t.table, t.delegate])).toEqual([
      ['Item', true, 'item', 'item'],
      ['OrgAiProvider', true, 'org_ai_provider', 'orgAiProvider'],
      ['Plain', false, 'plain', 'plain'],
      ['Organization', false, 'organization', 'organization'],
    ]);
    expect([...item.keys].sort()).toEqual(['id', 'slug']);
    expect(item.groups).toEqual([['orgId', 'title']]);
  });
});

describe('scopeOf', () => {
  it.each([
    ['an org id', { orgId: A }, true],
    ['an id', { id: 'x' }, true],
    ['a unique column', { slug: 's' }, true],
    ['AND with an org id', { AND: [{ type: 'map' }, { orgId: A }] }, true],
    ['AND without', { AND: [{ type: 'map' }] }, false],
    ['OR where every branch is scoped', { OR: [{ id: '1' }, { orgId: A }] }, true],
    ['OR where one branch is open', { OR: [{ id: '1' }, { type: 'map' }] }, false],
    ['a relation holding the org id', { owner: { orgId: A } }, true],
    ['a compound key', { orgId_title: { orgId: A, title: 't' } }, true],
    ['every field of a compound key, flat', { orgId: B, title: 't' }, true],
    ['one part of a compound key (title)', { title: 't' }, false],
    ['a compound key with the org part missing', { orgId_title: { title: 't' } }, false],
    ['org id not the context org', { orgId: { not: A } }, false],
    ['org id notIn', { orgId: { notIn: [A] } }, false],
    ['org id contains', { orgId: { contains: 'a' } }, false],
    ['org id in the context org', { orgId: { in: [A] } }, true],
    ['only a filter', { type: 'map', deletedAt: null }, false],
    ['an undefined org id', { orgId: undefined }, false],
    ['NOT only', { NOT: { orgId: B } }, false],
    ['no where', undefined, false],
  ])('%s', (_label, where, want) => {
    expect(scopeOf(where, item, A).scoped).toBe(want);
  });

  it('reports an org filter it cannot read', () => {
    expect(scopeOf({ orgId: { not: A } }, item, A).unreadableOrg).toBe(true);
    expect(scopeOf({ orgId: { in: [A] } }, item, A).unreadableOrg).toBe(false);
    expect(scopeOf({ orgId: A }, item, A).unreadableOrg).toBe(false);
  });

  it('names a wrong org id', () => {
    expect(scopeOf({ orgId: B }, item, A).wrongOrg).toBe(B);
    expect(scopeOf({ orgId: { in: [A, B] } }, item, A).wrongOrg).toBe(B);
    expect(scopeOf({ AND: [{ orgId: { equals: B } }] }, item, A).wrongOrg).toBe(B);
    expect(scopeOf({ orgId: A }, item, A).wrongOrg).toBeNull();
  });

  // The org id inside a whole compound key is held to the same rule as a flat one.
  it('names a wrong org id inside a compound key', () => {
    const r = scopeOf({ orgId_title: { orgId: B, title: 't' } }, item, A);
    expect(r.wrongOrg).toBe(B);
    expect(r.scoped).toBe(true);
    expect(scopeOf({ orgId_title: { orgId: { in: [A, B] }, title: 't' } }, item, A).wrongOrg).toBe(B);
    expect(scopeOf({ orgId_title: { orgId: A, title: 't' } }, item, A).wrongOrg).toBeNull();
    expect(scopeOf({ orgId_title: { orgId: { in: [A] }, title: 't' } }, item, A).wrongOrg).toBeNull();
  });

  it('reports an org filter it cannot read inside a compound key', () => {
    expect(scopeOf({ orgId_title: { orgId: { not: A }, title: 't' } }, item, A).unreadableOrg).toBe(
      true,
    );
    expect(scopeOf({ orgId_title: { orgId: A, title: 't' } }, item, A).unreadableOrg).toBe(false);
  });
});

describe('inspectQuery', () => {
  const org = { kind: 'org', orgId: A } as const;
  it('only checks org contexts', () => {
    expect(inspectQuery(item, 'findMany', {}, undefined)).toBeNull();
    expect(inspectQuery(item, 'findMany', {}, { kind: 'system', reason: 'x' })).toBeNull();
    expect(inspectQuery(item, 'findMany', {}, { kind: 'anonymous' })).toBeNull();
  });
  it('flags an open list and a wrong org', () => {
    expect(inspectQuery(item, 'findMany', { where: { type: 'map' } }, org)).toMatch(/no org id/);
    expect(inspectQuery(item, 'count', undefined, org)).toMatch(/no org id/);
    expect(inspectQuery(item, 'findMany', { where: { orgId: B } }, org)).toMatch(/names org/);
    expect(inspectQuery(item, 'findMany', { where: { orgId: { not: A } } }, org)).toMatch(
      /cannot read/,
    );
    expect(inspectQuery(item, 'findMany', { where: { title: 't' } }, org)).toMatch(/no org id/);
    expect(
      inspectQuery(item, 'findFirst', { where: { orgId_title: { orgId: B, title: 't' } } }, org),
    ).toMatch(/names org/);
    expect(
      inspectQuery(item, 'findFirst', { where: { orgId_title: { orgId: { not: A }, title: 't' } } }, org),
    ).toMatch(/cannot read/);
    expect(inspectQuery(item, 'create', { data: { orgId: B } }, org)).toMatch(/writes org/);
    expect(inspectQuery(item, 'createMany', { data: [{ orgId: A }, { orgId: B }] }, org)).toMatch(
      /writes org/,
    );
  });
  it('passes scoped queries', () => {
    expect(inspectQuery(item, 'findFirst', { where: { id: 'x' } }, org)).toBeNull();
    expect(inspectQuery(item, 'updateMany', { where: { orgId: A } }, org)).toBeNull();
    expect(inspectQuery(item, 'create', { data: { orgId: A } }, org)).toBeNull();
  });
});

describe('installQueryTripwire', () => {
  function fakePrisma() {
    const item = {
      findMany: jest.fn(async (_a?: unknown) => ['row']),
      findFirst: jest.fn(async (_a?: unknown) => 'row'),
    };
    const prisma: Record<string, unknown> = { item };
    prisma.$transaction = async (fn: (tx: unknown) => unknown) => fn({ item });
    return { prisma, item };
  }
  const write = (dir: string) => {
    const p = `${dir}/schema.prisma`;
    require('node:fs').writeFileSync(p, SCHEMA);
    return p;
  };
  const dir = require('node:fs').mkdtempSync(`${require('node:os').tmpdir()}/tripwire-`);

  it('records an open query with its call site, and still runs it', async () => {
    const { prisma, item: raw } = fakePrisma();
    const wire = installQueryTripwire(prisma, { schemaPath: write(dir) });
    const item = prisma.item as typeof raw;
    await expect(runAsOrg(A, () => item.findMany({ where: { type: 'map' } }))).resolves.toEqual([
      'row',
    ]);
    await runAsOrg(A, () => item.findMany({ where: { orgId: A } }));
    await runAsSystem('x', () => item.findMany({}));
    await runAsAnonymous(() => item.findMany({}));
    expect(raw.findMany).toHaveBeenCalledTimes(4);
    const v = wire.violations();
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ model: 'Item', operation: 'findMany' });
    expect(v[0]!.site).toMatch(/query-tripwire\.spec\.ts:\d+/);
    expect(wire.checked()).toBe(4);
    wire.stop();
    await runAsOrg(A, () => (prisma.item as typeof raw).findMany({ where: {} }));
    expect(wire.violations()).toHaveLength(1);
  });

  it('also watches the tx of a callback transaction', async () => {
    const { prisma } = fakePrisma();
    const wire = installQueryTripwire(prisma, { schemaPath: write(dir) });
    await runAsOrg(A, () =>
      (
        prisma.$transaction as (
          f: (tx: { item: { findFirst(a: unknown): unknown } }) => unknown,
        ) => unknown
      )((tx) => tx.item.findFirst({ where: { type: 'x' } })),
    );
    expect(wire.violations().map((x) => x.operation)).toEqual(['findFirst']);
    wire.stop();
  });
});
