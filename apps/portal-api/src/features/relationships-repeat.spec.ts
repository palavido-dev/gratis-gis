// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Registering a relationship makes two layers name each other. That ends the repeat copy flag of both layers
// before anything is written, so removing the relationship later cannot bring repeats back.

import { RelationshipsController } from './relationships.controller.js';

describe('creating a relationship ends the repeat flag of both layers', () => {
  it('looks for both layers by id before the first write', async () => {
    const order: string[] = [];
    const PARENT = '10000000-0000-4000-8000-000000000001';
    const CHILD = '10000000-0000-4000-8000-000000000002';
    const item = (id: string, rels: unknown[] = []) => ({ id, orgId: '20000000-0000-4000-8000-000000000001', type: 'data_layer', shares: [], data: { relationships: rels } });
    const prisma = {
      $queryRaw: async (_s: unknown, ...v: unknown[]) => {
        order.push('mention-lookup');
        order.push(JSON.stringify(v.flat().filter((x) => typeof x === 'string').sort()));
        return [];
      },
      $transaction: async () => {
        order.push('write');
        return undefined;
      },
    };
    const c = new RelationshipsController(
      { tableExists: async () => true, addParentKeyColumn: async () => { order.push('column'); } } as never,
      { get: async (_u: unknown, id: string) => item(id) } as never,
      { canConfigure: () => true } as never,
      prisma as never,
    );
    await c.create({ id: 'u' } as never, PARENT, { relatedItemId: CHILD, label: 'x' } as never);
    expect(order[0]).toBe('mention-lookup');
    expect(order[1]).toContain(PARENT);
    expect(order[1]).toContain(CHILD);
    expect(order.indexOf('column')).toBeGreaterThan(0);
    expect(order.indexOf('write')).toBeGreaterThan(order.indexOf('mention-lookup'));
  });

  it('ends no flag when the relationship already exists', async () => {
    let looked = false;
    const PARENT = '10000000-0000-4000-8000-000000000001';
    const CHILD = '10000000-0000-4000-8000-000000000002';
    const rels = [{ id: 'r', relatedItemId: CHILD, fkColumn: 'parent_global_id' }];
    const prisma = { $queryRaw: async () => { looked = true; return []; }, $transaction: async () => undefined };
    const c = new RelationshipsController(
      { tableExists: async () => true, addParentKeyColumn: async () => undefined } as never,
      { get: async (_u: unknown, id: string) => ({ id, orgId: 'o', type: 'data_layer', shares: [], data: { relationships: id === PARENT ? rels : [] } }) } as never,
      { canConfigure: () => true } as never,
      prisma as never,
    );
    await expect(c.create({ id: 'u' } as never, PARENT, { relatedItemId: CHILD, label: 'x' } as never)).rejects.toThrow(/already exists/);
    expect(looked).toBe(false);
  });
});
