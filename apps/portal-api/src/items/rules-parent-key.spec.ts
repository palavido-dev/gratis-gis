// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { ItemsService } from './items.service.js';

// A rule that fills the parent key column (not a declared field).
const rule = { id: 'k', kind: 'calculate', field: 'park_gid', trigger: 'both', expression: "'abc'" };
const layer = (extra: Record<string, unknown>) => ({
  id: 'a',
  fields: [{ name: 'name', label: 'Name', type: 'string', nullable: true }],
  ...extra,
});
const item = { id: 'L', data: { layers: [layer({ parentFkColumn: 'park_gid' })] } };

function check(next: unknown) {
  const self = { sharing: { canAdmin: () => true } };
  return (ItemsService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<void>>)[
    'assertLayerRulesOnSave'
  ]!.call(self, item, next, {});
}

describe('layer rules on the parent key column', () => {
  it('accepts a rule that fills the parent key when the layer is updated', async () => {
    await expect(
      check({ layers: [layer({ parentFkColumn: 'park_gid', rules: [rule] })] }),
    ).resolves.toBeUndefined();
  });
  it('still refuses a rule on a column that is neither a field nor the parent key', async () => {
    await expect(check({ layers: [layer({ rules: [rule] })] })).rejects.toThrow(BadRequestException);
  });
  it('allows a later field add on a layer whose rule fills the parent key', async () => {
    const withRule = { id: 'L', data: { layers: [layer({ parentFkColumn: 'park_gid', rules: [rule] })] } };
    const self = { sharing: { canAdmin: () => true } };
    const next = {
      layers: [
        layer({
          parentFkColumn: 'park_gid',
          rules: [rule],
          fields: [
            { name: 'name', label: 'Name', type: 'string', nullable: true },
            { name: 'extra', label: 'Extra', type: 'string', nullable: true },
          ],
        }),
      ],
    };
    await expect(
      (ItemsService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<void>>)[
        'assertLayerRulesOnSave'
      ]!.call(self, withRule, next, {}),
    ).resolves.toBeUndefined();
  });
});
