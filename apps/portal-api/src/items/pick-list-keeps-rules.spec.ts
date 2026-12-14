// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { ItemsService } from './items.service.js';

const rule = {
  id: 'r',
  kind: 'calculate',
  field: 'common',
  trigger: 'both',
  expression: "lookup(layer('Species'), 'code', {{species}}, 'common_name')",
};
const layerItem = {
  id: 'L1',
  title: 'Trees',
  data: { layers: [{ id: 'a', fields: [{ name: 'species', type: 'string' }, { name: 'common', type: 'string' }], rules: [rule] }] },
};
const list = (cols: Array<{ key: string; label: string }>, title = 'Species') =>
  ({
    id: 'P',
    orgId: 'o',
    title,
    type: 'pick_list',
    data: { entries: [{ code: 'A', label: 'A', values: { common_name: 'x' } }], columns: cols },
  }) as never;

function check(item: never, input: { title?: string; data?: unknown }) {
  const self = { prisma: { item: { findMany: async () => [layerItem] } } };
  return (ItemsService.prototype as never as Record<string, (this: unknown, ...args: unknown[]) => Promise<void>>)['assertPickListKeepsRules']!.call(self, item, input, {});
}

describe('a pick list keeps what layer rules read', () => {
  const cols = [{ key: 'common_name', label: 'Common name' }];
  it('refuses removing a column a rule reads', async () => {
    await expect(check(list(cols), { data: { entries: [], columns: [] } })).rejects.toThrow(BadRequestException);
  });
  it('refuses renaming the list', async () => {
    await expect(check(list(cols), { title: 'Trees list' })).rejects.toThrow(/Trees/);
  });
  it('allows adding a column, editing entries and an unrelated column removal', async () => {
    await expect(check(list(cols), { data: { entries: [], columns: [...cols, { key: 'latin', label: 'Latin' }] } })).resolves.toBeUndefined();
    const two = [...cols, { key: 'latin', label: 'Latin' }];
    await expect(check(list(two), { data: { entries: [], columns: cols } })).resolves.toBeUndefined();
  });
});
