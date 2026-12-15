// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { ItemsService } from './items.service.js';

const constraint = {
  id: 'known', name: 'Known species', kind: 'constraint', trigger: 'both',
  expression: "not is_empty(lookup(layer('Species'), 'code', {{species}}, 'common_name'))",
};
const calc = { ...constraint, id: 'fill', kind: 'calculate', field: 'common' };
const layerWith = (rules: unknown[]) => ({
  id: 'L1', title: 'Trees', data: { layers: [{ id: 'a', rules }] },
});
const list = { id: 'P', orgId: 'o', title: 'Species', type: 'pick_list', data: {} } as never;

function check(item: never, layers: unknown[]) {
  const self = { prisma: { item: { findMany: async () => layers } } };
  return (ItemsService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<void>>)['assertNotReadByConstraints']!.call(self, item);
}

describe('deleting what a constraint reads', () => {
  it('refuses a pick list an enabled constraint reads and names layer and rule', async () => {
    await expect(check(list, [layerWith([constraint])])).rejects.toThrow(BadRequestException);
    await expect(check(list, [layerWith([constraint])])).rejects.toThrow(/Known species.*Trees/);
  });
  it('allows it when the rule is off, or only a calculation reads it', async () => {
    await expect(check(list, [layerWith([{ ...constraint, enabled: false }])])).resolves.toBeUndefined();
    await expect(check(list, [layerWith([calc])])).resolves.toBeUndefined();
  });
  it('ignores other item types', async () => {
    await expect(check({ ...(list as object), type: 'map' } as never, [layerWith([constraint])])).resolves.toBeUndefined();
  });
});
